const { query } = require('../database/connection');

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function toYMD(d) {
  if (!d) return '';
  if (typeof d === 'string') {
    const m = d.match(/^\d{4}-\d{2}-\d{2}/);
    if (m) return m[0];
  }
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '';
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function formatAccountingDate(d) {
  const ymd = toYMD(d);
  if (!ymd) return String(d || '');
  const [y, m, day] = ymd.split('-').map(Number);
  return `${day}-${MONTHS_SHORT[m - 1] || ''}-${String(y).slice(-2)}`;
}

/**
 * Parse an Indian FY label like "2025-26" into start/end YYYY-MM-DD bounds.
 */
function parseFYLabel(label) {
  if (!label || typeof label !== 'string') return null;
  const m = label.trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const startYear = parseInt(m[1], 10);
  const endSuffix = parseInt(m[2], 10);
  if ((startYear + 1) % 100 !== endSuffix) return null;
  const endYear = startYear + 1;
  return {
    label: `${startYear}-${String(endYear).slice(-2)}`,
    startYear,
    endYear,
    startDate: `${startYear}-04-01`,
    endDate: `${endYear}-03-31`,
  };
}

/**
 * Determine the Indian Financial Year (1 Apr – 31 Mar) containing a date.
 */
function getFYForDate(dateVal) {
  const ymd = toYMD(dateVal) || toYMD(new Date());
  const [y, m] = ymd.split('-').map(Number);
  const startYear = m >= 4 ? y : y - 1;
  const endYear = startYear + 1;
  return {
    label: `${startYear}-${String(endYear).slice(-2)}`,
    startYear,
    endYear,
    startDate: `${startYear}-04-01`,
    endDate: `${endYear}-03-31`,
  };
}

function getCurrentFY() {
  return getFYForDate(new Date());
}

/**
 * Resolve { fyLabel, fyStart, fyEnd, fromDate, toDate } from query params.
 * Supports:
 *   - fy="2025-26" (sets full Apr–Mar bounds unless overridden by from_date/to_date)
 *   - from_date / to_date (derives FY from from_date or to_date)
 *   - as_on_date (for Trial Balance / Balance Sheet: fyStart = 1-Apr of that FY, toDate = as_on_date)
 */
function resolveFYRange({ fy, from_date, to_date, as_on_date } = {}) {
  const today = toYMD(new Date());
  const parsed = parseFYLabel(fy);
  if (parsed) {
    return {
      fyLabel: parsed.label,
      fyStart: parsed.startDate,
      fyEnd: parsed.endDate,
      fromDate: toYMD(from_date) || parsed.startDate,
      toDate: toYMD(to_date) || toYMD(as_on_date) || parsed.endDate,
    };
  }
  const anchor = toYMD(from_date) || toYMD(as_on_date) || toYMD(to_date) || today;
  const info = getFYForDate(anchor);
  return {
    fyLabel: info.label,
    fyStart: info.startDate,
    fyEnd: info.endDate,
    fromDate: toYMD(from_date) || info.startDate,
    toDate: toYMD(to_date) || toYMD(as_on_date) || today,
  };
}

/**
 * Signed Dr - Cr conversion (positive = Dr, negative = Cr).
 */
function toDrCrSigned(amount, side, defaultSide = 'Dr') {
  const amt = parseFloat(amount) || 0;
  if (amt === 0) return 0;
  const effectiveSide = (side === 'Dr' || side === 'Cr') ? side : defaultSide;
  return effectiveSide === 'Cr' ? -Math.abs(amt) : Math.abs(amt);
}

/**
 * Discover all Financial Years relevant to a company by merging saved rows in
 * `financial_years` with distinct FYs found in core transaction tables.
 */
async function listAvailableFYs(companyId) {
  const current = getCurrentFY();

  // Ensure current FY row exists in financial_years if table is migrated
  try {
    await query(
      `INSERT IGNORE INTO financial_years (company_id, label, start_date, end_date, is_active)
       VALUES ($1, $2, $3, $4, 1)`,
      [companyId, current.label, current.startDate, current.endDate]
    );
  } catch (_) {}

  let savedRows = [];
  try {
    const r = await query(
      `SELECT id, company_id, label, start_date, end_date, is_active, is_closed, closed_at, closed_by, notes
         FROM financial_years
        WHERE company_id = $1
        ORDER BY start_date DESC`,
      [companyId]
    );
    savedRows = r.rows || [];
  } catch (_) {}

  const fyMap = new Map();
  for (const r of savedRows) {
    fyMap.set(r.label, {
      id: r.id,
      label: r.label,
      start_date: toYMD(r.start_date),
      end_date: toYMD(r.end_date),
      is_active: !!Number(r.is_active),
      is_closed: !!Number(r.is_closed),
      closed_at: r.closed_at || null,
      notes: r.notes || '',
    });
  }

  // Probe date bounds across modules so historical FYs show automatically
  const dateProbes = [
    query(`SELECT MIN(invoice_date) AS min_d, MAX(invoice_date) AS max_d FROM invoices WHERE company_id = $1 AND status != 'cancelled'`, [companyId]),
    query(`SELECT MIN(expense_date) AS min_d, MAX(expense_date) AS max_d FROM expenses WHERE company_id = $1 AND status != 'rejected'`, [companyId]),
    query(`SELECT MIN(voucher_date) AS min_d, MAX(voucher_date) AS max_d FROM vouchers WHERE company_id = $1 AND status = 'posted'`, [companyId]),
    query(`SELECT MIN(payroll_month) AS min_d, MAX(payroll_month) AS max_d FROM payroll WHERE company_id = $1`, [companyId]),
    query(`SELECT MIN(payment_date) AS min_d, MAX(payment_date) AS max_d FROM payments WHERE company_id = $1`, [companyId]),
    query(`SELECT MIN(payment_date) AS min_d, MAX(payment_date) AS max_d FROM vendor_payments WHERE company_id = $1`, [companyId]),
  ];

  const results = await Promise.all(dateProbes.map((p) => p.catch(() => ({ rows: [] }))));
  let minDate = current.startDate;
  let maxDate = current.endDate;

  for (const res of results) {
    const row = res.rows?.[0];
    if (!row) continue;
    const d1 = toYMD(row.min_d);
    const d2 = toYMD(row.max_d);
    if (d1 && d1 < minDate) minDate = d1;
    if (d2 && d2 > maxDate) maxDate = d2;
  }

  const minFY = getFYForDate(minDate);
  const maxFY = getFYForDate(maxDate);
  for (let sy = minFY.startYear; sy <= maxFY.startYear; sy++) {
    const lbl = `${sy}-${String(sy + 1).slice(-2)}`;
    if (!fyMap.has(lbl)) {
      fyMap.set(lbl, {
        id: null,
        label: lbl,
        start_date: `${sy}-04-01`,
        end_date: `${sy + 1}-03-31`,
        is_active: lbl === current.label,
        is_closed: false,
        closed_at: null,
        notes: '',
      });
    }
  }

  // Always include next upcoming FY option if within 90 days of March end, or ensure current FY is present
  if (!fyMap.has(current.label)) {
    fyMap.set(current.label, {
      id: null,
      label: current.label,
      start_date: current.startDate,
      end_date: current.endDate,
      is_active: true,
      is_closed: false,
      closed_at: null,
      notes: '',
    });
  }

  return [...fyMap.values()].sort((a, b) => b.start_date.localeCompare(a.start_date));
}

/**
 * Helper to check if a transaction date falls in a closed FY.
 */
async function isDateInClosedFY(dateVal, companyId) {
  const ymd = toYMD(dateVal);
  if (!ymd || !companyId) return false;
  try {
    const r = await query(
      `SELECT label FROM financial_years
        WHERE company_id = $1 AND is_closed = 1 AND start_date <= $2 AND end_date >= $2
        LIMIT 1`,
      [companyId, ymd]
    );
    return r.rows.length > 0 ? r.rows[0].label : false;
  } catch (_) {
    return false;
  }
}

/**
 * Returns a user-facing error message if `dateVal` falls inside a closed/locked
 * Financial Year for this company, or null if the date is open for posting.
 * Routes should call this before creating, editing, or posting any dated
 * transaction (voucher, invoice, expense, payment, etc.).
 */
async function checkFYOpenForDate(dateVal, companyId) {
  const closedLabel = await isDateInClosedFY(dateVal, companyId);
  if (!closedLabel) return null;
  return `Financial Year ${closedLabel} is closed & locked. Reopen it from Financial Year Reports > Overview before posting or editing entries dated ${toYMD(dateVal)}.`;
}

module.exports = {
  toYMD,
  formatAccountingDate,
  parseFYLabel,
  getFYForDate,
  getCurrentFY,
  resolveFYRange,
  toDrCrSigned,
  listAvailableFYs,
  isDateInClosedFY,
  checkFYOpenForDate,
};
