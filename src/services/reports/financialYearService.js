const { query } = require('../../database/connection');
const {
  resolveFYRange,
  listAvailableFYs,
  toDrCrSigned,
  toYMD,
  formatAccountingDate,
} = require('../../utils/financialYear');
const { buildTrialBalance } = require('../../utils/trialBalance');

const r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
const FY_MONTHS = [
  { idx: 4, name: 'Apr', offsetYear: 0 },
  { idx: 5, name: 'May', offsetYear: 0 },
  { idx: 6, name: 'Jun', offsetYear: 0 },
  { idx: 7, name: 'Jul', offsetYear: 0 },
  { idx: 8, name: 'Aug', offsetYear: 0 },
  { idx: 9, name: 'Sep', offsetYear: 0 },
  { idx: 10, name: 'Oct', offsetYear: 0 },
  { idx: 11, name: 'Nov', offsetYear: 0 },
  { idx: 12, name: 'Dec', offsetYear: 0 },
  { idx: 1, name: 'Jan', offsetYear: 1 },
  { idx: 2, name: 'Feb', offsetYear: 1 },
  { idx: 3, name: 'Mar', offsetYear: 1 },
];

function splitDrCr(signed) {
  const v = r2(signed);
  if (v > 0) return { amount: v, side: 'Dr', debit: v, credit: 0 };
  if (v < 0) return { amount: -v, side: 'Cr', debit: 0, credit: -v };
  return { amount: 0, side: '', debit: 0, credit: 0 };
}

/**
 * Compute opening balances grid across Bank/Cash, Ledgers, Clients, and Vendors.
 */
async function getOpeningBalances(companyId) {
  const [banksRes, clientsRes, vendorsRes, ledgersRes] = await Promise.all([
    query(
      `SELECT id, account_name AS name, account_type, bank_name, account_number,
              COALESCE(opening_balance, 0) AS opening_balance, opening_balance_date
         FROM bank_accounts
        WHERE company_id = $1 AND is_active = 1
        ORDER BY account_type DESC, account_name ASC`,
      [companyId]
    ),
    query(
      `SELECT id, name, city, gst_number,
              COALESCE(opening_balance, 0) AS opening_balance,
              COALESCE(opening_balance_side, 'Dr') AS opening_balance_side,
              opening_balance_date
         FROM clients
        WHERE company_id = $1 AND is_active = 1
        ORDER BY name ASC`,
      [companyId]
    ).catch(async () => {
      const r = await query(`SELECT id, name, city, gst_number FROM clients WHERE company_id = $1 AND is_active = 1 ORDER BY name ASC`, [companyId]);
      return { rows: r.rows.map((x) => ({ ...x, opening_balance: 0, opening_balance_side: 'Dr', opening_balance_date: null })) };
    }),
    query(
      `SELECT id, COALESCE(NULLIF(display_name, ''), name) AS name, name AS legal_ref,
              COALESCE(opening_balance, 0) AS opening_balance,
              COALESCE(opening_balance_side, 'Cr') AS opening_balance_side,
              opening_balance_date
         FROM vendors
        WHERE company_id = $1 AND is_active = 1
        ORDER BY name ASC`,
      [companyId]
    ).catch(async () => {
      const r = await query(`SELECT id, name FROM vendors WHERE company_id = $1 AND is_active = 1 ORDER BY name ASC`, [companyId]);
      return { rows: r.rows.map((x) => ({ ...x, opening_balance: 0, opening_balance_side: 'Cr', opening_balance_date: null })) };
    }),
    query(
      `SELECT l.id, l.name, g.name AS group_name, g.nature, g.report,
              COALESCE(l.opening_balance, 0) AS opening_balance,
              l.opening_balance_side,
              l.opening_balance_date
         FROM ledgers l
         JOIN ledger_groups g ON g.id = l.group_id
        WHERE l.company_id = $1 AND l.is_active = 1 AND (l.source_type IS NULL OR l.source_type = '')
        ORDER BY g.sort_order, l.name ASC`,
      [companyId]
    ).catch(async () => {
      const r = await query(
        `SELECT l.id, l.name, g.name AS group_name, g.nature, g.report
           FROM ledgers l JOIN ledger_groups g ON g.id = l.group_id
          WHERE l.company_id = $1 AND l.is_active = 1 ORDER BY g.sort_order, l.name ASC`,
        [companyId]
      ).catch(() => ({ rows: [] }));
      return { rows: r.rows.map((x) => ({ ...x, opening_balance: 0, opening_balance_side: null, opening_balance_date: null })) };
    }),
  ]);

  let totalDebit = 0;
  let totalCredit = 0;

  const bank_accounts = banksRes.rows.map((b) => {
    const raw = parseFloat(b.opening_balance) || 0;
    const amt = Math.abs(raw);
    const side = raw < 0 ? 'Cr' : 'Dr';
    if (side === 'Dr') totalDebit += amt; else totalCredit += amt;
    return {
      id: b.id,
      name: b.name,
      sublabel: b.account_type === 'cash' ? 'Cash-in-Hand' : (b.bank_name || 'Bank Account'),
      opening_balance: r2(amt),
      opening_balance_side: side,
      opening_balance_date: toYMD(b.opening_balance_date) || '',
    };
  });

  const ledgers = ledgersRes.rows.map((l) => {
    const defaultSide = ['expense', 'asset'].includes(l.nature) ? 'Dr' : 'Cr';
    const side = (l.opening_balance_side === 'Dr' || l.opening_balance_side === 'Cr') ? l.opening_balance_side : defaultSide;
    const amt = r2(Math.abs(parseFloat(l.opening_balance) || 0));
    if (side === 'Dr') totalDebit += amt; else totalCredit += amt;
    return {
      id: l.id,
      name: l.name,
      sublabel: `${l.group_name} (${l.nature})`,
      group_name: l.group_name,
      nature: l.nature,
      report: l.report,
      opening_balance: amt,
      opening_balance_side: side,
      opening_balance_date: toYMD(l.opening_balance_date) || '',
    };
  });

  const clients = clientsRes.rows.map((c) => {
    const side = c.opening_balance_side === 'Cr' ? 'Cr' : 'Dr';
    const amt = r2(Math.abs(parseFloat(c.opening_balance) || 0));
    if (side === 'Dr') totalDebit += amt; else totalCredit += amt;
    return {
      id: c.id,
      name: c.name,
      sublabel: c.city || 'Sundry Debtors',
      opening_balance: amt,
      opening_balance_side: side,
      opening_balance_date: toYMD(c.opening_balance_date) || '',
    };
  });

  const vendors = vendorsRes.rows.map((v) => {
    const side = v.opening_balance_side === 'Dr' ? 'Dr' : 'Cr';
    const amt = r2(Math.abs(parseFloat(v.opening_balance) || 0));
    if (side === 'Dr') totalDebit += amt; else totalCredit += amt;
    return {
      id: v.id,
      name: v.name,
      sublabel: 'Sundry Creditors',
      opening_balance: amt,
      opening_balance_side: side,
      opening_balance_date: toYMD(v.opening_balance_date) || '',
    };
  });

  totalDebit = r2(totalDebit);
  totalCredit = r2(totalCredit);

  return {
    bank_accounts,
    ledgers,
    clients,
    vendors,
    summary: {
      total_opening_debit: totalDebit,
      total_opening_credit: totalCredit,
      difference: r2(totalDebit - totalCredit),
      is_tallied: Math.abs(totalDebit - totalCredit) < 0.01,
    },
  };
}

