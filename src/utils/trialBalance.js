// Trial Balance: every ledger + every bank/cash account, grouped like
// Ledgers (ledger_groups) plus "Cash-in-Hand" and "Bank Accounts".
// Supports Financial Year boundaries (1 Apr – 31 Mar):
//   - Balance Sheet ledgers & Bank/Cash carry forward Opening Balances on 1 Apr.
//   - P&L ledgers reset on 1 Apr; prior-FY net P&L carries into
//     "Profit & Loss A/c (Brought Forward)" so both Opening and Closing stay balanced.
const { query } = require('../database/connection');
const ledgerTotalsUtil = require('./ledgerTotals');
const { resolveFYRange, toYMD } = require('./financialYear');

const DEBIT_NATURES = ['expense', 'asset'];
const r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;

function splitSigned(nature, netDrMinusCr) {
  const val = r2(netDrMinusCr);
  if (val === 0) return { debit: 0, credit: 0 };
  if (DEBIT_NATURES.includes(nature)) {
    return val > 0 ? { debit: val, credit: 0 } : { debit: 0, credit: -val };
  }
  return val > 0 ? { debit: val, credit: 0 } : { debit: 0, credit: -val };
}

async function bankCashGroups(fromDate, toDate, companyId) {
  const result = await query(`
    SELECT ba.id, ba.account_name, ba.account_type, ba.bank_name, ba.account_number,
           COALESCE(ba.opening_balance, 0) AS initial_ob,
           COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.debit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date < $1), 0) AS pre_debit,
           COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.credit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date < $1), 0) AS pre_credit,
           COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.debit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date >= $1 AND v.voucher_date <= $2), 0) AS period_debit,
           COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.credit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date >= $1 AND v.voucher_date <= $2), 0) AS period_credit
      FROM bank_accounts ba
     WHERE ba.company_id = $3
     ORDER BY ba.account_type, ba.account_name
  `, [fromDate, toDate, companyId]);

  const makeGroup = (key, label, type) => {
    const accounts = result.rows.filter((a) => a.account_type === type);
    const items = accounts.map((a) => {
      const openingNet = r2((parseFloat(a.initial_ob) || 0) + (parseFloat(a.pre_debit) || 0) - (parseFloat(a.pre_credit) || 0));
      const periodDebit = r2(a.period_debit);
      const periodCredit = r2(a.period_credit);
      const closingNet = r2(openingNet + periodDebit - periodCredit);
      const op = splitSigned('asset', openingNet);
      const cl = splitSigned('asset', closingNet);
      return {
        id: `bank_account:${a.id}`,
        name: a.account_name,
        opening_debit: op.debit,
        opening_credit: op.credit,
        period_debit: periodDebit,
        period_credit: periodCredit,
        debit: cl.debit,
        credit: cl.credit,
      };
    }).filter((it) => it.opening_debit !== 0 || it.opening_credit !== 0 || it.period_debit !== 0 || it.period_credit !== 0 || it.debit !== 0 || it.credit !== 0);

    return {
      key,
      name: label,
      items,
      opening_debit: r2(items.reduce((s, i) => s + i.opening_debit, 0)),
      opening_credit: r2(items.reduce((s, i) => s + i.opening_credit, 0)),
      period_debit: r2(items.reduce((s, i) => s + i.period_debit, 0)),
      period_credit: r2(items.reduce((s, i) => s + i.period_credit, 0)),
      debit: r2(items.reduce((s, i) => s + i.debit, 0)),
      credit: r2(items.reduce((s, i) => s + i.credit, 0)),
    };
  };

  return [
    makeGroup('cash_in_hand', 'Cash-in-Hand', 'cash'),
    makeGroup('bank_accounts', 'Bank Accounts', 'bank'),
  ].filter((g) => g.items.length > 0);
}

/**
 * @param {string|{ fy?: string, fromDate?: string, toDate?: string, asOnDate?: string }} asOnOrOpts
 * @param {number} companyId
 */
