import { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Scale, Download, Printer, Columns, CheckCircle2, AlertTriangle } from 'lucide-react';
import api from '../services/api';
import { toast } from '../context/ToastContext';
import { getApiBaseUrl } from '../utils/apiUrl';
import TallyReportDocument from '../components/TallyReportDocument';
import FinancialYearSelector, { getCurrentFYLabel, fyBounds } from '../components/FinancialYearSelector';

const todayStr = () => new Date().toISOString().split('T')[0];

const formatDateLong = (d) => {
  try {
    return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' }).replace(/ /g, '-');
  } catch { return d; }
};

function toRows(groups, isFull) {
  const rows = [];
  const pick = (r) => (isFull
    ? {
        particulars: r.name,
        opening_debit: r.opening_debit,
        opening_credit: r.opening_credit,
        period_debit: r.period_debit,
        period_credit: r.period_credit,
        debit: r.debit,
        credit: r.credit,
      }
    : { particulars: r.name, debit: r.debit, credit: r.credit });

  groups.forEach((g) => {
    rows.push({ type: 'group', indent: 0, values: pick(g) });
    g.items.forEach((it) => {
      rows.push({ type: 'detail', indent: 1, values: pick(it) });
    });
  });
  return rows;
}

export default function TrialBalance() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialFY = searchParams.get('fy') || getCurrentFYLabel();
  const [fy, setFy] = useState(initialFY);
  const [fromDate, setFromDate] = useState(() => fyBounds(initialFY).start_date);
  const [asOnDate, setAsOnDate] = useState(() => {
    const cur = getCurrentFYLabel();
    return initialFY === cur ? todayStr() : fyBounds(initialFY).end_date;
  });
  const [mode, setMode] = useState('full'); // 'full' | 'closing'
  const [company, setCompany] = useState({});
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    api.get('/settings/system/agency_settings')
      .then((res) => {
        const parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
        if (parsed) setCompany(parsed);
      })
      .catch(() => {});
  }, []);

  const handleFYChange = (meta) => {
    if (!meta?.label) return;
    setFy(meta.label);
    setFromDate(meta.start_date);
    const cur = getCurrentFYLabel();
    const t = todayStr();
    setAsOnDate(meta.label === cur && meta.end_date > t ? t : meta.end_date);
    setSearchParams({ fy: meta.label });
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ fy, from_date: fromDate, as_on_date: asOnDate });
      const res = await api.get(`/trial-balance?${params.toString()}`);
      if (res.success) setData(res.data);
      else toast.error(res.message || 'Failed to load trial balance');
    } catch (e) {
      toast.error(e?.message || 'Failed to load trial balance');
    }
    setLoading(false);
  }, [fy, fromDate, asOnDate]);

  useEffect(() => { load(); }, [load]);

  const isFull = mode === 'full';
  const columns = isFull
    ? [
        { key: 'particulars', label: 'Particulars' },
        { key: 'opening_debit', label: 'Op. Debit', money: true },
        { key: 'opening_credit', label: 'Op. Credit', money: true },
        { key: 'period_debit', label: 'Tx. Debit', money: true },
        { key: 'period_credit', label: 'Tx. Credit', money: true },
        { key: 'debit', label: 'Cl. Debit', money: true },
        { key: 'credit', label: 'Cl. Credit', money: true },
      ]
    : [
        { key: 'particulars', label: 'Particulars' },
        { key: 'debit', label: 'Debit', money: true },
        { key: 'credit', label: 'Credit', money: true },
      ];

  const rows = data ? [
    ...toRows(data.groups, isFull),
    {
      type: 'total',
      indent: 0,
      values: isFull
        ? {
            particulars: 'Grand Total',
            opening_debit: data.grand_total_opening_debit,
            opening_credit: data.grand_total_opening_credit,
            period_debit: data.grand_total_period_debit,
            period_credit: data.grand_total_period_credit,
            debit: data.grand_total_debit,
            credit: data.grand_total_credit,
          }
        : {
            particulars: 'Grand Total',
            debit: data.grand_total_debit,
            credit: data.grand_total_credit,
          },
    },
  ] : [];

  const exportUrl = (format) => {
    const token = localStorage.getItem('token') || sessionStorage.getItem('token');
    const params = new URLSearchParams({
      fy,
      from_date: fromDate,
      as_on_date: asOnDate,
      mode,
      format,
      ...(token ? { token } : {}),
    });
    return `${getApiBaseUrl()}/trial-balance/export?${params.toString()}`;
  };

  return (
    <div className="space-y-4 animate-fade-in pb-10">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <div>
          <h1 className="text-2xl font-bold text-slate-800 flex items-center gap-2">
            <Scale className="text-teal-600 shrink-0" size={24} /> Trial Balance
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Tally-style Financial Year Trial Balance with Opening Balances, FY Transactions &amp; Closing Balances (P&amp;L ledgers reset on 1 Apr).
          </p>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 flex flex-wrap items-center gap-3 print:hidden">
        <FinancialYearSelector value={fy} onChange={handleFYChange} />

        <div className="flex items-center gap-2 border-l border-slate-200 pl-3">
          <label className="text-xs text-slate-500 font-medium">From</label>
          <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)}
            className="px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-teal-500" />
          <label className="text-xs text-slate-500 font-medium">To</label>
          <input type="date" value={asOnDate} onChange={(e) => setAsOnDate(e.target.value)}
            className="px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-teal-500" />
        </div>

        <div className="inline-flex rounded-lg bg-slate-100 p-1">
          {[
            ['full', 'Full (Op / Tx / Cl)'],
            ['closing', 'Closing Only'],
          ].map(([k, lbl]) => (
            <button key={k} type="button" onClick={() => setMode(k)}
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold border-none cursor-pointer ${mode === k ? 'bg-white text-teal-700 shadow-sm' : 'bg-transparent text-slate-600'}`}>
              <Columns size={13} /> {lbl}
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-medium cursor-pointer">
            <Printer size={15} /> Print
          </button>
          <a href={exportUrl('xlsx')} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold no-underline">
            <Download size={15} /> Excel
          </a>
          <a href={exportUrl('pdf')} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-sm font-semibold no-underline">
            <Download size={15} /> PDF
          </a>
        </div>
      </div>

      {data && (
        <div className="flex flex-wrap items-center gap-3 print:hidden">
          <div className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold ${data.is_balanced ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}>
            {data.is_balanced ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
            {data.is_balanced ? 'Trial Balance Tallied' : 'Trial Balance Unbalanced'}
          </div>
          {Math.abs(data.opening_difference || 0) >= 0.01 && (
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200">
              <AlertTriangle size={14} />
              Difference in Opening Balances: ₹{Math.abs(data.opening_difference).toLocaleString('en-IN', { minimumFractionDigits: 2 })} ({data.opening_difference > 0 ? 'Excess Dr' : 'Excess Cr'})
            </div>
          )}
        </div>
      )}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 overflow-x-auto print:border-none print:shadow-none print:rounded-none">
        {loading ? (
          <div className="text-center py-16 text-slate-400">Loading...</div>
        ) : (
          <TallyReportDocument
            companyName={company.agency_name}
            companyAddress={company.agency_address}
            companyEmail={company.agency_email}
            title="Trial Balance"
            subtitle={`FY ${data?.financial_year || fy} (${formatDateLong(fromDate)} to ${formatDateLong(asOnDate)})`}
            groupHeader={isFull ? 'Opening  |  Transactions  |  Closing Balance' : 'Closing Balance'}
            columns={columns}
            rows={rows}
          />
        )}
      </div>
    </div>
  );
}