/**
 * Bulk save initial opening balances across account categories.
 */
async function saveOpeningBalances({ bank_accounts = [], ledgers = [], clients = [], vendors = [] }, companyId) {
  for (const item of bank_accounts) {
    const amt = Math.abs(parseFloat(item.opening_balance) || 0);
    const signed = item.opening_balance_side === 'Cr' ? -amt : amt;
    await query(
      `UPDATE bank_accounts SET opening_balance = $1, opening_balance_date = $2 WHERE id = $3 AND company_id = $4`,
      [r2(signed), item.opening_balance_date || null, item.id, companyId]
    );
  }
  for (const item of ledgers) {
    const amt = r2(Math.abs(parseFloat(item.opening_balance) || 0));
    const side = item.opening_balance_side === 'Cr' ? 'Cr' : 'Dr';
    await query(
      `UPDATE ledgers SET opening_balance = $1, opening_balance_side = $2, opening_balance_date = $3 WHERE id = $4 AND company_id = $5`,
      [amt, side, item.opening_balance_date || null, item.id, companyId]
    );
  }
  for (const item of clients) {
    const amt = r2(Math.abs(parseFloat(item.opening_balance) || 0));
    const side = item.opening_balance_side === 'Cr' ? 'Cr' : 'Dr';
    await query(
      `UPDATE clients SET opening_balance = $1, opening_balance_side = $2, opening_balance_date = $3 WHERE id = $4 AND company_id = $5`,
      [amt, side, item.opening_balance_date || null, item.id, companyId]
    );
  }
  for (const item of vendors) {
    const amt = r2(Math.abs(parseFloat(item.opening_balance) || 0));
    const side = item.opening_balance_side === 'Dr' ? 'Dr' : 'Cr';
    await query(
      `UPDATE vendors SET opening_balance = $1, opening_balance_side = $2, opening_balance_date = $3 WHERE id = $4 AND company_id = $5`,
      [amt, side, item.opening_balance_date || null, item.id, companyId]
    );
  }
  return getOpeningBalances(companyId);
}

