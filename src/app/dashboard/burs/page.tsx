'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { Employee, Hotel, BursUpload } from '@/types/database';
import { sortHotels, MONTH_NAMES } from '@/lib/utils';
import { parsePayrollXlsx, parseFtcPayrollXls, isIlgAnalysisReportFile, parseIlgAnalysisReport, isIlgPayrollListFile, parseIlgPayrollList, isRprt739File, parseRprt739, nameKey, type ParsedPayroll, type PayrollLine } from '@/lib/recon-parsers';
import { Receipt, Upload, Download, AlertTriangle, Trash2 } from 'lucide-react';

// BURS = Botswana Unified Revenue Service. Monthly PAYE submission covering
// every taxed employee across these five properties. ILG submits its own
// payroll spreadsheet. CSL/NL/CFEM/PomPom are submitted together as ONE
// combined ITW8 export, but each has its own separate payroll upload slot —
// a genuinely shared spreadsheet mixing all four hotels' employees was never
// actually how the source payroll files are produced, so this matches reality
// and also lets matching happen against each hotel's own roster only,
// instead of the four-hotel union (fewer chances of a cross-hotel mismatch).
const BURS_HOTEL_CODES = ['ILG', 'CSL', 'NL', 'CFEM', 'PomPom'];
// Order matters here: upload cards render in this sequence, and the combined
// ITW8 export's employee rows are built by iterating this same order — per
// explicit request, CFEM, then CSL, then NL, then PomPom.
const COMBINED_CODES = ['CFEM', 'CSL', 'NL', 'PomPom'];

// burs_uploads.upload_group for a combined-group hotel — lowercased short
// code (migration 032 widened the CHECK constraint to allow these values
// alongside the legacy 'combined' single-file group).
function uploadGroupFor(shortCode: string): string {
  return shortCode.toLowerCase();
}

// CSL and NL also pay Fixed Term Contract staff on a separate FTC payroll
// workbook (one sheet per month — "FIXED SERVICE PAY …" for CSL, "NL FTC …"
// for NL). Each gets a second upload slot keyed `${code}_FTC` (upload_group
// 'csl_ftc' / 'nl_ftc', migration 035); its PAYE lines are merged into that
// hotel's taxpayers. FTC staff have no employee codes, so they match by name.
const FTC_CODES = ['CSL', 'NL'];
const ftcSlot = (code: string) => `${code}_FTC`;

// parseFtcPayrollXls stores nameKey(name) in empCode (FTC staff have no code).
function isFtcLine(line: PayrollLine): boolean {
  return !line.empCode || line.empCode === nameKey(line.name);
}

const EMPLOYER_INFO_KEY = 'ihg-salary-burs-employer-info';

// ITW8 PAYE template — exact column order/labels from itw8_paye_template.csv.
// CONFIRMED TWICE from the BURS portal, and the two downloads disagreed with
// each other (`;` CRLF padded-to-25-everywhere vs `,` LF unpadded) — this is
// the SECOND, freshly re-pulled download, treated as authoritative since it's
// the most recent confirmed source. Row shape is NOT uniform: the metadata
// row (TaxYear/TaxMonth/EmployerTin/EmployerName) and its values row have
// exactly 4 fields each, un-padded — only the column-header row and each
// employee data row are the fixed 25-wide shape. The earlier semicolon
// version force-padded every row (including the 4-field metadata rows) out
// to 25 fields, which was wrong.
const ITW8_HEADER_LABELS = ['TaxYear', 'TaxMonth', 'EmployerTin', 'EmployerName'];
const ITW8_COLUMNS = [
  'ID', 'TIN', 'Name', 'ResidentialStatus', 'ITW5Variation', 'SalaryWages', 'BonusCommission',
  'BenefitsHousing', 'BenefitsMotorCar', 'FurnitureBenefit', 'BenefitsOther', 'SeverancePayGratuity',
  'SeverancePayGratuityPaymentDate', 'RetrenchmentPaymentDate', 'RetrenchmentPackage', 'PensionCashout',
  'PensionTotalFund', 'PensionPaymentDate', 'OtherPayments', 'PaymentsToApprovedFund', 'ExemptionAmount',
  'PayeTaxCalcMethod', 'TaxDeducted', 'EmployedFrom', 'EmployedTo',
];

// Comma-delimited, no padding — each row carries exactly as many fields as
// it naturally has (4 for the metadata rows, 25 for column-header/data rows).
function csvRow(values: string[]): string {
  return values.join(',');
}

// Every monetary ITW8 field, fixed to exactly 2 decimal places — BURS
// rejects values with more (floating-point arithmetic on payroll figures,
// e.g. incomeTotal - basic, routinely produces 12+ decimal digits like
// 1027.0499999999993).
function money(n: number): string {
  return (n || 0).toFixed(2);
}

// Botswana's PAYE tax year runs July–June, labelled by the calendar year it
// ENDS in — confirmed against a real ILG ITW8 export for June 2026, which
// carries TaxYear 2026 / TaxMonth 12 (June = the 12th month of a July-start
// tax year). Jul–Dec map to months 1–6 of the FOLLOWING calendar year's tax
// year; Jan–Jun map to months 7–12 of the CURRENT calendar year's tax year.
function toBwTaxPeriod(calendarYear: number, calendarMonth: number): { taxYear: number; taxMonth: number } {
  return calendarMonth >= 7
    ? { taxYear: calendarYear + 1, taxMonth: calendarMonth - 6 }
    : { taxYear: calendarYear, taxMonth: calendarMonth + 6 };
}

// dd/mm/yyyy for the first and last calendar day of the selected payroll period —
// confirmed against the same real export, where every employee's EmployedFrom/
// EmployedTo is the period's own bounds (01/06/2026–30/06/2026 for June), not
// each employee's actual hire date.
function periodBounds(calendarYear: number, calendarMonth: number): { from: string; to: string } {
  const first = new Date(calendarYear, calendarMonth - 1, 1);
  const last = new Date(calendarYear, calendarMonth, 0);
  const fmt = (d: Date) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  return { from: fmt(first), to: fmt(last) };
}

interface TaxpayerRow {
  line: PayrollLine;
  employee: Employee | null;
  hotel?: Hotel;
  ftc?: boolean; // came from the hotel's FTC payroll upload
}

