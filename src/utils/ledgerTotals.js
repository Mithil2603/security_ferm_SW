const { query } = require('../database/connection');
const { toDrCrSigned } = require('./financialYear');

// Posted-voucher totals for custom ledgers (vouchers.debit_ledger_id /
// credit_ledger_id), used by P&L, Balance Sheet, and Trial Balance.
//
// amount follows each group's natural side:
//   expense / asset              → Dr − Cr
//   income / liability / capital → Cr − Dr

const DEBIT_NATURES = ['expense', 'asset'];

// Bank entries (bank charges, interest, other payment/receipt) feed their
// auto-linked ledgers. Expenses and payroll are linked too, but the P&L
// already counts those from their own tables, so they are not added here.
const BANK_ENTRY_SIDES = { bank_charge: 'debit', other_debit: 'debit', interest_credited: 'credit', other_credit: 'credit' };

async function bankEntryRows(companyId, params, dateSql) {
  try {
    const r = await query(`
      SELECT l.id, l.name, g.id AS group_id, l.source_key, g.name AS group_name, g.nature, g.report, g.is_direct, g.sort_order,
             COALESCE(SUM(v.amount), 0) AS amt
        FROM ledgers l
        JOIN ledger_groups g ON g.id = l.group_id
        JOIN vouchers v ON v.category = l.source_key AND v.voucher_type = 'journal'
                       AND v.debit_ledger_id IS NULL AND v.credit_ledger_id IS NULL
                       AND v.company_id = l.company_id
       WHERE l.source_type = 'bank_entry' AND v.status = 'posted' AND l.company_id = $1${dateSql}
       GROUP BY l.id, l.name, g.id, l.source_key, g.name, g.nature, g.report, g.is_direct, g.sort_order`, [companyId, ...params]);
    return r.rows;
  } catch (err) {
    if (/source_|ledger/i.test(err.message || '')) return [];
    throw err;
  }
}

/**
 * Signed Dr - Cr opening balance for a ledger row.
 */
function ledgerOpeningSigned(row, asOnDate = null) {
  const ob = parseFloat(row.opening_balance) || 0;
  if (ob === 0) return 0;
  if (asOnDate && row.opening_balance_date && String(row.opening_balance_date).slice(0, 10) > asOnDate) {
    return 0;
  }
  const defaultSide = DEBIT_NATURES.includes(row.nature) ? 'Dr' : 'Cr';
  return toDrCrSigned(ob, row.opening_balance_side, defaultSide);
}

/**
 * @param {{ from?: string, to: string, companyId: number, includeOpening?: boolean }} range  voucher_date bounds (from optional)
 * @returns rows { id, name, group_id, group_name, nature, is_direct, sort_order, debit, credit, amount }
 */