/**
 * Tally-style Party FY Summary for Clients (Sundry Debtors) or Vendors (Sundry Creditors).
 */
async function getPartySummary({ fy, fromDate: qFrom, toDate: qTo, partyType = 'client', companyId }) {
  const { fyLabel, fromDate, toDate } = resolveFYRange({ fy, from_date: qFrom, to_date: qTo });
  const isVendor = partyType === 'vendor';

  if (!isVendor) {
    // Clients: Opening + Billed (Dr) - Receipts & TDS (Cr) + Direct Vouchers
    const [clientsRes, invRes, pmtRes, vchRes] = await Promise.all([
      query(
        `SELECT id, name, city, gst_number,
                COALESCE(opening_balance, 0) AS opening_balance,
                COALESCE(opening_balance_side, 'Dr') AS opening_balance_side
           FROM clients WHERE company_id = $1 ORDER BY name ASC`,
        [companyId]
      ).catch(async () => {
        const r = await query(`SELECT id, name, city, gst_number FROM clients WHERE company_id = $1 ORDER BY name ASC`, [companyId]);
        return { rows: r.rows.map((x) => ({ ...x, opening_balance: 0, opening_balance_side: 'Dr' })) };
      }),
      query(
        `SELECT client_id,
                COALESCE(SUM(CASE WHEN invoice_date < $1 THEN final_amount ELSE 0 END), 0) AS pre_dr,
                COALESCE(SUM(CASE WHEN invoice_date >= $1 AND invoice_date <= $2 THEN final_amount ELSE 0 END), 0) AS period_dr
           FROM invoices
          WHERE company_id = $3 AND status != 'cancelled' AND invoice_date <= $2
          GROUP BY client_id`,
        [fromDate, toDate, companyId]
      ),
      query(
        `SELECT i.client_id,
                COALESCE(SUM(CASE WHEN p.payment_date < $1 THEN (p.amount_paid + COALESCE(p.tds_deducted, 0)) ELSE 0 END), 0) AS pre_cr,
                COALESCE(SUM(CASE WHEN p.payment_date >= $1 AND p.payment_date <= $2 THEN (p.amount_paid + COALESCE(p.tds_deducted, 0)) ELSE 0 END), 0) AS period_cr
           FROM payments p
           JOIN invoices i ON p.invoice_id = i.id
          WHERE p.company_id = $3 AND p.payment_date <= $2
          GROUP BY i.client_id`,
        [fromDate, toDate, companyId]
      ),
      query(
        `SELECT party_id, voucher_date, voucher_type, party_side, amount
           FROM vouchers
          WHERE company_id = $1 AND party_type = 'client' AND party_id IS NOT NULL
            AND status = 'posted' AND (reference_type != 'invoice' OR reference_id IS NULL)
            AND voucher_date <= $2`,
        [companyId, toDate]
      ),
    ]);

    const invMap = new Map(invRes.rows.map((r) => [r.client_id, r]));
    const pmtMap = new Map(pmtRes.rows.map((r) => [r.client_id, r]));
    const vchMap = new Map();
    for (const v of vchRes.rows) {
      const b = vchMap.get(v.party_id) || { preDr: 0, preCr: 0, periodDr: 0, periodCr: 0 };
      const amt = parseFloat(v.amount) || 0;
      const isDr = v.party_side
        ? v.party_side === 'debit'
        : v.voucher_type === 'debit_note';
      const vDate = toYMD(v.voucher_date);
      if (vDate < fromDate) {
        if (isDr) b.preDr += amt; else b.preCr += amt;
      } else {
        if (isDr) b.periodDr += amt; else b.periodCr += amt;
      }
      vchMap.set(v.party_id, b);
    }

    const rows = clientsRes.rows.map((c) => {
      const initSigned = toDrCrSigned(c.opening_balance, c.opening_balance_side, 'Dr');
      const inv = invMap.get(c.id) || { pre_dr: 0, period_dr: 0 };
      const pmt = pmtMap.get(c.id) || { pre_cr: 0, period_cr: 0 };
      const vch = vchMap.get(c.id) || { preDr: 0, preCr: 0, periodDr: 0, periodCr: 0 };

      const openingSigned = r2(initSigned + (parseFloat(inv.pre_dr) || 0) + vch.preDr - (parseFloat(pmt.pre_cr) || 0) - vch.preCr);
      const periodDebit = r2((parseFloat(inv.period_dr) || 0) + vch.periodDr);
      const periodCredit = r2((parseFloat(pmt.period_cr) || 0) + vch.periodCr);
      const closingSigned = r2(openingSigned + periodDebit - periodCredit);

      const op = splitDrCr(openingSigned);
      const cl = splitDrCr(closingSigned);
      return {
        party_id: c.id,
        party_type: 'client',
        party_name: c.name,
        sublabel: c.city || '',
        gst_number: c.gst_number || '',
        opening_amount: op.amount,
        opening_side: op.side || 'Dr',
        opening_signed: openingSigned,
        period_debit: periodDebit,
        period_credit: periodCredit,
        closing_amount: cl.amount,
        closing_side: cl.side || 'Dr',
        closing_signed: closingSigned,
      };
    }).filter((r) => r.opening_amount !== 0 || r.period_debit !== 0 || r.period_credit !== 0 || r.closing_amount !== 0);

    const totOpening = r2(rows.reduce((s, r) => s + r.opening_signed, 0));
    const totDr = r2(rows.reduce((s, r) => s + r.period_debit, 0));
    const totCr = r2(rows.reduce((s, r) => s + r.period_credit, 0));
    const totClosing = r2(rows.reduce((s, r) => s + r.closing_signed, 0));

    return {
      financial_year: fyLabel,
      from_date: fromDate,
      to_date: toDate,
      party_type: 'client',
      rows,
      totals: {
        opening: splitDrCr(totOpening),
        period_debit: totDr,
        period_credit: totCr,
        closing: splitDrCr(totClosing),
        count: rows.length,
      },
    };
  }

  // Vendors (Sundry Creditors)
  const [vendorsRes, expRes, vpRes, vchRes] = await Promise.all([
    query(
      `SELECT id, COALESCE(NULLIF(display_name, ''), name) AS name, name AS raw_name, tax_id,
              COALESCE(opening_balance, 0) AS opening_balance,
              COALESCE(opening_balance_side, 'Cr') AS opening_balance_side
         FROM vendors WHERE company_id = $1 ORDER BY name ASC`,
      [companyId]
    ).catch(async () => {
      const r = await query(`SELECT id, name, tax_id FROM vendors WHERE company_id = $1 ORDER BY name ASC`, [companyId]);
      return { rows: r.rows.map((x) => ({ ...x, raw_name: x.name, opening_balance: 0, opening_balance_side: 'Cr' })) };
    }),
    query(
      `SELECT vendor_id, LOWER(TRIM(vendor_name)) AS vname_key,
              COALESCE(SUM(CASE WHEN expense_date < $1 THEN amount ELSE 0 END), 0) AS pre_cr,
              COALESCE(SUM(CASE WHEN expense_date >= $1 AND expense_date <= $2 THEN amount ELSE 0 END), 0) AS period_cr
         FROM expenses
        WHERE company_id = $3 AND status != 'rejected' AND expense_date <= $2
        GROUP BY vendor_id, LOWER(TRIM(vendor_name))`,
      [fromDate, toDate, companyId]
    ),
    query(
      `SELECT vendor_id,
              COALESCE(SUM(CASE WHEN payment_date < $1 THEN amount ELSE 0 END), 0) AS pre_dr,
              COALESCE(SUM(CASE WHEN payment_date >= $1 AND payment_date <= $2 THEN amount ELSE 0 END), 0) AS period_dr
         FROM vendor_payments
        WHERE company_id = $3 AND payment_date <= $2
        GROUP BY vendor_id`,
      [fromDate, toDate, companyId]
    ),
    query(
      `SELECT party_id, voucher_date, voucher_type, party_side, amount
         FROM vouchers
        WHERE company_id = $1 AND party_type = 'vendor' AND party_id IS NOT NULL
          AND status = 'posted' AND (reference_type != 'expense' OR reference_id IS NULL)
          AND voucher_date <= $2`,
      [companyId, toDate]
    ),
  ]);

  const vpMap = new Map(vpRes.rows.map((r) => [r.vendor_id, r]));
  const vchMap = new Map();
  for (const v of vchRes.rows) {
    const b = vchMap.get(v.party_id) || { preDr: 0, preCr: 0, periodDr: 0, periodCr: 0 };
    const amt = parseFloat(v.amount) || 0;
    const isDr = v.party_side
      ? v.party_side === 'debit'
      : v.voucher_type !== 'credit_note';
    const vDate = toYMD(v.voucher_date);
    if (vDate < fromDate) {
      if (isDr) b.preDr += amt; else b.preCr += amt;
    } else {
      if (isDr) b.periodDr += amt; else b.periodCr += amt;
    }
    vchMap.set(v.party_id, b);
  }

  const rows = vendorsRes.rows.map((v) => {
    const initSigned = toDrCrSigned(v.opening_balance, v.opening_balance_side, 'Cr');
    const nameKey = String(v.raw_name || v.name || '').trim().toLowerCase();
    const matchingExps = expRes.rows.filter(
      (e) => String(e.vendor_id) === String(v.id) || (!e.vendor_id && e.vname_key === nameKey)
    );
    const expPreCr = matchingExps.reduce((s, e) => s + (parseFloat(e.pre_cr) || 0), 0);
    const expPeriodCr = matchingExps.reduce((s, e) => s + (parseFloat(e.period_cr) || 0), 0);
    const vp = vpMap.get(v.id) || { pre_dr: 0, period_dr: 0 };
    const vch = vchMap.get(v.id) || { preDr: 0, preCr: 0, periodDr: 0, periodCr: 0 };

    const openingSigned = r2(initSigned + (parseFloat(vp.pre_dr) || 0) + vch.preDr - expPreCr - vch.preCr);
    const periodDebit = r2((parseFloat(vp.period_dr) || 0) + vch.periodDr);
    const periodCredit = r2(expPeriodCr + vch.periodCr);
    const closingSigned = r2(openingSigned + periodDebit - periodCredit);

    const op = splitDrCr(openingSigned);
    const cl = splitDrCr(closingSigned);
    return {
      party_id: v.id,
      party_type: 'vendor',
      party_name: v.name,
      sublabel: v.tax_id || '',
      opening_amount: op.amount,
      opening_side: op.side || 'Cr',
      opening_signed: openingSigned,
      period_debit: periodDebit,
      period_credit: periodCredit,
      closing_amount: cl.amount,
      closing_side: cl.side || 'Cr',
      closing_signed: closingSigned,
    };
  }).filter((r) => r.opening_amount !== 0 || r.period_debit !== 0 || r.period_credit !== 0 || r.closing_amount !== 0);

  const totOpening = r2(rows.reduce((s, r) => s + r.opening_signed, 0));
  const totDr = r2(rows.reduce((s, r) => s + r.period_debit, 0));
  const totCr = r2(rows.reduce((s, r) => s + r.period_credit, 0));
  const totClosing = r2(rows.reduce((s, r) => s + r.closing_signed, 0));

  return {
    financial_year: fyLabel,
    from_date: fromDate,
    to_date: toDate,
    party_type: 'vendor',
    rows,
    totals: {
      opening: splitDrCr(totOpening),
      period_debit: totDr,
      period_credit: totCr,
      closing: splitDrCr(totClosing),
      count: rows.length,
    },
  };
}

