'use client';

import { useEffect, useRef, useState, Fragment } from 'react';
import { createClient, fetchAllRows } from '@/lib/supabase/client';
import { MONTH_NAMES, sortHotels, fmtCurrency } from '@/lib/utils';
import type { Hotel, Employee } from '@/types/database';
import type {
  ReconciliationPeriod,
  ReconUpload,
  ReconUploadType,
  ReconConsolidationEntry,
  ReconEmployeeApproval,
  ReconApprovalCategory,
} from '@/types/database';
import {
  parseAfritecXls,
  parseFurnmart,
  parseBodulo,
  parsePayrollXlsx,
  parseFtcPayrollXls,
  parseCfemDeductions,
  parseCfemPensionCsv,
  parsePensionSchedule,
  parseIncreaseList,
  nameKey,
  nameTokens,
  type PayrollLine,
  type IncreaseRow,
} from '@/lib/recon-parsers';
import type { ParsedStatement, ParsedPayroll, ReconLine, ParsedCfemDeductions } from '@/lib/recon-parsers';
import { exportReport, type ReportSheet } from '@/lib/reports-export';

// ── Config ────────────────────────────────────────────────────────────────────

interface UploadConfig {
  type: ReconUploadType;
  label: string;
  desc: string;
  accept: string;
  required: boolean;
  // which payroll column to cross-check against
  payrollKey: keyof import('@/lib/recon-parsers').PayrollLine | null;
}

const UPLOAD_CONFIGS: UploadConfig[] = [
  {
    type: 'payroll', label: 'Payroll Spreadsheet', required: true,
    accept: '.xlsx', desc: 'Monthly payroll export from VIP/HR system',
    payrollKey: null,
  },
  {
    type: 'ftc_payroll', label: 'Fixed Term Contract Payroll', required: false,
    accept: '.xls,.xlsx', desc: 'FTC / casual pay register (.xls or .xlsx)',
    payrollKey: null,
  },
  {
    type: 'afritec', label: 'Afritec Loan Statement', required: false,
    accept: '.xls,.xlsx', desc: 'Monthly loan instalment schedule (.xls)',
    payrollKey: 'staffLoans',
  },
  {
    type: 'topline', label: 'Topline Deductions', required: false,
    accept: '.xls,.xlsx', desc: 'Monthly Topline deduction statement (.xls)',
    payrollKey: 'staffLoans',
  },
  {
    type: 'furnmart', label: 'Furnmart Deductions', required: false,
    accept: '.xlsx', desc: 'Staff purchase deduction statement (.xlsx)',
    payrollKey: 'furnmart',
  },
  {
    type: 'cbstores', label: 'CB Stores Deductions', required: false,
    accept: '.xls,.xlsx', desc: 'CB Stores monthly deductions (omit if none)',
    payrollKey: 'cbStores',
  },
  {
    type: 'bodulo', label: 'Bodulo Funeral Scheme', required: false,
    accept: '.xlsx', desc: 'Employee funeral scheme premium list (.xlsx)',
    payrollKey: 'bodulo',
  },
  {
    type: 'pension', label: 'Pension Schedule', required: false,
    accept: '.xls,.xlsx', desc: 'Monthly pension/provident fund contribution schedule from the fund administrator — uploaded per hotel, including CFEM',
    payrollKey: 'pensionEe',
  },
  {
    type: 'pension_deductions', label: 'Pension Deductions (Payroll)', required: false,
    accept: '.csv,.txt', desc: 'CFEM only — CFEM\'s own payroll system\'s pension deductions report ("LIST OF: Pension Fund"), checked against the Pension Schedule above',
    payrollKey: null,
  },
  {
    type: 'cfem_deductions', label: 'CFEM Deductions Summary', required: true,
    accept: '.csv,.txt', desc: 'Combined per-vendor deductions report exported from the CFEM payroll system',
    payrollKey: null,
  },
];

// CFEM has its own confidential payroll and never uploads any salary data here —
// its combined deductions report and the two pension documents below are the only
// upload slots shown ("12 Months Payroll Report" is also a salary document, so it's
// excluded too, not just Payroll Spreadsheet). Pension is the one line item CFEM gets
// TWO slots for: unlike the other 5 vendors (which arrive mixed into CSL's/NL's shared
// statements for CFE), pension is administered directly per hotel, so there's no
// CSL/NL side to check it against — instead, CFEM's own Pension Schedule (from the
// fund administrator) is checked against CFEM's own payroll pension deductions report,
// two genuinely separate documents that used to share one upload slot and clobber
// each other.
const CFEM_UPLOAD_TYPES: ReconUploadType[] = ['cfem_deductions', 'pension', 'pension_deductions'];
const NON_CFEM_UPLOAD_TYPES: ReconUploadType[] = UPLOAD_CONFIGS
  .map(c => c.type)
  .filter(t => t !== 'cfem_deductions' && t !== 'pension_deductions');

// Maps a CFEM Deductions Summary section's vendor label to the existing vendor upload_type
// keys the Deductions Check tab already knows how to render — "Afri Insurance" is CFEM's
// name for the same kind of deduction CSL/NL call "Bodulo Funeral Scheme"; "Taku" has no
// current equivalent (zero entries so far) and is intentionally left unmapped/unused.
const CFEM_VENDOR_TO_TYPE: Record<string, 'furnmart' | 'afritec' | 'topline' | 'cbstores' | 'bodulo'> = {
  'Furnmart': 'furnmart',
  'Afritec': 'afritec',
  'Topline': 'topline',
  'CB Stores': 'cbstores',
  'Afri Insurance': 'bodulo',
};
// Case-insensitive index of the map above — CFEM's export casing for a "LIST OF: <Vendor>"
// label isn't guaranteed to match these labels exactly (e.g. "FURNMART" vs "Furnmart"), and
// an exact-key miss here silently drops that vendor's section rather than erroring.
const CFEM_VENDOR_TO_TYPE_UPPER: Record<string, 'furnmart' | 'afritec' | 'topline' | 'cbstores' | 'bodulo'> =
  Object.fromEntries(Object.entries(CFEM_VENDOR_TO_TYPE).map(([k, v]) => [k.toUpperCase(), v]));
function lookupCfemVendorType(vendor: string) {
  return CFEM_VENDOR_TO_TYPE_UPPER[vendor.trim().toUpperCase()];
}


// ── Helpers ───────────────────────────────────────────────────────────────────

const STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  submitted: 'Submitted',
  approved: 'Approved',
};

const STATUS_COLORS: Record<string, string> = {
  open: 'bg-yellow-100 text-yellow-800',
  submitted: 'bg-blue-100 text-blue-800',
  approved: 'bg-green-100 text-green-800',
};

function fmt(n: number | null | undefined, country: string) {
  if (n == null || n === 0) return '—';
  return fmtCurrency(n, country);
}

function diffClass(diff: number) {
  if (Math.abs(diff) < 0.01) return 'text-green-700';
  return diff > 0 ? 'text-red-600 font-semibold' : 'text-orange-600 font-semibold';
}

function fmtDiff(diff: number, country: string) {
  if (Math.abs(diff) < 0.01) return '✓';
  const sign = diff > 0 ? '+' : '';
  return sign + fmtCurrency(diff, country);
}