async function ledgerTotals({ from, to, companyId, includeOpening = false }) {
  const params = [to, companyId];
  let fromSql = '';
  if (from) { params.push(from); fromSql = ' AND v.voucher_date >= $3'; }

  let result;
  if (includeOpening && !from) {
    // Include ledgers that may only have an opening_balance and zero vouchers
    try {
      result = await query(`
        SELECT l.id, l.name, l.opening_balance, l.opening_balance_side, l.opening_balance_date,
               g.id AS group_id, g.name AS group_name, g.nature, g.report, g.is_direct, g.sort_order,
               COALESCE(SUM(CASE WHEN v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS debit,
               COALESCE(SUM(CASE WHEN v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS credit
          FROM ledgers l
          JOIN ledger_groups g ON g.id = l.group_id
          LEFT JOIN vouchers v ON (v.debit_ledger_id = l.id OR v.credit_ledger_id = l.id)
                               AND v.company_id = l.company_id
                               AND v.status = 'posted'
                               AND v.voucher_date <= $1
         WHERE l.company_id = $2
         GROUP BY l.id, l.name, l.opening_balance, l.opening_balance_side, l.opening_balance_date,
                  g.id, g.name, g.nature, g.report, g.is_direct, g.sort_order
         ORDER BY g.sort_order, l.name
      `, params);
    } catch (err) {
      if (/opening_balance/i.test(err.message || '')) {
        return ledgerTotals({ from, to, companyId, includeOpening: false });
      }
      if (/ledger/i.test(err.message || '')) return [];
      throw err;
    }
  } else {
    try {
      result = await query(`
        SELECT l.id, l.name, g.id AS group_id, g.name AS group_name, g.nature, g.report, g.is_direct, g.sort_order,
               COALESCE(SUM(CASE WHEN v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS debit,
               COALESCE(SUM(CASE WHEN v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS credit
          FROM ledgers l
          JOIN ledger_groups g ON g.id = l.group_id
          JOIN vouchers v ON (v.debit_ledger_id = l.id OR v.credit_ledger_id = l.id) AND v.company_id = l.company_id
         WHERE v.status = 'posted' AND v.voucher_date <= $1 AND l.company_id = $2${fromSql}
         GROUP BY l.id, l.name, g.id, g.name, g.nature, g.report, g.is_direct, g.sort_order
         ORDER BY g.sort_order, l.name
      `, params);
    } catch (err) {
      // Ledger tables not migrated yet — reports carry on without ledgers.
      if (/ledger/i.test(err.message || '')) return [];
      throw err;
    }
  }

  // merge bank-entry amounts into the voucher totals
  const byId = new Map(result.rows.map((r) => [r.id, { ...r }]));
  const dateParams = from ? [to, from] : [to];
  const dateSql = from ? ' AND v.voucher_date <= $2 AND v.voucher_date >= $3' : ' AND v.voucher_date <= $2';
  for (const b of await bankEntryRows(companyId, dateParams, dateSql)) {
    const row = byId.get(b.id) || { ...b, debit: 0, credit: 0 };
    const amt = parseFloat(b.amt) || 0;
    if (BANK_ENTRY_SIDES[b.source_key] === 'debit') row.debit = (parseFloat(row.debit) || 0) + amt;
    else row.credit = (parseFloat(row.credit) || 0) + amt;
    byId.set(b.id, row);
  }

  return [...byId.values()].sort((a, b) => (a.sort_order - b.sort_order) || String(a.name).localeCompare(b.name)).map((r) => {
    let debit = parseFloat(r.debit) || 0;
    let credit = parseFloat(r.credit) || 0;
    if (includeOpening && !from) {
      const obSigned = ledgerOpeningSigned(r, to);
      if (obSigned > 0) debit += obSigned;
      else if (obSigned < 0) credit += -obSigned;
    }
    const amount = DEBIT_NATURES.includes(r.nature) ? debit - credit : credit - debit;
    return { ...r, is_direct: !!Number(r.is_direct), debit, credit, amount: Math.round(amount * 100) / 100 };
  }).filter((r) => r.amount !== 0);
}

/**
 * Full Tally-style FY breakdown for every custom ledger:
 *   - Balance Sheet ledgers (`asset`, `liability`, `capital`):
 *       opening = initial opening + all activity strictly before `fromDate`
 *       period  = activity in [fromDate, toDate]
 *       closing = opening + period
 *   - Profit & Loss ledgers (`income`, `expense`):
 *       Reset on `fyStart` (1 April).
 *       opening = activity in [fyStart, fromDate) (so 0 when fromDate === fyStart)
 *       period  = activity in [fromDate, toDate]
 *       closing = opening + period
 *   - Any P&L activity strictly before `fyStart` (plus any P&L initial opening)
 *     is summed into `broughtForwardPL` (Dr - Cr) so Trial Balance stays balanced.
 */