/**
 * Cash & Bank FY Summary + 12-month Apr–Mar movement.
 */
async function getCashBankSummary({ fy, fromDate: qFrom, toDate: qTo, companyId }) {
  const { fyLabel, fyStart, fromDate, toDate } = resolveFYRange({ fy, from_date: qFrom, to_date: qTo });
  const startYear = parseInt(fyStart.slice(0, 4), 10);

  const [accRes, monthlyRes] = await Promise.all([
    query(
      `SELECT ba.id, ba.account_name, ba.account_type, ba.bank_name, ba.account_number,
              COALESCE(ba.opening_balance, 0) AS initial_ob,
              COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.debit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date < $1), 0) AS pre_dr,
              COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.credit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date < $1), 0) AS pre_cr,
              COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.debit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date >= $1 AND v.voucher_date <= $2), 0) AS period_dr,
              COALESCE((SELECT SUM(v.amount) FROM vouchers v WHERE v.credit_account_id = ba.id AND v.company_id = $3 AND v.status = 'posted' AND v.voucher_date >= $1 AND v.voucher_date <= $2), 0) AS period_cr
         FROM bank_accounts ba
        WHERE ba.company_id = $3 AND ba.is_active = 1
        ORDER BY ba.account_type DESC, ba.account_name ASC`,
      [fromDate, toDate, companyId]
    ),
    query(
      `SELECT strftime('%Y-%m', v.voucher_date) AS ym,
              COALESCE(SUM(CASE WHEN v.debit_account_id IS NOT NULL THEN v.amount ELSE 0 END), 0) AS receipts,
              COALESCE(SUM(CASE WHEN v.credit_account_id IS NOT NULL THEN v.amount ELSE 0 END), 0) AS payments
         FROM vouchers v
        WHERE v.company_id = $1 AND v.status = 'posted'
          AND (v.debit_account_id IS NOT NULL OR v.credit_account_id IS NOT NULL)
          AND v.voucher_date >= $2 AND v.voucher_date <= $3
        GROUP BY ym`,
      [companyId, fromDate, toDate]
    ),
  ]);

  const accounts = accRes.rows.map((a) => {
    const opening = r2((parseFloat(a.initial_ob) || 0) + (parseFloat(a.pre_dr) || 0) - (parseFloat(a.pre_cr) || 0));
    const receipts = r2(a.period_dr);
    const payments = r2(a.period_cr);
    const closing = r2(opening + receipts - payments);
    return {
      id: a.id,
      account_name: a.account_name,
      account_type: a.account_type,
      bank_name: a.bank_name || '',
      account_number: a.account_number || '',
      opening,
      receipts,
      payments,
      closing,
    };
  });

  const totOpening = r2(accounts.reduce((s, a) => s + a.opening, 0));
  const totReceipts = r2(accounts.reduce((s, a) => s + a.receipts, 0));
  const totPayments = r2(accounts.reduce((s, a) => s + a.payments, 0));
  const totClosing = r2(accounts.reduce((s, a) => s + a.closing, 0));

  const mMap = new Map(monthlyRes.rows.map((r) => [r.ym, r]));
  let running = totOpening;
  const monthly = FY_MONTHS.map((m) => {
    const yr = startYear + m.offsetYear;
    const ym = `${yr}-${String(m.idx).padStart(2, '0')}`;
    const row = mMap.get(ym);
    const receipts = r2(row?.receipts);
    const payments = r2(row?.payments);
    const opening = r2(running);
    running = r2(running + receipts - payments);
    return {
      month: `${m.name} ${String(yr).slice(-2)}`,
      ym,
      opening,
      receipts,
      payments,
      closing: running,
    };
  });

  return {
    financial_year: fyLabel,
    from_date: fromDate,
    to_date: toDate,
    accounts,
    monthly,
    totals: {
      opening: totOpening,
      receipts: totReceipts,
      payments: totPayments,
      closing: totClosing,
    },
  };
}