// Cents-aware variants of fmt()/fmtDiff() — Consolidation only. fmtCurrency() rounds
// to whole units everywhere else in the app by design, but Consolidation is a bank
// reconciliation where a genuine few-cent gap is exactly what it needs to surface, not
// round away.
const _zarCentsFmt = new Intl.NumberFormat('en-ZA', { style: 'currency', currency: 'ZAR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const _numCentsFmt = new Intl.NumberFormat('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function fmtCents(n: number | null | undefined, country: string) {
  if (n == null || n === 0) return '—';
  const bw = country.toLowerCase().includes('botswana');
  return bw ? `P ${_numCentsFmt.format(n)}` : _zarCentsFmt.format(n);
}

function fmtDiffCents(diff: number, country: string) {
  if (Math.abs(diff) < 0.005) return '✓';
  const sign = diff > 0 ? '+' : '';
  return sign + fmtCents(diff, country);
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function ReconciliationPage() {
  const supabase = createClient();

  const [hotels, setHotels] = useState<Hotel[]>([]);
  const [hotelId, setHotelId] = useState('');
  const [year, setYear] = useState(new Date().getFullYear());
  const [month, setMonth] = useState(new Date().getMonth() + 1);
  const [period, setPeriod] = useState<ReconciliationPeriod | null>(null);
  const [uploads, setUploads] = useState<ReconUpload[]>([]);
  const [tab, setTab] = useState<'upload' | 'deductions' | 'crossref' | 'consolidation'>('upload');
  const [dedFilter, setDedFilter] = useState<'all' | 'furnmart' | 'afritec' | 'topline' | 'cbstores' | 'bodulo' | 'pension'>('all');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [username, setUsername] = useState('admin');
  const [userRole, setUserRole] = useState<'admin' | 'sub' | null>(null);
  const [cfeEmployees, setCfeEmployees] = useState<Employee[]>([]);

  // The Employees tab now does month-to-month payroll comparison (Basic Salary Mismatch /
  // New Appointments / Terminations) for CSL and NL only — CFE has no payroll uploaded here
  // at all (by design), so it isn't part of this comparison; it keeps its own separate
  // Deductions Check cross-reference below.
  type PayrollReconHotel = 'CSL' | 'NL';
  const PAYROLL_RECON_HOTELS: PayrollReconHotel[] = ['CSL', 'NL'];
  // NL's Increase List reconciliation was completed in August 2026 — the increase is
  // already keyed into payroll, so NL no longer needs the Increase List upload/table at
  // all (re-confirmed 2026-09-22, after briefly narrowing the whole Employees tab to
  // CSL-only and reverting that). Only CSL still uses the Increase List cross-reference;
  // NL's Employees tab instead shows the older month-to-month payroll comparison (Basic
  // Salary Mismatch / New Appointments / Terminations, current period's payroll upload
  // vs the previous period's — see buildEmployeesComparison below). NL keeps its own
  // increase_list recon_uploads history untouched (nothing deleted), it's simply no
  // longer loaded/rebuilt/shown.
  // Superseded 2026-10-21: both CSL and NL use the Increase List, but only for the
  // August 2026 period. Every other period uses the default month-to-month payroll
  // comparison for both hotels.
  const INCREASE_LIST_HOTELS: PayrollReconHotel[] = ['CSL', 'NL'];
  const INCREASE_LIST_PERIOD = { year: 2026, month: 8 };

  // Current + previous period's payroll lines per hotel — the sole basis for the
  // Employees tab's three sections. Never compared against the DB employee list.
  // employeesOnRecord: the hotel's CURRENT employee list (active, excluding ANO vacancies)
  // with each person's latest basic salary on record as at the viewed period. The
  // Employees tab cross-checks this period's payroll against this list — never against
  // last month's payroll file.
  type EmployeeOnRecord = { emp: Employee; basic: number | null };
  type TermPayrollState = { current: PayrollLine[]; employeesOnRecord: EmployeeOnRecord[]; loaded: boolean };
  const emptyTermPayroll: TermPayrollState = { current: [], employeesOnRecord: [], loaded: false };
  const [termPayrollByHotel, setTermPayrollByHotel] = useState<Record<PayrollReconHotel, TermPayrollState>>({ CSL: emptyTermPayroll, NL: emptyTermPayroll });

  // Increase List cross-reference (Employees tab, CSL/NL only) — a salary-review workbook
  // with one sheet per hotel (Surname/First Name/Current Gross/New Gross/remarks),
  // imported once and split into each hotel's own recon_uploads row (upload_type
  // 'increase_list'), then diffed against that hotel's CURRENT period payroll upload
  // (not the prior period — the increase list is scoped to the period it takes effect in).
  const [increaseListByHotel, setIncreaseListByHotel] = useState<Record<PayrollReconHotel, IncreaseRow[]>>({ CSL: [], NL: [] });
  const [increaseListUploading, setIncreaseListUploading] = useState(false);
  const increaseListFileRef = useRef<HTMLInputElement | null>(null);

  // Employees tab approvals — per-record tickbox state, persisted so it survives navigation.
  // Loaded from DB on tab open; ticking a checkbox only updates local state (approvalTicks);
  // clicking Submit is what writes the current tick state to recon_employee_approvals.
  // Purely a staging record for now — nothing here writes to the employees table yet.
  const [employeeApprovals, setEmployeeApprovals] = useState<ReconEmployeeApproval[]>([]);
  const [approvalTicks, setApprovalTicks] = useState<Record<string, boolean>>({});
  const [submittingApprovals, setSubmittingApprovals] = useState(false);
  function approvalKey(category: ReconApprovalCategory, name: string) {
    return `${category}|${name}`;
  }

  // Commit — admin-only, writes approved (submitted + ticked) rows into employees/
  // salary_records for CSL/NL. Gated behind a confirm popup showing exactly what will be
  // written (including how each new-appointment name gets split into surname/first name,
  // since that's inherently ambiguous from a payroll file's single name column).
  const [showCommitConfirm, setShowCommitConfirm] = useState(false);
  const [committingApprovals, setCommittingApprovals] = useState(false);

  // CFE cross-reference (Deductions Check, CFEM only): CSL's and NL's own vendor
  // statement uploads for the same period, so CFEM's report can be diffed against
  // whatever CFE-employee lines are mixed into the shared third-party statements.
  // 'pension' is included here too — unlike the other 5 vendors, pension is normally
  // administered directly per hotel, but some CFE Management employees (confirmed:
  // MOJ001/PHO001/TSH001/TSH002) are actually on NL's OWN pension schedule instead of
  // CFEM's, so the same embedded-in-a-shared-file pattern applies to a subset of pension
  // lines too — see pensionCrossCheck below, which merges these in.
  type CfeVendorType = 'furnmart' | 'afritec' | 'topline' | 'cbstores' | 'bodulo';
  type OtherHotelStmts = Partial<Record<CfeVendorType | 'pension', ParsedStatement>>;
  const emptyOtherHotelStmts: { CSL: OtherHotelStmts; NL: OtherHotelStmts; loaded: boolean } = { CSL: {}, NL: {}, loaded: false };
  const [csnStmtsForCfe, setCsnStmtsForCfe] = useState(emptyOtherHotelStmts);

  // Reverse direction of the above: when viewing CSL's or NL's own Deductions Check tab,
  // load CFEM's own report (cfem_deductions + its separate pension upload) for the SAME
  // period, so the Management (CFE) section below can show a live CFEM Report figure and
  // discrepancy next to each extracted statement line, instead of the previous permanent
  // "—" Payroll placeholder (CFEM payroll is never uploaded here, so there was never
  // anything to reconcile against until this).
  type MgtCfeVendorType = CfeVendorType | 'pension';
  const emptyCfemForMgt: { statements: Partial<Record<MgtCfeVendorType, ParsedStatement>>; loaded: boolean } = { statements: {}, loaded: false };
  const [cfemForMgt, setCfemForMgt] = useState(emptyCfemForMgt);

  // Consolidation tab: director-facing monthly bank release sign-off, spanning all
  // three hotels for the selected month regardless of the main hotel selector.
  type ConsolidationHotel = 'CSL' | 'NL' | 'CFEM';
  // CFEM's deductions (pension included) are already inside CSL's/NL's shared vendor
  // statements, and CSL's figures are the one bank upload carrying CFEM's. So CFEM's row
  // is shown for reference only — System totals, no Bank Upload / Balance Differential —
  // and only CONSOLIDATION_BANK_HOTELS are summed into the Total (summing CFEM as well
  // double-counted it against the bank).
  const CONSOLIDATION_HOTELS: ConsolidationHotel[] = ['CSL', 'CFEM', 'NL'];
  const CONSOLIDATION_BANK_HOTELS: ConsolidationHotel[] = ['CSL', 'NL'];
  type LineItem = 'basic_salary' | 'furnmart' | 'afritec' | 'topline' | 'cbstores' | 'bodulo' | 'pension';
  const LINE_ITEMS: LineItem[] = ['basic_salary', 'furnmart', 'afritec', 'topline', 'cbstores', 'bodulo', 'pension'];
  // Internal key stays "basic_salary" (matches the recon_consolidation DB rows already
  // saved under it — see migration 021) even though it now represents Net Salary; this is
  // a display/computation change only, not a data migration.
  const LINE_ITEM_LABELS: Record<LineItem, string> = {
    basic_salary: 'Net Salary', furnmart: 'Furnmart', afritec: 'Afritec',
    topline: 'Topline', cbstores: 'CB Stores', bodulo: 'Bodulo / Afri Insurance', pension: 'Pension',
  };
  // null = no automatic source in this app for that line item. CFEM's Net Salary is
  // deliberately netted out entirely rather than falling back to a manual entry like every
  // other "no source" cell does elsewhere — CFEM runs its own confidential payroll that must
  // never be visible in this shared CSL/NL/CFEM reconciliation view, so unlike Furnmart/
  // Afritec/etc (where CFEM's own deductions report supplies a real figure), there's no
  // CFEM salary figure that should ever appear here, manually entered or otherwise.
  type SystemTotals = Record<LineItem, number | null>;
  const emptySystemTotals: SystemTotals = { basic_salary: 0, furnmart: 0, afritec: 0, topline: 0, cbstores: 0, bodulo: 0, pension: 0 };
  const [consolidationSystem, setConsolidationSystem] = useState<Record<ConsolidationHotel, SystemTotals> & { loaded: boolean }>({
    CSL: emptySystemTotals, NL: emptySystemTotals, CFEM: emptySystemTotals, loaded: false,
  });
  // CFE Management pension lines added to CSL's/NL's System pension because they're
  // on CFEM's schedule but missing from that hotel's own (see the Consolidation loader).
  const [cfePensionTopUp, setCfePensionTopUp] = useState<Record<'CSL' | 'NL', { count: number; amount: number }>>({
    CSL: { count: 0, amount: 0 }, NL: { count: 0, amount: 0 },
  });
  const [consolidationEntries, setConsolidationEntries] = useState<ReconConsolidationEntry[]>([]);

  const fileRefs = useRef<Record<string, HTMLInputElement | null>>({});

  // ── Load ──────────────────────────────────────────────────────────────────

  useEffect(() => {
    fetch('/api/auth/me')
      .then(r => r.json())
      .then(d => {
        if (d?.username) setUsername(d.username);
        if (d?.role) setUserRole(d.role);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    Promise.all([
      supabase.from('hotels').select('*'),
      fetch('/api/auth/me').then(r => r.ok ? r.json() : null),
    ]).then(([{ data }, me]) => {
      if (data) {
        const RECON_CODES = ['CFEM', 'CSL', 'NL'];
        let filtered = sortHotels(data as Hotel[]).filter(h => RECON_CODES.includes(h.short_code));
        const meData = me as { role: string; hotelIds: string[] | null } | null;
        if (meData?.role === 'sub' && meData.hotelIds?.length) {
          filtered = filtered.filter(h => meData.hotelIds!.includes(h.id));
        }
        setHotels(filtered);
        const csl = filtered.find(h => h.short_code === 'CSL') || filtered[0];
        if (csl) setHotelId(csl.id);

        // Load CFE employees for management cross-reference (all users, unfiltered)
        const cfeHotel = (data as Hotel[]).find(h => h.short_code === 'CFEM');
        if (cfeHotel) {
          supabase.from('employees').select('*').eq('hotel_id', cfeHotel.id)
            .then(({ data: emps }) => setCfeEmployees((emps ?? []) as Employee[]));
        }
      }
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    if (!hotelId) return;
    loadPeriod();
  }, [hotelId, year, month]);

  // The Employees tab only applies to CSL/NL — if the hotel pill switches to CFEM
  // while it's open, drop back to Upload rather than showing a stale/mislabeled view.
  useEffect(() => {
    if (tab !== 'crossref') return;
    const code = hotels.find(h => h.id === hotelId)?.short_code;
    if (code !== 'CSL' && code !== 'NL') setTab('upload');
  }, [hotelId, hotels, tab]);

  // Load payroll lines uploaded for a given hotel/period's recon upload (payroll +
  // ftc_payroll merged, deduplicated by nameKey). Shared by the Employees tab (current
  // period AND previous period, compared against each other) and the CFE cross-reference.
  async function loadPeriodPayrollLines(hotelId: string, y: number, m: number): Promise<PayrollLine[]> {
    const { data: periodRow } = await supabase
      .from('reconciliation_periods')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('period_year', y)
      .eq('period_month', m)
      .maybeSingle();
    if (!periodRow) return [];

    const [{ data: payUp }, { data: ftcUp }] = await Promise.all([
      supabase.from('recon_uploads').select('parsed_data').eq('period_id', periodRow.id).eq('upload_type', 'payroll').maybeSingle(),
      supabase.from('recon_uploads').select('parsed_data').eq('period_id', periodRow.id).eq('upload_type', 'ftc_payroll').maybeSingle(),
    ]);
    const merged: PayrollLine[] = [
      ...((payUp?.parsed_data as any)?.lines ?? []),
      ...((ftcUp?.parsed_data as any)?.lines ?? []),
    ];
    // Deduplicate by nameKey — employee may appear in both permanent and FTC uploads
    const seen = new Set<string>();
    return merged.filter(l => {
      const k = nameKey(l.name);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  // Employees tab: cross-check the current period's payroll upload (permanent + FTC)
  // against the CURRENT employee list, for CSL and NL. Approved changes are committed
  // directly to the employee list, so it always stands in for "prior month".
  useEffect(() => {
    if (tab !== 'crossref' || !hotels.length) return;

    async function load(shortCode: PayrollReconHotel): Promise<TermPayrollState> {
      const hotel = hotels.find(h => h.short_code === shortCode);
      if (!hotel) return { ...emptyTermPayroll, loaded: true };
      const [current, employeesOnRecord] = await Promise.all([
        loadPeriodPayrollLines(hotel.id, year, month),
        loadEmployeesOnRecord(hotel.id),
      ]);
      return { current, employeesOnRecord, loaded: true };
    }

    // Active employees (ANO vacancies excluded) + the basic salary from each one's latest
    // salary record on or before the viewed period. Salary records are fetched in id
    // batches (URL length) and paged (PostgREST 1000-row cap).
    async function loadEmployeesOnRecord(hotelId: string): Promise<EmployeeOnRecord[]> {
      const emps = await fetchAllRows<Employee>(() => supabase.from('employees').select('*')
        .eq('hotel_id', hotelId).eq('status', 'active'));
      const list = emps.filter(e => e.grade_label !== 'ANO');
      if (list.length === 0) return [];
      type SalRow = { employee_id: string; period_year: number; period_month: number; basic_salary: number };
      const sals: SalRow[] = [];
      const ids = list.map(e => e.id);
      for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100);
        sals.push(...await fetchAllRows<SalRow>(() => supabase.from('salary_records')
          .select('employee_id, period_year, period_month, basic_salary')
          .in('employee_id', batch)));
      }
      const latest = new Map<string, SalRow>();
      for (const r of sals) {
        const k = r.period_year * 100 + r.period_month;
        if (k > year * 100 + month) continue;
        const cur = latest.get(r.employee_id);
        if (!cur || k > cur.period_year * 100 + cur.period_month) latest.set(r.employee_id, r);
      }
      return list.map(emp => {
        const r = latest.get(emp.id);
        return { emp, basic: r ? Number(r.basic_salary) || 0 : null };
      });
    }

    setTermPayrollByHotel(prev => Object.fromEntries(PAYROLL_RECON_HOTELS.map(h => [h, { ...prev[h], loaded: false }])) as Record<PayrollReconHotel, TermPayrollState>);
    Promise.all(PAYROLL_RECON_HOTELS.map(load)).then(results => {
      setTermPayrollByHotel(Object.fromEntries(PAYROLL_RECON_HOTELS.map((h, i) => [h, results[i]])) as Record<PayrollReconHotel, TermPayrollState>);
    });
  }, [tab, year, month, hotels]);

  // Increase List cross-reference — loaded for the CURRENT period (the period the
  // increase takes effect in), not the prior one. Also re-run after a fresh upload.
  async function loadIncreaseLists() {
    async function loadFor(shortCode: PayrollReconHotel): Promise<IncreaseRow[]> {
      const hotel = hotels.find(h => h.short_code === shortCode);
      if (!hotel) return [];
      const { data: periodRow } = await supabase
        .from('reconciliation_periods')
        .select('id')
        .eq('hotel_id', hotel.id)
        .eq('period_year', year)
        .eq('period_month', month)
        .maybeSingle();
      if (!periodRow) return [];
      const { data: up } = await supabase
        .from('recon_uploads')
        .select('parsed_data')
        .eq('period_id', periodRow.id)
        .eq('upload_type', 'increase_list')
        .maybeSingle();
      return ((up?.parsed_data as any)?.rows ?? []) as IncreaseRow[];
    }
    const results = await Promise.all(INCREASE_LIST_HOTELS.map(loadFor));
    setIncreaseListByHotel(prev => ({ ...prev, ...Object.fromEntries(INCREASE_LIST_HOTELS.map((h, i) => [h, results[i]])) }));
  }

  useEffect(() => {
    if (tab !== 'crossref' || !hotels.length) return;
    loadIncreaseLists();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, year, month, hotels]);

  // Increase List upload — the workbook carries both CSL and NL sheets, but only the
  // CSL sheet is saved (INCREASE_LIST_HOTELS is CSL-only — NL's Increase List
  // reconciliation is complete, see the note above). Not scoped to whichever hotel
  // pill happens to be selected; saved against that hotel's own reconciliation_periods
  // row (created if it doesn't exist yet — unlike ensurePeriod() below, this can't rely
  // on the single `period` component state).
  async function ensurePeriodForHotel(hid: string): Promise<string> {
    const { data: existing } = await supabase
      .from('reconciliation_periods')
      .select('id')
      .eq('hotel_id', hid)
      .eq('period_year', year)
      .eq('period_month', month)
      .maybeSingle();
    if (existing) return existing.id;
    const { data, error } = await supabase
      .from('reconciliation_periods')
      .insert({ hotel_id: hid, period_year: year, period_month: month, status: 'open' })
      .select()
      .single();
    if (error) throw error;
    return data.id;
  }

  async function handleIncreaseListUpload(file: File) {
    setIncreaseListUploading(true);
    try {
      const buf = await file.arrayBuffer();
      let parsedByHotel: Awaited<ReturnType<typeof parseIncreaseList>>;
      try {
        parsedByHotel = await parseIncreaseList(buf);
      } catch (e: any) {
        if (/password/i.test(e?.message ?? '')) {
          throw new Error('this workbook is password-protected. Remove the password in Excel (File → Info → Protect Workbook → Encrypt with Password → clear it), save, and upload again.');
        }
        throw e;
      }
      if (INCREASE_LIST_HOTELS.every(code => parsedByHotel[code].length === 0)) {
        throw new Error('no employee rows found. The sheet needs a "Surname" column plus either "Current Gross" + "New Gross" columns, or a single "Amount" column (the new gross).');
      }
      for (const code of INCREASE_LIST_HOTELS) {
        let rows = parsedByHotel[code];
        if (!rows.length) continue;
        // Amount-only layout: the file carries just the new figure. Current Salary is
        // carried over from the list already loaded for this period (matched by name);
        // anyone new to the list gets 0 there.
        if (rows.some(r => r.currentUnknown)) {
          const prior = new Map(increaseListByHotel[code].map(r => [nameKey(`${r.surname} ${r.firstName}`), r]));
          rows = rows.map(r => {
            if (!r.currentUnknown) return r;
            const p = prior.get(nameKey(`${r.surname} ${r.firstName}`));
            return { surname: r.surname, firstName: r.firstName, newGross: r.newGross,
              currentGross: p?.currentGross ?? 0, comment: p?.comment ?? '' };
          });
        }
        const h = hotels.find(x => x.short_code === code);
        if (!h) continue;
        const pid = await ensurePeriodForHotel(h.id);
        const { error } = await supabase.from('recon_uploads').upsert(
          { period_id: pid, upload_type: 'increase_list', file_name: file.name,
            parsed_data: { rows }, row_count: rows.length, total_amount: null, uploaded_by: username },
          { onConflict: 'period_id,upload_type' },
        );
        if (error) throw error;
      }
      await loadIncreaseLists();
    } catch (e: any) {
      alert('Upload failed: ' + e.message);
    } finally {
      setIncreaseListUploading(false);
      if (increaseListFileRef.current) increaseListFileRef.current.value = '';
    }
  }

  // Load any previously-submitted approvals for the currently selected hotel/period, so
  // ticks survive navigating away and back. Not gated to the Employees tab — the Commit
  // button lives in the header and needs an accurate pending count regardless of which
  // sub-tab is open.
  useEffect(() => {
    if (!hotelId) return;
    const code = hotels.find(h => h.id === hotelId)?.short_code;
    if (code !== 'CSL' && code !== 'NL') return;

    supabase.from('recon_employee_approvals')
      .select('*')
      .eq('hotel_id', hotelId)
      .eq('period_year', year)
      .eq('period_month', month)
      .then(({ data }) => {
        const approvals = (data ?? []) as ReconEmployeeApproval[];
        setEmployeeApprovals(approvals);
        setApprovalTicks(Object.fromEntries(approvals.map(a => [approvalKey(a.category, a.employee_name), a.approved])));
      });
  }, [tab, hotelId, year, month, hotels]);

  // CFE cross-reference: load CSL's and NL's own 5 vendor statement uploads for the
  // SAME period being viewed on the CFEM tab, so CFE-employee lines mixed into those
  // shared statements can be diffed against CFEM's own combined report.
  useEffect(() => {
    const currentHotelCode = hotels.find(h => h.id === hotelId)?.short_code;
    if (tab !== 'deductions' || currentHotelCode !== 'CFEM' || !hotels.length) return;

    async function loadForHotel(shortCode: 'CSL' | 'NL'): Promise<OtherHotelStmts> {
      const h = hotels.find(x => x.short_code === shortCode);
      if (!h) return {};
      const { data: periodRow } = await supabase
        .from('reconciliation_periods')
        .select('id')
        .eq('hotel_id', h.id)
        .eq('period_year', year)
        .eq('period_month', month)
        .maybeSingle();
      if (!periodRow) return {};
      const { data: ups } = await supabase
        .from('recon_uploads')
        .select('upload_type, parsed_data')
        .eq('period_id', periodRow.id)
        .in('upload_type', ['furnmart', 'afritec', 'topline', 'cbstores', 'bodulo', 'pension']);
      const result: OtherHotelStmts = {};
      (ups ?? []).forEach((u: any) => { result[u.upload_type as CfeVendorType | 'pension'] = u.parsed_data as ParsedStatement; });
      return result;
    }

    setCsnStmtsForCfe(s => ({ ...s, loaded: false }));
    Promise.all([loadForHotel('CSL'), loadForHotel('NL')]).then(([CSL, NL]) => {
      setCsnStmtsForCfe({ CSL, NL, loaded: true });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, hotelId, year, month, hotels]);

  useEffect(() => {
    const currentHotelCode = hotels.find(h => h.id === hotelId)?.short_code;
    if (tab !== 'deductions' || (currentHotelCode !== 'CSL' && currentHotelCode !== 'NL') || !hotels.length) return;
    const cfemHotel = hotels.find(h => h.short_code === 'CFEM');
    if (!cfemHotel) return;

    setCfemForMgt(s => ({ ...s, loaded: false }));
    (async () => {
      const { data: periodRow } = await supabase
        .from('reconciliation_periods')
        .select('id')
        .eq('hotel_id', cfemHotel.id)
        .eq('period_year', year)
        .eq('period_month', month)
        .maybeSingle();
      if (!periodRow) { setCfemForMgt({ statements: {}, loaded: true }); return; }

      const { data: ups } = await supabase
        .from('recon_uploads')
        .select('upload_type, parsed_data, file_name')
        .eq('period_id', periodRow.id)
        .in('upload_type', ['cfem_deductions', 'pension']);

      const statements: Partial<Record<MgtCfeVendorType, ParsedStatement>> = {};
      const dedUp = (ups ?? []).find((u: any) => u.upload_type === 'cfem_deductions');
      const parsed = dedUp?.parsed_data as ParsedCfemDeductions | undefined;
      if (parsed) {
        for (const section of parsed.sections) {
          const vendorType = lookupCfemVendorType(section.vendor);
          if (!vendorType) continue; // e.g. "Taku" — no equivalent slot yet
          statements[vendorType] = {
            uploadType: vendorType,
            lines: section.lines.map(l => ({ empCode: l.empCode, name: l.name, amount: l.empAmount })),
            unmatchedLines: [],
            total: section.total,
            fileName: dedUp!.file_name ?? 'CFEM Deductions Summary',
          };
        }
      }
      const pensionUp = (ups ?? []).find((u: any) => u.upload_type === 'pension');
      if (pensionUp) statements.pension = pensionUp.parsed_data as ParsedStatement;

      setCfemForMgt({ statements, loaded: true });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, hotelId, year, month, hotels]);

  // Consolidation tab: load each hotel's "system" totals (auto from whatever's already
  // parsed — payroll spreadsheets for CSL/NL, the CFEM Deductions Summary for CFEM) plus
  // any manual bank/system figures already saved for this period, for all 3 hotels at once.
  //
  // Pension is intentionally NOT adjusted for CFE Management employees embedded in NL's
  // own schedule (MOJ001/PHO001/TSH001/TSH002), even though the Deductions Check tab's
  // CFE Cross-Reference correctly pulls those same lines in for a per-employee visibility
  // check — the two features answer different questions. This tab tracks actual BANK
  // ACCOUNTS, and CSL+CFEM share one bank account while NL is a separate one (per explicit
  // confirmation) — so whichever hotel's own file a pension line physically sits on is
  // exactly which bank account pays it, regardless of which hotel's payroll the employee
  // administratively belongs to. Moving those 4 employees' pension into CFEM's figure (an
  // earlier version of this effect did exactly that) was wrong: it inflated CFEM's bank
  // obligation with money that never touches CFEM's/CSL's shared account, and understated
  // NL's. Each hotel's System pension figure is simply its own uploaded schedule.
  useEffect(() => {
    if (tab !== 'consolidation' || !hotels.length) return;

    async function loadUploadsByType(shortCode: ConsolidationHotel): Promise<Map<string, any>> {
      const h = hotels.find(x => x.short_code === shortCode);
      if (!h) return new Map();
      const { data: periodRow } = await supabase
        .from('reconciliation_periods')
        .select('id')
        .eq('hotel_id', h.id)
        .eq('period_year', year)
        .eq('period_month', month)
        .maybeSingle();
      if (!periodRow) return new Map();
      const { data: ups } = await supabase
        .from('recon_uploads')
        .select('upload_type, parsed_data')
        .eq('period_id', periodRow.id);
      return new Map((ups ?? []).map((u: any) => [u.upload_type, u.parsed_data]));
    }

    async function loadEntries(): Promise<ReconConsolidationEntry[]> {
      const { data } = await supabase
        .from('recon_consolidation')
        .select('*')
        .eq('period_year', year)
        .eq('period_month', month);
      return (data ?? []) as ReconConsolidationEntry[];
    }

    // Earlier months' pension schedules for one hotel, newest first (up to 12
    // periods back) — used only to work out which bank account last paid a CFE
    // employee who has dropped off this month's CSL/NL schedule (see
    // cfePensionTopUp below).
    async function loadPriorPensionSchedules(shortCode: 'CSL' | 'NL'): Promise<ParsedStatement[]> {
      const h = hotels.find(x => x.short_code === shortCode);
      if (!h) return [];
      const { data: periods } = await supabase
        .from('reconciliation_periods')
        .select('id, period_year, period_month')
        .eq('hotel_id', h.id)
        .or(`period_year.lt.${year},and(period_year.eq.${year},period_month.lt.${month})`)
        .order('period_year', { ascending: false })
        .order('period_month', { ascending: false })
        .limit(12);
      if (!periods?.length) return [];
      const { data: ups } = await supabase
        .from('recon_uploads')
        .select('period_id, parsed_data')
        .in('period_id', periods.map(p => p.id))
        .eq('upload_type', 'pension');
      const byPeriod = new Map((ups ?? []).map((u: any) => [u.period_id, u.parsed_data as ParsedStatement]));
      return periods.map(p => byPeriod.get(p.id)).filter((s): s is ParsedStatement => !!s);
    }

    setConsolidationSystem(s => ({ ...s, loaded: false }));
    Promise.all([
      loadUploadsByType('CSL'), loadUploadsByType('NL'), loadUploadsByType('CFEM'), loadEntries(),
      loadPriorPensionSchedules('CSL'), loadPriorPensionSchedules('NL'),
    ]).then(
      ([cslByType, nlByType, cfemByType, entries, cslPrior, nlPrior]) => {
        // From Dec 2026 the fund administrator sends CSL's and NL's schedules WITHOUT
        // the CFE Management staff, who come only on CFEM's own schedule — but the
        // bank still pays them through CSL's / NL's accounts. Any CFEM schedule line
        // found on NEITHER hotel's own schedule this month is added to the System
        // figure of the hotel whose schedule last carried it (default CSL). Lines
        // still on CSL's/NL's file are left alone, so nothing is double-counted.
        // Matching is code + a shared name token: codes alone collide (CSL's own
        // SAN001/MAK001/THA001/BAA001 are different people from CFEM's).
        const nameTokens = (n: string) => new Set(
          (n ?? '').toUpperCase().split(/[^A-Z]+/).filter(t => t.length >= 2 && !['MR', 'MRS', 'MS', 'MISS', 'DR'].includes(t)),
        );
        const normCode = (c: string) => (c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const onSchedule = (line: ReconLine, stmt: ParsedStatement | undefined) => {
          if (!stmt) return false;
          const code = normCode(line.empCode);
          const toks = nameTokens(line.name);
          return stmt.lines.some(l => {
            if (!code || normCode(l.empCode) !== code) return false;
            for (const t of nameTokens(l.name)) if (toks.has(t)) return true;
            return false;
          });
        };
        const cfemPension = cfemByType.get('pension') as ParsedStatement | undefined;
        const cslPension = cslByType.get('pension') as ParsedStatement | undefined;
        const nlPension = nlByType.get('pension') as ParsedStatement | undefined;
        const topUp: Record<'CSL' | 'NL', { count: number; amount: number }> = {
          CSL: { count: 0, amount: 0 }, NL: { count: 0, amount: 0 },
        };
        // Only when both hotels' schedules are in — otherwise a line "missing" from
        // a not-yet-uploaded file would be wrongly added to the other hotel.
        if (cfemPension && cslPension && nlPension) {
          for (const line of cfemPension.lines) {
            if (onSchedule(line, cslPension) || onSchedule(line, nlPension)) continue;
            let payer: 'CSL' | 'NL' = 'CSL';
            for (let i = 0; i < Math.max(cslPrior.length, nlPrior.length); i++) {
              if (onSchedule(line, nlPrior[i])) { payer = 'NL'; break; }
              if (onSchedule(line, cslPrior[i])) { payer = 'CSL'; break; }
            }
            topUp[payer].count += 1;
            topUp[payer].amount += line.bankAmount ?? line.amount ?? 0;
          }
        }
        setCfePensionTopUp(topUp);

        // Pension's Consolidation figure is the combined EE+ER contribution — what
        // actually gets paid to the fund administrator — not the EE-only `total` used
        // everywhere else (Deductions Check compares EE-only against payroll's own
        // EE-only pensionEe column). Falls back to `total` for a statement with no
        // EE/ER split at all.
        //
        // CSL's and NL's own schedules are taken in full, CFE Management employees
        // included — CSL's figures already carry CFEM's, and are the bank upload.
        // CFEM's own row is reference-only and never summed (see
        // CONSOLIDATION_BANK_HOTELS), so nothing is double-counted.
        const getPensionBank = (byType: Map<string, any>) => {
          const stmt = byType.get('pension') as ParsedStatement | undefined;
          if (!stmt) return 0;
          return stmt.bankTotal ?? stmt.total ?? 0;
        };

        function buildTotals(shortCode: ConsolidationHotel, byType: Map<string, any>): SystemTotals {
          const get = (t: string) => (byType.get(t) as ParsedStatement | undefined)?.total ?? 0;

          if (shortCode === 'CFEM') {
            const cfem = byType.get('cfem_deductions') as ParsedCfemDeductions | undefined;
            // Net Salary stays 0 for CFEM — netted out entirely, never a manual entry
            // either (see consolidationIsManualSystem/consolidationSystemValue below).
            const totals: SystemTotals = { ...emptySystemTotals };
            cfem?.sections.forEach(sec => {
              const t = lookupCfemVendorType(sec.vendor);
              if (t) totals[t] = sec.total;
            });
            // Pension isn't part of the combined CFEM Deductions Summary — it's its own
            // upload. Shown for reference only, like the rest of CFEM's row.
            totals.pension = getPensionBank(byType);
            return totals;
          }

          const payroll = byType.get('payroll') as ParsedPayroll | undefined;
          const ftc = byType.get('ftc_payroll') as ParsedPayroll | undefined;
          const netSalary = (payroll?.lines.reduce((s, l) => s + l.nettPay, 0) ?? 0)
                           + (ftc?.lines.reduce((s, l) => s + l.nettPay, 0) ?? 0);
          return {
            basic_salary: netSalary,
            furnmart: get('furnmart'), afritec: get('afritec'), topline: get('topline'),
            cbstores: get('cbstores'), bodulo: get('bodulo'),
            pension: getPensionBank(byType) + topUp[shortCode].amount,
          };
        }

        setConsolidationSystem({
          CSL: buildTotals('CSL', cslByType),
          NL: buildTotals('NL', nlByType),
          CFEM: buildTotals('CFEM', cfemByType),
          loaded: true,
        });
        setConsolidationEntries(entries);
      }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, year, month, hotels, cfeEmployees]);

  async function saveConsolidationEntry(
    hotelCode: ConsolidationHotel,
    lineItem: LineItem,
    field: 'system_amount' | 'bank_amount',
    value: number | null,
  ) {
    const existing = consolidationEntries.find(e => e.hotel_short_code === hotelCode && e.line_item === lineItem);
    const payload = {
      period_year: year,
      period_month: month,
      hotel_short_code: hotelCode,
      line_item: lineItem,
      system_amount: field === 'system_amount' ? value : existing?.system_amount ?? null,
      bank_amount: field === 'bank_amount' ? value : existing?.bank_amount ?? null,
      updated_at: new Date().toISOString(),
      updated_by: username,
    };
    const { data } = await supabase
      .from('recon_consolidation')
      .upsert(payload, { onConflict: 'period_year,period_month,hotel_short_code,line_item' })
      .select()
      .single();
    if (data) {
      setConsolidationEntries(prev => [
        ...prev.filter(e => !(e.hotel_short_code === hotelCode && e.line_item === lineItem)),
        data as ReconConsolidationEntry,
      ]);
    }
  }

  async function loadPeriod() {
    const { data } = await supabase
      .from('reconciliation_periods')
      .select('*')
      .eq('hotel_id', hotelId)
      .eq('period_year', year)
      .eq('period_month', month)
      .maybeSingle();

    setPeriod(data as ReconciliationPeriod | null);

    if (data) {
      const { data: ups } = await supabase
        .from('recon_uploads')
        .select('*')
        .eq('period_id', data.id)
        .order('uploaded_at');
      setUploads((ups || []) as ReconUpload[]);
    } else {
      setUploads([]);
    }
  }

  // ── Period management ─────────────────────────────────────────────────────

  async function ensurePeriod(): Promise<string> {
    if (period) return period.id;
    const { data, error } = await supabase
      .from('reconciliation_periods')
      .insert({ hotel_id: hotelId, period_year: year, period_month: month, status: 'open' })
      .select()
      .single();
    if (error) throw error;
    setPeriod(data as ReconciliationPeriod);
    return data.id;
  }

  // ── File upload ───────────────────────────────────────────────────────────

  async function handleUpload(type: ReconUploadType, file: File) {
    setUploading(type);
    try {
      const buf = await file.arrayBuffer();

      // CFEM Deductions Summary — plain text/CSV, multi-vendor sections, own shape
      if (type === 'cfem_deductions') {
        const text = new TextDecoder().decode(buf);
        const parsedCfem = parseCfemDeductions(text, file.name);
        const pid = await ensurePeriod();
        const rowCount = parsedCfem.sections.reduce((s, sec) => s + sec.lines.length, 0);
        const totalAmount = parsedCfem.sections.reduce((s, sec) => s + sec.total, 0);
        const { error } = await supabase.from('recon_uploads').upsert(
          { period_id: pid, upload_type: type, file_name: file.name,
            parsed_data: parsedCfem, row_count: rowCount, total_amount: totalAmount, uploaded_by: username },
          { onConflict: 'period_id,upload_type' },
        );
        if (error) throw error;
        const { data: ups } = await supabase.from('recon_uploads').select('*').eq('period_id', pid).order('uploaded_at');
        setUploads((ups || []) as ReconUpload[]);
        return;
      }

      let parsed: ParsedStatement | ParsedPayroll;

      const hotelCode = hotels.find(h => h.id === hotelId)?.short_code ?? '';
      if (type === 'payroll') parsed = await parsePayrollXlsx(buf, file.name);
      else if (type === 'ftc_payroll') parsed = await parseFtcPayrollXls(buf, file.name, month, year);
      else if (type === 'furnmart') parsed = await parseFurnmart(buf, file.name);
      else if (type === 'bodulo')   parsed = await parseBodulo(buf, file.name);
      else if (type === 'pension') parsed = await parsePensionSchedule(buf, file.name, month, year);
      // CFEM only — its own payroll system's pension deductions report, the exact same
      // "LIST OF: Pension Fund METHOD NO: ALL" sectioned plain-text/CSV shape as the
      // combined CFEM Deductions Summary (parseCfemDeductions), just for one vendor.
      // Genuinely separate from the Pension Schedule above (a different document from a
      // different source, the fund administrator) — the two used to share the "pension"
      // upload slot with CSV-vs-xlsx routing, silently clobbering each other.
      else if (type === 'pension_deductions') parsed = parseCfemPensionCsv(new TextDecoder().decode(buf), file.name);
      else                          parsed = await parseAfritecXls(buf, file.name, type, hotelCode);

      const pid = await ensurePeriod();
      const isStmt = type !== 'payroll' && type !== 'ftc_payroll';
      const stmt = isStmt ? (parsed as ParsedStatement) : null;

      const { error } = await supabase
        .from('recon_uploads')
        .upsert(
          {
            period_id: pid,
            upload_type: type,
            file_name: file.name,
            parsed_data: parsed,
            row_count: isStmt ? stmt!.lines.length : (parsed as ParsedPayroll).lines.length,
            total_amount: isStmt ? stmt!.total : null,
            uploaded_by: username,
          },
          { onConflict: 'period_id,upload_type' },
        );

      if (error) throw error;
      // Reload uploads
      const { data: ups } = await supabase
        .from('recon_uploads')
        .select('*')
        .eq('period_id', pid)
        .order('uploaded_at');
      setUploads((ups || []) as ReconUpload[]);
    } catch (e: any) {
      alert('Upload failed: ' + e.message);
    } finally {
      setUploading(null);
      // Clear the file input
      if (fileRefs.current[type]) fileRefs.current[type]!.value = '';
    }
  }

  async function deleteUpload(id: string) {
    await supabase.from('recon_uploads').delete().eq('id', id);
    setUploads(u => u.filter(x => x.id !== id));
  }

  // ── Status actions ────────────────────────────────────────────────────────

  async function updateStatus(status: string) {
    if (!period) return;
    setSaving(true);
    const patch: Record<string, any> = { status };
    if (status === 'submitted') patch.submitted_at = new Date().toISOString();
    if (status === 'approved') { patch.approved_at = new Date().toISOString(); patch.approved_by = username; }
    const { data } = await supabase
      .from('reconciliation_periods')
      .update(patch)
      .eq('id', period.id)
      .select()
      .single();
    if (data) setPeriod(data as ReconciliationPeriod);
    setSaving(false);
  }

  async function saveNotes(notes: string) {
    if (!period) return;
    await supabase.from('reconciliation_periods').update({ notes }).eq('id', period.id);
  }

  // ── Cross-check computation ───────────────────────────────────────────────

  const hotel = hotels.find(h => h.id === hotelId);
  const country = hotel?.country ?? '';
  const isCfem = hotel?.short_code === 'CFEM';

  // CFEM never uploads salaries — its one combined deductions file replaces the
  // 5 individual vendor slots (and the Payroll Spreadsheet, which doesn't apply here).
  const visibleUploadConfigs = UPLOAD_CONFIGS.filter(c =>
    isCfem ? CFEM_UPLOAD_TYPES.includes(c.type) : NON_CFEM_UPLOAD_TYPES.includes(c.type)
  );

  const payrollUpload = uploads.find(u => u.upload_type === 'payroll');
  const payroll = payrollUpload?.parsed_data as ParsedPayroll | undefined;
  const ftcPayrollUpload = uploads.find(u => u.upload_type === 'ftc_payroll');
  const ftcPayroll = ftcPayrollUpload?.parsed_data as ParsedPayroll | undefined;

  const hasAnyPayroll = !!payroll || !!ftcPayroll;

  // Merged lines and totals from permanent + FTC payrolls
  const allPayrollLines = [...(payroll?.lines ?? []), ...(ftcPayroll?.lines ?? [])];
  const ftcCodes = new Set((ftcPayroll?.lines ?? []).map(l => l.empCode));
  const mergedTotals = {
    furnmart:     (payroll?.totals.furnmart     ?? 0) + (ftcPayroll?.totals.furnmart     ?? 0),
    cbStores:     (payroll?.totals.cbStores     ?? 0) + (ftcPayroll?.totals.cbStores     ?? 0),
    bodulo:       (payroll?.totals.bodulo       ?? 0) + (ftcPayroll?.totals.bodulo       ?? 0),
    pensionEe:    (payroll?.totals.pensionEe    ?? 0) + (ftcPayroll?.totals.pensionEe    ?? 0),
    staffLoans:   (payroll?.totals.staffLoans   ?? 0) + (ftcPayroll?.totals.staffLoans   ?? 0),
    afritecLoans: (payroll?.totals.afritecLoans ?? 0) + (ftcPayroll?.totals.afritecLoans ?? 0),
    toplineLoans: (payroll?.totals.toplineLoans ?? 0) + (ftcPayroll?.totals.toplineLoans ?? 0),
  };

  function getStmt(type: ReconUploadType): ParsedStatement | undefined {
    return uploads.find(u => u.upload_type === type)?.parsed_data as ParsedStatement | undefined;
  }

  // CFEM: derive the same 5 vendor ParsedStatement shapes from its one combined
  // upload instead of 5 separate ones, so all the existing statement-vs-payroll
  // rendering below works unchanged (payroll side just stays empty/null for CFEM).
  const cfemDeductionsUpload = uploads.find(u => u.upload_type === 'cfem_deductions');
  const cfemParsed = cfemDeductionsUpload?.parsed_data as ParsedCfemDeductions | undefined;
  const cfemStatements: Partial<Record<'furnmart' | 'afritec' | 'topline' | 'cbstores' | 'bodulo', ParsedStatement>> = {};
  if (cfemParsed) {
    for (const section of cfemParsed.sections) {
      const vendorType = lookupCfemVendorType(section.vendor);
      if (!vendorType) continue; // e.g. "Taku" — no equivalent slot yet
      cfemStatements[vendorType] = {
        uploadType: vendorType,
        lines: section.lines.map(l => ({ empCode: l.empCode, name: l.name, amount: l.empAmount })),
        unmatchedLines: [],
        total: section.total,
        fileName: cfemDeductionsUpload!.file_name ?? 'CFEM Deductions Summary',
      };
    }
  }

  const furnmartStmt = isCfem ? cfemStatements.furnmart : getStmt('furnmart');
  const afritecStmt  = isCfem ? cfemStatements.afritec  : getStmt('afritec');
  const toplineStmt  = isCfem ? cfemStatements.topline  : getStmt('topline');
  const cbStmt       = isCfem ? cfemStatements.cbstores : getStmt('cbstores');
  const boduloStmt   = isCfem ? cfemStatements.bodulo   : getStmt('bodulo');
  // Pension is uploaded directly for every hotel including CFEM (unlike the 5 vendors
  // above, it's never mixed into CSL's/NL's shared statements), so no CFEM ternary needed.
  // pensionStmt = the fund administrator's own Schedule (parsePensionSchedule / the
  // "LIST OF: Pension Fund" CSV variant, whichever CFEM uploads to the Pension slot).
  // pensionDeductionsStmt = CFEM-only: its own payroll system's pension deductions
  // report (a second, separate upload — see the Pension Deductions (Payroll) config)
  // — the two used to be uploaded to the SAME slot (one clobbering the other), which
  // is why CFEM's pension previously had no real cross-check at all.
  const pensionStmt  = getStmt('pension');
  const pensionDeductionsStmt = isCfem ? getStmt('pension_deductions') : undefined;

  // Determine if payroll has separate columns per lender (vs one combined staffLoans)
  const payrollHasSeparateLoanCols = mergedTotals.afritecLoans > 0 || mergedTotals.toplineLoans > 0;
  const loanStmtTotal = (afritecStmt?.total ?? 0) + (toplineStmt?.total ?? 0);
  const bothLenders = !!afritecStmt && !!toplineStmt;

  // Summary rows for the deductions tab
  // pay/diff are null when payroll has no comparable column (statement shown for reference only).
  // CFEM never has payroll data at all — its rows always show stmt-only (pay/diff null).
  type SummaryRow = { label: string; stmt: number; pay: number | null; diff: number | null; isCombined?: boolean; isMgmt?: boolean };
  const summaryRows: SummaryRow[] = [];
  if (hasAnyPayroll || isCfem) {
    if (furnmartStmt) summaryRows.push({
      label: 'Furnmart',
      stmt: furnmartStmt.total,
      pay: isCfem ? null : mergedTotals.furnmart,
      diff: isCfem ? null : furnmartStmt.total - mergedTotals.furnmart,
    });

    // Afritec Loans
    if (afritecStmt) {
      const afritecPay = isCfem ? null : payrollHasSeparateLoanCols
        ? mergedTotals.afritecLoans
        : (!toplineStmt ? mergedTotals.staffLoans : null);
      summaryRows.push({
        label: 'Afritec Loans',
        stmt: afritecStmt.total,
        pay: afritecPay,
        diff: afritecPay != null ? afritecStmt.total - afritecPay : null,
      });
    }

    if (cbStmt) summaryRows.push({
      label: 'CB Stores',
      stmt: cbStmt.total,
      pay: isCfem ? null : mergedTotals.cbStores,
      diff: isCfem ? null : cbStmt.total - mergedTotals.cbStores,
    });

    // Topline
    if (toplineStmt) {
      const toplinePay = isCfem ? null : payrollHasSeparateLoanCols
        ? mergedTotals.toplineLoans
        : (!afritecStmt ? mergedTotals.staffLoans : null);
      summaryRows.push({
        label: 'Topline',
        stmt: toplineStmt.total,
        pay: toplinePay,
        diff: toplinePay != null ? toplineStmt.total - toplinePay : null,
      });
    }

    // Combined loan reconciliation row — only needed when both lenders present
    // but payroll has no separate columns (each row above shows stmt only in that case)
    if (bothLenders && !payrollHasSeparateLoanCols && !isCfem) {
      summaryRows.push({
        label: 'Total Loans',
        stmt: loanStmtTotal,
        pay: mergedTotals.staffLoans,
        diff: loanStmtTotal - mergedTotals.staffLoans,
        isCombined: true,
      });
    }

    if (boduloStmt) summaryRows.push({
      label: 'Bodulo Funeral',
      stmt: boduloStmt.total,
      pay: isCfem ? null : mergedTotals.bodulo,
      diff: isCfem ? null : boduloStmt.total - mergedTotals.bodulo,
    });

    if (pensionStmt) summaryRows.push({
      label: 'Pension',
      stmt: pensionStmt.total,
      pay: isCfem ? null : mergedTotals.pensionEe,
      diff: isCfem ? null : pensionStmt.total - mergedTotals.pensionEe,
    });
  }

  // Sanity check: each statement's own declared `total` (the figure the Summary table
  // above ticks against payroll) should equal the sum of its own parsed `lines` +
  // `unmatchedLines` (what the Employee Detail table below actually attributes to
  // people). Several parsers (parseFurnmart, parseBodulo, ...) prefer a totals-row read
  // straight from the file over the sum of what they managed to parse into rows — if the
  // file's totals row doesn't match what the parser actually captured (a mis-detected
  // column, a filtered/skipped row, a stale summary cell), the Summary tick can show
  // "equal" against payroll while the per-employee breakdown underneath silently doesn't
  // add up to that same total. Surfaced as a warning rather than trusted blindly.
  type StmtCheck = { label: string; declared: number; fromLines: number; gap: number };
  const totalMismatches: StmtCheck[] = [];
  if (!isCfem) {
    [
      { stmt: furnmartStmt, label: 'Furnmart' },
      { stmt: afritecStmt, label: 'Afritec' },
      { stmt: toplineStmt, label: 'Topline' },
      { stmt: cbStmt, label: 'CB Stores' },
      { stmt: boduloStmt, label: 'Bodulo' },
      { stmt: pensionStmt, label: 'Pension' },
    ].forEach(({ stmt, label }) => {
      if (!stmt) return;
      const fromLines = [...stmt.lines, ...stmt.unmatchedLines].reduce((s, l) => s + l.amount, 0);
      const gap = stmt.total - fromLines;
      if (Math.abs(gap) > 0.5) totalMismatches.push({ label, declared: stmt.total, fromLines, gap });
    });
  }

  // Per-employee cross-check: union of all employee codes
  interface EmpRow {
    empCode: string;
    name: string;
    section?: string; // section label from CB/Topline multi-section files
    furnmart_stmt: number | null; furnmart_pay: number | null;
    afritec_stmt: number | null;  afritec_pay: number | null;
    topline_stmt: number | null;  topline_pay: number | null;
    cb_stmt: number | null;       cb_pay: number | null;
    bodulo_stmt: number | null;   bodulo_pay: number | null;
    pension_stmt: number | null;  pension_pay: number | null;
  }

  // Two different people can coincidentally share the same empCode on the SAME
  // statement — not a duplicate row for one employee, a genuine collision (confirmed
  // live: CSL's own Sept 2026 Pension Schedule lists both "Calvin Makwati" (CFE
  // Management, R1,312.50) and "Mary Makina" (a real CSL employee, R179) under the
  // identical auto-generated code MAK001). A plain Map can only hold one line per
  // code, so the loser is silently invisible from every per-employee table below
  // while still counted in the statement's own declared `total` — producing exactly
  // a "Summary total is higher than any employee row explains" gap with no way to
  // spot which employee it belongs to. `collisions` carries the line(s) that lost
  // the last-write-wins race (same code, different name) so callers can route them
  // through the same name-based second-pass matching every other unmatched line
  // already goes through, instead of letting them vanish.
  function buildEmpMap<T extends ReconLine>(lines?: T[]): { map: Map<string, T>; collisions: T[] } {
    const m = new Map<string, T>();
    const collisions: T[] = [];
    lines?.forEach(l => {
      const existing = m.get(l.empCode);
      if (existing && nameKey(existing.name) !== nameKey(l.name)) collisions.push(existing);
      m.set(l.empCode, l);
    });
    return { map: m, collisions };
  }

  // Build payMap from permanent payroll, then add any FTC employees not already present
  const payMap = new Map((payroll?.lines ?? []).map(l => [l.empCode, l]));
  (ftcPayroll?.lines ?? []).forEach(l => { if (!payMap.has(l.empCode)) payMap.set(l.empCode, l); });

  // FTC employees have no real employee code — parseFtcPayrollXls keys them by nameKey
  // since none exists in the source file. But another vendor file can still assign the
  // same FTC employee a real, vendor-generated code (confirmed on a real July 2026 CSL
  // file: Joyce Rungwe, an FTC employee, keyed "RUN001" in Furnmart while her FTC/payroll
  // record is keyed by her nameKey) — payMap.get(code) alone can never find her in that
  // case, since "RUN001" and nameKey("Joyce Rungwe") are different strings. ftcByName is
  // the same map keyed the same way (ftc lines' empCode already IS their nameKey), used as
  // a fallback below once a vendor map has resolved a real name for an unmatched code.
  const ftcByName = new Map((ftcPayroll?.lines ?? []).map(l => [l.empCode, l]));

  const { map: furnMap,    collisions: furnmartCollisions } = buildEmpMap(furnmartStmt?.lines);
  const { map: afritecMap, collisions: afritecCollisions }  = buildEmpMap(afritecStmt?.lines);
  // CB Stores / Topline may use matchByName — their empCode is a nameKey, not a hotel code.
  // Build the same way; lookups switch from payroll empCode to nameKey(payroll name).
  const { map: toplineMap, collisions: toplineCollisions } = buildEmpMap(toplineStmt?.lines);
  const { map: cbMap,      collisions: cbCollisions }      = buildEmpMap(cbStmt?.lines);
  const { map: boduloMap,  collisions: boduloCollisions }  = buildEmpMap(boduloStmt?.lines);
  const { map: pensionMap, collisions: pensionCollisions } = buildEmpMap(pensionStmt?.lines);

  // Code-based allCodes excludes name-matched statements (their keys aren't hotel emp codes)
  const allCodes = new Set<string>([
    ...allPayrollLines.map(l => l.empCode),
    ...(furnmartStmt?.lines ?? []).map(l => l.empCode),
    ...(afritecStmt?.lines ?? []).map(l => l.empCode),
    ...(!toplineStmt?.matchByName ? (toplineStmt?.lines ?? []).map(l => l.empCode) : []),
    ...(!cbStmt?.matchByName      ? (cbStmt?.lines      ?? []).map(l => l.empCode) : []),
    ...(boduloStmt?.lines ?? []).map(l => l.empCode),
    ...(pensionStmt?.lines ?? []).map(l => l.empCode),
  ]);

  // Track which name-matched statement lines were consumed during code-based pass
  const matchedCbKeys      = new Set<string>();
  const matchedToplineKeys = new Set<string>();

  const empRows: EmpRow[] = Array.from(allCodes)
    .filter(c => c)
    .sort()
    .map(code => {
      // Direct code lookup first; if that misses, try the name a vendor map already has
      // for this code against ftcByName (see the ftcByName comment above for why this is
      // needed — an FTC employee's own record is nameKey-keyed, not code-keyed).
      const statementName = furnMap.get(code)?.name ?? afritecMap.get(code)?.name
        ?? boduloMap.get(code)?.name ?? cbMap.get(code)?.name ?? toplineMap.get(code)?.name
        ?? pensionMap.get(code)?.name;
      const payFromCode = payMap.get(code);
      const pay = payFromCode ?? (statementName ? ftcByName.get(nameKey(statementName)) : undefined);
      // parseFtcPayrollXls only extracts whichever vendor-deduction columns a given FTC
      // file actually has (varies month to month — some CSL FTC exports carry Furnmart/
      // Bodulo("Funeral Cover")/Afritec loan columns, others carry only Afritec, others
      // none at all); every column it didn't find is a hardcoded 0 placeholder, not real
      // data. Trusting an untracked column's 0 as a genuine payroll figure would show a
      // false "payroll confirms zero" variance for the full statement amount (e.g. Joyce
      // Rungwe's real R1,091 Furnmart deduction, on a month where the uploaded FTC file
      // had no Furnmart column, showing as a spurious variance instead of "no payroll-side
      // data available"). ftcColumnsFound records which columns THIS file's parse actually
      // captured, so each vendor below is trusted independently rather than as one blanket
      // flag. CB Stores and Pension are never captured by this parser at all (no column
      // detection exists for them), so they only ever trust a real payroll match.
      const payIsFtc = !payFromCode && !!pay;
      const ftcCols = ftcPayroll?.ftcColumnsFound;
      const trustFurnmart = !!payFromCode || (payIsFtc && !!ftcCols?.furnmart);
      const trustBodulo = !!payFromCode || (payIsFtc && !!ftcCols?.bodulo);
      const trustAfritecLoans = !!payFromCode || (payIsFtc && !!ftcCols?.afritecLoans);
      const trustToplineLoans = !!payFromCode; // FTC parser has no Topline column detection
      // FTC's staffLoans mirrors whatever it read into afritecLoans (see parseFtcPayrollXls)
      const trustStaffLoansCombined = trustAfritecLoans;
      // Per-employee loan payroll amounts — null when payroll has no separate column
      // and both lenders are present (can't split combined staffLoans per employee)
      const afritecPay = payrollHasSeparateLoanCols
        ? (trustAfritecLoans ? pay!.afritecLoans : null)
        : !toplineStmt
          ? (trustStaffLoansCombined ? pay!.staffLoans : null)
          : null;
      const toplinePay = payrollHasSeparateLoanCols
        ? (trustToplineLoans ? pay!.toplineLoans : null)
        : !afritecStmt
          ? (trustStaffLoansCombined ? pay!.staffLoans : null)
          : null;

      // CB Stores: name-based lookup using payroll employee name
      let cb_stmt: number | null = null;
      if (cbStmt) {
        if (cbStmt.matchByName && pay) {
          const key = nameKey(pay.name);
          const match = cbMap.get(key);
          if (match) { cb_stmt = match.amount; matchedCbKeys.add(key); }
        } else if (!cbStmt.matchByName) {
          cb_stmt = cbMap.get(code)?.amount ?? null;
        }
      }

      // Topline: name-based lookup using payroll employee name
      let topline_stmt: number | null = null;
      if (toplineStmt) {
        if (toplineStmt.matchByName && pay) {
          const key = nameKey(pay.name);
          const match = toplineMap.get(key);
          if (match) { topline_stmt = match.amount; matchedToplineKeys.add(key); }
        } else if (!toplineStmt.matchByName) {
          topline_stmt = toplineMap.get(code)?.amount ?? null;
        }
      }

      return {
        empCode: code,
        // cbMap/toplineMap/pensionMap included so a CFE Management employee whose ONLY
        // code-based entry this month is CB Stores/Topline/Pension (e.g. no Furnmart/Bodulo
        // line) still gets their real name instead of falling back to their raw code — a
        // code like "MAS001" can never match matchCfeEmployee()'s name-token check below,
        // which silently misclassifies them as regular staff instead of Management. CB
        // Stores and Topline can appear here in EITHER shape month to month: the structural
        // multi-section "CUSTOMER NAME" format (matchByName=true, never reaches this code
        // path — see the toplineStmt.matchByName branches above) or a plain code-based
        // export with real employee codes and no MGMT section markers at all (seen on a real
        // July 2026 CSL CB Stores file for MAS001/Onkagetse Maseko) — cbMap/toplineMap are
        // harmless to check unconditionally since they're keyed by nameKey (never colliding
        // with a real code) whenever the statement actually is matchByName.
        name: pay?.name
          ?? furnMap.get(code)?.name
          ?? afritecMap.get(code)?.name
          ?? boduloMap.get(code)?.name
          ?? cbMap.get(code)?.name
          ?? toplineMap.get(code)?.name
          ?? pensionMap.get(code)?.name
          ?? code,
        furnmart_stmt: furnmartStmt ? (furnMap.get(code)?.amount ?? null) : null,
        furnmart_pay: furnmartStmt && trustFurnmart ? pay!.furnmart : null,
        afritec_stmt: afritecStmt ? (afritecMap.get(code)?.amount ?? null) : null,
        afritec_pay: afritecStmt ? afritecPay : null,
        topline_stmt: toplineStmt ? topline_stmt : null,
        topline_pay: toplineStmt ? toplinePay : null,
        cb_stmt: cbStmt ? cb_stmt : null,
        cb_pay: cbStmt && payFromCode ? pay!.cbStores : null,
        bodulo_stmt: boduloStmt ? (boduloMap.get(code)?.amount ?? null) : null,
        bodulo_pay: boduloStmt && trustBodulo ? pay!.bodulo : null,
        pension_stmt: pensionStmt ? (pensionMap.get(code)?.amount ?? null) : null,
        pension_pay: pensionStmt && payFromCode ? pay!.pensionEe : null,
      };
    });

  // Single name→row index, live-updated as rows are created below, so a person who
  // appears across multiple vendor files — some matched by code, some (CB/Topline) only
  // matchable by name — always resolves to ONE row instead of fragmenting into
  // disconnected duplicates. This was the actual cause of a CFE Management employee's
  // Topline figure appearing on the CFEM Cross-Reference (which matches by name against
  // the raw statement lines directly) but not showing up against that same person's row
  // in CSL/NL's own Management (CFE) section: e.g. an employee with a Pension entry
  // (code-based, creates a row in the main allCodes pass above) and a Topline entry
  // (name-based, no CSL/NL payroll code to key off) used to land as two separate rows —
  // the Topline amount sat on a second, disconnected, empty-code row instead of merging
  // into the row showing their Pension figure.
  const nameIndex = new Map<string, EmpRow>();
  empRows.forEach(r => { if (r.name) nameIndex.set(nameKey(r.name), r); });

  function mergeOrCreateRow(name: string, section: string | undefined, patch: Partial<EmpRow>): EmpRow {
    const key = nameKey(name);
    const existing = nameIndex.get(key);
    if (existing) {
      Object.assign(existing, patch);
      if (section && !existing.section) existing.section = section;
      return existing;
    }
    const row: EmpRow = {
      empCode: '', name, section,
      furnmart_stmt: null, furnmart_pay: null,
      afritec_stmt: null,  afritec_pay: null,
      topline_stmt: null,  topline_pay: null,
      cb_stmt: null,       cb_pay: null,
      bodulo_stmt: null,   bodulo_pay: null,
      pension_stmt: null,  pension_pay: null,
      ...patch,
    };
    empRows.push(row);
    nameIndex.set(key, row);
    return row;
  }

  // Append name-matched statement entries that had no payroll counterpart
  // (in statement but not in payroll — payroll side shows —)
  if (cbStmt?.matchByName) {
    for (const [key, line] of cbMap) {
      if (!matchedCbKeys.has(key)) mergeOrCreateRow(line.name, line.section, { cb_stmt: line.amount });
    }
  }
  if (toplineStmt?.matchByName) {
    for (const [key, line] of toplineMap) {
      if (!matchedToplineKeys.has(key)) mergeOrCreateRow(line.name, line.section, { topline_stmt: line.amount });
    }
  }

  // ── Second-pass: name-match ALL statement unmatchedLines against payroll ──────
  // Afritec/Furnmart put unrecognised-code entries into unmatchedLines; CB/Topline
  // (old-format uploads) also store everything in unmatchedLines. Cross-check them
  // against payroll employees by sorted-word name key before surfacing in the callout.
  // Deliberately restricted to rows with a real employee code — this pass only attaches
  // a stray unmatched-code entry to a KNOWN CSL/NL payroll employee found by name; it must
  // never silently attach staff-vendor data onto a Management row (those go through
  // addNoPayrollRow below, via the shared nameIndex, instead).
  const empRowByNameKey = new Map<string, EmpRow>(
    empRows.filter(r => r.empCode && r.name).map(r => [nameKey(r.name), r]),
  );

  const resolvedFurnmart  = new Set<string>();
  const resolvedAfritec   = new Set<string>();
  const resolvedCb        = new Set<string>();
  const resolvedTopline   = new Set<string>();
  const resolvedBodulo    = new Set<string>();
  const resolvedPension   = new Set<string>();

  function tryResolveByName(
    lines: ReconLine[],
    resolved: Set<string>,
    setter: (row: EmpRow, line: ReconLine) => void,
  ) {
    for (const line of lines) {
      if (!line.name) continue;
      const k = nameKey(line.name);
      const row = empRowByNameKey.get(k);
      if (row) { setter(row, line); resolved.add(k); }
    }
  }

  // Each vendor's list also includes that statement's own same-code collisions (see the
  // buildEmpMap comment above) — the losing line of a coincidental code collision goes
  // through the identical name-based resolution as any other unmatched entry.
  const furnmartUnresolved = [...(furnmartStmt?.unmatchedLines ?? []), ...furnmartCollisions];
  const afritecUnresolved  = [...(afritecStmt?.unmatchedLines  ?? []), ...afritecCollisions];
  const cbUnresolved       = [...(cbStmt?.unmatchedLines       ?? []), ...cbCollisions];
  const toplineUnresolved  = [...(toplineStmt?.unmatchedLines  ?? []), ...toplineCollisions];
  const boduloUnresolved   = [...(boduloStmt?.unmatchedLines   ?? []), ...boduloCollisions];
  const pensionUnresolved  = [...(pensionStmt?.unmatchedLines  ?? []), ...pensionCollisions];

  if (furnmartStmt) tryResolveByName(furnmartUnresolved, resolvedFurnmart,
    (r, l) => { if (r.furnmart_stmt == null) r.furnmart_stmt = l.amount; });
  if (afritecStmt) tryResolveByName(afritecUnresolved, resolvedAfritec,
    (r, l) => { if (r.afritec_stmt == null) r.afritec_stmt = l.amount; });
  if (cbStmt) tryResolveByName(cbUnresolved, resolvedCb,
    (r, l) => { if (r.cb_stmt == null) { r.cb_stmt = l.amount; if (!r.section) r.section = l.section; } });
  if (toplineStmt) tryResolveByName(toplineUnresolved, resolvedTopline,
    (r, l) => { if (r.topline_stmt == null) { r.topline_stmt = l.amount; if (!r.section) r.section = l.section; } });
  if (boduloStmt) tryResolveByName(boduloUnresolved, resolvedBodulo,
    (r, l) => { if (r.bodulo_stmt == null) r.bodulo_stmt = l.amount; });
  if (pensionStmt) tryResolveByName(pensionUnresolved, resolvedPension,
    (r, l) => { if (r.pension_stmt == null) r.pension_stmt = l.amount; });

  // Add entries that are truly absent from payroll (no match by code or name).
  // Routed through mergeOrCreateRow (the same shared nameIndex as the CB/Topline block
  // above) rather than an unconditional push, so e.g. a Furnmart/Bodulo/Pension entry for
  // a CFE Management employee who already has a Topline-only row merges into that same
  // row instead of creating yet another disconnected duplicate for the same person.
  function addNoPayrollRow(
    lines: ReconLine[],
    resolved: Set<string>,
    patch: (l: ReconLine) => Partial<EmpRow>,
  ) {
    for (const line of lines) {
      const k = nameKey(line.name);
      if (resolved.has(k) || empRowByNameKey.has(k)) continue;
      mergeOrCreateRow(line.name, line.section, patch(line));
    }
  }

  addNoPayrollRow(furnmartUnresolved, resolvedFurnmart, l => ({ furnmart_stmt: l.amount }));
  addNoPayrollRow(afritecUnresolved, resolvedAfritec, l => ({ afritec_stmt: l.amount }));
  addNoPayrollRow(cbUnresolved, resolvedCb, l => ({ cb_stmt: l.amount }));
  addNoPayrollRow(toplineUnresolved, resolvedTopline, l => ({ topline_stmt: l.amount }));
  addNoPayrollRow(boduloUnresolved, resolvedBodulo, l => ({ bodulo_stmt: l.amount }));
  addNoPayrollRow(pensionUnresolved, resolvedPension, l => ({ pension_stmt: l.amount }));

  // Separate management employees (from MGMT sections) into their own bucket.
  // `.section` only exists on CB Stores/Topline lines (parseCbToplineFormat splits the file
  // into "TO: <label>" sections structurally) — Furnmart, Afritec, Bodulo, and Pension have
  // no such marker at all, so a CFE Management employee whose deduction is embedded in one of
  // those files (e.g. Baboloki Baakile appearing in CSL's Bodulo/Furnmart statement) was never
  // being pulled out: it stayed lumped into "staff", counted in that vendor's statement total
  // but never in CSL/NL's own payroll total (they're not CSL/NL employees), silently distorting
  // the Statement-vs-Payroll diff for that vendor without ever showing up in the Management
  // (CFE) section. Fall back to a name match against the CFE roster for rows with no
  // structural section AND no CSL/NL payroll figure at all on any vendor (a real CSL/NL staff
  // member always has at least one payroll-side figure) — the payroll-figure guard keeps this
  // from ever reclassifying an actual CSL/NL employee whose name happens to collide with a CFE
  // one (see the surname+initial hardening note on matchCfeEmployee above for why that
  // collision risk is real, not hypothetical).
  const isMgt = (r: EmpRow) => {
    if (/mgmt|management/i.test(r.section ?? '')) return true;
    const hasAnyPayrollFigure = r.furnmart_pay != null || r.afritec_pay != null || r.topline_pay != null
      || r.cb_pay != null || r.bodulo_pay != null || r.pension_pay != null;
    if (hasAnyPayrollFigure) return false;
    if (matchCfeEmployee(r.name)) return true;
    // Name-first is authoritative (matchCfeEmployee, and resolveCfemLine's identical
    // precedent below) — but different systems can disagree on someone's first name for
    // the exact same code: confirmed on real July 2026 data, CFEM's own report calls
    // NGW001 "Ernerst Ngwananaang" while CSL's own Furnmart file calls the same code
    // "Kagiso Ngwananaang". matchCfeEmployee correctly rejects that as a surname-only
    // overlap (the same guard that rejects the unrelated Dorcus/Nkwazi false positives),
    // so it's a real miss here despite being the same person. Fall back to the row's own
    // employee code against the CFE roster — only reachable once hasAnyPayrollFigure is
    // already false, so this can never reclassify an actual CSL/NL staff member (they
    // always have a payroll figure, even where their code coincidentally collides with an
    // unrelated CFE code — see the Thapelo/Sanyumba/Tshekonyane collisions noted elsewhere).
    return !!(r.empCode && cfeEmployees.some(e => e.employee_code?.toUpperCase() === r.empCode.toUpperCase()));
  };

  // Only show rows that have at least one non-zero deduction value for an uploaded statement
  const hasAnyDeduction = (r: EmpRow) =>
    (furnmartStmt != null && ((r.furnmart_stmt ?? 0) > 0 || (r.furnmart_pay ?? 0) > 0)) ||
    (afritecStmt  != null && ((r.afritec_stmt  ?? 0) > 0 || (r.afritec_pay  ?? 0) > 0)) ||
    (toplineStmt  != null && ((r.topline_stmt  ?? 0) > 0 || (r.topline_pay  ?? 0) > 0)) ||
    (cbStmt       != null && ((r.cb_stmt       ?? 0) > 0 || (r.cb_pay       ?? 0) > 0)) ||
    (boduloStmt   != null && ((r.bodulo_stmt   ?? 0) > 0 || (r.bodulo_pay   ?? 0) > 0)) ||
    (pensionStmt  != null && ((r.pension_stmt  ?? 0) > 0 || (r.pension_pay  ?? 0) > 0));

  const staffEmpRows = empRows.filter(r => !isMgt(r) && hasAnyDeduction(r));
  const mgtEmpRows   = empRows.filter(r => isMgt(r)  && hasAnyDeduction(r));

  // Per-vendor management amounts — used to split summary rows into Staff + Mgmt sub-rows
  const mgtVendorTotals = {
    furnmart: mgtEmpRows.reduce((s, r) => s + (r.furnmart_stmt ?? 0), 0),
    afritec:  mgtEmpRows.reduce((s, r) => s + (r.afritec_stmt  ?? 0), 0),
    topline:  mgtEmpRows.reduce((s, r) => s + (r.topline_stmt  ?? 0), 0),
    cb:       mgtEmpRows.reduce((s, r) => s + (r.cb_stmt       ?? 0), 0),
    bodulo:   mgtEmpRows.reduce((s, r) => s + (r.bodulo_stmt   ?? 0), 0),
    pension:  mgtEmpRows.reduce((s, r) => s + (r.pension_stmt  ?? 0), 0),
  };

  // Code index for CFEM's own report lines — used only as a FALLBACK when name resolution
  // fails outright, never to override a name match. CFEM's own report isn't fully self-
  // consistent: one CB Stores line lists "MRS D FRENCH" (Diane) tagged with code "FRE002",
  // which actually belongs to James French in the DB (Diane's real code is "FRE001") —
  // trusting code over name here would misattribute Diane's deduction to James. Name
  // (surname + first-initial, see matchCfeEmployee below) stays authoritative.
  const cfeCodeIndex = new Map<string, Employee>();
  cfeEmployees.forEach(e => { if (e.employee_code) cfeCodeIndex.set(e.employee_code.toUpperCase(), e); });

  // Requires the SURNAME to appear as a token AND the first name's initial to match — not
  // just any single shared token. Pure "any token" matching (an earlier version) produced
  // false positives on real July data: a different CSL employee named "Dorcus" (matched CFE's
  // Dorcus Shamukuni on first name alone) and a different CSL employee surnamed "Nkwazi"
  // (matched CFE's Thomas Nkwazi on surname alone). Surname + initial correctly rejects both
  // while still linking CFEM's initials-only report names ("MR B.A. BAAKILE", initial B) to
  // CSL's full-name statement lines ("BABOLOKI BAAKILE", also initial B).
  function matchCfeEmployee(name: string): Employee | undefined {
    const tokens = nameTokens(name);
    if (!tokens.length) return undefined;
    for (const e of cfeEmployees) {
      const surnameTokens = nameTokens(e.surname);
      if (!surnameTokens.some(st => tokens.includes(st))) continue;
      const firstInitial = nameTokens(e.first_name)[0]?.[0];
      // Excludes the matched surname token(s) from the initial check — otherwise a
      // surname that happens to start with the same letter as the required first
      // initial trivially "passes" on its own, with no real first-name token involved
      // at all. Confirmed live: NL's own "MODIMOOSI BAAKILE" (a real NL employee,
      // unrelated to CFEM's Baboloki Baakile) satisfied the old unguarded check purely
      // because "BAAKILE" itself starts with "B", the same initial as "Baboloki" —
      // wrongly moving her pension contribution onto CFEM's books during the NL pension
      // cross-hotel check. Same "exclude the surname token from the initial check"
      // pattern already used by matchPayrollLineForIncrease on the Employees tab.
      const nonSurnameTokens = tokens.filter(t => !surnameTokens.includes(t));
      if (!firstInitial || nonSurnameTokens.some(t => t[0] === firstInitial)) return e;
    }
    return undefined;
  }

  // CSL's and NL's own pension schedules can carry a genuine CFE Management employee
  // (confirmed live on NL: MOJ001/PHO001/TSH001/TSH002), but matching those lines by
  // employee code ALONE is unsafe here — unlike CFEM's own report (where code drift is
  // the exception matchCfeEmployee's code fallback exists for), CSL's own auto-generated
  // codes (makeSyntheticCode: surname+first-name initials) routinely COLLIDE with
  // CFEM's unrelated codes by pure coincidence. Confirmed live: CSL's own pension
  // schedule has SAN001/MAK001/THA001/BAA001 too, but they're real CSL employees
  // (Dikeledi Sanyumba, Mary Makina, Olopeng Thapelo, Dennis Baani) — not CFE Management
  // — so matching by code there would wrongly strip real CSL staff out of CSL's own
  // pension total. matchCfeEmployee's surname+initial rule already rejects all four.
  // PHO001 is the one confirmed exception the generic rule can't catch: NL's schedule
  // spells her first name as the nickname "Tiny" instead of her DB first name
  // "Boikhutso" (initial T vs B), failing the initial check even though she's genuinely
  // CFE Management — a one-employee override, not a reason to loosen the generic rule.
  const PENSION_NICKNAME_OVERRIDES: Record<string, string> = { 'TINY PHOFU': 'PHO001' };
  function isEmbeddedCfePensionLine(line: { empCode: string; name: string }): boolean {
    if (matchCfeEmployee(line.name)) return true;
    const normName = line.name.trim().toUpperCase().replace(/\s+/g, ' ');
    return PENSION_NICKNAME_OVERRIDES[normName] === line.empCode.toUpperCase();
  }

  // Name first (authoritative — see note above), code only as a fallback if the name
  // doesn't resolve to anyone at all.
  function resolveCfemLine(l: ReconLine): Employee | undefined {
    const byName = matchCfeEmployee(l.name);
    if (byName) return byName;
    return l.empCode ? cfeCodeIndex.get(l.empCode.toUpperCase()) : undefined;
  }

  // For CFE lines embedded in CSL's/NL's OWN vendor statements. Name first; then the
  // line's code against the CFE roster, but only when the line also shares at least one
  // name token (surname or first name) with that CFE employee. A bare code match is unsafe
  // because CSL's own codes coincidentally collide with CFEM's (SAN001 Sanyumba, MAK001
  // Makina, THA001 Thapelo, BAA001 Baani share no name with their CFE namesakes). Needed
  // for Nov 2026 Bodulo: NL's file gives surnames only ("PHOFU", "MOJEWA", "TSHEKEDI" —
  // no initial to check), and CSL lists MIL001 as "Neo Glendah Mpofu" (roster: Neo Millan).
  function resolveEmbeddedCfeLine(l: ReconLine): Employee | undefined {
    const byName = matchCfeEmployee(l.name);
    if (byName) return byName;
    const emp = l.empCode ? cfeCodeIndex.get(l.empCode.toUpperCase()) : undefined;
    if (!emp) return undefined;
    const lineTokens = nameTokens(l.name);
    const empTokens = [...nameTokens(emp.surname), ...nameTokens(emp.first_name ?? '')];
    return empTokens.some(t => lineTokens.includes(t)) ? emp : undefined;
  }

  // Reverse lookup for the Management (CFE) section on CSL's/NL's own tab: given an
  // already-resolved CFE employee and a vendor, find their amount on CFEM's OWN report
  // (cfemForMgt, loaded for the same period) — same resolveCfemLine matching, just
  // searched from the employee side instead of iterating CFEM's report lines directly.
  function cfemReportAmountFor(emp: Employee | undefined, vendorType: 'furnmart' | 'afritec' | 'topline' | 'cbstores' | 'bodulo' | 'pension'): number | null {
    if (!emp) return null;
    const stmt = cfemForMgt.statements[vendorType];
    if (!stmt) return null;
    for (const l of stmt.lines) {
      if (resolveCfemLine(l)?.id === emp.id) return l.amount;
    }
    return null;
  }

  // Map vendor label → management amount so we can split summary rows
  const VENDOR_MGT: Record<string, number> = {
    'Furnmart':       mgtVendorTotals.furnmart,
    'Afritec Loans':  mgtVendorTotals.afritec,
    'CB Stores':      mgtVendorTotals.cb,
    'Topline':        mgtVendorTotals.topline,
    'Bodulo Funeral': mgtVendorTotals.bodulo,
    'Total Loans':    mgtVendorTotals.afritec + mgtVendorTotals.topline,
    'Pension':        mgtVendorTotals.pension,
  };

  // Expand each vendor summary row: when management amounts exist, split into
  // a staff sub-row (stmt vs payroll → should reconcile) + a management sub-row
  // (stmt only — CFE payroll is separate). The staff stmt already excludes mgmt.
  const expandedSummaryRows: SummaryRow[] = [];
  for (const row of summaryRows) {
    const mgtAmt = row.isCombined ? 0 : (VENDOR_MGT[row.label] ?? 0);
    if (mgtAmt > 0) {
      const staffStmt = row.stmt - mgtAmt;
      expandedSummaryRows.push({
        ...row,
        stmt: staffStmt,
        pay: row.pay,
        diff: row.pay != null ? staffStmt - row.pay : null,
      });
      expandedSummaryRows.push({ label: row.label, stmt: mgtAmt, pay: null, diff: null, isMgmt: true });
    } else {
      expandedSummaryRows.push(row);
    }
  }

  // ── CFE cross-reference (CFEM tab only) ──────────────────────────────────
  // Diffs CFEM's own combined deductions report against whatever CFE-employee
  // lines are mixed into CSL's/NL's own shared vendor statements for the same
  // period — the actual "merge the cross reference" ask, not just a viewer.
  const CFEM_VENDOR_LABELS: Record<CfeVendorType, string> = {
    furnmart: 'Furnmart', afritec: 'Afritec', topline: 'Topline', cbstores: 'CB Stores', bodulo: 'Bodulo / Afri Insurance',
  };
  interface CfeCrossCheckRow {
    type: CfeVendorType;
    label: string;
    cfemTotal: number;
    embeddedTotal: number;
    diff: number;
    details: Array<{ name: string; cfemAmount: number | null; embeddedAmount: number | null }>;
  }
  const cfeCrossCheck: CfeCrossCheckRow[] = isCfem ? (Object.keys(CFEM_VENDOR_LABELS) as CfeVendorType[])
    .filter(type => cfemStatements[type] || csnStmtsForCfe.CSL[type] || csnStmtsForCfe.NL[type])
    .map(type => {
      const cfemLines = cfemStatements[type]?.lines ?? [];
      const embeddedLines: ReconLine[] = [];
      (['CSL', 'NL'] as const).forEach(code => {
        const stmt = csnStmtsForCfe[code][type];
        if (!stmt) return;
        [...stmt.lines, ...stmt.unmatchedLines].forEach(l => {
          if (resolveEmbeddedCfeLine(l)) embeddedLines.push(l);
        });
      });
      // Resolve each line to the CFE employee it represents (via the same token-overlap
      // match), so "MR B.A. BAAKILE" (CFEM's own report, initials) and "BABOLOKI BAAKILE"
      // (CSL's statement, full name) are recognised as the same person by identity —
      // comparing raw name strings here would wrongly list him as unmatched on both sides.
      const cfemByEmp = new Map<string, ReconLine>();
      cfemLines.forEach(l => { const emp = resolveCfemLine(l); if (emp) cfemByEmp.set(emp.id, l); });
      const embeddedByEmp = new Map<string, ReconLine>();
      embeddedLines.forEach(l => { const emp = resolveEmbeddedCfeLine(l); if (emp) embeddedByEmp.set(emp.id, l); });

      // Every CFE employee appearing on either side, for a full side-by-side table.
      const allEmpIds = new Set([...cfemByEmp.keys(), ...embeddedByEmp.keys()]);
      const details = [...allEmpIds].map(id => {
        const cfeEmp = cfeEmployees.find(e => e.id === id);
        return {
          name: cfeEmp ? `${cfeEmp.surname}, ${cfeEmp.first_name}` : (cfemByEmp.get(id) ?? embeddedByEmp.get(id))!.name,
          cfemAmount: cfemByEmp.get(id)?.amount ?? null,
          embeddedAmount: embeddedByEmp.get(id)?.amount ?? null,
        };
      }).sort((a, b) => a.name.localeCompare(b.name));

      return {
        type,
        label: CFEM_VENDOR_LABELS[type],
        cfemTotal: cfemLines.reduce((s, l) => s + l.amount, 0),
        embeddedTotal: embeddedLines.reduce((s, l) => s + l.amount, 0),
        diff: cfemLines.reduce((s, l) => s + l.amount, 0) - embeddedLines.reduce((s, l) => s + l.amount, 0),
        details,
      };
    }) : [];

  // Pension (CFEM only) — two genuinely separate CFEM uploads: the fund
  // administrator's own Schedule (pensionStmt) and CFEM's own payroll pension
  // deductions report (pensionDeductionsStmt). Both use the same employee-code
  // scheme (CFEM's own systems), so matched by code alone — every employee
  // appearing on either side gets a row, with a null on whichever side is missing
  // so a genuine gap is visible rather than silently dropped.
  //
  // A handful of CFE Management employees (confirmed live: MOJ001, PHO001, TSH001,
  // TSH002) are NOT on CFEM's own Pension Schedule at all — they're embedded in NL's
  // own pension schedule instead, the same "mixed into a shared hotel's statement"
  // pattern the other 5 vendors already have (see the CFE Cross-Reference above), just
  // for pension specifically it's CSL's/NL's own Pension Schedule upload rather than a
  // combined third-party statement. Embedded lines are pulled in here (CSL checked too,
  // for symmetry, even though only NL has been confirmed so far) and merged into the
  // schedule side, matched via isEmbeddedCfePensionLine (name-based — see its comment
  // above for why code-only matching is unsafe here specifically: CSL's own auto-
  // generated codes genuinely collide with unrelated CFE codes).
  interface PensionCrossCheckRow {
    empCode: string; name: string;
    scheduleAmount: number | null; payrollAmount: number | null; diff: number | null;
    scheduleSource: 'CFEM' | 'CSL' | 'NL' | null;
  }
  const embeddedScheduleLines: Array<ReconLine & { source: 'CSL' | 'NL' }> = isCfem
    ? (['CSL', 'NL'] as const).flatMap(hcode => {
        const stmt = csnStmtsForCfe[hcode].pension;
        if (!stmt) return [];
        return stmt.lines
          .filter(isEmbeddedCfePensionLine)
          .map(l => ({ ...l, source: hcode }));
      })
    : [];
  const pensionCrossCheck: PensionCrossCheckRow[] =
    isCfem && pensionDeductionsStmt && (pensionStmt || embeddedScheduleLines.length > 0) ? (() => {
      const scheduleByCode = new Map<string, { amount: number; name: string; source: 'CFEM' | 'CSL' | 'NL' }>();
      (pensionStmt?.lines ?? []).forEach(l => scheduleByCode.set(l.empCode, { amount: l.amount, name: l.name, source: 'CFEM' }));
      embeddedScheduleLines.forEach(l => {
        if (!scheduleByCode.has(l.empCode)) scheduleByCode.set(l.empCode, { amount: l.amount, name: l.name, source: l.source });
      });
      const payrollByCode = new Map(pensionDeductionsStmt.lines.map(l => [l.empCode, l]));
      const allCodes = new Set([...scheduleByCode.keys(), ...payrollByCode.keys()]);
      return [...allCodes].map(code => {
        const sched = scheduleByCode.get(code);
        const pay = payrollByCode.get(code);
        return {
          empCode: code,
          name: sched?.name || pay?.name || code,
          scheduleAmount: sched?.amount ?? null,
          payrollAmount: pay?.amount ?? null,
          diff: sched != null && pay != null ? sched.amount - pay.amount : null,
          scheduleSource: sched?.source ?? null,
        };
      }).sort((a, b) => a.name.localeCompare(b.name));
    })() : [];
  // EE-only on both sides (Member + AVC vs the report's EMP.AMOUNT). Embedded CSL/NL lines
  // are added ONLY for codes not already on CFEM's own schedule — the same de-duplication the
  // detail table uses. CFEM's Nov 2026 schedule lists every CFE employee itself, so adding
  // the embedded lines unconditionally double-counted ~P13,817 against the report.
  const cfemScheduleCodes = new Set((pensionStmt?.lines ?? []).map(l => l.empCode));
  const pensionScheduleTotal = (pensionStmt?.total ?? 0) + embeddedScheduleLines
    .filter((l, i, arr) => !cfemScheduleCodes.has(l.empCode) && arr.findIndex(x => x.empCode === l.empCode) === i)
    .reduce((s, l) => s + l.amount, 0);

  // ── Employees tab: Increase List cross-referenced against this period's Payroll
  // Spreadsheet upload (CSL only — NL's reconciliation was completed in August 2026) ──
  // Replaces the earlier month-to-month payroll comparison (Basic Salary Mismatch /
  // New Appointments / Terminations) entirely — per explicit instruction, this is now
  // the one table for the Employees tab: Name, Increase File - Current Salary, Payroll
  // Upload - New Basic Salary, Increase File - New Gross Salary, Flag Differences.
  // FTC payroll lines have no real employee code — parseFtcPayrollXls stores
  // nameKey(name) in empCode purely for matching. Those rows are listed in their own
  // Fixed Term section below permanent staff, with Code shown as "—".
  function isFtcPayrollLine(l: PayrollLine): boolean {
    return !l.empCode || l.empCode === nameKey(l.name);
  }

  interface MergedIncreaseRow {
    name: string;        // "Surname FirstName" — identity used for approvalKey/commit matching
    surname: string; firstName: string;
    isFtc: boolean;
    empCode: string;
    listCurrent: number; payrollNewBasic: number | null; listNew: number;
    matched: boolean; ambiguous: boolean;
    flag: 'applied' | 'pending' | 'mismatch' | 'unmatched' | 'ambiguous';
  }
  // Two-pass, same pattern as the CFE Management matchCfeEmployee() above: an exact
  // name match (nameKey — full token-set equality) first, since the increase list's
  // First Name field sometimes carries only a nickname/middle name rather than the
  // payroll's full given name (confirmed live: increase list "Chiziyo, Chibi" vs
  // payroll "MRS MAVIS CHIBI CHIZIYO" — exact match fails on the missing "Mavis").
  // Falls back to surname-token + first-initial matching, excluding the surname token
  // itself from the initial check (otherwise a surname that happens to start with the
  // same letter as the target's first initial creates a false match — confirmed live:
  // "Kamwi, Kahimbi" matching "MR BOTSHELO KAMWI" purely because "KAMWI" starts with K).
  // If more than one payroll line still matches after that (two people, same surname
  // AND same first initial — confirmed live for "Matengu"), the match is left ambiguous
  // rather than guessed, so a salary is never silently attributed to the wrong person.
  function matchPayrollLineForIncrease(r: IncreaseRow, payrollLines: PayrollLine[]): { line: PayrollLine | null; ambiguous: boolean } {
    const exact = payrollLines.find(l => nameKey(l.name) === nameKey(`${r.surname} ${r.firstName}`));
    if (exact) return { line: exact, ambiguous: false };

    const surnameToken = nameTokens(r.surname)[0];
    if (!surnameToken) return { line: null, ambiguous: false };
    const sameSurname = payrollLines.filter(l => nameTokens(l.name).includes(surnameToken));
    // Full first-name token first: payroll often carries an extra given name the list
    // omits (confirmed live: list "Matengu, Mary" vs payroll "MISS IWUZE MARY MATENGU"),
    // and an initial-only check can't tell her apart from "MPHO MATENGU".
    const firstTokens = nameTokens(r.firstName);
    if (firstTokens.length) {
      const byFullName = sameSurname.filter(l =>
        nameTokens(l.name).filter(t => t !== surnameToken).some(t => firstTokens.includes(t)));
      if (byFullName.length === 1) return { line: byFullName[0], ambiguous: false };
    }
    const firstInitial = firstTokens[0]?.[0];
    const candidates = sameSurname.filter(l => {
      const rest = nameTokens(l.name).filter(t => t !== surnameToken);
      return !firstInitial || rest.some(t => t[0] === firstInitial);
    });
    if (candidates.length === 1) return { line: candidates[0], ambiguous: false };
    return { line: null, ambiguous: candidates.length > 1 };
  }
  // Flag Differences: payroll's Basic is checked against BOTH the list's Current and
  // New figure — confirmed live that for the period being viewed, payroll's own Basic
  // already equals the list's New Gross for most matched employees (the increase is
  // already keyed into payroll), so "applied" is the common/expected case, not an
  // anomaly. "mismatch" is the one that needs attention: payroll's Basic matches
  // neither the list's Current nor New figure at all.
  function buildMergedIncreaseTable(rows: IncreaseRow[], payrollLines: PayrollLine[]): MergedIncreaseRow[] {
    return permanentThenFtc([...rows]
      .sort((a, b) => a.surname.toLowerCase().localeCompare(b.surname.toLowerCase()))
      .map(r => {
        const { line: p, ambiguous } = matchPayrollLineForIncrease(r, payrollLines);
        const payrollNewBasic = p ? p.basic : null;
        let flag: MergedIncreaseRow['flag'];
        if (ambiguous) flag = 'ambiguous';
        else if (!p) flag = 'unmatched';
        else if (Math.abs(payrollNewBasic! - r.newGross) <= 0.5) flag = 'applied';
        else if (Math.abs(payrollNewBasic! - r.currentGross) <= 0.5) flag = 'pending';
        else flag = 'mismatch';
        const isFtc = !!p && isFtcPayrollLine(p);
        return {
          name: `${r.surname} ${r.firstName}`.trim(),
          surname: r.surname, firstName: r.firstName,
          isFtc,
          empCode: p && !isFtc ? p.empCode : '',
          listCurrent: r.currentGross, payrollNewBasic, listNew: r.newGross,
          matched: !!p, ambiguous, flag,
        };
      }));
  }
  const mergedIncreaseTableByHotel = Object.fromEntries(
    INCREASE_LIST_HOTELS.map(h => [h, buildMergedIncreaseTable(increaseListByHotel[h], termPayrollByHotel[h].current)])
  ) as Record<PayrollReconHotel, MergedIncreaseRow[]>;

  // ── NL's Employees tab: month-to-month payroll comparison (restored 2026-09-22) ──
  // Matched by name, not employee code — a hotel's payroll provider can change code
  // formats between periods (observed for NL: "NL0020"-style in one month, "BAB001"
  // mnemonic-style the next), which would otherwise make every employee look like a
  // termination/new-appointment even though nothing actually changed. Compares this
  // period's payroll upload against the PREVIOUS period's payroll upload only — never
  // against the employees table, which stays static regardless of how many payroll-only
  // months are uploaded and would just re-flag the same people every month.
  // These payroll files give one combined name field ("Mr XXX Surname") — the last
  // whitespace-separated word is taken as the surname for alphabetical sorting, since
  // there's no separate surname column to sort on directly.
  function surnameKey(name: string): string {
    const words = name.trim().split(/\s+/);
    return (words[words.length - 1] ?? '').toLowerCase();
  }
  function bySurname<T extends { name: string }>(rows: T[]): T[] {
    return [...rows].sort((a, b) => surnameKey(a.name).localeCompare(surnameKey(b.name)));
  }
  // Display-only reordering — moves the last word (surname) to the front, e.g.
  // "MR GODFREY DIILE" -> "DIILE, MR GODFREY". Matching/sorting still use the
  // original name via nameKey()/surnameKey() above; this only affects what's shown.
  function surnameFirst(name: string): string {
    const words = name.trim().split(/\s+/);
    if (words.length < 2) return name;
    const surname = words.pop();
    return `${surname}, ${words.join(' ')}`;
  }

  // One row per employee — the union of last period's and this period's payroll
  // (like CSL's merged Increase List table, but comparing prior-month payroll against
  // this month's uploaded payroll schedule instead of an Increase List). `prevBasic`
  // is null for a brand-new appointment (no prior-period line); `currBasic` is null
  // for someone missing this period (a termination or an omission to chase up).
  // `balances` is true only when both sides exist and agree within 0.5 — everything
  // else (new / missing / a genuine amount change) is a Mismatch, per instruction.
  interface NlEmployeeRow {
    name: string; surname: string; firstName: string; empCode: string;
    isFtc: boolean;
    prevBasic: number | null; currBasic: number | null;
    category: ReconApprovalCategory;
    balances: boolean;
    reason: 'new' | 'missing' | 'amount_changed' | null;
  }
  // RULE: the Employees tab always cross-checks this period's payroll upload against the
  // CURRENT employee list (active employees + their latest basic salary on record) — never
  // against last month's payroll file. Approved changes are committed straight to the
  // employee list, so the list on record IS the prior month for next period's check.
  //
  // Matching: employee code first (permanent lines only — FTC lines carry nameKey(name)
  // as a placeholder code), then exact name, then same surname + a shared first-name
  // token (single candidate only) so an added/dropped middle name still matches.
  function matchEmployeeOnRecord(line: PayrollLine, pool: EmployeeOnRecord[]): EmployeeOnRecord | undefined {
    if (!isFtcPayrollLine(line)) {
      const code = line.empCode.toUpperCase();
      const byCode = pool.find(p => p.emp.employee_code?.toUpperCase() === code);
      if (byCode) return byCode;
    }
    const k = nameKey(line.name);
    const exact = pool.find(p => nameKey(`${p.emp.surname} ${p.emp.first_name ?? ''}`) === k);
    if (exact) return exact;
    const tokens = nameTokens(line.name);
    const candidates = pool.filter(p => {
      const sur = nameTokens(p.emp.surname);
      if (!sur.length || !sur.every(t => tokens.includes(t))) return false;
      const rest = tokens.filter(t => !sur.includes(t));
      return nameTokens(p.emp.first_name ?? '').some(t => rest.includes(t));
    });
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  function buildNlEmployeesTable(state: TermPayrollState): NlEmployeeRow[] {
    const pool = [...state.employeesOnRecord];
    const rows: NlEmployeeRow[] = [];
    const recordRow = (p: EmployeeOnRecord) => ({
      name: `${p.emp.surname} ${p.emp.first_name ?? ''}`.trim(),
      surname: p.emp.surname, firstName: p.emp.first_name ?? '',
      empCode: p.emp.employee_code ?? '', isFtc: p.emp.grade_label === 'Fixed Term',
    });
    for (const line of state.current) {
      const m = matchEmployeeOnRecord(line, pool);
      if (m) {
        pool.splice(pool.indexOf(m), 1);
        const balances = m.basic != null && Math.abs(line.basic - m.basic) <= 0.5;
        rows.push({
          ...recordRow(m),
          prevBasic: m.basic, currBasic: line.basic,
          category: 'basic_mismatch', balances, reason: balances ? null : 'amount_changed',
        });
      } else {
        // Not on the employee list — a new appointment. splitNameForNewEmployee() strips
        // any salutation and splits the payroll file's combined name field.
        const { surname, firstName } = splitNameForNewEmployee(line.name);
        const isFtc = isFtcPayrollLine(line);
        rows.push({
          name: line.name, surname, firstName, empCode: isFtc ? '' : line.empCode, isFtc,
          prevBasic: null, currBasic: line.basic,
          category: 'new_appointment', balances: false, reason: 'new',
        });
      }
    }
    // On the employee list but not on this period's payroll — possible termination.
    for (const p of pool) {
      rows.push({
        ...recordRow(p),
        prevBasic: p.basic, currBasic: null,
        category: 'termination', balances: false, reason: 'missing',
      });
    }
    rows.sort((a, b) => a.surname.localeCompare(b.surname));
    return permanentThenFtc(rows);
  }

  // Permanent staff (real employee code) first, Fixed Term below — each group keeps
  // its existing surname order.
  function permanentThenFtc<T extends { isFtc: boolean }>(rows: T[]): T[] {
    return [...rows.filter(r => !r.isFtc), ...rows.filter(r => r.isFtc)];
  }

  const nlEmployeesTableByHotel = Object.fromEntries(
    PAYROLL_RECON_HOTELS.map(h => [h, buildNlEmployeesTable(termPayrollByHotel[h])])
  ) as Record<PayrollReconHotel, NlEmployeeRow[]>;

  // Employees tab tracks whichever of CSL/NL is the currently-selected hotel pill.
  // Falls back to CSL if some other hotel is selected (the tab button itself is only
  // shown for CSL/NL, so this only matters transiently). CSL shows the Increase List
  // cross-reference; NL shows the month-to-month payroll comparison above.
  const employeesActiveHotel: PayrollReconHotel =
    hotel?.short_code === 'NL' ? 'NL' : 'CSL';
  const isIncreaseListPeriod = year === INCREASE_LIST_PERIOD.year && month === INCREASE_LIST_PERIOD.month;
  // "NL view" = the default month-to-month payroll comparison, used by both hotels
  // outside the Increase List period.
  const isNlEmployeesView = !isIncreaseListPeriod;
  const activeMergedIncreaseTable = mergedIncreaseTableByHotel[employeesActiveHotel] ?? [];
  const activeNlEmployeesTable = nlEmployeesTableByHotel[employeesActiveHotel];
  const activeTermPayrollForEmployees = termPayrollByHotel[employeesActiveHotel];

  const employeesTabBadgeCount = isNlEmployeesView
    ? activeNlEmployeesTable.length
    : activeMergedIncreaseTable.length;

  const visibleApprovalKeys = isNlEmployeesView
    ? activeNlEmployeesTable.map(r => approvalKey(r.category, r.name))
    : activeMergedIncreaseTable.map(r => approvalKey('basic_mismatch', r.name));
  const tickedApprovalCount = visibleApprovalKeys.filter(k => approvalTicks[k]).length;

  // Last-submitted state per row, keyed the same way as approvalTicks — drives both the
  // per-name "Confirmed" badge and whether the Submit button reads "Submitted" (in sync
  // with what's persisted) vs. "Submit (X of Y ticked)" (local ticks have diverged since
  // the last submit, e.g. a new tick or untick that hasn't been saved yet).
  const approvalByKey = new Map(employeeApprovals.map(a => [approvalKey(a.category, a.employee_name), a]));
  const isSubmittedInSync = visibleApprovalKeys.length > 0 && visibleApprovalKeys.every(k => {
    const persisted = approvalByKey.get(k);
    return !!persisted?.submitted_at && !!persisted.approved === !!approvalTicks[k];
  });

  // Writes the CURRENT tick state for every row currently visible on the Employees tab to
  // recon_employee_approvals (upsert — ticked rows become approved:true, unticked rows
  // become approved:false, so un-ticking something previously submitted also persists).
  // Purely a staging record — nothing here touches the employees table.
  async function submitEmployeeApprovals() {
    if (!hotelId) return;
    setSubmittingApprovals(true);
    try {
      // NL's basic_mismatch detail always carries `listNew` too (equal to the new/current
      // basic to write) even though it isn't sourced from an Increase List —
      // commitEmployeeApprovals' basic_mismatch branch reads that one field regardless
      // of which hotel/view produced it. A `balances` row still commits its own
      // (unchanged) basic_salary — harmless, since it's writing the same figure back.
      const rows = isNlEmployeesView
        ? activeNlEmployeesTable.map(r => ({
            category: r.category, name: r.name, code: r.empCode,
            detail: r.category === 'new_appointment'
              ? { basic: r.currBasic ?? 0, isFtc: r.isFtc ? 1 : 0 }
              : r.category === 'termination'
              ? { basic: r.prevBasic ?? 0 }
              : { prevBasic: r.prevBasic ?? 0, currBasic: r.currBasic ?? 0, diff: (r.currBasic ?? 0) - (r.prevBasic ?? 0), listNew: r.currBasic ?? 0 },
          }))
        : activeMergedIncreaseTable.map(r => ({
            category: 'basic_mismatch' as ReconApprovalCategory, name: r.name, code: r.empCode,
            detail: { listCurrent: r.listCurrent, payrollNewBasic: r.payrollNewBasic, listNew: r.listNew, flag: r.flag },
          }));
      const payload = rows.map(r => ({
        hotel_id: hotelId,
        period_year: year,
        period_month: month,
        category: r.category,
        employee_name: r.name,
        employee_code: r.code || null,
        detail: r.detail,
        approved: !!approvalTicks[approvalKey(r.category, r.name)],
        submitted_at: new Date().toISOString(),
        submitted_by: username,
        updated_at: new Date().toISOString(),
      }));
      if (payload.length === 0) return;
      const { data } = await supabase
        .from('recon_employee_approvals')
        .upsert(payload, { onConflict: 'hotel_id,period_year,period_month,category,employee_name' })
        .select();
      if (data) setEmployeeApprovals(data as ReconEmployeeApproval[]);
    } finally {
      setSubmittingApprovals(false);
    }
  }

  // Splits a raw payroll name into { surname, firstName } for a new employees row —
  // inherently a guess (payroll files store names inconsistently: "Title First Last",
  // "Last First", multiple middle names). Convention: strip any salutation, treat the
  // LAST word as surname, everything before it as first name. Shown in the commit
  // confirmation popup so an admin gets one last look before it's actually written.
  function splitNameForNewEmployee(raw: string): { surname: string; firstName: string } {
    const tokens = nameTokens(raw);
    const toTitle = (s: string) => s.split(' ').filter(Boolean).map(w => w.charAt(0) + w.slice(1).toLowerCase()).join(' ');
    if (tokens.length === 0) return { surname: raw.trim() || 'Unknown', firstName: '' };
    if (tokens.length === 1) return { surname: toTitle(tokens[0]), firstName: '' };
    return { surname: toTitle(tokens[tokens.length - 1]), firstName: toTitle(tokens.slice(0, -1).join(' ')) };
  }

  const pendingCommitApprovals = employeeApprovals.filter(a => a.approved && !a.committed_at);

  // Admin-only. Resolves each approved row to an existing employee (code first, then name)
  // and writes directly to employees/salary_records — no re-flagging, per instruction this
  // is a straight update/override. Only ever touches CSL/NL, matching this tab's scope.
  async function commitEmployeeApprovals() {
    if (userRole !== 'admin' || !hotelId || pendingCommitApprovals.length === 0) return;
    setCommittingApprovals(true);
    try {
      const { data: existingEmps } = await supabase.from('employees').select('*').eq('hotel_id', hotelId);
      const empList = (existingEmps ?? []) as Employee[];
      const codeMap = new Map(empList.filter(e => e.employee_code).map(e => [e.employee_code!.toUpperCase(), e]));
      const nameMap = new Map(empList.map(e => [nameKey(`${e.surname} ${e.first_name}`), e]));
      function resolve(a: ReconEmployeeApproval): Employee | undefined {
        if (a.employee_code) {
          const byCode = codeMap.get(a.employee_code.toUpperCase());
          if (byCode) return byCode;
        }
        return nameMap.get(nameKey(a.employee_name));
      }

      const nowIso = new Date().toISOString();
      for (const a of pendingCommitApprovals) {
        if (a.category === 'termination') {
          const emp = resolve(a);
          if (emp) {
            await supabase.from('employees').update({ status: 'terminated', updated_at: nowIso }).eq('id', emp.id);
          }
        } else if (a.category === 'basic_mismatch') {
          const emp = resolve(a);
          const newBasic = a.detail?.listNew;
          if (emp && newBasic != null) {
            await supabase.from('salary_records').upsert(
              { employee_id: emp.id, period_year: a.period_year, period_month: a.period_month, basic_salary: newBasic },
              { onConflict: 'employee_id,period_year,period_month' },
            );
          }
        } else if (a.category === 'new_appointment') {
          const existing = resolve(a);
          if (!existing) {
            const { surname, firstName } = splitNameForNewEmployee(a.employee_name);
            const { data: newEmp } = await supabase.from('employees').insert({
              hotel_id: hotelId,
              employee_code: a.employee_code || null,
              surname,
              first_name: firstName,
              status: 'active',
              ...(a.detail?.isFtc ? { grade_label: 'Fixed Term' } : {}),
            }).select().single();
            const empId = (newEmp as any)?.id;
            if (empId && a.detail?.basic != null) {
              await supabase.from('salary_records').insert({
                employee_id: empId,
                period_year: a.period_year,
                period_month: a.period_month,
                basic_salary: a.detail.basic,
                allowances: {},
                total_earnings: a.detail.basic,
                tax_paye: 0, uif_employee: 0, medical_employee: 0, ancilla_employee: 0, provident_employee: 0, total_deductions: 0,
                uif_company: 0, medical_company: 0, provident_company: 0, sdl_company: 0, ancilla_company: 0, total_company_contrib: 0,
                total_payroll_burden: 0, total_cost: a.detail.basic,
                net_salary: a.detail.basic, ctc: a.detail.basic,
              });
            }
          }
        }
        await supabase.from('recon_employee_approvals').update({ committed_at: nowIso, committed_by: username }).eq('id', a.id);
      }

      const { data: refreshed } = await supabase
        .from('recon_employee_approvals').select('*')
        .eq('hotel_id', hotelId).eq('period_year', year).eq('period_month', month);
      setEmployeeApprovals((refreshed ?? []) as ReconEmployeeApproval[]);
      setShowCommitConfirm(false);
    } finally {
      setCommittingApprovals(false);
    }
  }

  // ── Consolidation (director bank-release sign-off) ────────────────────────
  function getConsolidationEntry(hotelCode: ConsolidationHotel, lineItem: LineItem) {
    return consolidationEntries.find(e => e.hotel_short_code === hotelCode && e.line_item === lineItem);
  }
  // CFEM's Net Salary is netted out entirely — never manual, never editable, always 0 —
  // since CFEM's payroll is confidential and must never surface in this shared view (unlike
  // Furnmart/Afritec/etc, CFEM has no deductions-report equivalent for salary that would
  // make a real figure safe to show here).
  const isCfemNetSalary = (hotelCode: ConsolidationHotel, lineItem: LineItem) =>
    hotelCode === 'CFEM' && lineItem === 'basic_salary';
  function consolidationIsManualSystem(hotelCode: ConsolidationHotel, lineItem: LineItem): boolean {
    if (isCfemNetSalary(hotelCode, lineItem)) return false;
    return consolidationSystem[hotelCode][lineItem] == null;
  }
  // Rounded to whole CENTS (2 decimals), not whole currency units — this tab is a
  // director-facing bank reconciliation, where a real few-cent gap (e.g. from a pension
  // AVC split) is exactly the kind of thing it exists to surface, not hide. Whole-unit
  // rounding (matching fmt()/fmtCurrency() elsewhere in the app, which never shows
  // cents) was previously used here too, which could either mask a genuine sub-Rand/
  // Pula discrepancy or manufacture a phantom ±1 "Balance Differential" out of pure
  // rounding noise. Diffs must be computed on these same cents-rounded values shown on
  // screen so a Bank figure keyed in to match System exactly always reads as ✓.
  function consolidationSystemValue(hotelCode: ConsolidationHotel, lineItem: LineItem): number {
    if (isCfemNetSalary(hotelCode, lineItem)) return 0;
    const auto = consolidationSystem[hotelCode][lineItem];
    if (auto != null) return Math.round(auto * 100) / 100;
    return Math.round((getConsolidationEntry(hotelCode, lineItem)?.system_amount ?? 0) * 100) / 100;
  }
  function consolidationBankValue(hotelCode: ConsolidationHotel, lineItem: LineItem): number {
    if (isCfemNetSalary(hotelCode, lineItem)) return 0;
    return Math.round((getConsolidationEntry(hotelCode, lineItem)?.bank_amount ?? 0) * 100) / 100;
  }

  // Month-over-month discrepancies only (new / missing / amount changed) — balancing
  // rows are left out. Permanent first, then Fixed Term, same order as on screen.
  async function handleExportEmployeeDiscrepancies() {
    const currLabel = `${MONTH_NAMES[month - 1]} ${year}`;
    const reasonLabel: Record<NonNullable<NlEmployeeRow['reason']>, string> = {
      new: 'New appointment (not on employee list)', missing: 'On employee list, missing from payroll', amount_changed: 'Amount changed',
    };
    const discrepancies = activeNlEmployeesTable.filter(r => !r.balances);
    const rows: Array<Array<string | number | null>> = discrepancies.map(r => [
      r.empCode || '—', r.surname, r.firstName, r.isFtc ? 'Fixed Term' : 'Permanent',
      r.prevBasic, r.currBasic,
      (r.currBasic ?? 0) - (r.prevBasic ?? 0),
      r.reason ? reasonLabel[r.reason] : '',
    ]);
    const totPrev = discrepancies.reduce((s, r) => s + (r.prevBasic ?? 0), 0);
    const totCurr = discrepancies.reduce((s, r) => s + (r.currBasic ?? 0), 0);
    rows.push(['Total', '', '', '', totPrev, totCurr, totCurr - totPrev, `${discrepancies.length} discrepancies`]);
    const sheet: ReportSheet = {
      name: `${employeesActiveHotel} Discrepancies`,
      headers: [
        'Code', 'Surname', 'First Name', 'Type',
        'Basic Salary — Employee List', `Basic Salary — Payroll ${currLabel}`, 'Difference', 'Reason',
      ],
      rows,
      isTotalsRow: rows.map((_, i) => i === rows.length - 1),
      numberFormat: '#,##0.00',
    };
    await exportReport(
      `${employeesActiveHotel} Employee Discrepancies`,
      `${employeesActiveHotel}_Employee_Discrepancies_${MONTH_NAMES[month - 1]}_${year}.xlsx`,
      [sheet],
    );
  }

  async function handleExportConsolidation() {
    const rows: Array<Array<string | number | null>> = [];
    // Same order as on screen: CSL, CFEM (reference only — System row, not summed), NL.
    for (const h of CONSOLIDATION_HOTELS) {
      const sysByLi = LINE_ITEMS.map(li => consolidationSystemValue(h, li));
      const totalSys = sysByLi.reduce((a, b) => a + b, 0);
      if (h === 'CFEM') {
        rows.push(['CFEM (reference only — included in CSL/NL)', 'System', ...sysByLi, totalSys]);
        continue;
      }
      const bankByLi = LINE_ITEMS.map(li => consolidationBankValue(h, li));
      const totalBank = bankByLi.reduce((a, b) => a + b, 0);
      rows.push([h, 'System', ...sysByLi, totalSys]);
      rows.push(['', 'Bank Upload', ...bankByLi, totalBank]);
      rows.push(['', 'Balance Differential', ...sysByLi.map((sys, i) => sys - bankByLi[i]), totalSys - totalBank]);
    }
    const grandSysByLi = LINE_ITEMS.map(li => CONSOLIDATION_BANK_HOTELS.reduce((s, h) => s + consolidationSystemValue(h, li), 0));
    const grandBankByLi = LINE_ITEMS.map(li => CONSOLIDATION_BANK_HOTELS.reduce((s, h) => s + consolidationBankValue(h, li), 0));
    const grandSys = grandSysByLi.reduce((a, b) => a + b, 0);
    const grandBank = grandBankByLi.reduce((a, b) => a + b, 0);
    rows.push(['Total', 'System', ...grandSysByLi, grandSys]);
    rows.push(['', 'Bank Upload', ...grandBankByLi, grandBank]);
    rows.push(['', 'Balance Differential', ...grandSysByLi.map((sys, i) => sys - grandBankByLi[i]), grandSys - grandBank]);

    const headers = [
      'Hotel', '',
      ...LINE_ITEMS.map(li => LINE_ITEM_LABELS[li]),
      'Total',
    ];
    const sheet: ReportSheet = {
      name: 'Consolidation',
      headers,
      rows,
      isTotalsRow: rows.map(r => r[0] === 'Total'),
      // Cents shown, not rounded to whole units — see fmtCents/consolidationSystemValue
      // above for why: this is a bank reconciliation, where a genuine few-cent gap is
      // exactly what it exists to surface.
      numberFormat: '#,##0.00',
    };
    await exportReport('Consolidation', `Consolidation_${MONTH_NAMES[month - 1]}_${year}.xlsx`, [sheet]);
  }

  // ── Render ────────────────────────────────────────────────────────────────

  if (loading) return <div className="p-8 text-muted-foreground">Loading…</div>;

  const years = [year - 1, year, year + 1];

  return (
    <div className="flex flex-col h-full">
      {/* ── Header ── */}
      <div className="border-b bg-white px-6 py-4">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-lg font-semibold text-foreground">Payroll Reconciliation</h1>

          {/* Hotel tabs */}
          <div className="flex gap-1 flex-wrap items-center">
            {hotels.map(h => (
              <button
                key={h.id}
                onClick={() => { setHotelId(h.id); if (tab === 'consolidation') setTab('upload'); }}
                className={`px-3 py-1 rounded text-sm font-medium transition-colors ${
                  tab !== 'consolidation' && h.id === hotelId
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted text-muted-foreground hover:bg-muted/80'
                }`}
              >
                {h.short_code}
              </button>
            ))}
            <span className="mx-1 h-5 w-px bg-border" />
            <button
              onClick={() => setTab('consolidation')}
              className={`px-3 py-1 rounded text-sm font-medium transition-colors ${
                tab === 'consolidation'
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-muted-foreground hover:bg-muted/80'
              }`}
            >
              Consolidation
            </button>
            {/* Commit — admin-only, applies only to CSL/NL (the Employees tab's scope).
                Lives here rather than inside the Employees tab content so it's always
                reachable regardless of which sub-tab is open. */}
            {userRole === 'admin' && (hotel?.short_code === 'CSL' || hotel?.short_code === 'NL') && (
              <button
                onClick={() => setShowCommitConfirm(true)}
                disabled={pendingCommitApprovals.length === 0 || committingApprovals}
                className="ml-1 px-3 py-1 rounded text-sm font-medium bg-red-700 text-white hover:bg-red-800 disabled:opacity-50"
              >
                Commit to HR List ({pendingCommitApprovals.length})
              </button>
            )}
          </div>

          {/* Status + workflow — right side */}
          <div className="flex items-center gap-2 ml-auto">
            {period && (
              <span className={`px-2 py-0.5 rounded text-xs font-semibold ${STATUS_COLORS[period.status]}`}>
                {STATUS_LABELS[period.status]}
              </span>
            )}
            {period && (
              <span className="text-sm text-muted-foreground">
                {MONTH_NAMES[month - 1]} {year}
              </span>
            )}

            {/* Workflow buttons */}
            {period?.status === 'open' && (
              <button
                onClick={() => updateStatus('submitted')}
                disabled={saving || (hotel?.short_code === 'CFEM' ? !cfemDeductionsUpload : !payrollUpload)}
                className="px-3 py-1 bg-blue-600 text-white rounded text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
              >
                Submit
              </button>
            )}
            {period?.status === 'submitted' && (
              <button
                onClick={() => updateStatus('approved')}
                disabled={saving}
                className="px-3 py-1 bg-green-700 text-white rounded text-sm font-medium hover:bg-green-800 disabled:opacity-50"
              >
                Approve
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Commit confirmation popup — lives at the top level (not nested in the Employees
          tab) since the Commit button that opens it is now in the header and reachable
          from any sub-tab. Secondary confirm/cancel before anything is written, per
          instruction — shows exactly what will change, including the surname/first-name
          split for new appointments (inherently a guess from a single payroll name
          column) so there's a last visual check before commit. */}
      {showCommitConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg shadow-xl max-w-2xl w-full max-h-[80vh] overflow-auto p-6">
            <h3 className="text-base font-semibold mb-1">Commit to HR List?</h3>
            <p className="text-sm text-muted-foreground mb-4">
              This writes directly to the employees table for {employeesActiveHotel} — new appointments are
              added, terminations are marked, basic salary changes are applied. This cannot be undone from here.
            </p>
            <div className="border rounded divide-y mb-4">
              {pendingCommitApprovals.map(a => (
                <div key={a.id} className="px-3 py-2 text-sm">
                  {a.category === 'new_appointment' && (() => {
                    const { surname, firstName } = splitNameForNewEmployee(a.employee_name);
                    return <>Add employee: <strong>{firstName} {surname}</strong> (code {a.employee_code || '—'}, basic {fmt(a.detail?.basic ?? 0, country)})</>;
                  })()}
                  {a.category === 'termination' && <>Mark terminated: <strong>{a.employee_name}</strong></>}
                  {a.category === 'basic_mismatch' && <>Update basic salary: <strong>{a.employee_name}</strong> → {fmt(a.detail?.listNew ?? 0, country)}</>}
                </div>
              ))}
            </div>
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setShowCommitConfirm(false)}
                disabled={committingApprovals}
                className="px-4 py-2 rounded text-sm font-medium border hover:bg-muted disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={commitEmployeeApprovals}
                disabled={committingApprovals}
                className="px-4 py-2 rounded text-sm font-medium bg-red-700 text-white hover:bg-red-800 disabled:opacity-50"
              >
                {committingApprovals ? 'Committing…' : 'Commit'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Tab nav — hidden while viewing Consolidation, which isn't hotel-scoped ── */}
      {tab !== 'consolidation' && (
        <div className="border-b bg-white px-6">
          <div className="flex gap-1">
            {(['upload', 'deductions'] as const).map(t => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors capitalize ${
                  tab === t ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                {t === 'deductions' ? 'Deductions Check' : 'Upload'}
              </button>
            ))}
            {/* Employees applies to CSL and NL — CFE has no payroll upload to compare
                month-to-month, so it's excluded */}
            {(hotel?.short_code === 'CSL' || hotel?.short_code === 'NL') && (
              <button
                onClick={() => setTab('crossref')}
                className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
                  tab === 'crossref' ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                Employees
                {employeesTabBadgeCount > 0 && (
                  <span className="ml-1.5 bg-orange-100 text-orange-700 rounded-full px-1.5 text-xs">
                    {employeesTabBadgeCount}
                  </span>
                )}
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── Content ── */}
      <div className="flex-1 overflow-auto p-6">

        {/* ═════ UPLOAD TAB ═════ */}
        {tab === 'upload' && (
          <div className="max-w-3xl space-y-3">
            {/* Period selector */}
            <div className="flex items-center gap-3 rounded-lg border bg-white px-4 py-3 mb-2">
              <span className="text-sm font-medium text-muted-foreground">Uploading for</span>
              <select
                value={month}
                onChange={e => setMonth(Number(e.target.value))}
                className="border rounded px-3 py-1.5 text-sm font-medium focus:outline-none focus:ring-1 focus:ring-primary"
              >
                {MONTH_NAMES.map((m, i) => (
                  <option key={i} value={i + 1}>{m}</option>
                ))}
              </select>
              <select
                value={year}
                onChange={e => setYear(Number(e.target.value))}
                className="border rounded px-3 py-1.5 text-sm font-medium focus:outline-none focus:ring-1 focus:ring-primary"
              >
                {years.map(y => <option key={y} value={y}>{y}</option>)}
              </select>
              <span className="text-sm text-muted-foreground">— <strong>{hotel?.name}</strong></span>
            </div>

            {visibleUploadConfigs.map(cfg => {
              const existing = uploads.find(u => u.upload_type === cfg.type);
              return (
                <div
                  key={cfg.type}
                  className="flex items-center gap-4 rounded-lg border bg-white px-4 py-3"
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">{cfg.label}</span>
                      {cfg.required && <span className="text-xs text-red-500">required</span>}
                    </div>
                    <p className="text-xs text-muted-foreground">{cfg.desc}</p>
                  </div>

                  {existing ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-green-700 font-medium">✓ {existing.file_name}</span>
                      {existing.total_amount != null && (
                        <span className="text-xs text-muted-foreground">
                          {fmt(existing.total_amount, country)}
                        </span>
                      )}
                      {existing.row_count != null && (
                        <span className="text-xs text-muted-foreground">{existing.row_count} rows</span>
                      )}
                      <button
                        onClick={() => fileRefs.current[cfg.type]?.click()}
                        className="text-xs text-blue-600 hover:underline"
                        disabled={uploading === cfg.type}
                      >
                        Replace
                      </button>
                      <button
                        onClick={() => deleteUpload(existing.id)}
                        className="text-xs text-red-500 hover:underline"
                      >
                        Remove
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => fileRefs.current[cfg.type]?.click()}
                      disabled={uploading === cfg.type}
                      className="shrink-0 px-3 py-1.5 border rounded text-sm font-medium hover:bg-muted disabled:opacity-50"
                    >
                      {uploading === cfg.type ? 'Parsing…' : 'Upload'}
                    </button>
                  )}

                  <input
                    type="file"
                    accept={cfg.accept}
                    className="hidden"
                    ref={el => { fileRefs.current[cfg.type] = el; }}
                    onChange={e => {
                      const f = e.target.files?.[0];
                      if (f) handleUpload(cfg.type, f);
                    }}
                  />
                </div>
              );
            })}

            {/* Notes */}
            {period && (
              <div className="mt-6">
                <label className="block text-sm font-medium mb-1">Period Notes</label>
                <textarea
                  defaultValue={period.notes ?? ''}
                  onBlur={e => saveNotes(e.target.value)}
                  rows={3}
                  placeholder="Add any notes for this reconciliation period…"
                  className="w-full border rounded px-3 py-2 text-sm resize-none focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </div>
            )}
          </div>
        )}

        {/* ═════ DEDUCTIONS TAB ═════ */}
        {tab === 'deductions' && (
          <div className="space-y-6">
            {!hasAnyPayroll && !isCfem ? (
              <p className="text-muted-foreground text-sm">Upload a payroll spreadsheet first to enable cross-checks.</p>
            ) : !hasAnyPayroll && isCfem && !cfemParsed ? (
              <p className="text-muted-foreground text-sm">Upload the CFEM Deductions Summary first to enable cross-checks.</p>
            ) : (
              <>
                {/* Unmatched entries — truly absent from payroll (not resolved by code or name).
                    Only meaningful for CSL/NL, which have real payroll data to match against —
                    CFEM's own report has no unmatchedLines by construction. */}
                {!isCfem && (() => {
                  const truly = [
                    { stmt: furnmartStmt, label: 'Furnmart', resolved: resolvedFurnmart },
                    { stmt: afritecStmt,  label: 'Afritec',  resolved: resolvedAfritec },
                    { stmt: toplineStmt,  label: 'Topline',  resolved: resolvedTopline },
                    { stmt: cbStmt,       label: 'CB Stores',resolved: resolvedCb },
                    { stmt: boduloStmt,   label: 'Bodulo',   resolved: resolvedBodulo },
                    { stmt: pensionStmt,  label: 'Pension',  resolved: resolvedPension },
                  ].flatMap(({ stmt, label, resolved }) =>
                    (stmt?.unmatchedLines ?? [])
                      .filter(l => !resolved.has(nameKey(l.name)) && !empRowByNameKey.has(nameKey(l.name)))
                      .map(l => ({ label, line: l }))
                  );
                  if (!truly.length) return null;
                  return (
                    <div className="rounded border border-orange-200 bg-orange-50 p-4">
                      <p className="text-xs font-semibold text-orange-800 mb-2">
                        Unmatched statement entries (not found in payroll by code or name)
                      </p>
                      {truly.map(({ label, line }, i) => (
                        <div key={i} className="text-xs text-orange-700">
                          {label}: {line.name || '(no name)'} — {fmt(line.amount, country)}
                        </div>
                      ))}
                    </div>
                  );
                })()}

                {/* Statement total vs sum-of-lines mismatch — a file's declared total can
                    tie out to payroll (tick shown below) while its own per-employee rows
                    don't add up to that same total, meaning the Employee Detail table is
                    missing or misattributing a row somewhere in that vendor's file. */}
                {!isCfem && totalMismatches.length > 0 && (
                  <div className="rounded border border-red-200 bg-red-50 p-4">
                    <p className="text-xs font-semibold text-red-800 mb-2">
                      Statement total doesn't match its own employee lines — check this file for a missed/misparsed row
                    </p>
                    {totalMismatches.map((m, i) => (
                      <div key={i} className="text-xs text-red-700">
                        {m.label}: file total {fmt(m.declared, country)} vs sum of employee lines {fmt(m.fromLines, country)}
                        {' '}(gap {fmtDiff(m.gap, country)})
                      </div>
                    ))}
                  </div>
                )}

                {/* Summary cards — CSL/NL only. For CFEM, "Payroll" is meaningless (CFEM never
                    uploads salaries here) — its comparison lives entirely in the CFE
                    Cross-Reference section below, against CSL/NL's own statements. */}
                {!isCfem && summaryRows.length > 0 && (
                  <div>
                    <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
                      Summary — Statement vs Payroll
                    </h2>
                    <table className="text-sm border rounded overflow-hidden w-full max-w-2xl">
                      <thead>
                        <tr className="bg-[#1B3A5C] text-white">
                          <th className="px-4 py-2 text-left font-semibold">Vendor</th>
                          <th className="px-4 py-2 text-right font-semibold">Statement</th>
                          <th className="px-4 py-2 text-right font-semibold">Payroll</th>
                          <th className="px-4 py-2 text-right font-semibold">Difference</th>
                        </tr>
                      </thead>
                      <tbody>
                        {expandedSummaryRows.map((row, i) => (
                          <tr
                            key={`${row.label}-${row.isMgmt ? 'mgmt' : i}`}
                            className={`${row.isMgmt ? 'bg-teal-50/60' : row.isCombined ? '' : i % 2 === 0 ? 'bg-white' : 'bg-muted/20'} ${row.isCombined ? 'border-t border-muted' : ''}`}
                          >
                            <td className={`px-4 py-2 font-medium ${row.isCombined ? 'pl-8 text-muted-foreground italic text-xs' : ''} ${row.isMgmt ? 'pl-8 text-teal-700 text-sm font-normal' : ''}`}>
                              {row.isCombined
                                ? `↳ ${row.label}`
                                : row.isMgmt
                                  ? '↳ Mgmt (CFE)'
                                  : row.label}
                            </td>
                            <td className="px-4 py-2 text-right tabular-nums">{fmt(row.stmt, country)}</td>
                            <td className={`px-4 py-2 text-right tabular-nums ${row.isMgmt ? 'text-muted-foreground' : ''}`}>
                              {row.pay != null ? fmt(row.pay, country) : '—'}
                            </td>
                            <td className={`px-4 py-2 text-right tabular-nums ${row.diff != null ? diffClass(row.diff) : 'text-muted-foreground'}`}>
                              {row.diff != null ? fmtDiff(row.diff, country) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {expandedSummaryRows.some(r => r.diff != null && Math.abs(r.diff) > 0.01) && (
                      <p className="mt-2 text-xs text-orange-600">
                        Positive difference = statement amount exceeds payroll (potential under-capture). Negative = payroll exceeds statement.
                      </p>
                    )}
                  </div>
                )}

                {!isCfem && summaryRows.length === 0 && (
                  <p className="text-muted-foreground text-sm">
                    Upload at least one third-party statement (Furnmart, Afritec, Bodulo, etc.) to see the cross-check.
                  </p>
                )}

                {/* CFEM's primary cross-reference — its own report (the payroll-equivalent
                    source of truth for CFEM) vs the CFE-employee lines embedded in CSL's/NL's
                    own shared vendor statements. This replaces the generic Summary/Employee
                    Detail tables above (hidden for CFEM) since CFEM never has real "Payroll"
                    data in this system — this comparison is the real one. */}
                {isCfem && (
                  <div className="space-y-6">
                    <div>
                      <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-1">
                        Summary — CFEM Report vs CSL/NL Statements
                      </h2>
                      <p className="text-xs text-muted-foreground mb-3">
                        CFEM&apos;s deductions are mixed into CSL&apos;s and NL&apos;s shared vendor statements. This compares
                        CFEM&apos;s own report against the CFE-employee lines found in CSL&apos;s and NL&apos;s uploads for
                        {' '}{MONTH_NAMES[month - 1]} {year}.
                      </p>
                      {!csnStmtsForCfe.loaded ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                      ) : !cfemParsed ? (
                        <p className="text-sm text-muted-foreground">Upload the CFEM Deductions Summary to see this comparison.</p>
                      ) : cfeCrossCheck.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                          No matching vendor statements found on CSL/NL for this period yet.
                        </p>
                      ) : (
                        <>
                          <table className="text-sm border rounded overflow-hidden w-full max-w-2xl">
                            <thead>
                              <tr className="bg-[#1B3A5C] text-white">
                                <th className="px-4 py-2 text-left font-semibold">Vendor</th>
                                <th className="px-4 py-2 text-right font-semibold">CFEM Report</th>
                                <th className="px-4 py-2 text-right font-semibold">Found in CSL/NL</th>
                                <th className="px-4 py-2 text-right font-semibold">Difference</th>
                              </tr>
                            </thead>
                            <tbody>
                              {cfeCrossCheck.map((row, i) => (
                                <tr key={row.type} className={i % 2 === 0 ? 'bg-white' : 'bg-muted/20'}>
                                  <td className="px-4 py-2 font-medium">{row.label}</td>
                                  <td className="px-4 py-2 text-right tabular-nums">{fmt(row.cfemTotal, country)}</td>
                                  <td className="px-4 py-2 text-right tabular-nums">{fmt(row.embeddedTotal, country)}</td>
                                  <td className={`px-4 py-2 text-right tabular-nums ${diffClass(row.diff)}`}>{fmtDiff(row.diff, country)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>

                        </>
                      )}
                    </div>

                    {/* Pension — administered directly per hotel (never mixed into CSL/NL's
                        shared statements, unlike the vendors above), so it's checked against
                        CFEM's own second, separate upload instead: its payroll system's pension
                        deductions report. A handful of CFE Management employees sit on NL&apos;s
                        (or CSL&apos;s) own Pension Schedule instead of CFEM&apos;s — those are pulled in
                        automatically and flagged with a Found In column. Both statement sides are
                        genuine documents (not derived from confidential salary data), so — unlike
                        Consolidation&apos;s Net Salary — a full per-employee breakdown is shown here,
                        same as CSL/NL get for every other vendor. */}
                    {(pensionStmt || pensionDeductionsStmt || embeddedScheduleLines.length > 0) && (
                      <div>
                        <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-1">
                          Pension — Schedule vs Payroll Deductions
                        </h2>
                        <p className="text-xs text-muted-foreground mb-3">
                          Compares the fund administrator&apos;s Pension Schedule (CFEM&apos;s own, plus any CFE Management
                          lines found embedded in CSL&apos;s/NL&apos;s own schedule) against CFEM&apos;s payroll pension
                          deductions report for {MONTH_NAMES[month - 1]} {year}.
                        </p>
                        {!pensionDeductionsStmt || (!pensionStmt && embeddedScheduleLines.length === 0) ? (
                          <p className="text-sm text-muted-foreground">
                            Upload both the Pension Schedule (CFEM&apos;s, or check CSL/NL for embedded lines) and the
                            Pension Deductions (Payroll) report to see this comparison.
                          </p>
                        ) : (
                          <>
                            <table className="text-sm border rounded overflow-hidden w-full max-w-md mb-4">
                              <thead>
                                <tr className="bg-[#1B3A5C] text-white">
                                  <th className="px-4 py-2 text-left font-semibold"></th>
                                  <th className="px-4 py-2 text-right font-semibold">Amount</th>
                                </tr>
                              </thead>
                              <tbody>
                                <tr className="bg-white">
                                  <td className="px-4 py-2 font-medium">Pension Schedule</td>
                                  <td className="px-4 py-2 text-right tabular-nums">{fmt(pensionScheduleTotal, country)}</td>
                                </tr>
                                <tr className="bg-muted/20">
                                  <td className="px-4 py-2 font-medium">Payroll Deductions Report</td>
                                  <td className="px-4 py-2 text-right tabular-nums">{fmt(pensionDeductionsStmt.total, country)}</td>
                                </tr>
                                <tr className="bg-white">
                                  <td className="px-4 py-2 font-medium">Difference</td>
                                  <td className={`px-4 py-2 text-right tabular-nums ${diffClass(pensionScheduleTotal - pensionDeductionsStmt.total)}`}>
                                    {fmtDiff(pensionScheduleTotal - pensionDeductionsStmt.total, country)}
                                  </td>
                                </tr>
                              </tbody>
                            </table>

                            <h3 className="text-sm font-semibold mb-2">Pension — Employee Detail</h3>
                            <table className="text-sm border rounded w-full max-w-2xl">
                              <thead>
                                <tr className="bg-muted/40">
                                  <th className="px-3 py-2 text-left">Name</th>
                                  <th className="px-3 py-2 text-right">Schedule</th>
                                  <th className="px-3 py-2 text-left">Found In</th>
                                  <th className="px-3 py-2 text-right">Payroll</th>
                                  <th className="px-3 py-2 text-right">Diff</th>
                                </tr>
                              </thead>
                              <tbody>
                                {pensionCrossCheck.map((row, i) => (
                                  <tr key={row.empCode + i} className="border-t">
                                    <td className="px-3 py-1.5">{row.name}</td>
                                    <td className="px-3 py-1.5 text-right tabular-nums">
                                      {row.scheduleAmount != null ? fmt(row.scheduleAmount, country) : <span className="text-muted-foreground">—</span>}
                                    </td>
                                    <td className="px-3 py-1.5 text-muted-foreground">
                                      {row.scheduleSource === 'CSL' || row.scheduleSource === 'NL' ? (
                                        <span className="text-amber-700 font-medium">{row.scheduleSource}&apos;s schedule</span>
                                      ) : row.scheduleSource === 'CFEM' ? 'CFEM' : '—'}
                                    </td>
                                    <td className="px-3 py-1.5 text-right tabular-nums">
                                      {row.payrollAmount != null ? fmt(row.payrollAmount, country) : <span className="text-muted-foreground">—</span>}
                                    </td>
                                    <td className={`px-3 py-1.5 text-right tabular-nums ${row.diff != null ? diffClass(row.diff) : 'text-muted-foreground'}`}>
                                      {row.diff != null ? fmtDiff(row.diff, country) : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </>
                        )}
                      </div>
                    )}

                    {/* Per-employee detail, one table per vendor — every CFE employee found on
                        either side, not just the mismatches called out above. */}
                    {cfeCrossCheck.filter(r => r.details.length > 0).map(row => (
                      <div key={row.type}>
                        <h3 className="text-sm font-semibold mb-2">{row.label} — Employee Detail</h3>
                        <table className="text-sm border rounded w-full max-w-xl">
                          <thead>
                            <tr className="bg-muted/40">
                              <th className="px-3 py-2 text-left">Name</th>
                              <th className="px-3 py-2 text-right">CFEM Report</th>
                              <th className="px-3 py-2 text-right">CSL/NL Statement</th>
                              <th className="px-3 py-2 text-right">Diff</th>
                            </tr>
                          </thead>
                          <tbody>
                            {row.details.map((d, i) => {
                              const diff = d.cfemAmount != null && d.embeddedAmount != null ? d.cfemAmount - d.embeddedAmount : null;
                              return (
                                <tr key={i} className="border-t">
                                  <td className="px-3 py-1.5">{d.name}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">
                                    {d.cfemAmount != null ? fmt(d.cfemAmount, country) : <span className="text-muted-foreground">—</span>}
                                  </td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">
                                    {d.embeddedAmount != null ? fmt(d.embeddedAmount, country) : <span className="text-muted-foreground">—</span>}
                                  </td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${diff != null ? diffClass(diff) : 'text-muted-foreground'}`}>
                                    {diff != null ? fmtDiff(diff, country) : '—'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                )}

                {/* Per-employee table — staff only (CSL/NL — CFEM has its own detail tables above) */}
                {!isCfem && staffEmpRows.length > 0 && summaryRows.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                        Employee Detail
                      </h2>
                      <div className="flex gap-1">
                        {([
                          { key: 'all',      label: 'All',      active: 'bg-slate-700 text-white',      inactive: 'bg-slate-100 text-slate-700 hover:bg-slate-200' },
                          furnmartStmt ? { key: 'furnmart', label: 'Furnmart',  active: 'bg-blue-600 text-white',       inactive: 'bg-blue-50 text-blue-700 hover:bg-blue-100' }  : null,
                          afritecStmt  ? { key: 'afritec',  label: 'Afritec',   active: 'bg-amber-600 text-white',      inactive: 'bg-amber-50 text-amber-700 hover:bg-amber-100' }  : null,
                          toplineStmt  ? { key: 'topline',  label: 'Topline',   active: 'bg-purple-600 text-white',     inactive: 'bg-purple-50 text-purple-700 hover:bg-purple-100' }  : null,
                          cbStmt       ? { key: 'cbstores', label: 'CB Stores', active: 'bg-emerald-600 text-white',    inactive: 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100' } : null,
                          boduloStmt   ? { key: 'bodulo',   label: 'Bodulo',    active: 'bg-rose-600 text-white',       inactive: 'bg-rose-50 text-rose-700 hover:bg-rose-100' }    : null,
                          pensionStmt  ? { key: 'pension',  label: 'Pension',   active: 'bg-cyan-600 text-white',       inactive: 'bg-cyan-50 text-cyan-700 hover:bg-cyan-100' }    : null,
                        ]).filter(Boolean).map((f: any) => (
                          <button
                            key={f.key}
                            onClick={() => setDedFilter(f.key)}
                            className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                              dedFilter === f.key ? f.active : f.inactive
                            }`}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="text-xs border rounded w-full whitespace-nowrap">
                        <thead>
                          <tr className="bg-[#1B3A5C] text-white">
                            <th className="px-3 py-2 text-left">Code</th>
                            <th className="px-3 py-2 text-left">Name</th>
                            {furnmartStmt && (dedFilter === 'all' || dedFilter === 'furnmart') && <>
                              <th className="px-3 py-2 text-right">Furnmart Stmt</th>
                              <th className="px-3 py-2 text-right">Furnmart Pay</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {afritecStmt && (dedFilter === 'all' || dedFilter === 'afritec') && <>
                              <th className="px-3 py-2 text-right">Afritec Stmt</th>
                              <th className="px-3 py-2 text-right">Afritec Pay</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {toplineStmt && (dedFilter === 'all' || dedFilter === 'topline') && <>
                              <th className="px-3 py-2 text-right">Topline Stmt</th>
                              <th className="px-3 py-2 text-right">Topline Pay</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {cbStmt && (dedFilter === 'all' || dedFilter === 'cbstores') && <>
                              <th className="px-3 py-2 text-right">CB Stores Stmt</th>
                              <th className="px-3 py-2 text-right">CB Stores Pay</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {boduloStmt && (dedFilter === 'all' || dedFilter === 'bodulo') && <>
                              <th className="px-3 py-2 text-right">Bodulo Stmt</th>
                              <th className="px-3 py-2 text-right">Bodulo Pay</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {pensionStmt && (dedFilter === 'all' || dedFilter === 'pension') && <>
                              <th className="px-3 py-2 text-right">Pension Stmt</th>
                              <th className="px-3 py-2 text-right">Pension Pay</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                          </tr>
                        </thead>
                        <tbody>
                          {(dedFilter === 'all' ? staffEmpRows : staffEmpRows.filter(row => {
                            if (dedFilter === 'furnmart') return (row.furnmart_stmt ?? 0) > 0 || (row.furnmart_pay ?? 0) > 0;
                            if (dedFilter === 'afritec')  return (row.afritec_stmt  ?? 0) > 0 || (row.afritec_pay  ?? 0) > 0;
                            if (dedFilter === 'topline')  return (row.topline_stmt  ?? 0) > 0 || (row.topline_pay  ?? 0) > 0;
                            if (dedFilter === 'cbstores') return (row.cb_stmt       ?? 0) > 0 || (row.cb_pay       ?? 0) > 0;
                            if (dedFilter === 'bodulo')   return (row.bodulo_stmt   ?? 0) > 0 || (row.bodulo_pay   ?? 0) > 0;
                            if (dedFilter === 'pension')  return (row.pension_stmt  ?? 0) > 0 || (row.pension_pay  ?? 0) > 0;
                            return true;
                          })).map((row, i) => {
                            const furnDiff    = row.furnmart_stmt != null && row.furnmart_pay != null
                              ? row.furnmart_stmt - row.furnmart_pay : null;
                            const afritecDiff = row.afritec_stmt != null && row.afritec_pay != null
                              ? row.afritec_stmt - row.afritec_pay : null;
                            const toplineDiff = row.topline_stmt != null && row.topline_pay != null
                              ? row.topline_stmt - row.topline_pay : null;
                            const cbDiff      = row.cb_stmt != null && row.cb_pay != null
                              ? row.cb_stmt - row.cb_pay : null;
                            const bodDiff     = row.bodulo_stmt != null && row.bodulo_pay != null
                              ? row.bodulo_stmt - row.bodulo_pay : null;
                            const pensionDiff = row.pension_stmt != null && row.pension_pay != null
                              ? row.pension_stmt - row.pension_pay : null;
                            const hasDiscrep =
                              (furnDiff    != null && Math.abs(furnDiff)    > 0.01) ||
                              (afritecDiff != null && Math.abs(afritecDiff) > 0.01) ||
                              (toplineDiff != null && Math.abs(toplineDiff) > 0.01) ||
                              (cbDiff      != null && Math.abs(cbDiff)      > 0.01) ||
                              (bodDiff     != null && Math.abs(bodDiff)     > 0.01) ||
                              (pensionDiff != null && Math.abs(pensionDiff) > 0.01);
                            return (
                              <tr key={`${row.empCode || 'x'}-${row.name}-${i}`} className={`${i % 2 === 0 ? 'bg-white' : 'bg-muted/20'} ${hasDiscrep ? 'ring-1 ring-inset ring-orange-200' : ''}`}>
                                <td className="px-3 py-1.5 font-mono text-xs">
                                  {row.empCode && !row.empCode.includes('|') ? row.empCode : '—'}
                                  {row.empCode && ftcCodes.has(row.empCode) && (
                                    <span className="ml-1.5 font-sans text-xs bg-amber-100 text-amber-700 px-1 py-0.5 rounded">Fixed Term</span>
                                  )}
                                </td>
                                <td className="px-3 py-1.5 max-w-[140px] truncate">{row.name}</td>
                                {furnmartStmt && (dedFilter === 'all' || dedFilter === 'furnmart') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.furnmart_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.furnmart_pay, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${furnDiff != null ? diffClass(furnDiff) : ''}`}>
                                    {furnDiff != null ? fmtDiff(furnDiff, country) : '—'}
                                  </td>
                                </>}
                                {afritecStmt && (dedFilter === 'all' || dedFilter === 'afritec') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.afritec_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.afritec_pay, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${afritecDiff != null ? diffClass(afritecDiff) : 'text-muted-foreground'}`}>
                                    {afritecDiff != null ? fmtDiff(afritecDiff, country) : '—'}
                                  </td>
                                </>}
                                {toplineStmt && (dedFilter === 'all' || dedFilter === 'topline') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.topline_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.topline_pay, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${toplineDiff != null ? diffClass(toplineDiff) : 'text-muted-foreground'}`}>
                                    {toplineDiff != null ? fmtDiff(toplineDiff, country) : '—'}
                                  </td>
                                </>}
                                {cbStmt && (dedFilter === 'all' || dedFilter === 'cbstores') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.cb_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.cb_pay, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${cbDiff != null ? diffClass(cbDiff) : ''}`}>
                                    {cbDiff != null ? fmtDiff(cbDiff, country) : '—'}
                                  </td>
                                </>}
                                {boduloStmt && (dedFilter === 'all' || dedFilter === 'bodulo') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.bodulo_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.bodulo_pay, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${bodDiff != null ? diffClass(bodDiff) : ''}`}>
                                    {bodDiff != null ? fmtDiff(bodDiff, country) : '—'}
                                  </td>
                                </>}
                                {pensionStmt && (dedFilter === 'all' || dedFilter === 'pension') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.pension_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.pension_pay, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${pensionDiff != null ? diffClass(pensionDiff) : ''}`}>
                                    {pensionDiff != null ? fmtDiff(pensionDiff, country) : '—'}
                                  </td>
                                </>}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                  </div>
                )}

                {/* Management section — CFE employees from MGMT sections in statements (CSL/NL only) */}
                {!isCfem && mgtEmpRows.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <div>
                        <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                          Management (CFE)
                        </h2>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          On CFE Management payroll — statement amount vs the same employee&apos;s figure on CFEM&apos;s
                          own deductions report for this period.
                          {cfeEmployees.length > 0 && (
                            <span className="ml-2 text-teal-700">
                              {mgtEmpRows.filter(r => matchCfeEmployee(r.name)).length}/{mgtEmpRows.length} matched in CFE records
                            </span>
                          )}
                        </p>
                      </div>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="text-xs border rounded w-full whitespace-nowrap">
                        <thead>
                          <tr className="bg-[#2D6A4F] text-white">
                            <th className="px-3 py-2 text-left">Code</th>
                            <th className="px-3 py-2 text-left">Name</th>
                            {furnmartStmt && (dedFilter === 'all' || dedFilter === 'furnmart') && <>
                              <th className="px-3 py-2 text-right">Furnmart Stmt</th>
                              <th className="px-3 py-2 text-right">CFEM Report</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {afritecStmt && (dedFilter === 'all' || dedFilter === 'afritec') && <>
                              <th className="px-3 py-2 text-right">Afritec Stmt</th>
                              <th className="px-3 py-2 text-right">CFEM Report</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {toplineStmt && (dedFilter === 'all' || dedFilter === 'topline') && <>
                              <th className="px-3 py-2 text-right">Topline Stmt</th>
                              <th className="px-3 py-2 text-right">CFEM Report</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {cbStmt && (dedFilter === 'all' || dedFilter === 'cbstores') && <>
                              <th className="px-3 py-2 text-right">CB Stores Stmt</th>
                              <th className="px-3 py-2 text-right">CFEM Report</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {boduloStmt && (dedFilter === 'all' || dedFilter === 'bodulo') && <>
                              <th className="px-3 py-2 text-right">Bodulo Stmt</th>
                              <th className="px-3 py-2 text-right">CFEM Report</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                            {pensionStmt && (dedFilter === 'all' || dedFilter === 'pension') && <>
                              <th className="px-3 py-2 text-right">Pension Stmt</th>
                              <th className="px-3 py-2 text-right">CFEM Report</th>
                              <th className="px-3 py-2 text-right">±</th>
                            </>}
                          </tr>
                        </thead>
                        <tbody>
                          {(dedFilter === 'all' ? mgtEmpRows : mgtEmpRows.filter(row => {
                            // Check CFEM's own report too, not just NL's own statement figure —
                            // a CFE Management employee can be missing from NL's own vendor file
                            // for a given month (e.g. dropped from that month's Bodulo export)
                            // while still genuinely appearing on CFEM's own report; filtering on
                            // the NL-side figure alone would silently hide them from this exact
                            // vendor tab, defeating the point of the CFEM Report column.
                            const cfeMatch = matchCfeEmployee(row.name)
                              ?? (row.empCode ? cfeEmployees.find(e => e.employee_code?.toUpperCase() === row.empCode.toUpperCase()) : undefined);
                            if (dedFilter === 'furnmart') return (row.furnmart_stmt ?? 0) > 0 || (cfemReportAmountFor(cfeMatch, 'furnmart') ?? 0) > 0;
                            if (dedFilter === 'afritec')  return (row.afritec_stmt  ?? 0) > 0 || (cfemReportAmountFor(cfeMatch, 'afritec')  ?? 0) > 0;
                            if (dedFilter === 'topline')  return (row.topline_stmt  ?? 0) > 0 || (cfemReportAmountFor(cfeMatch, 'topline')  ?? 0) > 0;
                            if (dedFilter === 'cbstores') return (row.cb_stmt       ?? 0) > 0 || (cfemReportAmountFor(cfeMatch, 'cbstores') ?? 0) > 0;
                            if (dedFilter === 'bodulo')   return (row.bodulo_stmt   ?? 0) > 0 || (cfemReportAmountFor(cfeMatch, 'bodulo')   ?? 0) > 0;
                            if (dedFilter === 'pension')  return (row.pension_stmt  ?? 0) > 0 || (cfemReportAmountFor(cfeMatch, 'pension')  ?? 0) > 0;
                            return true;
                          })).map((row, i) => {
                            // Same name-first-then-code fallback as isMgt() above, so a row that
                            // isMgt already classified as Management via the code fallback (e.g.
                            // NGW001 — CFEM's own report says "Ernerst Ngwananaang", CSL's Furnmart
                            // file says "Kagiso Ngwananaang" for the same code) doesn't then show a
                            // contradictory "—" code and "unmatched" badge here.
                            const cfeMatch = matchCfeEmployee(row.name)
                              ?? (row.empCode ? cfeEmployees.find(e => e.employee_code?.toUpperCase() === row.empCode.toUpperCase()) : undefined);
                            const cfemFurnmart = cfemReportAmountFor(cfeMatch, 'furnmart');
                            const cfemAfritec  = cfemReportAmountFor(cfeMatch, 'afritec');
                            const cfemTopline  = cfemReportAmountFor(cfeMatch, 'topline');
                            const cfemCb       = cfemReportAmountFor(cfeMatch, 'cbstores');
                            const cfemBodulo   = cfemReportAmountFor(cfeMatch, 'bodulo');
                            const cfemPension  = cfemReportAmountFor(cfeMatch, 'pension');
                            const furnDiff2    = cfemFurnmart != null ? (row.furnmart_stmt ?? 0) - cfemFurnmart : null;
                            const afriDiff2    = cfemAfritec  != null ? (row.afritec_stmt  ?? 0) - cfemAfritec  : null;
                            const topDiff2     = cfemTopline  != null ? (row.topline_stmt  ?? 0) - cfemTopline  : null;
                            const cbDiff2      = cfemCb       != null ? (row.cb_stmt       ?? 0) - cfemCb       : null;
                            const bodDiff2     = cfemBodulo   != null ? (row.bodulo_stmt   ?? 0) - cfemBodulo   : null;
                            const pensionDiff2 = cfemPension  != null ? (row.pension_stmt  ?? 0) - cfemPension  : null;
                            return (
                              <tr key={`mgt-${row.name}-${i}`} className={i % 2 === 0 ? 'bg-white' : 'bg-muted/20'}>
                                <td className="px-3 py-1.5 font-mono text-xs">
                                  {cfeMatch?.employee_code
                                    ? <span className="text-emerald-700 font-medium">{cfeMatch.employee_code}</span>
                                    : <span className="text-muted-foreground">—</span>
                                  }
                                </td>
                                <td className="px-3 py-1.5">
                                  <span className="font-medium">{row.name}</span>
                                  {!cfeMatch && cfeEmployees.length > 0 && (
                                    <span className="ml-1.5 text-xs text-orange-500 font-normal">unmatched</span>
                                  )}
                                </td>
                                {furnmartStmt && (dedFilter === 'all' || dedFilter === 'furnmart') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.furnmart_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{cfemFurnmart == null ? '—' : fmt(cfemFurnmart, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${furnDiff2 != null ? diffClass(furnDiff2) : ''}`}>
                                    {furnDiff2 != null ? fmtDiff(furnDiff2, country) : '—'}
                                  </td>
                                </>}
                                {afritecStmt && (dedFilter === 'all' || dedFilter === 'afritec') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.afritec_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{cfemAfritec == null ? '—' : fmt(cfemAfritec, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${afriDiff2 != null ? diffClass(afriDiff2) : ''}`}>
                                    {afriDiff2 != null ? fmtDiff(afriDiff2, country) : '—'}
                                  </td>
                                </>}
                                {toplineStmt && (dedFilter === 'all' || dedFilter === 'topline') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.topline_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{cfemTopline == null ? '—' : fmt(cfemTopline, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${topDiff2 != null ? diffClass(topDiff2) : ''}`}>
                                    {topDiff2 != null ? fmtDiff(topDiff2, country) : '—'}
                                  </td>
                                </>}
                                {cbStmt && (dedFilter === 'all' || dedFilter === 'cbstores') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.cb_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{cfemCb == null ? '—' : fmt(cfemCb, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${cbDiff2 != null ? diffClass(cbDiff2) : ''}`}>
                                    {cbDiff2 != null ? fmtDiff(cbDiff2, country) : '—'}
                                  </td>
                                </>}
                                {boduloStmt && (dedFilter === 'all' || dedFilter === 'bodulo') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.bodulo_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{cfemBodulo == null ? '—' : fmt(cfemBodulo, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${bodDiff2 != null ? diffClass(bodDiff2) : ''}`}>
                                    {bodDiff2 != null ? fmtDiff(bodDiff2, country) : '—'}
                                  </td>
                                </>}
                                {pensionStmt && (dedFilter === 'all' || dedFilter === 'pension') && <>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{fmt(row.pension_stmt, country)}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums">{cfemPension == null ? '—' : fmt(cfemPension, country)}</td>
                                  <td className={`px-3 py-1.5 text-right tabular-nums ${pensionDiff2 != null ? diffClass(pensionDiff2) : ''}`}>
                                    {pensionDiff2 != null ? fmtDiff(pensionDiff2, country) : '—'}
                                  </td>
                                </>}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {cfemForMgt.loaded && Object.keys(cfemForMgt.statements).length === 0
                        ? "CFEM hasn't uploaded a deductions report for this period yet — CFEM Report column shows — for all management employees."
                        : 'CFEM Report is pulled live from CFEM\'s own Deductions Check upload for this same period.'}
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ═════ EMPLOYEES TAB — CSL: Increase List vs Payroll; NL: month-to-month payroll ═════ */}
        {tab === 'crossref' && (
          <div className="space-y-6">
            {!isNlEmployeesView && (
              <>
                <div className="flex items-center justify-between">
                  <p className="text-sm text-muted-foreground max-w-3xl">
                    Reconciles the imported Increase List against this period&apos;s Payroll Spreadsheet upload for {employeesActiveHotel}.
                    Approve + Submit stages a row; the admin-only Commit button (top of page) writes the approved New
                    Gross Salary into that employee&apos;s Basic Salary for this period.
                  </p>
                  <div>
                    <input
                      ref={increaseListFileRef}
                      type="file"
                      accept=".xlsx,.xls"
                      className="hidden"
                      onChange={e => { const f = e.target.files?.[0]; if (f) handleIncreaseListUpload(f); }}
                    />
                    <button
                      onClick={() => increaseListFileRef.current?.click()}
                      disabled={increaseListUploading}
                      className="text-xs border rounded px-2 py-1 hover:bg-muted disabled:opacity-50 whitespace-nowrap ml-4"
                    >
                      {increaseListUploading ? 'Uploading…' : 'Upload Increase List'}
                    </button>
                  </div>
                </div>

                <div>
                  <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-2">
                    Increase List — Payroll Reconciliation ({activeMergedIncreaseTable.length})
                  </h2>
                  <p className="text-xs text-muted-foreground mb-2">
                    The Increase List applies to August 2026 only; other periods show the month-to-month
                    payroll comparison. Flag Differences: <strong>Applied</strong> — payroll&apos;s new Basic already matches the Increase
                    File&apos;s New Gross Salary; <strong>Pending</strong> — payroll still shows the old Current Salary;
                    <strong> Mismatch</strong> (amber) — payroll&apos;s Basic matches neither figure; greyed rows have no
                    payroll match at all this period.
                  </p>
                  {activeMergedIncreaseTable.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No increase list uploaded for {employeesActiveHotel} this period.</p>
                  ) : (
                    <table className="text-sm border rounded w-full max-w-4xl">
                      <thead>
                        <tr className="bg-muted/40">
                          <th className="px-3 py-2 text-center">Approve</th>
                          <th className="px-3 py-2 text-left">Code</th>
                          <th className="px-3 py-2 text-left">Surname</th>
                          <th className="px-3 py-2 text-left">Name</th>
                          <th className="px-3 py-2 text-right">Increase File — Current Salary</th>
                          <th className="px-3 py-2 text-right">Payroll Upload — New Basic Salary</th>
                          <th className="px-3 py-2 text-right">Increase File — New Gross Salary</th>
                          <th className="px-3 py-2 text-left">Flag Differences</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeMergedIncreaseTable.map((r, i, arr) => {
                          const key = approvalKey('basic_mismatch', r.name);
                          const startsFtc = r.isFtc && (i === 0 || !arr[i - 1].isFtc);
                          return (
                            <Fragment key={i}>
                            {startsFtc && (
                              <tr className="border-t bg-muted/40">
                                <td colSpan={8} className="px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                  Fixed Term Contract ({arr.filter(x => x.isFtc).length})
                                </td>
                              </tr>
                            )}
                            <tr
                              className={`border-t ${!r.matched ? 'bg-muted/20 text-muted-foreground' : r.flag === 'mismatch' ? 'bg-amber-50' : ''}`}
                            >
                              <td className="px-3 py-1.5 text-center">
                                <input
                                  type="checkbox"
                                  checked={!!approvalTicks[key]}
                                  onChange={e => setApprovalTicks(prev => ({ ...prev, [key]: e.target.checked }))}
                                />
                              </td>
                              <td className="px-3 py-1.5">{r.empCode || '—'}</td>
                              <td className="px-3 py-1.5">{r.surname}</td>
                              <td className="px-3 py-1.5">
                                {r.firstName}
                                {approvalByKey.get(key)?.approved && approvalByKey.get(key)?.submitted_at && (
                                  <span className="ml-2 bg-green-100 text-green-700 rounded-full px-1.5 text-xs align-middle">Confirmed</span>
                                )}
                              </td>
                              <td className="px-3 py-1.5 text-right tabular-nums">{fmt(r.listCurrent, country)}</td>
                              <td className="px-3 py-1.5 text-right tabular-nums">{r.payrollNewBasic == null ? '—' : fmt(r.payrollNewBasic, country)}</td>
                              <td className="px-3 py-1.5 text-right tabular-nums">{fmt(r.listNew, country)}</td>
                              <td className="px-3 py-1.5 text-xs">
                                {r.flag === 'applied' && <span className="text-green-700">Applied</span>}
                                {r.flag === 'pending' && <span className="text-amber-600">Pending</span>}
                                {r.flag === 'mismatch' && <span className="text-amber-700">Mismatch ⚠</span>}
                                {r.flag === 'unmatched' && <span>Not found in payroll</span>}
                                {r.flag === 'ambiguous' && <span>Multiple payroll matches — resolve manually</span>}
                              </td>
                            </tr>
                            </Fragment>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="border-t bg-muted/40 font-semibold">
                          <td className="px-3 py-1.5" colSpan={4}>Total</td>
                          <td className="px-3 py-1.5 text-right tabular-nums">
                            {fmt(activeMergedIncreaseTable.reduce((s, r) => s + r.listCurrent, 0), country)}
                          </td>
                          <td className="px-3 py-1.5 text-right tabular-nums">
                            {fmt(activeMergedIncreaseTable.reduce((s, r) => s + (r.payrollNewBasic ?? 0), 0), country)}
                          </td>
                          <td className="px-3 py-1.5 text-right tabular-nums">
                            {fmt(activeMergedIncreaseTable.reduce((s, r) => s + r.listNew, 0), country)}
                          </td>
                          <td className="px-3 py-1.5" />
                        </tr>
                      </tfoot>
                    </table>
                  )}
                </div>
              </>
            )}

            {isNlEmployeesView && (
              <>
                <p className="text-sm text-muted-foreground max-w-3xl">
                  This period&apos;s Payroll Spreadsheet and FTC upload, cross-checked against the <strong>current employee
                  list</strong> (active employees and their latest basic salary on record). A tick means the two Basic Salary
                  figures agree; <strong>Mismatch</strong> covers an amount change, a new appointment (not on the employee
                  list), or someone on the list missing from this period&apos;s payroll (a possible termination). Approve +
                  Submit stages a row; the admin-only Commit button (top of page) writes it to the employee list, which then
                  becomes the baseline for next month.
                </p>

                {!activeTermPayrollForEmployees.loaded ? (
                  <p className="text-sm text-muted-foreground">Loading…</p>
                ) : activeTermPayrollForEmployees.employeesOnRecord.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No active employees on record for {employeesActiveHotel} — nothing to compare against yet.
                  </p>
                ) : (
                  <div>
                    <div className="flex items-center gap-3 mb-2 max-w-4xl">
                      <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                        Employees — Employee List vs Payroll Upload ({activeNlEmployeesTable.length})
                      </h2>
                      <button
                        onClick={handleExportEmployeeDiscrepancies}
                        disabled={!activeNlEmployeesTable.some(r => !r.balances)}
                        className="ml-auto px-3 py-1.5 bg-primary text-primary-foreground rounded text-sm font-medium hover:opacity-90 disabled:opacity-50"
                      >
                        Export Discrepancies ({activeNlEmployeesTable.filter(r => !r.balances).length})
                      </button>
                    </div>
                    {activeNlEmployeesTable.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No employees found on either period&apos;s payroll.</p>
                    ) : (
                      <table className="text-sm border rounded w-full max-w-4xl">
                        <thead>
                          <tr className="bg-muted/40">
                            <th className="px-3 py-2 text-center">Approve</th>
                            <th className="px-3 py-2 text-left">Code</th>
                            <th className="px-3 py-2 text-left">Surname</th>
                            <th className="px-3 py-2 text-left">Name</th>
                            <th className="px-3 py-2 text-right">Basic Salary on Record (Employee List)</th>
                            <th className="px-3 py-2 text-right">New Payroll Upload — Basic Salary</th>
                            <th className="px-3 py-2 text-left">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeNlEmployeesTable.map((r, i, arr) => {
                            const key = approvalKey(r.category, r.name);
                            const startsFtc = r.isFtc && (i === 0 || !arr[i - 1].isFtc);
                            return (
                              <Fragment key={i}>
                              {startsFtc && (
                                <tr className="border-t bg-muted/40">
                                  <td colSpan={7} className="px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                    Fixed Term Contract ({arr.filter(x => x.isFtc).length}) — matched against current Fixed Term employees
                                  </td>
                                </tr>
                              )}
                              <tr className={`border-t ${!r.balances ? 'bg-amber-50' : ''}`}>
                                <td className="px-3 py-1.5 text-center">
                                  <input
                                    type="checkbox"
                                    checked={!!approvalTicks[key]}
                                    onChange={e => setApprovalTicks(prev => ({ ...prev, [key]: e.target.checked }))}
                                  />
                                </td>
                                <td className="px-3 py-1.5">{r.empCode || '—'}</td>
                                <td className="px-3 py-1.5">{r.surname}</td>
                                <td className="px-3 py-1.5">
                                  {r.firstName}
                                  {approvalByKey.get(key)?.approved && approvalByKey.get(key)?.submitted_at && (
                                    <span className="ml-2 bg-green-100 text-green-700 rounded-full px-1.5 text-xs align-middle">Confirmed</span>
                                  )}
                                </td>
                                <td className="px-3 py-1.5 text-right tabular-nums">{r.prevBasic == null ? '—' : fmt(r.prevBasic, country)}</td>
                                <td className="px-3 py-1.5 text-right tabular-nums">{r.currBasic == null ? '—' : fmt(r.currBasic, country)}</td>
                                <td className="px-3 py-1.5 text-xs">
                                  {r.balances ? (
                                    <span className="text-green-700">✓ Balances</span>
                                  ) : (
                                    <span className="text-amber-700" title={
                                      r.reason === 'new' ? 'New appointment — not on the employee list' :
                                      r.reason === 'missing' ? 'On the employee list but missing from this payroll — possible termination' :
                                      'Basic Salary differs from the employee list'
                                    }>
                                      Mismatch ⚠ {r.reason === 'new' ? '(New)' : r.reason === 'missing' ? '(Missing)' : '(Amount changed)'}
                                    </span>
                                  )}
                                </td>
                              </tr>
                              </Fragment>
                            );
                          })}
                        </tbody>
                        <tfoot>
                          <tr className="border-t bg-muted/40 font-semibold">
                            <td className="px-3 py-1.5" colSpan={4}>Total</td>
                            <td className="px-3 py-1.5 text-right tabular-nums">
                              {fmt(activeNlEmployeesTable.reduce((s, r) => s + (r.prevBasic ?? 0), 0), country)}
                            </td>
                            <td className="px-3 py-1.5 text-right tabular-nums">
                              {fmt(activeNlEmployeesTable.reduce((s, r) => s + (r.currBasic ?? 0), 0), country)}
                            </td>
                            <td className="px-3 py-1.5" />
                          </tr>
                        </tfoot>
                      </table>
                    )}
                  </div>
                )}
              </>
            )}

            {/* Consolidated submit — persists the current tick state. Purely a staging
                record; the admin-only Commit button (top of page, next to the hotel
                pills) is what actually writes to employees/salary_records. */}
            {employeesTabBadgeCount > 0 && (
              <div className="flex flex-wrap items-center gap-3 pt-2 border-t">
                <button
                  onClick={submitEmployeeApprovals}
                  disabled={submittingApprovals}
                  className="px-4 py-2 bg-primary text-primary-foreground rounded text-sm font-medium hover:opacity-90 disabled:opacity-50"
                >
                  {submittingApprovals ? 'Submitting…' : isSubmittedInSync ? 'Submitted' : `Submit (${tickedApprovalCount} of ${employeesTabBadgeCount} ticked)`}
                </button>
                {employeeApprovals.some(a => a.submitted_at) && (
                  <span className="text-xs text-muted-foreground">
                    Last submitted {new Date(
                      employeeApprovals.reduce((latest, a) => a.submitted_at && a.submitted_at > latest ? a.submitted_at : latest, '')
                    ).toLocaleString('en-ZA')}
                    {' '}by {employeeApprovals.find(a => a.submitted_at)?.submitted_by ?? 'unknown'}
                  </span>
                )}
                {employeeApprovals.some(a => a.committed_at) && (
                  <span className="text-xs text-green-700">
                    Last committed {new Date(
                      employeeApprovals.reduce((latest, a) => a.committed_at && a.committed_at > latest ? a.committed_at : latest, '')
                    ).toLocaleString('en-ZA')}
                    {' '}by {[...employeeApprovals].reverse().find(a => a.committed_at)?.committed_by ?? 'unknown'}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* ═════ CONSOLIDATION TAB — director bank-release sign-off ═════ */}
        {tab === 'consolidation' && (
          <div className="space-y-4 min-w-0">
            <div className="flex items-center gap-3 rounded-lg border bg-white px-4 py-3">
              <span className="text-sm font-medium text-muted-foreground">Consolidating for</span>
              <select
                value={month}
                onChange={e => setMonth(Number(e.target.value))}
                className="border rounded px-3 py-1.5 text-sm font-medium focus:outline-none focus:ring-1 focus:ring-primary"
              >
                {MONTH_NAMES.map((m, i) => <option key={i} value={i + 1}>{m}</option>)}
              </select>
              <select
                value={year}
                onChange={e => setYear(Number(e.target.value))}
                className="border rounded px-3 py-1.5 text-sm font-medium focus:outline-none focus:ring-1 focus:ring-primary"
              >
                {years.map(y => <option key={y} value={y}>{y}</option>)}
              </select>
              <button
                onClick={handleExportConsolidation}
                className="ml-auto px-3 py-1.5 bg-primary text-primary-foreground rounded text-sm font-medium hover:opacity-90"
              >
                Export to Excel
              </button>
            </div>

            <p className="text-sm text-muted-foreground">
              System figures are pulled automatically from each hotel&apos;s uploaded payroll / statements / CFEM Deductions
              Summary for this period. Bank figures are entered manually, reflecting what was actually paid to the bank.
              Everything should balance to zero once the bank release is confirmed.
            </p>

            {!consolidationSystem.loaded ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="text-xs border rounded w-full whitespace-nowrap">
                  <thead>
                    <tr className="bg-[#1B3A5C] text-white">
                      <th className="px-2 py-2 text-left">Hotel</th>
                      <th className="px-2 py-2 text-left border-l border-white/20"></th>
                      {/* Headers may wrap (e.g. "Bodulo / Afri Insurance") so they don't
                          set the column width — the figures below do. */}
                      {LINE_ITEMS.map(li => (
                        <th key={li} className="px-2 py-2 text-right border-l border-white/20 whitespace-normal">{LINE_ITEM_LABELS[li]}</th>
                      ))}
                      <th className="px-2 py-2 text-right border-l border-white/20">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(() => {
                      // CSL and CFEM render first (adjacent), then a Subtotal row showing
                      // their combined figures — the one bank account they actually share
                      // (see the pension bank-account note on the Consolidation loader
                      // above) — then NL's own separate account, matching real-world bank
                      // structure rather than an arbitrary hotel order.
                      function hotelRows(h: ConsolidationHotel, rowBg: string) {
                        let hotelTotalSys = 0, hotelTotalBank = 0;
                        const sysByLi = LINE_ITEMS.map(li => consolidationSystemValue(h, li));
                        const bankByLi = LINE_ITEMS.map(li => consolidationBankValue(h, li));
                        sysByLi.forEach(v => { hotelTotalSys += v; });
                        bankByLi.forEach(v => { hotelTotalBank += v; });
                        // CFEM: reference-only System row — its figures are already inside
                        // CSL's/NL's statements, so no Bank Upload / Balance Differential
                        // and it's not summed into the Total.
                        const referenceOnly = h === 'CFEM';
                        return (
                          <Fragment key={h}>
                            <tr className={rowBg}>
                              <td rowSpan={referenceOnly ? 1 : 3} className="px-2 py-1.5 font-semibold border-t align-top">
                                {h}
                                {referenceOnly && (
                                  <div className="text-[11px] font-normal text-muted-foreground whitespace-normal w-24 leading-tight">Reference only — included in CSL/NL</div>
                                )}
                              </td>
                              <td className="px-2 py-1.5 text-muted-foreground border-t">System</td>
                              {LINE_ITEMS.map((li, i) => {
                                const sys = sysByLi[i];
                                const manual = consolidationIsManualSystem(h, li);
                                return (
                                  <td key={li} className="px-2 py-1.5 text-right border-t border-l">
                                    {manual ? (
                                      <input
                                        type="number"
                                        step="0.01"
                                        defaultValue={sys || ''}
                                        onBlur={e => saveConsolidationEntry(h, li, 'system_amount', e.target.value === '' ? null : Number(e.target.value))}
                                        className="w-20 text-right border rounded px-1 py-0.5 text-xs"
                                      />
                                    ) : (
                                      <span className="tabular-nums">{fmtCents(sys, country)}</span>
                                    )}
                                    {li === 'pension' && h !== 'CFEM' && cfePensionTopUp[h].count > 0 && (
                                      <div
                                        className="text-[10px] text-muted-foreground leading-tight"
                                        title="On CFEM's pension schedule but not on this hotel's own schedule this month; added because this account paid them last time they appeared."
                                      >
                                        incl. CFE {cfePensionTopUp[h].count} × {fmtCents(cfePensionTopUp[h].amount, country)}
                                      </div>
                                    )}
                                  </td>
                                );
                              })}
                              <td className="px-2 py-1.5 text-right border-t border-l tabular-nums font-medium">{fmtCents(hotelTotalSys, country)}</td>
                            </tr>
                            {!referenceOnly && (<>
                            <tr className={rowBg}>
                              <td className="px-3 py-1.5 text-muted-foreground border-t">Bank Upload</td>
                              {LINE_ITEMS.map((li, i) => (
                                <td key={li} className="px-2 py-1.5 text-right border-t border-l">
                                  {isCfemNetSalary(h, li) ? (
                                    <span className="tabular-nums text-muted-foreground">—</span>
                                  ) : (
                                    <input
                                      type="number"
                                      step="0.01"
                                      defaultValue={bankByLi[i] || ''}
                                      onBlur={e => saveConsolidationEntry(h, li, 'bank_amount', e.target.value === '' ? null : Number(e.target.value))}
                                      className="w-20 text-right border rounded px-1 py-0.5 text-xs"
                                    />
                                  )}
                                </td>
                              ))}
                              <td className="px-2 py-1.5 text-right border-t border-l tabular-nums font-medium">{fmtCents(hotelTotalBank, country)}</td>
                            </tr>
                            <tr className={rowBg}>
                              <td className="px-3 py-1.5 text-muted-foreground border-t">Balance Differential</td>
                              {LINE_ITEMS.map((li, i) => {
                                const diff = sysByLi[i] - bankByLi[i];
                                return (
                                  <td key={li} className={`px-2 py-1.5 text-right border-t border-l tabular-nums ${diffClass(diff)}`}>
                                    {fmtDiffCents(diff, country)}
                                  </td>
                                );
                              })}
                              <td className={`px-2 py-1.5 text-right border-t border-l tabular-nums font-medium ${diffClass(hotelTotalSys - hotelTotalBank)}`}>
                                {fmtDiffCents(hotelTotalSys - hotelTotalBank, country)}
                              </td>
                            </tr>
                            </>)}
                          </Fragment>
                        );
                      }

                      return (
                        <>
                          {hotelRows('CSL', 'bg-white')}
                          {hotelRows('CFEM', 'bg-muted/10 text-muted-foreground')}
                          <tr aria-hidden="true">
                            <td colSpan={2 + LINE_ITEMS.length + 1} className="h-3 p-0 border-0" />
                          </tr>
                          {hotelRows('NL', 'bg-white')}
                          <tr aria-hidden="true">
                            <td colSpan={2 + LINE_ITEMS.length + 1} className="h-3 p-0 border-0" />
                          </tr>
                        </>
                      );
                    })()}
                  </tbody>
                  <tfoot>
                    {(() => {
                      const sysByLi = LINE_ITEMS.map(li => CONSOLIDATION_BANK_HOTELS.reduce((s, h) => s + consolidationSystemValue(h, li), 0));
                      const bankByLi = LINE_ITEMS.map(li => CONSOLIDATION_BANK_HOTELS.reduce((s, h) => s + consolidationBankValue(h, li), 0));
                      const grandSys = sysByLi.reduce((a, b) => a + b, 0);
                      const grandBank = bankByLi.reduce((a, b) => a + b, 0);
                      return (
                        <>
                          <tr className="bg-muted/40 font-semibold">
                            <td rowSpan={3} className="px-3 py-2 border-t align-top">Total</td>
                            <td className="px-3 py-2 border-t">System</td>
                            {sysByLi.map((sys, i) => (
                              <td key={LINE_ITEMS[i]} className="px-2 py-2 text-right border-t border-l tabular-nums">{fmtCents(sys, country)}</td>
                            ))}
                            <td className="px-2 py-2 text-right border-t border-l tabular-nums">{fmtCents(grandSys, country)}</td>
                          </tr>
                          <tr className="bg-muted/40 font-semibold">
                            <td className="px-3 py-2 border-t">Bank Upload</td>
                            {bankByLi.map((bank, i) => (
                              <td key={LINE_ITEMS[i]} className="px-2 py-2 text-right border-t border-l tabular-nums">{fmtCents(bank, country)}</td>
                            ))}
                            <td className="px-2 py-2 text-right border-t border-l tabular-nums">{fmtCents(grandBank, country)}</td>
                          </tr>
                          <tr className="bg-muted/40 font-semibold">
                            <td className="px-3 py-2 border-t">Balance Differential</td>
                            {sysByLi.map((sys, i) => {
                              const diff = sys - bankByLi[i];
                              return (
                                <td key={LINE_ITEMS[i]} className={`px-2 py-2 text-right border-t border-l tabular-nums ${diffClass(diff)}`}>
                                  {fmtDiffCents(diff, country)}
                                </td>
                              );
                            })}
                            <td className={`px-2 py-2 text-right border-t border-l tabular-nums ${diffClass(grandSys - grandBank)}`}>
                              {fmtDiffCents(grandSys - grandBank, country)}
                            </td>
                          </tr>
                        </>
                      );
                    })()}
                  </tfoot>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