async function buildTrialBalance(asOnOrOpts, companyId) {
  const opts = typeof asOnOrOpts === 'string'
    ? { as_on_date: asOnOrOpts }
    : {
        fy: asOnOrOpts?.fy,
        from_date: asOnOrOpts?.fromDate || asOnOrOpts?.from_date,
        to_date: asOnOrOpts?.toDate || asOnOrOpts?.to_date,
        as_on_date: asOnOrOpts?.asOnDate || asOnOrOpts?.as_on_date,
      };

  const { fyLabel, fyStart, fromDate, toDate } = resolveFYRange(opts);
  const { ledgers: ledgerRows, broughtForwardPL } = await ledgerTotalsUtil.ledgerActivityAndBalances({
    fyStart,
    fromDate,
    toDate,
    companyId,
  });

  const byGroup = new Map();
  for (const r of ledgerRows) {
    const key = `ledger_group:${r.group_id}`;
    const g = byGroup.get(key) || { key, name: r.group_name, sort_order: r.sort_order, items: [] };
    const op = splitSigned(r.nature, r.opening_net);
    const cl = splitSigned(r.nature, r.closing_net);
    const hasActivity = op.debit !== 0 || op.credit !== 0 || r.period_debit !== 0 || r.period_credit !== 0 || cl.debit !== 0 || cl.credit !== 0;
    if (hasActivity) {
      g.items.push({
        id: `ledger:${r.id}`,
        name: r.name,
        opening_debit: op.debit,
        opening_credit: op.credit,
        period_debit: r.period_debit,
        period_credit: r.period_credit,
        debit: cl.debit,
        credit: cl.credit,
      });
    }
    byGroup.set(key, g);
  }

  const ledgerGroups = [...byGroup.values()]
    .filter((g) => g.items.length > 0)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((g) => ({
      key: g.key,
      name: g.name,
      items: g.items,
      opening_debit: r2(g.items.reduce((s, i) => s + i.opening_debit, 0)),
      opening_credit: r2(g.items.reduce((s, i) => s + i.opening_credit, 0)),
      period_debit: r2(g.items.reduce((s, i) => s + i.period_debit, 0)),
      period_credit: r2(g.items.reduce((s, i) => s + i.period_credit, 0)),
      debit: r2(g.items.reduce((s, i) => s + i.debit, 0)),
      credit: r2(g.items.reduce((s, i) => s + i.credit, 0)),
    }));

  const groups = [...ledgerGroups, ...(await bankCashGroups(fromDate, toDate, companyId))];

  // Prior-FY Net Profit / Loss carried forward on 1 April
  if (Math.abs(broughtForwardPL) >= 0.01) {
    const bfDr = broughtForwardPL > 0 ? r2(broughtForwardPL) : 0;
    const bfCr = broughtForwardPL < 0 ? r2(-broughtForwardPL) : 0;
    groups.push({
      key: 'profit_and_loss_bf',
      name: 'Profit & Loss A/c (Opening B/F)',
      items: [],
      opening_debit: bfDr,
      opening_credit: bfCr,
      period_debit: 0,
      period_credit: 0,
      debit: bfDr,
      credit: bfCr,
    });
  }

  const totalOpeningDebit = r2(groups.reduce((s, g) => s + g.opening_debit, 0));
  const totalOpeningCredit = r2(groups.reduce((s, g) => s + g.opening_credit, 0));
  const totalPeriodDebit = r2(groups.reduce((s, g) => s + g.period_debit, 0));
  const totalPeriodCredit = r2(groups.reduce((s, g) => s + g.period_credit, 0));
  let totalDebit = r2(groups.reduce((s, g) => s + g.debit, 0));
  let totalCredit = r2(groups.reduce((s, g) => s + g.credit, 0));

  const openingDiff = r2(totalOpeningDebit - totalOpeningCredit);
  const diff = r2(totalDebit - totalCredit);
  if (Math.abs(diff) >= 0.01) {
    if (diff > 0) {
      groups.push({
        key: 'profit_and_loss',
        name: 'Difference / Profit & Loss A/c',
        items: [],
        opening_debit: 0,
        opening_credit: openingDiff > 0 ? r2(openingDiff) : 0,
        period_debit: 0,
        period_credit: 0,
        debit: 0,
        credit: diff,
      });
      totalCredit = r2(totalCredit + diff);
    } else {
      groups.push({
        key: 'profit_and_loss',
        name: 'Difference / Profit & Loss A/c',
        items: [],
        opening_debit: openingDiff < 0 ? r2(-openingDiff) : 0,
        opening_credit: 0,
        period_debit: 0,
        period_credit: 0,
        debit: -diff,
        credit: 0,
      });
      totalDebit = r2(totalDebit - diff);
    }
  }

  return {
    financial_year: fyLabel,
    from_date: toYMD(fromDate),
    as_on_date: toYMD(toDate),
    groups,
    grand_total_opening_debit: totalOpeningDebit,
    grand_total_opening_credit: totalOpeningCredit,
    grand_total_period_debit: totalPeriodDebit,
    grand_total_period_credit: totalPeriodCredit,
    grand_total_debit: totalDebit,
    grand_total_credit: totalCredit,
    opening_difference: openingDiff,
    brought_forward_pl: r2(-broughtForwardPL), // positive = prior-FY profit
    is_balanced: Math.abs(totalDebit - totalCredit) < 0.01,
  };
}

module.exports = { buildTrialBalance };