/**
 * FY Day Book — chronological register of all posted vouchers in the FY.
 */
async function getDayBook({ fy, fromDate: qFrom, toDate: qTo, voucherType, search, limit = 500, companyId }) {
  const { fyLabel, fromDate, toDate } = resolveFYRange({ fy, from_date: qFrom, to_date: qTo });
  const params = [companyId, fromDate, toDate];
  const conditions = [
    'v.company_id = $1',
    "v.status = 'posted'",
    'v.voucher_date >= $2',
    'v.voucher_date <= $3',
  ];
  if (voucherType) {
    params.push(voucherType);
    conditions.push(`v.voucher_type = $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(v.voucher_number LIKE $${params.length} OR v.party_name LIKE $${params.length} OR v.narration LIKE $${params.length})`);
  }

  const where = `WHERE ${conditions.join(' AND ')}`;
  const [rowsRes, summaryRes] = await Promise.all([
    query(
      `SELECT v.id, v.voucher_number, v.voucher_date, v.voucher_type, v.amount, v.narration, v.party_name,
              v.party_side,
              COALESCE(da.account_name, dl.name, CASE WHEN v.party_side = 'debit' THEN v.party_name END, v.party_name, '-') AS debit_name,
              COALESCE(ca.account_name, cl.name, CASE WHEN v.party_side = 'credit' THEN v.party_name END, v.party_name, '-') AS credit_name
         FROM vouchers v
         LEFT JOIN bank_accounts da ON v.debit_account_id = da.id AND da.company_id = v.company_id
         LEFT JOIN bank_accounts ca ON v.credit_account_id = ca.id AND ca.company_id = v.company_id
         LEFT JOIN ledgers dl ON v.debit_ledger_id = dl.id AND dl.company_id = v.company_id
         LEFT JOIN ledgers cl ON v.credit_ledger_id = cl.id AND cl.company_id = v.company_id
         ${where}
        ORDER BY v.voucher_date ASC, v.id ASC
        LIMIT $${params.length + 1}`,
      [...params, Math.min(parseInt(limit, 10) || 500, 2000)]
    ),
    query(
      `SELECT COUNT(*) AS count, COALESCE(SUM(v.amount), 0) AS total_amount
         FROM vouchers v ${where}`,
      params
    ),
  ]);

  return {
    financial_year: fyLabel,
    from_date: fromDate,
    to_date: toDate,
    rows: rowsRes.rows.map((r) => ({
      ...r,
      voucher_date: toYMD(r.voucher_date),
      date_formatted: formatAccountingDate(r.voucher_date),
      amount: r2(r.amount),
    })),
    totals: {
      count: parseInt(summaryRes.rows[0]?.count, 10) || 0,
      total_amount: r2(summaryRes.rows[0]?.total_amount),
    },
  };
}

