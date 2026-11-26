import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link, useSearchParams, useNavigate } from 'react-router-dom';
import {
  CalendarRange, Download, Lock, Unlock, CheckCircle2, AlertTriangle,
  Users, Landmark, BookOpen, Receipt, Scale, Wallet, BarChart3,
  FileCheck, Save, Search, ExternalLink, RefreshCw
} from 'lucide-react';
import api from '../services/api';
import { toast, confirmDialog } from '../context/ToastContext';
import { getApiBaseUrl } from '../utils/apiUrl';
import FinancialYearSelector, { getCurrentFYLabel, fyBounds } from '../components/FinancialYearSelector';
import Select from '../components/ui/Select';

const fmt = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtSide = (amt, side) => {
  const v = Number(amt || 0);
  if (v === 0) return '₹0.00';
  return `₹${fmt(v)} ${side || ''}`.trim();
};

const TABS = [
  { id: 'overview', label: 'Overview & Close', icon: CalendarRange, desc: 'Where this year stands, and whether it\'s ready to lock.' },
  { id: 'opening', label: 'Opening Balances', icon: Scale, desc: 'What each account/party carried in from before this year started.' },
  { id: 'parties', label: 'Debtors & Creditors', icon: Users, desc: 'Who owes you, and who you owe — opening, activity, and closing per party.' },
  { id: 'cashbank', label: 'Cash & Bank FY', icon: Landmark, desc: 'How your cash and bank balances moved, month by month, Apr–Mar.' },
  { id: 'daybook', label: 'Day Book', icon: BookOpen, desc: 'Every posted entry this year, in date order.' },
  { id: 'statutory', label: 'Tax & Statutory', icon: Receipt, desc: 'A 12-month GST, TDS and payroll summary for annual filing.' },
];

const OB_BUCKETS = [
  ['bank_accounts', 'Bank & Cash Accounts', 'What was in each bank/cash account on day one of this year.'],
  ['ledgers', 'Ledgers (Capital, Loans, Assets, etc.)', 'Usually set once when you create the ledger — only touch this if it\'s wrong.'],
  ['clients', 'Clients (Sundry Debtors)', 'What each client still owed you on day one of this year.'],
  ['vendors', 'Vendors (Sundry Creditors)', 'What you still owed each vendor on day one of this year.'],
];