async function ledgerActivityAndBalances({ fyStart, fromDate, toDate, companyId }) {
  let rows = [];
  try {
    const r = await query(`
      SELECT l.id, l.name, l.source_type, l.source_key,
             l.opening_balance, l.opening_balance_side, l.opening_balance_date,
             g.id AS group_id, g.name AS group_name, g.nature, g.report, g.is_direct, g.sort_order,
             COALESCE(SUM(CASE WHEN v.voucher_date < $1 AND v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS pre_fy_debit,
             COALESCE(SUM(CASE WHEN v.voucher_date < $1 AND v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS pre_fy_credit,
             COALESCE(SUM(CASE WHEN v.voucher_date >= $1 AND v.voucher_date < $2 AND v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS fy_pre_from_debit,
             COALESCE(SUM(CASE WHEN v.voucher_date >= $1 AND v.voucher_date < $2 AND v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS fy_pre_from_credit,
             COALESCE(SUM(CASE WHEN v.voucher_date >= $2 AND v.voucher_date <= $3 AND v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS period_debit,
             COALESCE(SUM(CASE WHEN v.voucher_date >= $2 AND v.voucher_date <= $3 AND v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS period_credit
        FROM ledgers l
        JOIN ledger_groups g ON g.id = l.group_id
        LEFT JOIN vouchers v ON (v.debit_ledger_id = l.id OR v.credit_ledger_id = l.id)
                             AND v.company_id = l.company_id
                             AND v.status = 'posted'
                             AND v.voucher_date <= $3
       WHERE l.company_id = $4
       GROUP BY l.id, l.name, l.source_type, l.source_key,
                l.opening_balance, l.opening_balance_side, l.opening_balance_date,
                g.id, g.name, g.nature, g.report, g.is_direct, g.sort_order
       ORDER BY g.sort_order, l.name
    `, [fyStart, fromDate, toDate, companyId]);
    rows = r.rows;
  } catch (err) {
    if (/opening_balance/i.test(err.message || '')) {
      const r = await query(`
        SELECT l.id, l.name, l.source_type, l.source_key,
               g.id AS group_id, g.name AS group_name, g.nature, g.report, g.is_direct, g.sort_order,
               COALESCE(SUM(CASE WHEN v.voucher_date < $1 AND v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS pre_fy_debit,
               COALESCE(SUM(CASE WHEN v.voucher_date < $1 AND v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS pre_fy_credit,
               COALESCE(SUM(CASE WHEN v.voucher_date >= $1 AND v.voucher_date < $2 AND v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS fy_pre_from_debit,
               COALESCE(SUM(CASE WHEN v.voucher_date >= $1 AND v.voucher_date < $2 AND v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS fy_pre_from_credit,
               COALESCE(SUM(CASE WHEN v.voucher_date >= $2 AND v.voucher_date <= $3 AND v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS period_debit,
               COALESCE(SUM(CASE WHEN v.voucher_date >= $2 AND v.voucher_date <= $3 AND v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS period_credit
          FROM ledgers l
          JOIN ledger_groups g ON g.id = l.group_id
          LEFT JOIN vouchers v ON (v.debit_ledger_id = l.id OR v.credit_ledger_id = l.id)
                               AND v.company_id = l.company_id
                               AND v.status = 'posted'
                               AND v.voucher_date <= $3
         WHERE l.company_id = $4
         GROUP BY l.id, l.name, l.source_type, l.source_key,
                  g.id, g.name, g.nature, g.report, g.is_direct, g.sort_order
         ORDER BY g.sort_order, l.name
      `, [fyStart, fromDate, toDate, companyId]).catch(() => ({ rows: [] }));
      rows = r.rows;
    } else if (/ledger/i.test(err.message || '')) {
      return { ledgers: [], broughtForwardPL: 0 };
    } else {
      throw err;
    }
  }

  // Merge bank-entry amounts across the same three buckets
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  const mergeBankBucket = async (dateSql, params, targetFieldDr, targetFieldCr) => {
    for (const b of await bankEntryRows(companyId, params, dateSql)) {
      const row = byId.get(b.id);
      if (!row) continue;
      const amt = parseFloat(b.amt) || 0;
      if (BANK_ENTRY_SIDES[b.source_key] === 'debit') {
        row[targetFieldDr] = (parseFloat(row[targetFieldDr]) || 0) + amt;
      } else {
        row[targetFieldCr] = (parseFloat(row[targetFieldCr]) || 0) + amt;
      }
    }
  };

  await mergeBankBucket(' AND v.voucher_date < $2', [fyStart], 'pre_fy_debit', 'pre_fy_credit');
  if (fromDate > fyStart) {
    await mergeBankBucket(' AND v.voucher_date >= $2 AND v.voucher_date < $3', [fyStart, fromDate], 'fy_pre_from_debit', 'fy_pre_from_credit');
  }
  await mergeBankBucket(' AND v.voucher_date >= $2 AND v.voucher_date <= $3', [fromDate, toDate], 'period_debit', 'period_credit');

  let broughtForwardPL = 0; // signed Dr - Cr of prior-FY P&L items
  const ledgers = [];

  for (const r of byId.values()) {
    const isPL = r.report === 'pl' || ['income', 'expense'].includes(r.nature);
    const obSigned = ledgerOpeningSigned(r, toDate);
    const preFyNet = (parseFloat(r.pre_fy_debit) || 0) - (parseFloat(r.pre_fy_credit) || 0);
    const fyPreFromNet = (parseFloat(r.fy_pre_from_debit) || 0) - (parseFloat(r.fy_pre_from_credit) || 0);
    const periodDebit = Math.round((parseFloat(r.period_debit) || 0) * 100) / 100;
    const periodCredit = Math.round((parseFloat(r.period_credit) || 0) * 100) / 100;

    let openingNet = 0;
    if (isPL) {
      // Pre-FY P&L moves into Profit & Loss A/c (Brought Forward)
      broughtForwardPL += obSigned + preFyNet;
      openingNet = fyPreFromNet;
    } else {
      openingNet = obSigned + preFyNet + fyPreFromNet;
    }

    const closingNet = openingNet + periodDebit - periodCredit;
    ledgers.push({
      id: r.id,
      name: r.name,
      group_id: r.group_id,
      group_name: r.group_name,
      nature: r.nature,
      report: r.report,
      is_direct: !!Number(r.is_direct),
      sort_order: r.sort_order,
      opening_net: Math.round(openingNet * 100) / 100,
      period_debit: periodDebit,
      period_credit: periodCredit,
      closing_net: Math.round(closingNet * 100) / 100,
    });
  }

  return {
    ledgers,
    broughtForwardPL: Math.round(broughtForwardPL * 100) / 100,
  };
}