// Taxpayer lines (paye > 0) in a parsed payroll that resolve to NO existing
// employee at all (neither by code nor by name) — candidates to create as new
// employee records. Only taxpayers are considered: they're the only lines
// that reach the ITW8, so non-taxed staff are never offered for creation.
function findMissingLines(parsed: ParsedPayroll | null, roster: Employee[]): PayrollLine[] {
  if (!parsed) return [];
  const find = makeEmployeeMatcher(roster);
  return parsed.lines.filter(line => line.paye > 0 && !find(line));
}

// Codes compared alphanumerics-only, upper case — CSL's Nov 2026 FTC sheet has
// "FTCPHI003" for the roster's "FTC-PHI003".
const normCode = (c: string | null | undefined) => (c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Resolves a payroll line against the current employee list: file code (FTC
// sheets' own Employee Number, else the line's empCode) → exact name → same
// surname + a shared first-name token, single candidate only. The last pass
// catches a file dropping a middle name/initial ("Rudolf" vs "Rudolf L") or a
// code that drifted ("FTC-RUN002" vs the roster's FTC-RUN001).
function makeEmployeeMatcher(roster: Employee[]): (line: PayrollLine) => Employee | null {
  const codeMap = new Map(roster.filter(e => e.employee_code).map(e => [normCode(e.employee_code), e]));
  const nameMap = new Map(roster.map(e => [nameKey(`${e.surname} ${e.first_name}`), e]));
  const tokens = (s: string) => nameKey(s).split('|').filter(Boolean);
  return line => {
    for (const c of [line.fileCode, line.empCode]) {
      const hit = c ? codeMap.get(normCode(c)) : undefined;
      if (hit) return hit;
    }
    const byName = nameMap.get(nameKey(line.name));
    if (byName) return byName;
    const lineTokens = new Set(tokens(line.surname && line.firstName ? `${line.firstName} ${line.surname}` : line.name));
    const candidates = roster.filter(e => {
      const sur = tokens(e.surname);
      if (!sur.length || !sur.every(t => lineTokens.has(t))) return false;
      return tokens(e.first_name).some(t => lineTokens.has(t) && !sur.includes(t));
    });
    return candidates.length === 1 ? candidates[0] : null;
  };
}

// Matches payroll lines to a roster by employee code first (CFEM/PomPom may
// have real codes), falling back to name match (CSL/NL employee codes are
// NULL — migration 014) — same two-pass strategy Reconciliation's Deductions
// Check tab already uses.
//
// EVERY line with paye > 0 becomes a row in `matched`, whether or not it
// resolves to an employee — a PAYE deduction on the payroll is money owed to
// BURS regardless of whether our own employee database happens to have a
// matching record, and the ITW8 is extrapolated directly from the uploaded
// payroll spreadsheets, not gated by internal roster completeness. `unmatched`
// is the subset with no employee match — still included in the export (using
// the payroll line's own name/idNumber, employee: null), but called out
// separately since those rows are more likely to need a manual double-check
// (spelling, a genuinely new hire not yet in employees, etc).
function matchTaxpayers(
  parsed: ParsedPayroll | null,
  roster: Employee[],
  hotelForEmployee: () => Hotel | undefined,
): { matched: TaxpayerRow[]; unmatched: TaxpayerRow[] } {
  if (!parsed) return { matched: [], unmatched: [] };
  const find = makeEmployeeMatcher(roster);

  const matched: TaxpayerRow[] = [];
  const unmatched: TaxpayerRow[] = [];
  for (const line of parsed.lines) {
    // Retrenched staff are reported even with no PAYE, so their
    // RetrenchmentPackage reaches BURS (user decision, Dec 2026).
    if (!(line.paye > 0) && !((line.retrenchmentPackage ?? 0) > 0)) continue;
    const employee = find(line);
    const row: TaxpayerRow = { line, employee, hotel: hotelForEmployee() };
    matched.push(row);
    if (!employee) unmatched.push(row);
  }
  return { matched, unmatched };
}

// OtherPayments / BonusCommission / SeverancePayGratuity: CSL/NL payroll
// spreadsheets carry the exact named columns for these (1000/1003/1004/
// 5321/5323, 5300, 5771 — see PayrollLine), captured explicitly by
// parsePayrollXlsx. Every other source (ILG's report, Pom Pom, CFEM's
// RPRT739) has no equivalent granular columns, so line.otherPayments/etc
// are undefined there and this falls back to the old Income Total minus
// Basic derivation for OtherPayments, and 0 for the other two. Shared by
// the ITW8 export and the on-screen Taxpayers table so the two never
// disagree on what "Commission"/"Other Income" mean for a given row.
// The 5200 Annual Bonus (line.annualBonus) counts in BonusCommission for a
// December export only — the December bonus (user instruction 2026-12-18).
function itw8DerivedFields(line: PayrollLine, calendarMonth: number): { bonusCommission: number; otherPayments: number; severancePayGratuity: number } {
  const bonusCommission = (line.bonusCommission ?? 0) + (calendarMonth === 12 ? (line.annualBonus ?? 0) : 0);
  const otherPayments = line.otherPayments ?? Math.max(0, (line.incomeTotal || 0) - (line.basic || 0) - bonusCommission);
  // Gratuity (CFEM): SeverancePayGratuity carries the WHOLE gratuity
  // ("Gratuity Taxed" + "Gratuity No Tax") — BURS applies the 50% exemption
  // itself, so ExemptionAmount stays 0. (A taxed-only split with the No Tax
  // half in ExemptionAmount was tried 2026-10-01 and reversed the same day.)
  const severancePayGratuity = (line.severanceNonTaxable ?? 0) + (line.gratuityTaxed ?? 0) + (line.gratuityNoTax ?? 0);
  return { bonusCommission, otherPayments, severancePayGratuity };
}

function buildItw8Csv(rows: TaxpayerRow[], calendarYear: number, calendarMonth: number, tin: string, employerName: string): string {
  const { taxYear, taxMonth } = toBwTaxPeriod(calendarYear, calendarMonth);
  const { from, to } = periodBounds(calendarYear, calendarMonth);
  const lines: string[] = [];
  lines.push(csvRow(ITW8_HEADER_LABELS));
  lines.push(csvRow([String(taxYear), String(taxMonth), tin, employerName]));
  lines.push(csvRow(ITW8_COLUMNS));
  for (const { line, employee } of rows) {
    const { bonusCommission, otherPayments, severancePayGratuity } = itw8DerivedFields(line, calendarMonth);
    // A severance payment requires a payment date on the ITW8 — confirmed
    // convention: the 25th of the selected export period's month, not each
    // employee's own pay date (no per-employee severance date exists upstream).
    const severanceDate = severancePayGratuity > 0
      ? `25/${String(calendarMonth).padStart(2, '0')}/${calendarYear}`
      : '';
    // A PAYE deduction is owed to BURS regardless of whether our own
    // employee database has a matching record — fall back to the payroll
    // line's own name/idNumber when there's no employee to enrich from.
    const idNumber = employee?.id_number || line.idNumber || '';
    const name = employee ? `${employee.first_name} ${employee.surname}`.trim() : line.name;
    lines.push(csvRow([
      idNumber,
      '', // TIN — not required (per-employee BURS Taxpayer ID not captured)
      name,
      'R',
      'N',
      money(line.basic),
      money(bonusCommission),
      money(line.housingBenefit ?? 0), // BenefitsHousing — CFEM's "Housing Allowance" section; 0 for every other source (no equivalent column upstream)
      '0', '0', '0',
      money(severancePayGratuity),
      severanceDate,
      // RetrenchmentPaymentDate + RetrenchmentPackage — ILG retrenchment
      // (Sev No/Tax + Severance Tax, whole amount), dated with the file's TERM
      // date, else the 25th of the period like severance.
      line.retrenchmentPackage
        ? (line.retrenchmentDate || `25/${String(calendarMonth).padStart(2, '0')}/${calendarYear}`)
        : '',
      money(line.retrenchmentPackage ?? 0),
      '0', '0', // PensionCashout, PensionTotalFund
      '', // PensionPaymentDate
      money(otherPayments),
      money(line.pensionEe),
      '0', // ExemptionAmount — BURS calculates the gratuity exemption itself
      'ANNUALIZATION',
      money(line.paye),
      from,
      to,
    ]));
  }
  // LF line endings, no trailing newline at EOF — matching the confirmed
  // fresh BURS template exactly (it uses neither CRLF nor a trailing blank
  // line, unlike the earlier semicolon template download).
  return lines.join('\n');
}

function downloadCsv(content: string, filename: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function BursPage() {
  const sb = createClient();
  const ilgFileRef = useRef<HTMLInputElement>(null);
  const combinedFileRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const [hotels, setHotels] = useState<Hotel[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [month, setMonth] = useState(new Date().getMonth() + 1);
  const [year, setYear] = useState(new Date().getFullYear());
  const [loading, setLoading] = useState(true);

  const [ilgUploadRow, setIlgUploadRow] = useState<BursUpload | null>(null);
  const [combinedUploadRows, setCombinedUploadRows] = useState<Record<string, BursUpload | null>>({});
  const [uploadingIlg, setUploadingIlg] = useState(false);
  const [uploadingCombined, setUploadingCombined] = useState<Record<string, boolean>>({});
  const [uploadError, setUploadError] = useState<string | null>(null);

  // ILG's BW TIN/name confirmed from a real submitted ITW8 export — seeded as
  // the default so it doesn't have to be retyped; localStorage (below) still
  // wins once the user has saved their own value.
  const [employerInfo, setEmployerInfo] = useState<Record<'ilg' | 'combined', { tin: string; name: string }>>({
    ilg: { tin: 'BW00000841555', name: 'Indaba Lodge Gaborone' },
    combined: { tin: '', name: '' },
  });

  useEffect(() => {
    (async () => {
      const { data: h } = await sb.from('hotels').select('*');
      const hotelList = sortHotels((h ?? []) as Hotel[], { includeBursOnly: true })
        .filter(hh => BURS_HOTEL_CODES.includes(hh.short_code));
      setHotels(hotelList);

      // Deliberately NOT filtered to status='active' — a terminated employee
      // can still have a real payroll line this period (a final payslip),
      // and if their DB record has an Omang on file it should still be used
      // rather than falling back to a blank ID. Confirmed live: Bahenyi
      // Mopako (CSL) has a real Omang stored but is marked terminated, which
      // silently excluded her from matching entirely before this fix.
      const hotelIds = hotelList.map(hh => hh.id);
      const { data: e } = hotelIds.length
        ? await sb.from('employees').select('*').in('hotel_id', hotelIds)
        : { data: [] };
      setEmployees((e ?? []) as Employee[]);
      setLoading(false);
    })();
  }, []);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(EMPLOYER_INFO_KEY);
      if (saved) setEmployerInfo(JSON.parse(saved));
    } catch {}
  }, []);

  useEffect(() => {
    try { localStorage.setItem(EMPLOYER_INFO_KEY, JSON.stringify(employerInfo)); } catch {}
  }, [employerInfo]);

  useEffect(() => {
    (async () => {
      const { data } = await sb
        .from('burs_uploads')
        .select('*')
        .eq('period_year', year)
        .eq('period_month', month);
      const rows = (data ?? []) as BursUpload[];
      setIlgUploadRow(rows.find(r => r.upload_group === 'ilg') ?? null);
      const byHotel: Record<string, BursUpload | null> = {};
      for (const slot of [...COMBINED_CODES, ...FTC_CODES.map(ftcSlot)]) {
        byHotel[slot] = rows.find(r => r.upload_group === uploadGroupFor(slot)) ?? null;
      }
      setCombinedUploadRows(byHotel);
    })();
  }, [year, month]);

  const ilgHotel = hotels.find(h => h.short_code === 'ILG');
  const combinedHotels = hotels.filter(h => COMBINED_CODES.includes(h.short_code));
  const ilgEmployees = useMemo(() => employees.filter(e => e.hotel_id === ilgHotel?.id), [employees, ilgHotel]);
  // Each combined-group hotel matches against its OWN roster only — separate
  // uploads mean there's no ambiguity to resolve across hotels the way a
  // single mixed-roster file would have needed.
  const combinedEmployeesByHotel = useMemo(() => {
    const map: Record<string, Employee[]> = {};
    for (const code of COMBINED_CODES) {
      const hotel = combinedHotels.find(h => h.short_code === code);
      map[code] = hotel ? employees.filter(e => e.hotel_id === hotel.id) : [];
    }
    return map;
  }, [employees, combinedHotels]);

  // CFEM's RPRT739 report is deductions-only (PAYE + Pension) — no salary
  // figure at all, since CFEM's payroll is confidential (see Reconciliation).
  // Basic salary is pulled from the employees table instead: match each
  // entry to a CFEM employee (code, then name) and read their LATEST
  // salary_records.basic_salary. incomeTotal is set equal to basic (no
  // variable-pay figure exists in this source), so OtherPayments derives to 0
  // for these rows — accurate given there's nothing to derive it from.
  async function enrichRprt739WithBasicSalary(entries: { empCode: string; name: string; paye: number; pensionEe: number }[], hotelId: string, fileName: string): Promise<ParsedPayroll> {
    const { data: roster } = await sb.from('employees').select('id, employee_code, surname, first_name').eq('hotel_id', hotelId);
    const codeMap = new Map((roster ?? []).filter(e => e.employee_code).map(e => [e.employee_code!.toUpperCase(), e]));
    const nameMap = new Map((roster ?? []).map(e => [nameKey(`${e.surname} ${e.first_name}`), e]));

    const empIds = (roster ?? []).map(e => e.id);
    const { data: sals } = empIds.length
      ? await sb.from('salary_records').select('employee_id, basic_salary, period_year, period_month').in('employee_id', empIds)
      : { data: [] };
    const latestBasic = new Map<string, { basic: number; y: number; m: number }>();
    for (const s of sals ?? []) {
      const cur = latestBasic.get(s.employee_id);
      if (!cur || s.period_year > cur.y || (s.period_year === cur.y && s.period_month > cur.m)) {
        latestBasic.set(s.employee_id, { basic: s.basic_salary ?? 0, y: s.period_year, m: s.period_month });
      }
    }

    const lines: PayrollLine[] = entries.map(e => {
      const code = e.empCode.trim().toUpperCase();
      const match = codeMap.get(code) ?? nameMap.get(nameKey(e.name));
      const basic = match ? (latestBasic.get(match.id)?.basic ?? 0) : 0;
      return {
        empCode: e.empCode,
        name: e.name,
        idNumber: '',
        basic,
        incomeTotal: basic,
        furnmart: 0, cbStores: 0, bodulo: 0,
        pensionEe: e.pensionEe,
        paye: e.paye,
        medAidEe: 0,
        afritecLoans: 0, toplineLoans: 0, staffLoans: 0,
        deductionTotal: e.paye + e.pensionEe,
        nettPay: basic - e.paye - e.pensionEe,
      };
    });
    return { lines, totals: {}, fileName };
  }

  async function handleUpload(uploadGroup: string, file: File, setUploading: (v: boolean) => void, errorLabel: string, onSuccess: (row: BursUpload) => void, hotelId?: string) {
    setUploading(true);
    setUploadError(null);
    try {
      // ILG's own payroll export is either a plain-text "12 Month Analysis
      // Report" or a "LIST OF:"-sectioned Payroll List (Salary/PAYE/Provident
      // — both saved with a .csv extension but not real delimited CSV); CFEM's
      // own payroll system can export the same "LIST OF:"-sectioned Payroll
      // List too (different section-label spellings, handled generically —
      // see parseIlgPayrollList), or its narrower RPRT739 report, which is
      // deductions-only and needs basic salary enriched from the employees
      // table. All detected by content, not extension. Everything else is a
      // real tabular spreadsheet via parsePayrollXlsx.
      const text = await file.text();
      const parsed = uploadGroup.endsWith('_ftc')
        ? await parseFtcPayrollXls(await file.arrayBuffer(), file.name, month, year, true)
        : isRprt739File(text)
        ? await enrichRprt739WithBasicSalary(parseRprt739(text), hotelId ?? '', file.name)
        : isIlgAnalysisReportFile(text)
        ? parseIlgAnalysisReport(text, file.name)
        : isIlgPayrollListFile(text)
        ? parseIlgPayrollList(text, file.name)
        : await parsePayrollXlsx(await file.arrayBuffer(), file.name);
      const { data, error } = await sb
        .from('burs_uploads')
        .upsert(
          { period_year: year, period_month: month, upload_group: uploadGroup, file_name: file.name, parsed_data: parsed, uploaded_at: new Date().toISOString() },
          { onConflict: 'period_year,period_month,upload_group' },
        )
        .select()
        .single();
      if (error) throw new Error(error.message);
      onSuccess(data as BursUpload);
    } catch (err) {
      setUploadError(`${errorLabel} upload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUploading(false);
    }
  }

  function handleIlgUpload(file: File) {
    handleUpload('ilg', file, setUploadingIlg, 'ILG', row => setIlgUploadRow(row), ilgHotel?.id);
  }

  // `slot` is the hotel code for its main payroll, or ftcSlot(code) for CSL/NL's FTC payroll.
  function handleCombinedUpload(hotelCode: string, file: File, slot = hotelCode) {
    const hotel = combinedHotels.find(h => h.short_code === hotelCode);
    handleUpload(
      uploadGroupFor(slot),
      file,
      v => setUploadingCombined(prev => ({ ...prev, [slot]: v })),
      slot === hotelCode ? hotelCode : `${hotelCode} FTC`,
      row => setCombinedUploadRows(prev => ({ ...prev, [slot]: row })),
      hotel?.id,
    );
  }

  async function handleRemoveUpload(uploadGroup: string, errorLabel: string, onSuccess: () => void) {
    if (!confirm(`Remove the uploaded file for ${errorLabel} — ${MONTH_NAMES[month - 1]} ${year}? This can't be undone.`)) return;
    setUploadError(null);
    try {
      const { error } = await sb
        .from('burs_uploads')
        .delete()
        .eq('period_year', year)
        .eq('period_month', month)
        .eq('upload_group', uploadGroup);
      if (error) throw new Error(error.message);
      onSuccess();
    } catch (err) {
      setUploadError(`Removing ${errorLabel}'s upload failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function handleRemoveIlgUpload() {
    handleRemoveUpload('ilg', 'ILG', () => setIlgUploadRow(null));
  }

  function handleRemoveCombinedUpload(slot: string) {
    handleRemoveUpload(uploadGroupFor(slot), slot.replace('_FTC', ' FTC'), () => setCombinedUploadRows(prev => ({ ...prev, [slot]: null })));
  }

  const ilgParsed = (ilgUploadRow?.parsed_data as ParsedPayroll | undefined) ?? null;

  const ilgTaxpayers = useMemo(
    () => matchTaxpayers(ilgParsed, ilgEmployees, () => ilgHotel),
    [ilgParsed, ilgEmployees, ilgHotel],
  );

  // One matchTaxpayers() pass per upload slot, each against that hotel's own
  // roster only. Keyed by slot (hotel code, or ftcSlot(code) for CSL/NL's FTC
  // payroll); combinedByHotel below folds each FTC slot into its hotel.
  const combinedTaxpayersBySlot = useMemo(() => {
    const result: Record<string, { matched: TaxpayerRow[]; unmatched: TaxpayerRow[] }> = {};
    for (const code of COMBINED_CODES) {
      const hotel = combinedHotels.find(h => h.short_code === code);
      const slots = FTC_CODES.includes(code) ? [code, ftcSlot(code)] : [code];
      for (const slot of slots) {
        const parsed = (combinedUploadRows[slot]?.parsed_data as ParsedPayroll | undefined) ?? null;
        const res = matchTaxpayers(parsed, combinedEmployeesByHotel[code] ?? [], () => hotel);
        if (slot !== code) res.matched.forEach(r => { r.ftc = true; });
        result[slot] = res;
      }
    }
    return result;
  }, [combinedUploadRows, combinedEmployeesByHotel, combinedHotels]);

  const combinedTaxpayersByHotel = useMemo(() => {
    const result: Record<string, { matched: TaxpayerRow[]; unmatched: TaxpayerRow[] }> = {};
    for (const code of COMBINED_CODES) {
      const main = combinedTaxpayersBySlot[code] ?? { matched: [], unmatched: [] };
      const ftc = combinedTaxpayersBySlot[ftcSlot(code)] ?? { matched: [], unmatched: [] };
      result[code] = { matched: [...main.matched, ...ftc.matched], unmatched: [...main.unmatched, ...ftc.unmatched] };
    }
    return result;
  }, [combinedTaxpayersBySlot]);

  // Taxpayer lines with no employee at all yet (e.g. Pom Pom, which starts
  // with zero employees) — offered as a one-click bulk-create so this month's
  // taxpayers can actually be matched, without needing the Import HR List
  // page (which deliberately hides BURS-only hotels like Pom Pom from its own
  // picker). Keyed by upload slot, like combinedTaxpayersBySlot.
  const combinedMissingBySlot = useMemo(() => {
    const result: Record<string, PayrollLine[]> = {};
    for (const code of COMBINED_CODES) {
      const slots = FTC_CODES.includes(code) ? [code, ftcSlot(code)] : [code];
      for (const slot of slots) {
        const parsed = (combinedUploadRows[slot]?.parsed_data as ParsedPayroll | undefined) ?? null;
        result[slot] = findMissingLines(parsed, combinedEmployeesByHotel[code] ?? []);
      }
    }
    return result;
  }, [combinedUploadRows, combinedEmployeesByHotel]);

  const [creatingEmployees, setCreatingEmployees] = useState<Record<string, boolean>>({});

  async function createMissingEmployees(hotelCode: string, slot = hotelCode) {
    const hotel = combinedHotels.find(h => h.short_code === hotelCode);
    const missing = combinedMissingBySlot[slot] ?? [];
    if (!hotel || missing.length === 0) return;
    setCreatingEmployees(prev => ({ ...prev, [slot]: true }));
    setUploadError(null);
    try {
      const rows = missing.map(line => {
        // FTC lines carry nameKey(name) in empCode, not a real code.
        const ftc = slot !== hotelCode || isFtcLine(line);
        let firstName = line.firstName;
        let surname = line.surname;
        if (firstName === undefined && surname === undefined) {
          // No separately-tracked name columns in the source — best-effort
          // split. FTC sheets write "First [Middle/Initial] Surname", so the
          // last token is the surname; other sources: first token = first name.
          const tokens = line.name.trim().split(/\s+/);
          if (ftc && tokens.length > 1) {
            surname = tokens[tokens.length - 1];
            firstName = tokens.slice(0, -1).join(' ');
          } else {
            firstName = tokens[0] ?? '';
            surname = tokens.slice(1).join(' ') || tokens[0] || '';
          }
        }
        return {
          hotel_id: hotel.id,
          employee_code: ftc ? (line.fileCode || null) : line.empCode || null,
          surname: surname || line.name || '(unknown)',
          first_name: firstName || '',
          id_number: line.idNumber || null,
          status: 'active' as const,
          ...(slot !== hotelCode ? { grade_label: 'Fixed Term' } : {}),
        };
      });
      const { error } = await sb.from('employees').insert(rows);
      if (error) throw new Error(error.message);

      const hotelIds = hotels.map(h => h.id);
      const { data: e } = hotelIds.length
        ? await sb.from('employees').select('*').in('hotel_id', hotelIds)
        : { data: [] };
      setEmployees((e ?? []) as Employee[]);
    } catch (err) {
      setUploadError(`Creating employees for ${hotelCode} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreatingEmployees(prev => ({ ...prev, [slot]: false }));
    }
  }

  const combinedMatched = useMemo(
    () => COMBINED_CODES.flatMap(code => combinedTaxpayersByHotel[code]?.matched ?? []),
    [combinedTaxpayersByHotel],
  );
  const combinedUnmatched = useMemo(
    () => COMBINED_CODES.flatMap(code => combinedTaxpayersByHotel[code]?.unmatched ?? []),
    [combinedTaxpayersByHotel],
  );

  // ILG and Combined are shown on separate tabs, not one merged list — a
  // concluded ILG submission was visually mixing in with in-progress
  // Combined-group work in the same table, which was confusing since the two
  // groups export separately anyway.
  const [taxpayerTab, setTaxpayerTab] = useState<'ilg' | 'combined'>('ilg');

  const rowSurname = (r: TaxpayerRow) => r.employee?.surname ?? r.line.name;

  const ilgTaxpayerRows = useMemo(
    () => [...ilgTaxpayers.matched].sort((a, b) => rowSurname(a).localeCompare(rowSurname(b))),
    [ilgTaxpayers],
  );
  const combinedTaxpayerRows = useMemo(
    () => [...combinedMatched].sort((a, b) => {
      const hc = (a.hotel?.short_code ?? '').localeCompare(b.hotel?.short_code ?? '');
      return hc !== 0 ? hc : rowSurname(a).localeCompare(rowSurname(b));
    }),
    [combinedMatched],
  );
  const activeTaxpayerRows = taxpayerTab === 'ilg' ? ilgTaxpayerRows : combinedTaxpayerRows;
  const activeUnmatched = taxpayerTab === 'ilg' ? ilgTaxpayers.unmatched : combinedUnmatched;

  // Per-entity subtotals (one per hotel on the Combined tab) plus a grand
  // total, using the same figures as the rows and the ITW8 export.
  const taxpayerTotals = useMemo(() => {
    const sum = (rows: TaxpayerRow[]) => rows.reduce(
      (acc, { line }) => {
        const d = itw8DerivedFields(line, month);
        acc.basic += line.basic;
        acc.pension += line.pensionEe;
        acc.commission += d.bonusCommission;
        acc.housing += line.housingBenefit ?? 0;
        acc.severance += d.severancePayGratuity + (line.retrenchmentPackage ?? 0);
        acc.other += d.otherPayments;
        acc.paye += line.paye;
        return acc;
      },
      { count: rows.length, basic: 0, pension: 0, commission: 0, housing: 0, severance: 0, other: 0, paye: 0 },
    );
    const groups = taxpayerTab === 'combined'
      ? COMBINED_CODES
          .map(code => ({ label: code, rows: activeTaxpayerRows.filter(r => r.hotel?.short_code === code) }))
          .filter(g => g.rows.length > 0)
          .map(g => ({ label: g.label, ...sum(g.rows) }))
      : [];
    return { groups, grand: sum(activeTaxpayerRows) };
  }, [activeTaxpayerRows, taxpayerTab, month]);

  const missingOmangAmongTaxpayers = activeTaxpayerRows.filter(r => !(r.employee?.id_number || r.line.idNumber || '').trim());

  function updateEmployerInfo(group: 'ilg' | 'combined', field: 'tin' | 'name', value: string) {
    setEmployerInfo(prev => ({ ...prev, [group]: { ...prev[group], [field]: value } }));
  }

  function handleExport(group: 'ilg' | 'combined') {
    const rows = group === 'ilg' ? ilgTaxpayers.matched : combinedMatched;
    const info = employerInfo[group];
    const csv = buildItw8Csv(rows, year, month, info.tin, info.name);
    const label = group === 'ilg' ? 'ILG' : 'Combined';
    downloadCsv(csv, `ITW8_PAYE_${label}_${MONTH_NAMES[month - 1]}_${year}.csv`);
  }

  if (loading) {
    return <div className="p-8 text-sm text-muted-foreground">Loading…</div>;
  }

  return (
    <div className="p-8">
      <div className="mb-6">
        <div className="flex items-center gap-3 mb-2">
          <Receipt className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-2xl font-bold text-foreground">BURS — Botswana PAYE Submission</h1>
        </div>
        <p className="text-muted-foreground text-sm mt-1">
          Monthly ITW8 PAYE submission covering every taxed employee across Indaba Lodge Gaborone, Chobe Safari Lodge, Nata Lodge, CFE Management and Pom Pom.
        </p>
      </div>

      <div className="flex items-end gap-4 mb-6 flex-wrap">
        <div>
          <label className="text-xs font-medium text-muted-foreground block mb-1">Month</label>
          <select
            value={month}
            onChange={e => setMonth(parseInt(e.target.value))}
            className="rounded-md border border-input px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring bg-white"
          >
            {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
        </div>
        <div>
          <label className="text-xs font-medium text-muted-foreground block mb-1">Year</label>
          <select
            value={year}
            onChange={e => setYear(parseInt(e.target.value))}
            className="rounded-md border border-input px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring bg-white"
          >
            {[year, year - 1].map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
      </div>

      {uploadError && (
        <div className="mb-6 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {uploadError}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2 mb-8">
        {/* ILG group */}
        <div className="bg-white rounded-xl border p-5">
          <h2 className="text-sm font-semibold mb-1">ILG — Own Payroll Spreadsheet</h2>
          <p className="text-xs text-muted-foreground mb-4">
            Indaba Lodge Gaborone is submitted on its own payroll file, separate from the other four properties.
          </p>
          <input ref={ilgFileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) handleIlgUpload(f); e.target.value = ''; }} />
          <div className="flex gap-2">
            <button
              onClick={() => ilgFileRef.current?.click()}
              disabled={uploadingIlg}
              className="flex-1 flex items-center justify-center gap-2 rounded-md border border-dashed px-4 py-3 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50 transition-colors"
            >
              <Upload className="h-3.5 w-3.5" />
              {uploadingIlg ? 'Uploading…' : ilgUploadRow ? `Replace (${ilgUploadRow.file_name})` : 'Upload ILG Payroll Spreadsheet'}
            </button>
            {ilgUploadRow && (
              <button
                onClick={handleRemoveIlgUpload}
                title="Remove this upload"
                className="shrink-0 flex items-center justify-center rounded-md border border-dashed px-3 text-red-600 hover:bg-red-50 transition-colors"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          {ilgUploadRow && (
            <p className="text-xs text-muted-foreground mt-2">
              {ilgTaxpayers.matched.length} taxpayer{ilgTaxpayers.matched.length === 1 ? '' : 's'} found
              {ilgTaxpayers.unmatched.length > 0 && `, ${ilgTaxpayers.unmatched.length} unmatched`}
            </p>
          )}
          <div className="grid grid-cols-2 gap-2 mt-4">
            <input
              type="text" placeholder="EmployerTin"
              value={employerInfo.ilg.tin}
              onChange={e => updateEmployerInfo('ilg', 'tin', e.target.value)}
              className="rounded-md border border-input px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring"
            />
            <input
              type="text" placeholder="EmployerName"
              value={employerInfo.ilg.name}
              onChange={e => updateEmployerInfo('ilg', 'name', e.target.value)}
              className="rounded-md border border-input px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
          <button
            onClick={() => handleExport('ilg')}
            disabled={ilgTaxpayers.matched.length === 0}
            className="w-full flex items-center justify-center gap-2 mt-3 rounded-md bg-primary text-primary-foreground px-4 py-2 text-xs font-medium hover:bg-primary/90 disabled:opacity-50 transition-colors"
          >
            <Download className="h-3.5 w-3.5" />
            Export ITW8 CSV
          </button>
        </div>

        {/* Combined group — one export, but a separate upload per hotel */}
        <div className="bg-white rounded-xl border p-5">
          <h2 className="text-sm font-semibold mb-1">Combined — {COMBINED_CODES.join(' / ')}</h2>
          <p className="text-xs text-muted-foreground mb-4">
            These four properties are submitted together as one ITW8 export, but each has its own payroll upload —
            matched against its own roster. Rows are combined into the export in this order: {COMBINED_CODES.join(', ')}.
          </p>
          <div className="space-y-2.5">
            {COMBINED_CODES.flatMap(code => FTC_CODES.includes(code) ? [code, ftcSlot(code)] : [code]).map(slot => {
              const isFtcSlot = slot.endsWith('_FTC');
              const code = isFtcSlot ? slot.replace('_FTC', '') : slot;
              const label = isFtcSlot ? `${code} FTC` : code;
              const uploadRow = combinedUploadRows[slot];
              const taxpayers = combinedTaxpayersBySlot[slot];
              const isUploading = !!uploadingCombined[slot];
              const missing = combinedMissingBySlot[slot] ?? [];
              const isCreating = !!creatingEmployees[slot];
              return (
                <div key={slot} className={isFtcSlot ? 'pl-4' : undefined}>
                  <input
                    ref={el => { combinedFileRefs.current[slot] = el; }}
                    type="file" accept={isFtcSlot ? '.xlsx,.xls' : '.xlsx,.xls,.csv'} className="hidden"
                    onChange={e => { const f = e.target.files?.[0]; if (f) handleCombinedUpload(code, f, slot); e.target.value = ''; }}
                  />
                  <div className="flex gap-2">
                    <button
                      onClick={() => combinedFileRefs.current[slot]?.click()}
                      disabled={isUploading}
                      className="flex-1 flex items-center justify-center gap-2 rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50 transition-colors"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      {isUploading
                        ? `Uploading ${label}…`
                        : uploadRow
                        ? `${label}: Replace (${uploadRow.file_name})`
                        : isFtcSlot ? `Upload ${code} FTC Payroll (PAYE only)` : `Upload ${code} Payroll Spreadsheet`}
                    </button>
                    {uploadRow && (
                      <button
                        onClick={() => handleRemoveCombinedUpload(slot)}
                        title={`Remove ${label}'s upload`}
                        className="shrink-0 flex items-center justify-center rounded-md border border-dashed px-3 text-red-600 hover:bg-red-50 transition-colors"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  {uploadRow && taxpayers && (
                    <p className="text-xs text-muted-foreground mt-1 pl-1">
                      {taxpayers.matched.length} taxpayer{taxpayers.matched.length === 1 ? '' : 's'} found
                      {taxpayers.unmatched.length > 0 && `, ${taxpayers.unmatched.length} unmatched`}
                      {isFtcSlot && ` — ${(uploadRow.parsed_data as ParsedPayroll | undefined)?.lines.length ?? 0} on the sheet, only those with PAYE are used`}
                    </p>
                  )}
                  {missing.length > 0 && (
                    <button
                      onClick={() => createMissingEmployees(code, slot)}
                      disabled={isCreating}
                      className="mt-1 w-full text-left pl-1 text-xs text-amber-700 hover:text-amber-900 underline disabled:opacity-50 transition-colors"
                    >
                      {isCreating ? `Creating…` : `${missing.length} taxpayer${missing.length === 1 ? '' : 's'} not on file for ${label} — already included in the export; create from this upload to add Omang and speed up next month's matching`}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <div className="grid grid-cols-2 gap-2 mt-4">
            <input
              type="text" placeholder="EmployerTin"
              value={employerInfo.combined.tin}
              onChange={e => updateEmployerInfo('combined', 'tin', e.target.value)}
              className="rounded-md border border-input px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring"
            />
            <input
              type="text" placeholder="EmployerName"
              value={employerInfo.combined.name}
              onChange={e => updateEmployerInfo('combined', 'name', e.target.value)}
              className="rounded-md border border-input px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
          <button
            onClick={() => handleExport('combined')}
            disabled={combinedMatched.length === 0}
            className="w-full flex items-center justify-center gap-2 mt-3 rounded-md bg-primary text-primary-foreground px-4 py-2 text-xs font-medium hover:bg-primary/90 disabled:opacity-50 transition-colors"
          >
            <Download className="h-3.5 w-3.5" />
            Export ITW8 CSV
          </button>
          <p className="text-[11px] text-muted-foreground mt-2">
            One EmployerTin/EmployerName is shared across all four hotels for now — the export isn't split into
            separate per-hotel submissions yet.
          </p>
        </div>
      </div>

      {activeUnmatched.length > 0 && (
        <div className="mb-8 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <div className="flex items-center gap-2 font-medium mb-1">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            {activeUnmatched.length} payroll line(s) with tax deducted have no matching employee record
          </div>
          <p className="text-xs mb-2">
            Still included in the export below (using the payroll file's own name/ID) — a PAYE deduction is owed to
            BURS regardless of our own roster. Worth a manual check for a spelling mismatch or a genuinely new hire.
          </p>
          <ul className="text-xs space-y-0.5 mt-2">
            {activeUnmatched.map(({ line }, i) => (
              <li key={i}>{line.name || line.empCode || '(unnamed)'} — tax {line.paye}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="bg-white rounded-xl border overflow-hidden mb-8">
        <div className="px-5 border-b bg-muted/30 flex items-center justify-between">
          <div className="flex items-center gap-1">
            <button
              onClick={() => setTaxpayerTab('ilg')}
              className={`px-3 py-3 text-sm font-medium border-b-2 -mb-px transition-colors ${
                taxpayerTab === 'ilg' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              ILG ({ilgTaxpayerRows.length})
            </button>
            <button
              onClick={() => setTaxpayerTab('combined')}
              className={`px-3 py-3 text-sm font-medium border-b-2 -mb-px transition-colors ${
                taxpayerTab === 'combined' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              Combined ({combinedTaxpayerRows.length})
            </button>
          </div>
          <span className="text-xs text-muted-foreground">{MONTH_NAMES[month - 1]} {year}</span>
        </div>
        {activeTaxpayerRows.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {taxpayerTab === 'ilg'
              ? `No ILG taxpayers yet — upload ILG's payroll spreadsheet for ${MONTH_NAMES[month - 1]} ${year} above.`
              : `No combined-group taxpayers yet — upload CFEM/CSL/NL/PomPom's payroll spreadsheets for ${MONTH_NAMES[month - 1]} ${year} above.`}
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/10">
                <th className="text-left px-5 py-2.5 font-medium text-muted-foreground">Hotel</th>
                <th className="text-left px-5 py-2.5 font-medium text-muted-foreground">Surname</th>
                <th className="text-left px-5 py-2.5 font-medium text-muted-foreground">First Name</th>
                <th className="text-left px-5 py-2.5 font-medium text-muted-foreground">Omang</th>
                <th className="text-right px-5 py-2.5 font-medium text-muted-foreground">Salary/Wages</th>
                <th className="text-right px-5 py-2.5 font-medium text-muted-foreground">Pension Contrib</th>
                <th className="text-right px-5 py-2.5 font-medium text-muted-foreground">Commission</th>
                {taxpayerTab === 'combined' && (
                  <th className="text-right px-5 py-2.5 font-medium text-muted-foreground">Housing Benefit</th>
                )}
                <th className="text-right px-5 py-2.5 font-medium text-muted-foreground" title="ITW8 SeverancePayGratuity + RetrenchmentPackage">Severance/Gratuity/Retrenchment</th>
                <th className="text-right px-5 py-2.5 font-medium text-muted-foreground">Other Income</th>
                <th className="text-right px-5 py-2.5 font-medium text-muted-foreground">Tax Deducted</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {activeTaxpayerRows.map(({ line, employee, hotel, ftc }, i) => {
                const idNumber = employee?.id_number || line.idNumber || '';
                const { bonusCommission, otherPayments, severancePayGratuity } = itw8DerivedFields(line, month);
                return (
                  <tr key={`${employee?.id ?? line.empCode}-${i}`} className={!employee ? 'bg-amber-50/50' : undefined}>
                    <td className="px-5 py-2.5 text-muted-foreground">
                      {hotel?.short_code ?? '—'}
                      {ftc && <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium">FTC</span>}
                    </td>
                    <td className="px-5 py-2.5 font-medium">
                      {/* Unmatched rows: use the payroll file's own split name when the
                          parser captured one (Pom Pom's Last Name/First Name columns);
                          only sources with a single combined name fall back to it here. */}
                      {employee?.surname ?? <span title="No matching employee record">{line.surname || line.name || '—'}</span>}
                    </td>
                    <td className="px-5 py-2.5">{employee?.first_name ?? (line.surname ? line.firstName ?? '' : '')}</td>
                    <td className={`px-5 py-2.5 font-mono text-xs ${idNumber ? 'text-muted-foreground' : 'text-red-600 font-medium'}`}>
                      {idNumber || 'missing'}
                    </td>
                    <td className="px-5 py-2.5 text-right font-mono text-muted-foreground">{line.basic.toLocaleString('en-ZA')}</td>
                    <td className="px-5 py-2.5 text-right font-mono text-muted-foreground">{line.pensionEe.toLocaleString('en-ZA')}</td>
                    <td className="px-5 py-2.5 text-right font-mono text-muted-foreground">{bonusCommission ? bonusCommission.toLocaleString('en-ZA') : '—'}</td>
                    {taxpayerTab === 'combined' && (
                      <td className="px-5 py-2.5 text-right font-mono text-muted-foreground">{line.housingBenefit ? line.housingBenefit.toLocaleString('en-ZA') : '—'}</td>
                    )}
                    <td className="px-5 py-2.5 text-right font-mono text-muted-foreground">{severancePayGratuity + (line.retrenchmentPackage ?? 0) ? (severancePayGratuity + (line.retrenchmentPackage ?? 0)).toLocaleString('en-ZA') : '—'}</td>
                    <td className="px-5 py-2.5 text-right font-mono text-muted-foreground">{otherPayments ? otherPayments.toLocaleString('en-ZA') : '—'}</td>
                    <td className="px-5 py-2.5 text-right font-mono">{line.paye.toLocaleString('en-ZA')}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              {[
                ...taxpayerTotals.groups.map(g => ({ ...g, label: `${g.label} total (${g.count})`, grand: false })),
                { ...taxpayerTotals.grand, label: `${taxpayerTab === 'ilg' ? 'ILG' : 'Grand'} total (${taxpayerTotals.grand.count})`, grand: true },
              ].map(t => {
                const money = (n: number) => n.toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                return (
                  <tr key={t.label} className={t.grand ? 'border-t-2 bg-muted/40 font-semibold' : 'border-t bg-muted/20 font-medium'}>
                    <td colSpan={4} className="px-5 py-2.5">{t.label}</td>
                    <td className="px-5 py-2.5 text-right font-mono">{money(t.basic)}</td>
                    <td className="px-5 py-2.5 text-right font-mono">{money(t.pension)}</td>
                    <td className="px-5 py-2.5 text-right font-mono">{money(t.commission)}</td>
                    {taxpayerTab === 'combined' && (
                      <td className="px-5 py-2.5 text-right font-mono">{money(t.housing)}</td>
                    )}
                    <td className="px-5 py-2.5 text-right font-mono">{money(t.severance)}</td>
                    <td className="px-5 py-2.5 text-right font-mono">{money(t.other)}</td>
                    <td className="px-5 py-2.5 text-right font-mono">{money(t.paye)}</td>
                  </tr>
                );
              })}
            </tfoot>
          </table>
        )}
        {missingOmangAmongTaxpayers.length > 0 && (
          <div className="px-5 py-3 border-t bg-red-50 text-xs text-red-700">
            {missingOmangAmongTaxpayers.length} of this month's taxpayers are missing an Omang — still included in the
            export below with a blank ID field; fill it in via Import HR List or the Employees page if BURS requires it.
          </div>
        )}
      </div>
    </div>
  );
}