/**
 * FY Statutory & Tax Annual Summary (Apr–Mar monthly matrix for GSTR-9 / ITR / 26AS).
 */
async function getStatutorySummary({ fy, companyId }) {
  const { fyLabel, fyStart, fyEnd } = resolveFYRange({ fy });
  const startYear = parseInt(fyStart.slice(0, 4), 10);

  const [outGstRes, inGstRes, tdsRes, payRes] = await Promise.all([
    query(
      `SELECT strftime('%Y-%m', invoice_date) AS ym,
              COALESCE(SUM(amount_subtotal), 0) AS taxable,
              COALESCE(SUM(CASE WHEN is_rcm_applicable = 0 THEN cgst_amount ELSE 0 END), 0) AS cgst,
              COALESCE(SUM(CASE WHEN is_rcm_applicable = 0 THEN sgst_amount ELSE 0 END), 0) AS sgst,
              COALESCE(SUM(CASE WHEN is_rcm_applicable = 0 THEN igst_amount ELSE 0 END), 0) AS igst,
              COALESCE(SUM(CASE WHEN is_rcm_applicable = 1 THEN final_amount ELSE 0 END), 0) AS rcm_supply
         FROM invoices
        WHERE company_id = $1 AND status != 'cancelled' AND invoice_date >= $2 AND invoice_date <= $3
        GROUP BY ym`,
      [companyId, fyStart, fyEnd]
    ),
    query(
      `SELECT strftime('%Y-%m', expense_date) AS ym,
              COALESCE(SUM(cgst_amount), 0) AS cgst,
              COALESCE(SUM(sgst_amount), 0) AS sgst,
              COALESCE(SUM(igst_amount), 0) AS igst
         FROM expenses
        WHERE company_id = $1 AND status != 'rejected' AND expense_date >= $2 AND expense_date <= $3
        GROUP BY ym`,
      [companyId, fyStart, fyEnd]
    ).catch(() => ({ rows: [] })),
    query(
      `SELECT strftime('%Y-%m', payment_date) AS ym,
              COALESCE(SUM(tds_deducted), 0) AS tds
         FROM payments
        WHERE company_id = $1 AND payment_date >= $2 AND payment_date <= $3
        GROUP BY ym`,
      [companyId, fyStart, fyEnd]
    ),
    query(
      `SELECT strftime('%Y-%m', payroll_month) AS ym,
              COALESCE(SUM(gross_salary), 0) AS gross_payroll,
              COALESCE(SUM(pf_deduction), 0) AS pf,
              COALESCE(SUM(esi_deduction), 0) AS esi,
              COALESCE(SUM(tax_deduction), 0) AS tds_salary
         FROM payroll
        WHERE company_id = $1 AND payroll_month >= $2 AND payroll_month <= $3
        GROUP BY ym`,
      [companyId, fyStart, fyEnd]
    ),
  ]);

  const outMap = new Map(outGstRes.rows.map((r) => [r.ym, r]));
  const inMap = new Map(inGstRes.rows.map((r) => [r.ym, r]));
  const tdsMap = new Map(tdsRes.rows.map((r) => [r.ym, r]));
  const payMap = new Map(payRes.rows.map((r) => [r.ym, r]));

  const months = FY_MONTHS.map((m) => {
    const yr = startYear + m.offsetYear;
    const ym = `${yr}-${String(m.idx).padStart(2, '0')}`;
    const o = outMap.get(ym) || {};
    const i = inMap.get(ym) || {};
    const t = tdsMap.get(ym) || {};
    const p = payMap.get(ym) || {};

    const outputGst = r2((parseFloat(o.cgst) || 0) + (parseFloat(o.sgst) || 0) + (parseFloat(o.igst) || 0));
    const inputGst = r2((parseFloat(i.cgst) || 0) + (parseFloat(i.sgst) || 0) + (parseFloat(i.igst) || 0));
    const netGstPayable = r2(Math.max(0, outputGst - inputGst));

    return {
      month: `${m.name} ${String(yr).slice(-2)}`,
      ym,
      taxable_sales: r2(o.taxable),
      rcm_supply: r2(o.rcm_supply),
      output_cgst: r2(o.cgst),
      output_sgst: r2(o.sgst),
      output_igst: r2(o.igst),
      output_gst: outputGst,
      input_gst: inputGst,
      net_gst_payable: netGstPayable,
      tds_receivable: r2(t.tds),
      gross_payroll: r2(p.gross_payroll),
      pf_total: r2(p.pf),
      esi_total: r2(p.esi),
      salary_tds: r2(p.tds_salary),
    };
  });

  const totals = months.reduce((acc, m) => {
    Object.keys(m).forEach((k) => {
      if (typeof m[k] === 'number') acc[k] = r2((acc[k] || 0) + m[k]);
    });
    return acc;
  }, {});

  return {
    financial_year: fyLabel,
    from_date: fyStart,
    to_date: fyEnd,
    months,
    totals,
  };
}