/** Month-wise (YYYY-MM) ledger income and expense for the P&L trend. */
async function ledgerMonthly(fromYm, toYm, companyId) {
  try {
    const result = await query(`
      SELECT strftime('%Y-%m', v.voucher_date) AS ym, g.nature,
             COALESCE(SUM(CASE WHEN v.debit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS debit,
             COALESCE(SUM(CASE WHEN v.credit_ledger_id = l.id THEN v.amount ELSE 0 END), 0) AS credit
        FROM ledgers l
        JOIN ledger_groups g ON g.id = l.group_id
        JOIN vouchers v ON (v.debit_ledger_id = l.id OR v.credit_ledger_id = l.id) AND v.company_id = l.company_id
       WHERE v.status = 'posted' AND g.nature IN ('income', 'expense') AND l.company_id = $3
         AND strftime('%Y-%m', v.voucher_date) >= $1
         AND strftime('%Y-%m', v.voucher_date) <= $2
       GROUP BY ym, g.nature
    `, [fromYm, toYm, companyId]);
    const map = new Map();
    const be = await query(`
      SELECT strftime('%Y-%m', v.voucher_date) AS ym, l.source_key, COALESCE(SUM(v.amount), 0) AS amt
        FROM ledgers l
        JOIN vouchers v ON v.category = l.source_key AND v.voucher_type = 'journal'
                       AND v.debit_ledger_id IS NULL AND v.credit_ledger_id IS NULL
                       AND v.company_id = l.company_id
       WHERE l.source_type = 'bank_entry' AND v.status = 'posted' AND l.company_id = $3
         AND strftime('%Y-%m', v.voucher_date) >= $1
         AND strftime('%Y-%m', v.voucher_date) <= $2
       GROUP BY ym, l.source_key`, [fromYm, toYm, companyId]).catch(() => ({ rows: [] }));
    for (const r of be.rows) {
      const m = map.get(r.ym) || { income: 0, expense: 0 };
      if (BANK_ENTRY_SIDES[r.source_key] === 'debit') m.expense += parseFloat(r.amt) || 0;
      else m.income += parseFloat(r.amt) || 0;
      map.set(r.ym, m);
    }
    for (const r of result.rows) {
      const m = map.get(r.ym) || { income: 0, expense: 0 };
      const dr = parseFloat(r.debit) || 0;
      const cr = parseFloat(r.credit) || 0;
      if (r.nature === 'income') m.income += cr - dr;
      else m.expense += dr - cr;
      map.set(r.ym, m);
    }
    return map;
  } catch (err) {
    if (/ledger/i.test(err.message || '')) return new Map();
    throw err;
  }
}

const sum = (rows) => Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;
const lineItems = (rows) => rows.map((r) => ({ id: r.id, name: r.name, group_name: r.group_name, amount: r.amount }));

module.exports = { ledgerTotals, ledgerActivityAndBalances, ledgerMonthly, sum, lineItems };
