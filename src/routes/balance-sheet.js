const logger = require('../utils/logger.js');
const express = require('express');
const router = express.Router();
const { query } = require('../database/connection');
const { authMiddleware, requirePermission, requireCompanyContext } = require('../middleware/auth');
const { saveStatement } = require('../utils/statementSaver');
const { logError } = require('../utils/errorLogger');
const ledgerTotalsUtil = require('../utils/ledgerTotals');
const { resolveFYRange, getCurrentFY, toYMD } = require('../utils/financialYear');
const { getCompanyProfile } = require('../utils/companyProfile');
const { generateTallyStylePDF } = require('../utils/tallyReportPdf');
const { sendExcel } = require('../utils/tableExport');

router.use(authMiddleware);
router.use(requireCompanyContext);
router.use(requirePermission('view_balance_sheet', 'manage_payroll', 'view_reports'));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/balance-sheet — Generate Balance Sheet as on a given date
// ─────────────────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const { as_on_date, compare, fy } = req.query;
    const today = toYMD(new Date());
    const resolved = fy ? resolveFYRange({ fy, as_on_date }) : null;
    const asOnDate = as_on_date || (resolved ? (fy === getCurrentFY().label && resolved.toDate > today ? today : resolved.toDate) : today);


    const currentData = await buildBalanceSheet(asOnDate, req.companyId);

    let previousData = null;
    if (compare === 'true') {
      // Previous year same date
      const prevDate = shiftYear(asOnDate, -1);
      previousData = await buildBalanceSheet(prevDate, req.companyId);
    }

    res.json({
      success: true,
      data: {
        as_on_date: asOnDate,
        current: currentData,
        previous: previousData
      }
    });
  } catch (error) {
    logError(error, req, { feature: 'balance-sheet' });
    logger.error('Balance sheet error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate balance sheet' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/balance-sheet/generate — Generate & save to Statement Archive
// ─────────────────────────────────────────────────────────────────────────────
router.post('/generate', async (req, res) => {
  try {
    const { as_on_date } = req.body;
    const asOnDate = as_on_date || toYMD(new Date());


    const data = await buildBalanceSheet(asOnDate, req.companyId);

    saveStatement({
      domain: 'balance_sheet',
      statement_number: `BS-${asOnDate}`,
      title: `Balance Sheet as on ${formatDateShort(asOnDate)}`,
      reference_id: null,
      reference_type: 'balance_sheet',
      statement_data: data,
      total_amount: data.totals.total_assets,
      tax_amount: 0,
      period_from: null,
      period_to: asOnDate,
      party_name: 'Agency Balance Sheet',
      party_id: null,
      generated_by: req.user.userId,
      company_id: req.companyId
    });

    res.json({
      success: true,
      message: 'Balance sheet generated and archived',
      data
    });
  } catch (error) {
    logError(error, req, { feature: 'balance-sheet' });
    res.status(500).json({ success: false, message: 'Failed to generate balance sheet' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/balance-sheet/export — Export Tally-style PDF or Excel Balance Sheet
// ─────────────────────────────────────────────────────────────────────────────
router.get('/export', async (req, res) => {
  try {
    const { as_on_date, fy } = req.query;
    const format = (req.query.format || 'pdf').toLowerCase();
    const today = toYMD(new Date());
    const resolved = fy ? resolveFYRange({ fy, as_on_date }) : null;
    const asOnDate = as_on_date || (resolved ? (fy === getCurrentFY().label && resolved.toDate > today ? today : resolved.toDate) : today);

    const bs = await buildBalanceSheet(asOnDate, req.companyId);
    const companyProfile = await getCompanyProfile(req.companyId);

    const rows = [
      { type: 'group', indent: 0, values: { side: 'ASSETS', particulars: '', amount: '' } },
      { type: 'group', indent: 0, values: { side: '', particulars: bs.assets.cash_and_bank.label, amount: bs.assets.cash_and_bank.total } },
      ...(bs.assets.cash_and_bank.cash_accounts || []).map((a) => ({ type: 'detail', indent: 1, values: { side: '', particulars: `${a.account_name} (Cash)`, amount: a.balance } })),
      ...(bs.assets.cash_and_bank.bank_accounts || []).map((a) => ({ type: 'detail', indent: 1, values: { side: '', particulars: a.account_name, amount: a.balance } })),
      { type: 'group', indent: 0, values: { side: '', particulars: bs.assets.accounts_receivable.label, amount: bs.assets.accounts_receivable.total } },
      ...(bs.assets.accounts_receivable.details || []).map((r) => ({ type: 'detail', indent: 1, values: { side: '', particulars: r.client_name, amount: r.amount_due } })),
      { type: 'group', indent: 0, values: { side: '', particulars: bs.assets.advances.label, amount: bs.assets.advances.total } },
      { type: 'detail', indent: 1, values: { side: '', particulars: 'Salary Advances', amount: bs.assets.advances.salary_advances } },
    ];
    if ((bs.assets.ledger_assets?.details || []).length > 0) {
      rows.push({ type: 'group', indent: 0, values: { side: '', particulars: bs.assets.ledger_assets.label, amount: bs.assets.ledger_assets.total } });
      bs.assets.ledger_assets.details.forEach((l) => {
        rows.push({ type: 'detail', indent: 1, values: { side: '', particulars: `${l.name} (${l.group_name})`, amount: l.amount } });
      });
    }
    rows.push({ type: 'total', indent: 0, values: { side: 'TOTAL ASSETS', particulars: '', amount: bs.totals.total_assets } });

    rows.push({ type: 'group', indent: 0, values: { side: 'LIABILITIES & EQUITY', particulars: '', amount: '' } });
    rows.push({ type: 'group', indent: 0, values: { side: '', particulars: bs.liabilities.current_liabilities.label, amount: bs.liabilities.current_liabilities.total } });
    [
      ['Salary Payable', bs.liabilities.current_liabilities.salary_payable],
      ['PF Payable', bs.liabilities.current_liabilities.pf_payable],
      ['ESI Payable', bs.liabilities.current_liabilities.esi_payable],
      ['TDS Payable', bs.liabilities.current_liabilities.tds_payable],
      ['GST Payable', bs.liabilities.current_liabilities.gst_payable],
      ['Expense Payable', bs.liabilities.current_liabilities.expense_payable],
      ['Credit Notes', bs.liabilities.current_liabilities.credit_notes],
    ].filter(([, v]) => Number(v) !== 0).forEach(([lbl, v]) => {
      rows.push({ type: 'detail', indent: 1, values: { side: '', particulars: lbl, amount: v } });
    });
    if ((bs.liabilities.ledger_liabilities?.details || []).length > 0) {
      rows.push({ type: 'group', indent: 0, values: { side: '', particulars: bs.liabilities.ledger_liabilities.label, amount: bs.liabilities.ledger_liabilities.total } });
      bs.liabilities.ledger_liabilities.details.forEach((l) => {
        rows.push({ type: 'detail', indent: 1, values: { side: '', particulars: `${l.name} (${l.group_name})`, amount: l.amount } });
      });
    }
    rows.push({ type: 'group', indent: 0, values: { side: '', particulars: bs.liabilities.capital_account.label, amount: bs.liabilities.capital_account.total } });
    (bs.liabilities.capital_account.capital_ledgers || []).forEach((l) => {
      rows.push({ type: 'detail', indent: 1, values: { side: '', particulars: l.name, amount: l.amount } });
    });
    rows.push({ type: 'detail', indent: 1, values: { side: '', particulars: 'Net Profit (Current FY)', amount: bs.liabilities.capital_account.net_profit } });
    rows.push({ type: 'detail', indent: 1, values: { side: '', particulars: 'Retained Earnings', amount: bs.liabilities.capital_account.retained_earnings } });
    rows.push({ type: 'total', indent: 0, values: { side: 'TOTAL LIABILITIES & EQUITY', particulars: '', amount: bs.totals.total_liabilities } });

    const columns = [
      { key: 'side', label: 'Section', width: 1.5, align: 'left' },
      { key: 'particulars', label: 'Particulars', width: 3, align: 'left' },
      { key: 'amount', label: 'Amount (Rs.)', width: 1.3, align: 'right', money: true },
    ];
    const subtitle = `As on ${formatDateShort(asOnDate)} (FY ${bs.financial_year.start} to ${bs.financial_year.end})`;

    if (format === 'xlsx' || format === 'excel') {
      return sendExcel(res, {
        filename: `Balance-Sheet-${asOnDate}`,
        title: 'Balance Sheet',
        subtitleLines: [subtitle],
        sections: [{
          columns: columns.map((c) => ({ ...c, excelWidth: c.key === 'particulars' ? 38 : 20 })),
          rows: rows.map((r) => ({ ...r.values, side: r.values.side || '' })),
        }],
      });
    }

    const chunks = [];
    generateTallyStylePDF(
      { companyProfile, title: 'Balance Sheet', subtitle, columns, rows },
      (c) => chunks.push(c),
      () => {
        const buf = Buffer.concat(chunks);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Length', buf.length);
        res.setHeader('Content-Disposition', `attachment; filename="Balance-Sheet-${asOnDate}.pdf"`);
        res.end(buf);
      }
    );
  } catch (error) {
    logError(error, req, { feature: 'balance-sheet' });
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to export balance sheet' });
  }
});

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function shiftYear(dateStr, offset) {
  const d = new Date(dateStr);
  d.setFullYear(d.getFullYear() + offset);
  return d.toISOString().split('T')[0];
}

function formatDateShort(dateStr) {
  try {
    return new Date(dateStr).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch { return dateStr; }
}

async function buildBalanceSheet(asOnDate, companyId) {
  // ══════════════════════════════════════════════════════════════════════════
  // ASSETS
  // ══════════════════════════════════════════════════════════════════════════

  // 1. Cash & Bank Balances — from bank_accounts + vouchers
  const bankAccounts = await query(`
    SELECT ba.id, ba.account_name, ba.account_type,
           COALESCE(ba.opening_balance, 0) as opening_balance,
           COALESCE(ba.opening_balance, 0) +
             COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.debit_account_id = ba.id AND v.company_id = $2 AND v.status = 'posted' AND v.voucher_date <= $1), 0) -
             COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.credit_account_id = ba.id AND v.company_id = $2 AND v.status = 'posted' AND v.voucher_date <= $1), 0)
             as balance
    FROM bank_accounts ba
    WHERE ba.is_active = 1
      AND ba.company_id = $2
    ORDER BY ba.account_type, ba.account_name
  `, [asOnDate, companyId]);

  const cashBalances = bankAccounts.rows.filter(a => a.account_type === 'cash');
  const bankBalances = bankAccounts.rows.filter(a => a.account_type === 'bank');
  const totalCashBank = bankAccounts.rows.reduce((sum, a) => sum + (a.balance || 0), 0);

  // 2. Accounts Receivable — unpaid invoices
  const receivables = await query(`
    SELECT c.name as client_name,
           SUM(i.payment_due) as amount_due,
           COUNT(i.id) as invoice_count
    FROM invoices i
    JOIN clients c ON i.client_id = c.id AND c.company_id = $2
    WHERE i.status NOT IN ('cancelled', 'paid')
      AND i.payment_due > 0
      AND i.invoice_date <= $1
      AND i.company_id = $2
    GROUP BY c.name
    ORDER BY amount_due DESC
  `, [asOnDate, companyId]);
  const totalReceivables = receivables.rows.reduce((sum, r) => sum + (r.amount_due || 0), 0);

  // 3. Advances — salary advances given (from employee ledger, unsettled additions)
  const advances = await query(`
    SELECT COALESCE(SUM(l.amount), 0) as total
    FROM employee_ledger l
    LEFT JOIN payroll p ON l.payroll_id = p.id AND p.company_id = $2
    WHERE l.type = 'addition'
      AND (l.payroll_id IS NULL OR p.payment_status = 'pending')
      AND l.transaction_date <= $1
      AND l.company_id = $2
  `, [asOnDate, companyId]);
  const totalAdvances = advances.rows[0]?.total || 0;

  // 3b. Custom ledgers (posted vouchers up to the as-on date)
  const bsLedgers = await ledgerTotalsUtil.ledgerTotals({ to: asOnDate, companyId, includeOpening: true });
  const assetLedgers = bsLedgers.filter(r => r.nature === 'asset');
  const liabilityLedgers = bsLedgers.filter(r => r.nature === 'liability');
  const capitalLedgers = bsLedgers.filter(r => r.nature === 'capital');
  const totalLedgerAssets = ledgerTotalsUtil.sum(assetLedgers);
  const totalLedgerLiabilities = ledgerTotalsUtil.sum(liabilityLedgers);
  const totalCapitalLedgers = ledgerTotalsUtil.sum(capitalLedgers);

  // ══════════════════════════════════════════════════════════════════════════
  // LIABILITIES
  // ══════════════════════════════════════════════════════════════════════════

  // 4. Salary Payable — pending payroll
  const salaryPayable = await query(`
    SELECT COALESCE(SUM(net_salary), 0) as total
    FROM payroll
    WHERE payment_status = 'pending'
      AND payroll_month <= $1
      AND company_id = $2
  `, [asOnDate, companyId]);
  const totalSalaryPayable = salaryPayable.rows[0]?.total || 0;

  // 5. Statutory Dues — PF, ESI payable
  const statutoryDues = await query(`
    SELECT
      COALESCE(SUM(pf_deduction), 0) as pf_payable,
      COALESCE(SUM(esi_deduction), 0) as esi_payable,
      COALESCE(SUM(tax_deduction), 0) as tds_payable
    FROM payroll
    WHERE payment_status = 'pending'
      AND payroll_month <= $1
      AND company_id = $2
  `, [asOnDate, companyId]);
  const pfPayable = statutoryDues.rows[0]?.pf_payable || 0;
  const esiPayable = statutoryDues.rows[0]?.esi_payable || 0;
  const tdsPayable = statutoryDues.rows[0]?.tds_payable || 0;

  // 6. GST Payable — from invoices (collected - input credits approximation)
  const gstData = await query(`
    SELECT
      COALESCE(SUM(tax_amount), 0) as gst_collected
    FROM invoices
    WHERE status NOT IN ('cancelled')
      AND invoice_date <= $1
      AND company_id = $2
  `, [asOnDate, companyId]);
  const gstPayable = gstData.rows[0]?.gst_collected || 0;

  // 7. Vendor Payables — outstanding vendor payments
  const vendorPayables = await query(`
    SELECT v.name as vendor_name,
           COALESCE(SUM(vp.amount), 0) as total_paid
    FROM vendors v
    LEFT JOIN vendor_payments vp ON v.id = vp.vendor_id AND vp.payment_date <= $1 AND vp.company_id = $2
    WHERE v.is_active = 1
      AND v.company_id = $2
    GROUP BY v.name
    HAVING total_paid > 0
  `, [asOnDate, companyId]);
  // Note: We don't have vendor invoices, so vendor payables = vendor payments already made
  // For a proper B/S, we'd need vendor bills. For now, show pending expenses as payables.
  const expensePayables = await query(`
    SELECT COALESCE(SUM(amount), 0) as total
    FROM expenses
    WHERE status = 'approved'
      AND expense_date <= $1
      AND company_id = $2
  `, [asOnDate, companyId]);
  const totalExpensePayables = expensePayables.rows[0]?.total || 0;

  // 8. Credit Notes liability
  const creditNotesTotal = await query(`
    SELECT COALESCE(SUM(amount), 0) as total
    FROM vouchers
    WHERE voucher_type = 'credit_note' AND status = 'posted' AND voucher_date <= $1
      AND company_id = $2
  `, [asOnDate, companyId]);
  const totalCreditNotes = creditNotesTotal.rows[0]?.total || 0;

  // ══════════════════════════════════════════════════════════════════════════
  // CAPITAL / OWNER'S EQUITY
  // ══════════════════════════════════════════════════════════════════════════

  // Net Profit from P&L (Revenue - Expenses - Payroll)
  const now = new Date(asOnDate);
  const fyStart = now.getMonth() >= 3
    ? `${now.getFullYear()}-04-01`
    : `${now.getFullYear() - 1}-04-01`;

  const revenue = await query(`
    SELECT COALESCE(SUM(payment_received), 0) as total
    FROM invoices
    WHERE status != 'cancelled'
      AND invoice_date >= $1 AND invoice_date <= $2
      AND company_id = $3
  `, [fyStart, asOnDate, companyId]);

  const totalExpenses = await query(`
    SELECT COALESCE(SUM(amount), 0) as total
    FROM expenses
    WHERE status IN ('approved', 'paid')
      AND expense_date >= $1 AND expense_date <= $2
      AND company_id = $3
  `, [fyStart, asOnDate, companyId]);

  const totalPayroll = await query(`
    SELECT COALESCE(SUM(gross_salary), 0) as total
    FROM payroll
    WHERE payroll_month >= $1 AND payroll_month <= $2
      AND company_id = $3
  `, [fyStart, asOnDate, companyId]);

  // Custom income / expense ledgers for the same FY window
  const plLedgers = await ledgerTotalsUtil.ledgerTotals({ from: fyStart, to: asOnDate, companyId });
  const ledgerIncome = ledgerTotalsUtil.sum(plLedgers.filter(r => r.nature === 'income'));
  const ledgerExpense = ledgerTotalsUtil.sum(plLedgers.filter(r => r.nature === 'expense'));

  const netProfit = (revenue.rows[0]?.total || 0) - (totalExpenses.rows[0]?.total || 0) - (totalPayroll.rows[0]?.total || 0)
    + ledgerIncome - ledgerExpense;

  // ══════════════════════════════════════════════════════════════════════════
  // COMPILE BALANCE SHEET
  // ══════════════════════════════════════════════════════════════════════════

  const totalCurrentLiabilities = totalSalaryPayable + pfPayable + esiPayable + tdsPayable + gstPayable + totalExpensePayables + totalCreditNotes;
  const totalAssets = totalCashBank + totalReceivables + totalAdvances + totalLedgerAssets;
  const totalLiabilities = totalCurrentLiabilities + totalLedgerLiabilities;
  // Capital = Total Assets - Total Liabilities (balancing figure)
  const capital = totalAssets - totalLiabilities;

  return {
    assets: {
      cash_and_bank: {
        label: 'Cash & Bank Balances',
        cash_accounts: cashBalances,
        bank_accounts: bankBalances,
        total: totalCashBank
      },
      accounts_receivable: {
        label: 'Accounts Receivable (Trade Debtors)',
        details: receivables.rows,
        total: totalReceivables
      },
      advances: {
        label: 'Advances & Deposits',
        salary_advances: totalAdvances,
        total: totalAdvances
      },
      ledger_assets: {
        label: 'Other Assets (Ledgers)',
        details: ledgerTotalsUtil.lineItems(assetLedgers),
        total: totalLedgerAssets
      }
    },
    liabilities: {
      current_liabilities: {
        label: 'Current Liabilities',
        salary_payable: totalSalaryPayable,
        pf_payable: pfPayable,
        esi_payable: esiPayable,
        tds_payable: tdsPayable,
        gst_payable: gstPayable,
        expense_payable: totalExpensePayables,
        credit_notes: totalCreditNotes,
        total: totalCurrentLiabilities
      },
      ledger_liabilities: {
        label: 'Other Liabilities (Ledgers)',
        details: ledgerTotalsUtil.lineItems(liabilityLedgers),
        total: totalLedgerLiabilities
      },
      capital_account: {
        label: "Owner's Equity / Capital",
        opening_capital: 0, // Would need manual entry
        capital_ledgers: ledgerTotalsUtil.lineItems(capitalLedgers),
        capital_ledger_total: totalCapitalLedgers,
        net_profit: netProfit,
        retained_earnings: capital - totalCapitalLedgers,
        total: capital
      }
    },
    totals: {
      total_assets: totalAssets,
      total_liabilities: totalLiabilities + capital,
      is_balanced: Math.abs(totalAssets - (totalLiabilities + capital)) < 0.01
    },
    financial_year: { start: fyStart, end: asOnDate },
    generated_at: new Date().toISOString()
  };
}

module.exports = router;
