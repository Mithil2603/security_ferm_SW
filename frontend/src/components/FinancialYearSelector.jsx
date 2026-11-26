import { useState, useEffect } from 'react';
import { CalendarRange, Lock } from 'lucide-react';
import api from '../services/api';
import Select from './ui/Select';

export function getCurrentFYLabel() {
  const now = new Date();
  const y = now.getFullYear();
  const sy = now.getMonth() >= 3 ? y : y - 1;
  return `${sy}-${String(sy + 1).slice(-2)}`;
}

export function fyBounds(label) {
  const m = String(label || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) {
    const cur = getCurrentFYLabel();
    return fyBounds(cur);
  }
  const sy = parseInt(m[1], 10);
  const ey = sy + 1;
  return {
    label: `${sy}-${String(ey).slice(-2)}`,
    start_date: `${sy}-04-01`,
    end_date: `${ey}-03-31`,
  };
}

export default function FinancialYearSelector({ value, onChange, className = '' }) {
  const [years, setYears] = useState([]);

  useEffect(() => {
    let active = true;
    api.get('/financial-years')
      .then((res) => {
        if (active && res?.success && Array.isArray(res.data) && res.data.length > 0) {
          setYears(res.data);
        }
      })
      .catch(() => {
        const cur = getCurrentFYLabel();
        const curSy = parseInt(cur.slice(0, 4), 10);
        const fallback = [curSy + 1, curSy, curSy - 1, curSy - 2].map((sy) => ({
          label: `${sy}-${String(sy + 1).slice(-2)}`,
          start_date: `${sy}-04-01`,
          end_date: `${sy + 1}-03-31`,
          is_closed: false,
        }));
        if (active) setYears(fallback);
      });
    return () => { active = false; };
  }, []);

  const currentMeta = years.find((y) => y.label === value) || (value ? fyBounds(value) : null);

  return (
    <div className={`inline-flex items-center gap-2 ${className}`}>
      <CalendarRange size={16} className="text-teal-600 shrink-0" />
      <span className="text-xs font-semibold text-slate-600 uppercase tracking-wide whitespace-nowrap">FY</span>
      <Select
        value={value || ''}
        onChange={(e) => {
          const lbl = e.target.value;
          const found = years.find((y) => y.label === lbl) || fyBounds(lbl);
          onChange?.(found);
        }}
        className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm font-semibold text-slate-800 bg-white focus:outline-none focus:ring-2 focus:ring-teal-500"
      >
        {!value && <option value="">Select FY</option>}
        {(years.length > 0 ? years : [fyBounds(value || getCurrentFYLabel())]).map((y) => (
          <option key={y.label} value={y.label}>
            FY {y.label}{y.is_closed ? ' (Closed)' : ''}
          </option>
        ))}
      </Select>
      {currentMeta?.is_closed && (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
          <Lock size={11} /> Locked
        </span>
      )}
    </div>
  );
}