/**
 * FY Overview + Year-End Closing Readiness Checklist.
 */
async function getFYOverview({ fy, companyId }) {
  const allFYs = await listAvailableFYs(companyId);
  const resolved = resolveFYRange({ fy });
  const fyMeta = allFYs.find((f) => f.label === resolved.fyLabel) || {
    label: resolved.fyLabel,
    start_date: resolved.fyStart,
    end_date: resolved.fyEnd,
    is_active: false,
    is_closed: false,
  };

  const [invRes, expRes, payRes, cashBank, debtors, creditors, trialBal, obData, draftVch, draftInv, pendExp] = await Promise.all([
    query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(final_amount), 0) AS billed, COALESCE(SUM(payment_received), 0) AS collected
         FROM invoices WHERE company_id = $1 AND status != 'cancelled' AND invoice_date >= $2 AND invoice_date <= $3`,
      [companyId, resolved.fyStart, resolved.fyEnd]
    ),
    query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
         FROM expenses WHERE company_id = $1 AND status IN ('approved', 'paid') AND expense_date >= $2 AND expense_date <= $3`,
      [companyId, resolved.fyStart, resolved.fyEnd]
    ),
    query(
      `SELECT COALESCE(SUM(gross_salary), 0) AS total
         FROM payroll WHERE company_id = $1 AND payroll_month >= $2 AND payroll_month <= $3`,
      [companyId, resolved.fyStart, resolved.fyEnd]
    ),
    getCashBankSummary({ fy: resolved.fyLabel, companyId }),
    getPartySummary({ fy: resolved.fyLabel, partyType: 'client', companyId }),
    getPartySummary({ fy: resolved.fyLabel, partyType: 'vendor', companyId }),
    buildTrialBalance({ fy: resolved.fyLabel }, companyId),
    getOpeningBalances(companyId),
    query(`SELECT COUNT(*) AS cnt FROM vouchers WHERE company_id = $1 AND status = 'draft' AND voucher_date >= $2 AND voucher_date <= $3`, [companyId, resolved.fyStart, resolved.fyEnd]),
    query(`SELECT COUNT(*) AS cnt FROM invoices WHERE company_id = $1 AND status = 'draft' AND invoice_date >= $2 AND invoice_date <= $3`, [companyId, resolved.fyStart, resolved.fyEnd]),
    query(`SELECT COUNT(*) AS cnt FROM expenses WHERE company_id = $1 AND status = 'pending' AND expense_date >= $2 AND expense_date <= $3`, [companyId, resolved.fyStart, resolved.fyEnd]),
  ]);

  const billed = r2(invRes.rows[0]?.billed);
  const collected = r2(invRes.rows[0]?.collected);
  const expensesTotal = r2(expRes.rows[0]?.total);
  const payrollTotal = r2(payRes.rows[0]?.total);

  return {
    financial_year: fyMeta,
    available_years: allFYs,
    kpis: {
      revenue_billed: billed,
      revenue_collected: collected,
      expenses_total: expensesTotal,
      payroll_total: payrollTotal,
      net_surplus_cash_basis: r2(collected - expensesTotal - payrollTotal),
      net_surplus_accrual_basis: r2(billed - expensesTotal - payrollTotal),
      cash_bank_opening: cashBank.totals.opening,
      cash_bank_closing: cashBank.totals.closing,
      debtors_opening: debtors.totals.opening,
      debtors_closing: debtors.totals.closing,
      creditors_opening: creditors.totals.opening,
      creditors_closing: creditors.totals.closing,
    },
    checklist: {
      opening_balances_tallied: obData.summary.is_tallied,
      opening_difference: obData.summary.difference,
      trial_balance_balanced: trialBal.is_balanced,
      draft_vouchers: parseInt(draftVch.rows[0]?.cnt, 10) || 0,
      draft_invoices: parseInt(draftInv.rows[0]?.cnt, 10) || 0,
      pending_expenses: parseInt(pendExp.rows[0]?.cnt, 10) || 0,
    },
  };
}

/**
 * Mark a Financial Year as Closed / Locked (audit freeze) or Reopen it.
 */
async function setFinancialYearClosed({ fyLabel, isClosed, notes, userId, companyId }) {
  const { fyLabel: label, fyStart, fyEnd } = resolveFYRange({ fy: fyLabel });
  await query(
    `INSERT INTO financial_years (company_id, label, start_date, end_date, is_closed, closed_at, closed_by, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON DUPLICATE KEY UPDATE
       is_closed = VALUES(is_closed),
       closed_at = VALUES(closed_at),
       closed_by = VALUES(closed_by),
       notes = COALESCE(VALUES(notes), notes)`,
    [companyId, label, fyStart, fyEnd, isClosed ? 1 : 0, isClosed ? new Date() : null, isClosed ? userId : null, notes || null]
  );
  return listAvailableFYs(companyId);
}

module.exports = {
  getOpeningBalances,
  saveOpeningBalances,
  getPartySummary,
  getCashBankSummary,
  getDayBook,
  getStatutorySummary,
  getFYOverview,
  setFinancialYearClosed,
};