export default function FinancialYearReports() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [fy, setFy] = useState(() => searchParams.get('fy') || getCurrentFYLabel());
  const [tab, setTab] = useState(() => searchParams.get('tab') || 'overview');
  const [loading, setLoading] = useState(false);

  // Tab states
  const [overview, setOverview] = useState(null);
  const [obData, setObData] = useState(null);
  const [obFilter, setObFilter] = useState('all'); // all | bank_accounts | ledgers | clients | vendors
  const [obSearch, setObSearch] = useState('');
  const [savingOB, setSavingOB] = useState(false);

  const [partyType, setPartyType] = useState('client');
  const [partySearch, setPartySearch] = useState('');
  const [partySummary, setPartySummary] = useState(null);

  const [cashBank, setCashBank] = useState(null);
  const [dayBook, setDayBook] = useState(null);
  const [dayBookFilter, setDayBookFilter] = useState({ voucher_type: '', search: '' });
  const [statutory, setStatutory] = useState(null);

  const handleFYChange = (meta) => {
    if (!meta?.label) return;
    setFy(meta.label);
    setSearchParams({ fy: meta.label, tab });
  };

  const handleTabChange = (nextTab) => {
    setTab(nextTab);
    setSearchParams({ fy, tab: nextTab });
  };

  const exportLink = (endpoint, extraParams = {}) => {
    const token = localStorage.getItem('token') || sessionStorage.getItem('token');
    const params = new URLSearchParams({ fy, ...extraParams, ...(token ? { token } : {}) });
    return `${getApiBaseUrl()}/financial-years/${endpoint}?${params.toString()}`;
  };

  const loadTab = useCallback(async () => {
    setLoading(true);
    try {
      if (tab === 'overview') {
        const res = await api.get(`/financial-years/overview?fy=${encodeURIComponent(fy)}`);
        if (res.success) setOverview(res.data);
      } else if (tab === 'opening') {
        const res = await api.get('/financial-years/opening-balances');
        if (res.success) setObData(res.data);
      } else if (tab === 'parties') {
        const res = await api.get(`/financial-years/reports/party-summary?fy=${encodeURIComponent(fy)}&party_type=${partyType}`);
        if (res.success) setPartySummary(res.data);
      } else if (tab === 'cashbank') {
        const res = await api.get(`/financial-years/reports/cash-bank-summary?fy=${encodeURIComponent(fy)}`);
        if (res.success) setCashBank(res.data);
      } else if (tab === 'daybook') {
        const params = new URLSearchParams({ fy });
        if (dayBookFilter.voucher_type) params.set('voucher_type', dayBookFilter.voucher_type);
        if (dayBookFilter.search.trim()) params.set('search', dayBookFilter.search.trim());
        const res = await api.get(`/financial-years/reports/day-book?${params.toString()}`);
        if (res.success) setDayBook(res.data);
      } else if (tab === 'statutory') {
        const res = await api.get(`/financial-years/reports/statutory-summary?fy=${encodeURIComponent(fy)}`);
        if (res.success) setStatutory(res.data);
      }
    } catch (err) {
      toast.error(err?.message || 'Failed to load financial year report');
    } finally {
      setLoading(false);
    }
  }, [tab, fy, partyType, dayBookFilter.voucher_type]);

  useEffect(() => {
    loadTab();
  }, [loadTab]);

  // ── FY Close / Reopen ──────────────────────────────────────────────────────
  const handleToggleCloseFY = async () => {
    const isClosed = overview?.financial_year?.is_closed;
    const today = new Date().toISOString().split('T')[0];
    const stillActive = !isClosed && overview?.financial_year?.end_date >= today;

    // A year that hasn't ended yet can't be closed — no override, no second
    // button to click through. Just say why and stop.
    if (stillActive) {
      toast.error(`FY ${fy} runs until ${overview?.financial_year?.end_date} and hasn't ended yet, so it can't be closed. Come back after that date.`);
      return;
    }

    const ok = await confirmDialog({
      title: isClosed ? `Reopen FY ${fy}?` : `Close & Lock FY ${fy}?`,
      message: isClosed
        ? `Reopening FY ${fy} will allow modifications inside ${fy} again.`
        : `Closing FY ${fy} marks audit complete and protects balances for period ${overview?.financial_year?.start_date} to ${overview?.financial_year?.end_date}.`,
      confirmText: isClosed ? 'Reopen FY' : 'Close & Lock FY',
      variant: isClosed ? 'default' : 'danger',
    });
    if (!ok) return;
    try {
      const res = await api.post(`/financial-years/${encodeURIComponent(fy)}/${isClosed ? 'reopen' : 'close'}`, {});
      if (res.success) {
        toast.success(res.message);
        loadTab();
      }
    } catch (err) {
      toast.error(err?.message || 'Action failed');
    }
  };

  // ── Opening Balance Editing ────────────────────────────────────────────────
  const updateOBItem = (bucket, id, field, value) => {
    setObData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [bucket]: prev[bucket].map((row) => (row.id === id ? { ...row, [field]: value } : row)),
      };
    });
  };

  const obTotals = useMemo(() => {
    if (!obData) return { debit: 0, credit: 0, diff: 0 };
    let dr = 0;
    let cr = 0;
    ['bank_accounts', 'ledgers', 'clients', 'vendors'].forEach((b) => {
      (obData[b] || []).forEach((row) => {
        const amt = Math.abs(parseFloat(row.opening_balance) || 0);
        if (row.opening_balance_side === 'Cr') cr += amt;
        else dr += amt;
      });
    });
    dr = Math.round(dr * 100) / 100;
    cr = Math.round(cr * 100) / 100;
    return { debit: dr, credit: cr, diff: Math.round((dr - cr) * 100) / 100 };
  }, [obData]);

  const handleSaveOB = async () => {
    if (!obData) return;
    setSavingOB(true);
    try {
      const mapBucket = (arr = []) => arr.map((r) => ({
        id: r.id,
        opening_balance: Math.max(0, parseFloat(r.opening_balance) || 0),
        opening_balance_side: r.opening_balance_side === 'Cr' ? 'Cr' : 'Dr',
        opening_balance_date: r.opening_balance_date || null,
      }));
      const res = await api.put('/financial-years/opening-balances', {
        bank_accounts: mapBucket(obData.bank_accounts),
        ledgers: mapBucket(obData.ledgers),
        clients: mapBucket(obData.clients),
        vendors: mapBucket(obData.vendors),
      });
      if (res.success) {
        setObData(res.data);
        toast.success(res.message || 'Opening balances saved');
      }
    } catch (err) {
      toast.error(err?.message || 'Failed to save opening balances');
    } finally {
      setSavingOB(false);
    }
  };

  const obGrouped = useMemo(() => {
    if (!obData) return [];
    const q = obSearch.trim().toLowerCase();
    return OB_BUCKETS
      .filter(([key]) => obFilter === 'all' || obFilter === key)
      .map(([key, label, hint]) => {
        const rows = (obData[key] || []).filter((item) => {
          if (!q) return true;
          return String(item.name || '').toLowerCase().includes(q) || String(item.sublabel || '').toLowerCase().includes(q);
        });
        let dr = 0;
        let cr = 0;
        rows.forEach((row) => {
          const amt = Math.abs(parseFloat(row.opening_balance) || 0);
          if (row.opening_balance_side === 'Cr') cr += amt; else dr += amt;
        });
        return { key, label, hint, rows, dr: Math.round(dr * 100) / 100, cr: Math.round(cr * 100) / 100 };
      });
  }, [obData, obFilter, obSearch]);

  const filteredParties = useMemo(() => {
    const rows = partySummary?.rows || [];
    const q = partySearch.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => String(r.party_name || '').toLowerCase().includes(q) || String(r.sublabel || '').toLowerCase().includes(q));
  }, [partySummary, partySearch]);

  const bounds = fyBounds(fy);

  return (
    <div className="space-y-5 animate-fade-in pb-12">
      {/* Header & Global FY Switcher */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-white rounded-xl border border-slate-200 shadow-sm p-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
            <CalendarRange className="text-teal-600 shrink-0" size={24} />
            Financial Year Reports
          </h1>
          <p className="text-sm text-slate-500 mt-0.5 max-w-xl">
            A Financial Year runs 1 April to 31 March. Pick a year, check it's ready, then close &amp; lock it once your CA has finalized the books — locking stops anyone from accidentally changing old entries.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <FinancialYearSelector value={fy} onChange={handleFYChange} />
          <div className="flex items-center gap-1.5 border-l border-slate-200 pl-2.5">
            <Link to={`/trial-balance?fy=${encodeURIComponent(fy)}`}
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 no-underline">
              <Scale size={13} className="text-teal-600" /> Trial Balance
            </Link>
            <Link to={`/pl-account?fy=${encodeURIComponent(fy)}`}
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 no-underline">
              <Wallet size={13} className="text-teal-600" /> P&amp;L A/c
            </Link>
            <Link to={`/balance-sheet?fy=${encodeURIComponent(fy)}`}
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 no-underline">
              <BarChart3 size={13} className="text-teal-600" /> Balance Sheet
            </Link>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 bg-white rounded-xl border border-slate-200 p-1.5 shadow-sm">
        {TABS.map((t) => (
          <button key={t.id} type="button" onClick={() => handleTabChange(t.id)}
            className={`px-3.5 py-2 rounded-lg text-sm font-semibold inline-flex items-center gap-1.5 border-none cursor-pointer transition-colors ${
              tab === t.id ? 'bg-teal-600 text-white shadow-sm' : 'bg-transparent text-slate-600 hover:bg-slate-50'
            }`}>
            <t.icon size={15} /> {t.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-slate-500 -mt-3 px-1">
        {TABS.find((t) => t.id === tab)?.desc}
      </p>

      {loading ? (
        <div className="bg-white rounded-xl border border-slate-200 p-14 text-center text-slate-400">
          Loading FY {fy} data...
        </div>
      ) : (
        <>
          {/* ═══ TAB 1: OVERVIEW & CLOSE YEAR ═══ */}
          {tab === 'overview' && overview && (
            <div className="space-y-5">
              {/* Status + Year-End Closing Checklist — the actionable part, shown first */}
              <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4 mb-4">
                  <div>
                    <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
                      <FileCheck className="text-teal-600" size={20} />
                      Is FY {fy} ready to close?
                      {overview.financial_year?.is_closed ? (
                        <span className="inline-flex items-center gap-1 text-xs font-bold bg-slate-800 text-white px-2 py-0.5 rounded-full">
                          <Lock size={11} /> Closed &amp; Locked
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs font-bold bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-full">
                          <Unlock size={11} /> Open
                        </span>
                      )}
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5 max-w-lg">
                      {!overview.financial_year?.is_closed && overview.financial_year?.end_date >= new Date().toISOString().split('T')[0]
                        ? `This year isn't over yet — it runs until ${overview.financial_year?.end_date}. You can only close a year after it has ended.`
                        : 'Check the items below before locking. Once closed, nobody can add or edit an entry dated inside this year — you\'d have to reopen it first. Closing balances automatically carry forward to 1 April as next year\'s opening.'}
                    </p>
                  </div>
                  {(() => {
                    const stillActiveYear = !overview.financial_year?.is_closed
                      && overview.financial_year?.end_date >= new Date().toISOString().split('T')[0];
                    if (stillActiveYear) {
                      return (
                        <button type="button" disabled title="This year hasn't ended yet"
                          className="px-4 py-2 rounded-lg text-sm font-semibold inline-flex items-center gap-1.5 border-none shrink-0 bg-slate-100 text-slate-400 cursor-not-allowed">
                          <Lock size={15} /> Not Ready to Close
                        </button>
                      );
                    }
                    return (
                      <button type="button" onClick={handleToggleCloseFY}
                        className={`px-4 py-2 rounded-lg text-sm font-semibold inline-flex items-center gap-1.5 border-none cursor-pointer shrink-0 ${
                          overview.financial_year?.is_closed
                            ? 'bg-amber-600 hover:bg-amber-700 text-white'
                            : 'bg-slate-800 hover:bg-slate-900 text-white'
                        }`}>
                        {overview.financial_year?.is_closed ? <><Unlock size={15} /> Reopen FY {fy}</> : <><Lock size={15} /> Close &amp; Lock FY {fy}</>}
                      </button>
                    );
                  })()}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
                  {[
                    {
                      ok: overview.checklist.opening_balances_tallied,
                      label: overview.checklist.opening_balances_tallied
                        ? 'Opening Balances Tallied (Dr = Cr)'
                        : `Opening Balance Difference: ₹${fmt(Math.abs(overview.checklist.opening_difference))}`,
                      action: () => handleTabChange('opening'),
                      actionText: 'Fix Opening',
                    },
                    {
                      ok: overview.checklist.trial_balance_balanced,
                      label: overview.checklist.trial_balance_balanced
                        ? 'Trial Balance Balanced'
                        : 'Trial Balance has discrepancy',
                      action: () => navigate(`/trial-balance?fy=${encodeURIComponent(fy)}`),
                      actionText: 'Open Trial Balance',
                    },
                    {
                      ok: overview.checklist.draft_vouchers === 0,
                      label: overview.checklist.draft_vouchers === 0
                        ? 'No Draft Vouchers pending'
                        : `${overview.checklist.draft_vouchers} Draft Voucher(s) unposted in FY`,
                      action: () => navigate('/vouchers'),
                      actionText: 'Review Vouchers',
                    },
                    {
                      ok: overview.checklist.draft_invoices === 0 && overview.checklist.pending_expenses === 0,
                      label: (overview.checklist.draft_invoices === 0 && overview.checklist.pending_expenses === 0)
                        ? 'No Draft Invoices or Pending Expenses'
                        : `${overview.checklist.draft_invoices} Draft Invoice(s) · ${overview.checklist.pending_expenses} Pending Expense(s)`,
                      action: () => navigate('/invoices'),
                      actionText: 'Review Bills',
                    },
                  ].map((item, idx) => (
                    <div key={idx} className={`flex items-center justify-between p-3.5 rounded-lg border ${item.ok ? 'bg-emerald-50/50 border-emerald-200' : 'bg-amber-50 border-amber-200'}`}>
                      <span className="inline-flex items-center gap-2 font-medium text-slate-800">
                        {item.ok ? <CheckCircle2 size={17} className="text-emerald-600 shrink-0" /> : <AlertTriangle size={17} className="text-amber-600 shrink-0" />}
                        {item.label}
                      </span>
                      {!item.ok && (
                        <button type="button" onClick={item.action} className="text-xs font-semibold text-teal-700 hover:underline bg-transparent border-none cursor-pointer">
                          {item.actionText} →
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* At a Glance — secondary, scan-only numbers */}
              <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
                <h3 className="text-xs font-semibold uppercase text-slate-500 mb-3">FY {fy} at a glance</h3>
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 text-sm">
                  <div>
                    <p className="text-slate-500">Billed</p>
                    <p className="text-lg font-bold text-slate-900">₹{fmt(overview.kpis.revenue_billed)}</p>
                    <p className="text-xs text-slate-400">Collected ₹{fmt(overview.kpis.revenue_collected)}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Expenses + Payroll</p>
                    <p className="text-lg font-bold text-rose-600">₹{fmt(overview.kpis.expenses_total + overview.kpis.payroll_total)}</p>
                    <p className="text-xs text-slate-400">Payroll ₹{fmt(overview.kpis.payroll_total)}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Net Profit (accrual)</p>
                    <p className={`text-lg font-bold ${overview.kpis.net_surplus_accrual_basis >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                      ₹{fmt(overview.kpis.net_surplus_accrual_basis)}
                    </p>
                    <p className="text-xs text-slate-400">Cash basis ₹{fmt(overview.kpis.net_surplus_cash_basis)}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Cash &amp; Bank (31 Mar)</p>
                    <p className="text-lg font-bold text-slate-900">₹{fmt(overview.kpis.cash_bank_closing)}</p>
                    <p className="text-xs text-slate-400">Opening ₹{fmt(overview.kpis.cash_bank_opening)}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Debtors (clients owe you)</p>
                    <p className="text-lg font-bold text-sky-700">{fmtSide(overview.kpis.debtors_closing.amount, overview.kpis.debtors_closing.side)}</p>
                    <p className="text-xs text-slate-400">Opening {fmtSide(overview.kpis.debtors_opening.amount, overview.kpis.debtors_opening.side)}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Creditors (you owe vendors)</p>
                    <p className="text-lg font-bold text-amber-700">{fmtSide(overview.kpis.creditors_closing.amount, overview.kpis.creditors_closing.side)}</p>
                    <p className="text-xs text-slate-400">Opening {fmtSide(overview.kpis.creditors_opening.amount, overview.kpis.creditors_opening.side)}</p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ═══ TAB 2: OPENING BALANCES SETUP ═══ */}
          {tab === 'opening' && obData && (
            <div className="space-y-4">
              <div className="bg-sky-50 border border-sky-200 rounded-xl p-4 text-sm text-sky-900">
                <strong>What's this?</strong> Opening Balance is what each account or party carried in from{' '}
                <em>before</em> this software was tracking it — e.g. what a client still owed you, or what was in the
                bank, on day one of FY {fy}. Set it once; new ledgers can also have their opening balance set directly
                when you create them. You don't need to touch anything already correct below.
              </div>

              <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input value={obSearch} onChange={(e) => setObSearch(e.target.value)}
                      placeholder="Search account / party..."
                      className="pl-9 pr-3 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-teal-500" />
                  </div>
                  <Select value={obFilter} onChange={(e) => setObFilter(e.target.value)}
                    className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm bg-white">
                    <option value="all">All Categories</option>
                    <option value="bank_accounts">Bank &amp; Cash Accounts</option>
                    <option value="ledgers">Ledgers (Capital, Loans, Assets)</option>
                    <option value="clients">Clients (Sundry Debtors)</option>
                    <option value="vendors">Vendors (Sundry Creditors)</option>
                  </Select>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 flex items-center gap-3">
                    <span>Total Dr: <strong className="text-slate-900">₹{fmt(obTotals.debit)}</strong></span>
                    <span>Total Cr: <strong className="text-slate-900">₹{fmt(obTotals.credit)}</strong></span>
                    <span className={Math.abs(obTotals.diff) < 0.01 ? 'text-emerald-700 font-bold' : 'text-amber-700 font-bold'}>
                      {Math.abs(obTotals.diff) < 0.01 ? 'Tallied ✓' : `Diff: ₹${fmt(Math.abs(obTotals.diff))} (${obTotals.diff > 0 ? 'Dr' : 'Cr'})`}
                    </span>
                  </div>
                  <button type="button" onClick={handleSaveOB} disabled={savingOB}
                    className="px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-sm font-semibold inline-flex items-center gap-1.5 border-none cursor-pointer disabled:opacity-50">
                    <Save size={15} /> {savingOB ? 'Saving...' : 'Save Opening Balances'}
                  </button>
                </div>
              </div>

              {obGrouped.every((g) => g.rows.length === 0) && (
                <div className="bg-white rounded-xl border border-slate-200 p-10 text-center text-slate-400">
                  No matching accounts found.
                </div>
              )}

              {obGrouped.map((group) => group.rows.length > 0 && (
                <details key={group.key} className="bg-white rounded-xl border border-slate-200 shadow-sm group" open>
                  <summary className="cursor-pointer select-none p-4 flex flex-wrap items-center justify-between gap-2 list-none">
                    <div>
                      <span className="font-bold text-slate-800">{group.label}</span>
                      <span className="text-xs text-slate-400 ml-2">({group.rows.length})</span>
                      <p className="text-xs text-slate-500 mt-0.5">{group.hint}</p>
                    </div>
                    <span className="text-xs font-mono text-slate-500">
                      Dr ₹{fmt(group.dr)} · Cr ₹{fmt(group.cr)}
                    </span>
                  </summary>
                  <div className="overflow-x-auto border-t border-slate-100">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-50 text-slate-500 text-xs uppercase">
                        <tr>
                          <th className="text-left px-4 py-2.5">Account / Party</th>
                          <th className="text-right px-4 py-2.5">Opening Amount (₹)</th>
                          <th className="text-center px-4 py-2.5">Dr / Cr</th>
                          <th className="text-center px-4 py-2.5">As-On Date</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.rows.map((row) => (
                          <tr key={row.id} className="border-t border-slate-100 hover:bg-slate-50/70">
                            <td className="px-4 py-2.5">
                              <div className="font-semibold text-slate-800">{row.name}</div>
                              {row.sublabel && <div className="text-xs text-slate-400">{row.sublabel}</div>}
                            </td>
                            <td className="px-4 py-2.5 text-right">
                              <input type="number" step="0.01" min="0"
                                value={row.opening_balance}
                                onChange={(e) => updateOBItem(group.key, row.id, 'opening_balance', e.target.value)}
                                className="w-36 px-2.5 py-1.5 border border-slate-200 rounded-lg text-right font-mono text-sm focus:outline-none focus:ring-2 focus:ring-teal-500" />
                            </td>
                            <td className="px-4 py-2.5 text-center">
                              <Select value={row.opening_balance_side}
                                onChange={(e) => updateOBItem(group.key, row.id, 'opening_balance_side', e.target.value)}
                                className="w-20 px-2 py-1.5 border border-slate-200 rounded-lg text-sm bg-white font-semibold">
                                <option value="Dr">Dr</option>
                                <option value="Cr">Cr</option>
                              </Select>
                            </td>
                            <td className="px-4 py-2.5 text-center">
                              <input type="date" value={row.opening_balance_date || ''}
                                onChange={(e) => updateOBItem(group.key, row.id, 'opening_balance_date', e.target.value)}
                                className="px-2 py-1 border border-slate-200 rounded-lg text-xs text-slate-700" />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              ))}
            </div>
          )}

          {/* ═══ TAB 3: PARTY FY SUMMARY (DEBTORS & CREDITORS) ═══ */}
          {tab === 'parties' && partySummary && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
              <div className="p-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-lg bg-slate-100 p-1">
                    {[
                      ['client', 'Clients (Debtors)'],
                      ['vendor', 'Vendors (Creditors)'],
                    ].map(([k, lbl]) => (
                      <button key={k} type="button" onClick={() => setPartyType(k)}
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold border-none cursor-pointer ${partyType === k ? 'bg-white text-teal-700 shadow-sm' : 'bg-transparent text-slate-600'}`}>
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <div className="relative">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input value={partySearch} onChange={(e) => setPartySearch(e.target.value)}
                      placeholder="Search party..."
                      className="pl-9 pr-3 py-1.5 border border-slate-200 rounded-lg text-sm" />
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <a href={exportLink('reports/party-summary/export', { party_type: partyType, format: 'xlsx' })}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                    <Download size={14} /> Excel
                  </a>
                  <a href={exportLink('reports/party-summary/export', { party_type: partyType, format: 'pdf' })}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                    <Download size={14} /> PDF
                  </a>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-slate-500 text-xs uppercase">
                    <tr>
                      <th className="text-left px-4 py-3">Party Name</th>
                      <th className="text-right px-4 py-3">Opening (1 Apr)</th>
                      <th className="text-right px-4 py-3">{partyType === 'vendor' ? 'Paid (Dr)' : 'Billed (Dr)'}</th>
                      <th className="text-right px-4 py-3">{partyType === 'vendor' ? 'Purchased (Cr)' : 'Received (Cr)'}</th>
                      <th className="text-right px-4 py-3">Closing (31 Mar)</th>
                      <th className="text-center px-4 py-3">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredParties.length === 0 ? (
                      <tr><td colSpan={6} className="text-center py-10 text-slate-400">No party balances or activity for FY {fy}.</td></tr>
                    ) : filteredParties.map((r) => (
                      <tr key={r.party_id} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-2.5">
                          <div className="font-semibold text-slate-800">{r.party_name}</div>
                          {r.sublabel && <div className="text-xs text-slate-400">{r.sublabel}</div>}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-slate-700">{fmtSide(r.opening_amount, r.opening_side)}</td>
                        <td className="px-4 py-2.5 text-right font-mono text-slate-700">₹{fmt(r.period_debit)}</td>
                        <td className="px-4 py-2.5 text-right font-mono text-slate-700">₹{fmt(r.period_credit)}</td>
                        <td className="px-4 py-2.5 text-right font-mono font-bold text-slate-900">{fmtSide(r.closing_amount, r.closing_side)}</td>
                        <td className="px-4 py-2.5 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            <Link to={`/account-ledger?type=${r.party_type}&id=${r.party_id}&from=${bounds.start_date}&to=${bounds.end_date}`}
                              className="text-xs font-semibold text-teal-700 hover:underline inline-flex items-center gap-0.5 no-underline">
                              Ledger <ExternalLink size={11} />
                            </Link>
                            <a href={exportLink('reports/party-confirmation', { party_type: r.party_type, party_id: r.party_id })}
                              className="text-xs font-semibold text-slate-700 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 px-2 py-1 rounded inline-flex items-center gap-1 no-underline">
                              <Download size={11} /> Confirm PDF
                            </a>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  {filteredParties.length > 0 && (
                    <tfoot className="bg-slate-50 border-t-2 border-slate-300 font-bold text-slate-900">
                      <tr>
                        <td className="px-4 py-3">Total ({partySummary.totals.count} Parties)</td>
                        <td className="px-4 py-3 text-right font-mono">{fmtSide(partySummary.totals.opening.amount, partySummary.totals.opening.side)}</td>
                        <td className="px-4 py-3 text-right font-mono">₹{fmt(partySummary.totals.period_debit)}</td>
                        <td className="px-4 py-3 text-right font-mono">₹{fmt(partySummary.totals.period_credit)}</td>
                        <td className="px-4 py-3 text-right font-mono">{fmtSide(partySummary.totals.closing.amount, partySummary.totals.closing.side)}</td>
                        <td></td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>
          )}

          {/* ═══ TAB 4: CASH & BANK FY SUMMARY ═══ */}
          {tab === 'cashbank' && cashBank && (
            <div className="space-y-5">
              <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
                <div className="p-4 border-b border-slate-100 flex items-center justify-between">
                  <h3 className="font-bold text-slate-800">Account-wise Opening &amp; Closing Balances (FY {fy})</h3>
                  <div className="flex items-center gap-2">
                    <a href={exportLink('reports/cash-bank-summary/export', { format: 'xlsx' })}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                      <Download size={14} /> Excel
                    </a>
                    <a href={exportLink('reports/cash-bank-summary/export', { format: 'pdf' })}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                      <Download size={14} /> PDF
                    </a>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 text-slate-500 text-xs uppercase">
                      <tr>
                        <th className="text-left px-4 py-3">Account Name</th>
                        <th className="text-left px-4 py-3">Type</th>
                        <th className="text-right px-4 py-3">Opening (1 Apr)</th>
                        <th className="text-right px-4 py-3">Receipts (Dr)</th>
                        <th className="text-right px-4 py-3">Payments (Cr)</th>
                        <th className="text-right px-4 py-3">Closing (31 Mar)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cashBank.accounts.map((a) => (
                        <tr key={a.id} className="border-t border-slate-100 hover:bg-slate-50">
                          <td className="px-4 py-2.5 font-semibold text-slate-800">
                            <Link to={`/account-ledger?type=bank_account&id=${a.id}&from=${bounds.start_date}&to=${bounds.end_date}`}
                              className="text-slate-800 hover:text-teal-700 no-underline">
                              {a.account_name}
                            </Link>
                          </td>
                          <td className="px-4 py-2.5 text-xs uppercase text-slate-500">{a.account_type}</td>
                          <td className="px-4 py-2.5 text-right font-mono">₹{fmt(a.opening)}</td>
                          <td className="px-4 py-2.5 text-right font-mono text-emerald-700">₹{fmt(a.receipts)}</td>
                          <td className="px-4 py-2.5 text-right font-mono text-rose-700">₹{fmt(a.payments)}</td>
                          <td className="px-4 py-2.5 text-right font-mono font-bold">₹{fmt(a.closing)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="bg-slate-50 border-t-2 border-slate-300 font-bold">
                      <tr>
                        <td colSpan={2} className="px-4 py-3">Total Cash &amp; Bank</td>
                        <td className="px-4 py-3 text-right font-mono">₹{fmt(cashBank.totals.opening)}</td>
                        <td className="px-4 py-3 text-right font-mono text-emerald-700">₹{fmt(cashBank.totals.receipts)}</td>
                        <td className="px-4 py-3 text-right font-mono text-rose-700">₹{fmt(cashBank.totals.payments)}</td>
                        <td className="px-4 py-3 text-right font-mono">₹{fmt(cashBank.totals.closing)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>

              <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
                <div className="p-4 border-b border-slate-100">
                  <h3 className="font-bold text-slate-800">Monthly Cash &amp; Bank Movement (Apr – Mar)</h3>
                </div>
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-slate-500 text-xs uppercase">
                    <tr>
                      <th className="text-left px-4 py-3">Month</th>
                      <th className="text-right px-4 py-3">Opening</th>
                      <th className="text-right px-4 py-3">Receipts</th>
                      <th className="text-right px-4 py-3">Payments</th>
                      <th className="text-right px-4 py-3">Closing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cashBank.monthly.map((m) => (
                      <tr key={m.ym} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-2 font-medium text-slate-800">{m.month}</td>
                        <td className="px-4 py-2 text-right font-mono text-slate-600">₹{fmt(m.opening)}</td>
                        <td className="px-4 py-2 text-right font-mono text-emerald-700">₹{fmt(m.receipts)}</td>
                        <td className="px-4 py-2 text-right font-mono text-rose-700">₹{fmt(m.payments)}</td>
                        <td className="px-4 py-2 text-right font-mono font-semibold text-slate-900">₹{fmt(m.closing)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ═══ TAB 5: DAY BOOK ═══ */}
          {tab === 'daybook' && dayBook && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
              <div className="p-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Select value={dayBookFilter.voucher_type}
                    onChange={(e) => setDayBookFilter((f) => ({ ...f, voucher_type: e.target.value }))}
                    className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm bg-white">
                    <option value="">All Voucher Types</option>
                    <option value="bank_receipt">Bank Receipt</option>
                    <option value="cash_receipt">Cash Receipt</option>
                    <option value="bank_payment">Bank Payment</option>
                    <option value="cash_payment">Cash Payment</option>
                    <option value="journal">Journal</option>
                    <option value="contra">Contra</option>
                    <option value="salary">Salary</option>
                    <option value="petty_cash">Petty Cash</option>
                    <option value="debit_note">Debit Note</option>
                    <option value="credit_note">Credit Note</option>
                  </Select>
                  <div className="relative">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input value={dayBookFilter.search}
                      onChange={(e) => setDayBookFilter((f) => ({ ...f, search: e.target.value }))}
                      onKeyDown={(e) => { if (e.key === 'Enter') loadTab(); }}
                      placeholder="Voucher #, party, narration..."
                      className="pl-9 pr-3 py-1.5 border border-slate-200 rounded-lg text-sm" />
                  </div>
                  <button type="button" onClick={loadTab}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 cursor-pointer">
                    <RefreshCw size={13} /> Filter
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <a href={exportLink('reports/day-book/export', { voucher_type: dayBookFilter.voucher_type, search: dayBookFilter.search, format: 'xlsx' })}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                    <Download size={14} /> Excel
                  </a>
                  <a href={exportLink('reports/day-book/export', { voucher_type: dayBookFilter.voucher_type, search: dayBookFilter.search, format: 'pdf' })}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                    <Download size={14} /> PDF
                  </a>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-slate-500 text-xs uppercase">
                    <tr>
                      <th className="text-left px-4 py-3">Date</th>
                      <th className="text-left px-4 py-3">Voucher No.</th>
                      <th className="text-left px-4 py-3">Type</th>
                      <th className="text-left px-4 py-3">Debit A/c</th>
                      <th className="text-left px-4 py-3">Credit A/c</th>
                      <th className="text-left px-4 py-3">Narration</th>
                      <th className="text-right px-4 py-3">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dayBook.rows.length === 0 ? (
                      <tr><td colSpan={7} className="text-center py-10 text-slate-400">No posted vouchers in FY {fy}.</td></tr>
                    ) : dayBook.rows.map((v) => (
                      <tr key={v.id} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-2 text-slate-600 whitespace-nowrap">{v.date_formatted}</td>
                        <td className="px-4 py-2 font-mono text-xs font-semibold text-slate-800">{v.voucher_number}</td>
                        <td className="px-4 py-2 text-xs uppercase text-slate-500">{v.voucher_type?.replace(/_/g, ' ')}</td>
                        <td className="px-4 py-2 text-slate-800">{v.debit_name}</td>
                        <td className="px-4 py-2 text-slate-800">{v.credit_name}</td>
                        <td className="px-4 py-2 text-xs text-slate-500 max-w-xs truncate">{v.narration || '—'}</td>
                        <td className="px-4 py-2 text-right font-mono font-semibold text-slate-900">₹{fmt(v.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                  {dayBook.rows.length > 0 && (
                    <tfoot className="bg-slate-50 border-t-2 border-slate-300 font-bold">
                      <tr>
                        <td colSpan={6} className="px-4 py-3">Total ({dayBook.totals.count} Posted Vouchers)</td>
                        <td className="px-4 py-3 text-right font-mono">₹{fmt(dayBook.totals.total_amount)}</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>
          )}

          {/* ═══ TAB 6: TAX & STATUTORY ANNUAL SUMMARY ═══ */}
          {tab === 'statutory' && statutory && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
              <div className="p-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-bold text-slate-800">Annual GST, TDS &amp; Payroll Statutory Summary (FY {fy})</h3>
                  <p className="text-xs text-slate-500">12-month reconciliation matrix for GSTR-9, ITR &amp; Form 26AS / AIS</p>
                </div>
                <div className="flex items-center gap-2">
                  <a href={exportLink('reports/statutory-summary/export', { format: 'xlsx' })}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                    <Download size={14} /> Excel
                  </a>
                  <a href={exportLink('reports/statutory-summary/export', { format: 'pdf' })}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 no-underline">
                    <Download size={14} /> PDF
                  </a>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-slate-500 text-xs uppercase">
                    <tr>
                      <th className="text-left px-4 py-3">Month</th>
                      <th className="text-right px-4 py-3">Taxable Sales</th>
                      <th className="text-right px-4 py-3">Output GST</th>
                      <th className="text-right px-4 py-3">Input GST</th>
                      <th className="text-right px-4 py-3">Net GST</th>
                      <th className="text-right px-4 py-3">TDS Recv.</th>
                      <th className="text-right px-4 py-3">Gross Payroll</th>
                      <th className="text-right px-4 py-3">PF</th>
                      <th className="text-right px-4 py-3">ESIC</th>
                    </tr>
                  </thead>
                  <tbody>
                    {statutory.months.map((m) => (
                      <tr key={m.ym} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-4 py-2 font-medium text-slate-800">{m.month}</td>
                        <td className="px-4 py-2 text-right font-mono">₹{fmt(m.taxable_sales)}</td>
                        <td className="px-4 py-2 text-right font-mono">₹{fmt(m.output_gst)}</td>
                        <td className="px-4 py-2 text-right font-mono text-emerald-700">₹{fmt(m.input_gst)}</td>
                        <td className="px-4 py-2 text-right font-mono font-semibold text-amber-700">₹{fmt(m.net_gst_payable)}</td>
                        <td className="px-4 py-2 text-right font-mono">₹{fmt(m.tds_receivable)}</td>
                        <td className="px-4 py-2 text-right font-mono">₹{fmt(m.gross_payroll)}</td>
                        <td className="px-4 py-2 text-right font-mono">₹{fmt(m.pf_total)}</td>
                        <td className="px-4 py-2 text-right font-mono">₹{fmt(m.esi_total)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-50 border-t-2 border-slate-300 font-bold">
                    <tr>
                      <td className="px-4 py-3">Annual Total</td>
                      <td className="px-4 py-3 text-right font-mono">₹{fmt(statutory.totals.taxable_sales)}</td>
                      <td className="px-4 py-3 text-right font-mono">₹{fmt(statutory.totals.output_gst)}</td>
                      <td className="px-4 py-3 text-right font-mono text-emerald-700">₹{fmt(statutory.totals.input_gst)}</td>
                      <td className="px-4 py-3 text-right font-mono text-amber-700">₹{fmt(statutory.totals.net_gst_payable)}</td>
                      <td className="px-4 py-3 text-right font-mono">₹{fmt(statutory.totals.tds_receivable)}</td>
                      <td className="px-4 py-3 text-right font-mono">₹{fmt(statutory.totals.gross_payroll)}</td>
                      <td className="px-4 py-3 text-right font-mono">₹{fmt(statutory.totals.pf_total)}</td>
                      <td className="px-4 py-3 text-right font-mono">₹{fmt(statutory.totals.esi_total)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
