const express = require('express');
const router = express.Router();
const { query } = require('../database/connection');
const { authMiddleware, requirePermission, requireCompanyContext } = require('../middleware/auth');
const logger = require('../utils/logger');
const { logError } = require('../utils/errorLogger');
const { ensureLinkedLedgers, linkedEntries } = require('../utils/ledgerSources');
const { getCompanyProfile } = require('../utils/companyProfile');
const { toDrCrSigned } = require('../utils/financialYear');

router.use(authMiddleware);
router.use(requireCompanyContext);
router.use(requirePermission('manage_invoices', 'manage_expenses', 'view_reports', 'manage_payroll', 'view_vouchers'));

/**
 * Convert a Date object or date string to YYYY-MM-DD
 */
function toDateString(d) {
  if (!d) return '';
  if (typeof d === 'string') {
    const match = d.match(/^\d{4}-\d{2}-\d{2}/);
    if (match) return match[0];
  }
  try {
    const date = new Date(d);
    if (isNaN(date.getTime())) return '';
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  } catch (_) {
    return '';
  }
}

/**
 * Format a Date object or ISO string to standard Indian accounting format: D-MMM-YY
 * e.g. 2025-04-03 -> 3-Apr-25
 */
function formatAccountingDate(dateVal) {
  if (!dateVal) return '';
  const str = toDateString(dateVal);
  if (!str) return String(dateVal);
  const [y, m, d] = str.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[m - 1] || '';
  const yearShort = String(y).slice(-2);
  return `${d}-${month}-${yearShort}`;
}

/**
 * Determine the Financial Year of a given date (1-Apr to 31-Mar)
 * e.g. 2025-08-27 -> 2025-26
 */
function getFinancialYear(dateVal) {
  const str = toDateString(dateVal);
  if (!str) return '2025-26';
  const [year, month] = str.split('-').map(Number);
  if (month >= 4) {
    const nextYear = String(year + 1).slice(-2);
    return `${year}-${nextYear}`;
  } else {
    const curYearShort = String(year).slice(-2);
    return `${year - 1}-${curYearShort}`;
  }
}

const VCH_TYPE_LABELS = {
  cash_payment: 'Payment', bank_payment: 'Payment', cash_receipt: 'Receipt', bank_receipt: 'Receipt',
  journal: 'Journal', contra: 'Contra', debit_note: 'Debit Note', credit_note: 'Credit Note',
  salary: 'Salary', petty_cash: 'Petty Cash',
};

/**
 * Row for a voucher that names the party (client/vendor) as one of its sides
 * via party_side. Direction comes from that side, for any voucher type.
 */
function partySideRow(v) {
  const amt = parseFloat(v.amount) || 0;
  const isDebit = v.party_side === 'debit';
  const other = isDebit
    ? (v.credit_acc || v.credit_led || v.narration || 'Journal')
    : (v.debit_acc || v.debit_led || v.narration || 'Journal');
  return {
    id: `vch-${v.id}`,
    date: v.tx_date,
    particulars: `${isDebit ? 'To' : 'By'} ${other}`,
    vch_type: VCH_TYPE_LABELS[v.voucher_type] || v.voucher_type,
    vch_no: v.voucher_number,
    debit: isDebit ? amt : 0,
    credit: isDebit ? 0 : amt,
    created_at: v.created_at
  };
}

/**
 * GET /api/account-ledger/parties
 * Fetch all selectable parties (clients, vendors, bank/cash accounts)
 */
router.get('/parties', async (req, res) => {
  try {
    // Auto-sync any unlinked vendor names from expenses into the vendors table
    try {
      const unlinkedVendors = await query(`
        SELECT DISTINCT TRIM(vendor_name) as vname
        FROM expenses
        WHERE vendor_name IS NOT NULL AND TRIM(vendor_name) != '' AND company_id = $1
      `, [req.companyId]);
      for (const row of (unlinkedVendors.rows || [])) {
        if (row.vname) {
          const existing = await query(`SELECT id FROM vendors WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND company_id = $2`, [row.vname, req.companyId]);
          if (existing.rows.length === 0) {
            await query(`INSERT INTO vendors (name, is_active, company_id) VALUES ($1, 1, $2)`, [row.vname, req.companyId]);
          }
        }
      }
    } catch (_) {}

    await ensureLinkedLedgers(req.companyId);
    const [clientsRes, vendorsRes, bankRes, ledgerRes] = await Promise.all([
      query(`SELECT id, name, phone, email, address, city, state, postal_code, gst_number, is_active FROM clients WHERE company_id = $1 ORDER BY name ASC`, [req.companyId]),
      query(`SELECT id, name, contact_info, payment_terms_days, is_active FROM vendors WHERE company_id = $1 ORDER BY name ASC`, [req.companyId]),
      query(`SELECT id, account_name, account_type, account_number, bank_name, ifsc_code, is_active FROM bank_accounts WHERE company_id = $1 ORDER BY account_name ASC`, [req.companyId]),
      query(`SELECT l.id, l.name, l.is_active, g.name AS group_name, g.nature
               FROM ledgers l JOIN ledger_groups g ON g.id = l.group_id
              WHERE l.company_id = $1
              ORDER BY g.sort_order, l.name`, [req.companyId]).catch(() => ({ rows: [] }))
    ]);

    res.json({
      success: true,
      data: {
        clients: clientsRes.rows || [],
        vendors: vendorsRes.rows || [],
        bank_accounts: bankRes.rows || [],
        ledgers: ledgerRes.rows || []
      }
    });
  } catch (error) {
    logError(error, req, { feature: 'account-ledger' });
    logger.error('Failed to fetch ledger parties:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch party list' });
  }
});

/**
 * GET /api/account-ledger
 * Fetch complete double-entry ledger statement for a client, vendor, or bank account
 */
router.get('/', async (req, res) => {
  try {
    const { party_type, party_id, from_date, to_date } = req.query;
    const companyId = req.companyId;

    if (!party_type || !party_id) {
      return res.status(400).json({ success: false, message: 'party_type and party_id are required' });
    }

    // 1. Fetch Agency Settings (for official print header)
    let agency = {
      name: 'EAGLE EYE SECURITY SERVICE',
      address: 'Office Adress:- 418, SHIVALIK SATYAMEV, BOPAL-AMBLI JUNCTION, AHMEDABAD-380058',
      city: 'Ahmedabad',
      state: 'Gujarat',
      email: 'info@eagleeyesecuritygroup.in',
      phone: '8320931124',
      gstin: '24AVYPP2011K1ZB'
    };
    try {
      const parsed = await getCompanyProfile(companyId);
      if (parsed) {
        agency = {
          ...agency,
          name: parsed.agency_name || agency.name,
          address: parsed.agency_address || agency.address,
          email: parsed.agency_email || agency.email,
          phone: parsed.agency_phone || agency.phone,
          gstin: parsed.gst_number || agency.gstin,
          ...parsed
        };
      }
    } catch (_) {}

    let primaryBankName = 'HDFC BANK';
    try {
      const bankRes = await query(`SELECT account_name, bank_name FROM bank_accounts WHERE account_type = 'bank' AND is_active = 1 AND company_id = $1 LIMIT 1`, [companyId]);
      if (bankRes.rows.length > 0) {
        primaryBankName = (bankRes.rows[0].bank_name || bankRes.rows[0].account_name || 'HDFC BANK').toUpperCase();
      }
    } catch (_) {}

    // 2. Fetch Party Metadata
    let party = { id: party_id, name: '', address: '', city: '', phone: '', email: '', gst_number: '' };
    if (party_type === 'client') {
      const cRes = await query(`SELECT * FROM clients WHERE id = $1 AND company_id = $2`, [party_id, companyId]);
      if (cRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Client not found' });
      const c = cRes.rows[0];
      party = {
        id: c.id,
        name: c.name,
        code: c.client_code || '',
        address: c.address || '',
        city: c.city || '',
        state: c.state || '',
        pincode: c.postal_code || c.pincode || '',
        phone: c.phone || '',
        email: c.email || '',
        gst_number: c.gst_number || c.gstin || '',
        account_type: 'Sundry Debtors (Client)',
        opening_balance: parseFloat(c.opening_balance) || 0,
        opening_balance_side: c.opening_balance_side || 'Dr',
        opening_balance_date: c.opening_balance_date || null
      };
    } else if (party_type === 'vendor') {
      const vRes = await query(`SELECT * FROM vendors WHERE id = $1 AND company_id = $2`, [party_id, companyId]);
      if (vRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Vendor not found' });
      const v = vRes.rows[0];
      party = {
        id: v.id,
        name: v.name,
        address: v.contact_info || '',
        city: '',
        phone: '',
        email: '',
        account_type: 'Sundry Creditors (Vendor / Supplier)',
        opening_balance: parseFloat(v.opening_balance) || 0,
        opening_balance_side: v.opening_balance_side || 'Cr',
        opening_balance_date: v.opening_balance_date || null
      };
    } else if (party_type === 'bank_account') {
      const bRes = await query(`SELECT * FROM bank_accounts WHERE id = $1 AND company_id = $2`, [party_id, companyId]);
      if (bRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Bank account not found' });
      const b = bRes.rows[0];
      party = {
        id: b.id,
        name: b.account_name,
        bank_name: b.bank_name,
        account_number: b.account_number,
        ifsc_code: b.ifsc_code,
        branch: b.branch,
        account_type: b.account_type === 'cash' ? 'Cash Account' : 'Bank Account',
        opening_balance: parseFloat(b.opening_balance) || 0,
        opening_balance_side: 'Dr',
        opening_balance_date: b.opening_balance_date || null
      };
    } else if (party_type === 'ledger') {
      const lRes = await query(`
        SELECT l.*, g.name AS group_name, g.nature
          FROM ledgers l JOIN ledger_groups g ON g.id = l.group_id
         WHERE l.id = $1 AND l.company_id = $2`, [party_id, companyId]);
      if (lRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Ledger not found' });
      const l = lRes.rows[0];
      party = {
        id: l.id,
        name: l.name,
        group_name: l.group_name,
        nature: l.nature,
        address: l.description || '',
        account_type: l.group_name,
        source_type: l.source_type || null,
        source_key: l.source_key || null,
        opening_balance: parseFloat(l.opening_balance) || 0,
        opening_balance_side: l.opening_balance_side || (['expense', 'asset'].includes(l.nature) ? 'Dr' : 'Cr'),
        opening_balance_date: l.opening_balance_date || null
      };
    }

    // Creditor-natured accounts (vendors; income / liability / capital ledgers)
    // carry a normal Cr balance; everything else a normal Dr balance.
    const creditNatured = party_type === 'vendor'
      || (party_type === 'ledger' && ['income', 'liability', 'capital'].includes(party.nature));

    // 3. Gather all transactions across all time for this party
    let allTransactions = [];

    if (party_type === 'client') {
      // Invoices (Debits to Client)
      const invRes = await query(`
        SELECT
          id, invoice_number, invoice_date as tx_date, final_amount as amount,
          tax_rate, cgst_amount, sgst_amount, igst_amount, notes, created_at
        FROM invoices
        WHERE client_id = $1 AND status != 'cancelled' AND company_id = $2
      `, [party_id, companyId]);

      invRes.rows.forEach(inv => {
        let taxSuffix = '';
        if (inv.tax_rate && inv.tax_rate > 0) {
          taxSuffix = ` ${inv.tax_rate}%`;
        } else if ((inv.cgst_amount > 0 || inv.sgst_amount > 0 || inv.igst_amount > 0)) {
          taxSuffix = ' 18%';
        }
        allTransactions.push({
          id: `inv-${inv.id}`,
          date: inv.tx_date,
          particulars: `To Sales${taxSuffix}`,
          vch_type: 'Sales',
          vch_no: inv.invoice_number || `INV-${inv.id}`,
          debit: parseFloat(inv.amount) || 0,
          credit: 0,
          created_at: inv.created_at || inv.tx_date
        });
      });

      // Payments received from Client (Credits to Client)
      const pmtRes = await query(`
        SELECT
          p.id, p.payment_date as tx_date, p.amount_paid as amount,
          p.payment_method, p.transaction_reference, p.created_at, p.tds_deducted,
          ba.account_name as bank_acc_name, ba.bank_name as bank_name
        FROM payments p
        JOIN invoices i ON p.invoice_id = i.id
        LEFT JOIN bank_accounts ba ON i.bank_account_id = ba.id AND ba.company_id = i.company_id
        WHERE i.client_id = $1 AND p.company_id = $2
      `, [party_id, companyId]);

      pmtRes.rows.forEach(pmt => {
        let bankName = (pmt.bank_name || pmt.bank_acc_name || primaryBankName).toUpperCase();
        if (pmt.payment_method === 'cash') {
          bankName = 'Cash';
        }
        const amt = parseFloat(pmt.amount) || 0;
        if (amt > 0) {
          allTransactions.push({
            id: `pmt-${pmt.id}`,
            date: pmt.tx_date,
            particulars: `By ${bankName}`,
            vch_type: 'Receipt',
            vch_no: pmt.transaction_reference || `${pmt.id}`,
            debit: 0,
            credit: amt,
            created_at: pmt.created_at || pmt.tx_date
          });
        }

        // TDS Deducted Contra Entry (By TDS Receivable)
        const tdsAmt = parseFloat(pmt.tds_deducted) || 0;
        if (tdsAmt > 0) {
          allTransactions.push({
            id: `pmt-${pmt.id}-tds`,
            date: pmt.tx_date,
            particulars: 'By TDS Receivable',
            vch_type: 'Journal',
            vch_no: pmt.transaction_reference ? `${pmt.transaction_reference}/TDS` : `TDS-${pmt.id}`,
            debit: 0,
            credit: tdsAmt,
            created_at: pmt.created_at || pmt.tx_date
          });
        }
      });

      // Vouchers (Direct receipts, credit notes, debit notes, journals)
      const vchRes = await query(`
        SELECT
          v.id, v.voucher_number, v.voucher_date as tx_date, v.voucher_type,
          v.amount, v.narration, v.created_at, v.party_side,
          debit_ba.account_name as debit_acc, debit_ba.bank_name as debit_bank,
          credit_ba.account_name as credit_acc, credit_ba.bank_name as credit_bank,
          dl.name as debit_led, cl.name as credit_led
        FROM vouchers v
        LEFT JOIN bank_accounts debit_ba ON v.debit_account_id = debit_ba.id AND debit_ba.company_id = v.company_id
        LEFT JOIN bank_accounts credit_ba ON v.credit_account_id = credit_ba.id AND credit_ba.company_id = v.company_id
        LEFT JOIN ledgers dl ON v.debit_ledger_id = dl.id AND dl.company_id = v.company_id
        LEFT JOIN ledgers cl ON v.credit_ledger_id = cl.id AND cl.company_id = v.company_id
        WHERE v.party_type = 'client' AND v.party_id = $1 AND v.status = 'posted'
          AND (v.reference_type != 'invoice' OR v.reference_id IS NULL)
          AND v.company_id = $2
      `, [party_id, companyId]);

      vchRes.rows.forEach(v => {
        const amt = parseFloat(v.amount) || 0;
        if (v.party_side) {
          allTransactions.push(partySideRow(v));
        } else if (v.voucher_type === 'credit_note') {
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: 'By Credit Note',
            vch_type: 'Credit Note',
            vch_no: v.voucher_number,
            debit: 0,
            credit: amt,
            created_at: v.created_at
          });
        } else if (v.voucher_type === 'debit_note') {
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: 'To Debit Note',
            vch_type: 'Debit Note',
            vch_no: v.voucher_number,
            debit: amt,
            credit: 0,
            created_at: v.created_at
          });
        } else if (['bank_receipt', 'cash_receipt'].includes(v.voucher_type)) {
          const bankName = (v.debit_bank || v.debit_acc || primaryBankName).toUpperCase();
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: `By ${bankName}`,
            vch_type: 'Receipt',
            vch_no: v.voucher_number,
            debit: 0,
            credit: amt,
            created_at: v.created_at
          });
        } else if (v.voucher_type === 'journal') {
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: v.narration ? `By ${v.narration}` : 'By Journal',
            vch_type: 'Journal',
            vch_no: v.voucher_number,
            debit: 0,
            credit: amt,
            created_at: v.created_at
          });
        }
      });

    } else if (party_type === 'vendor') {
      // Expenses / Purchases from Vendor (Credits to Vendor)
      const expRes = await query(`
        SELECT
          id, expense_date as tx_date, amount, category,
          receipt_number, description, created_at, payment_method
        FROM expenses
        WHERE (vendor_id = $1 OR (vendor_id IS NULL AND LOWER(TRIM(vendor_name)) = LOWER(TRIM($2))))
          AND status != 'rejected' AND company_id = $3
      `, [party_id, party.name, companyId]);

      expRes.rows.forEach(exp => {
        const cat = (exp.category || 'Purchase').toUpperCase().replace(/_/g, ' ');
        allTransactions.push({
          id: `exp-${exp.id}`,
          date: exp.tx_date,
          particulars: `By ${cat} 18%`,
          vch_type: 'Purchase',
          vch_no: exp.receipt_number || `EXP-${exp.id}`,
          debit: 0,
          credit: parseFloat(exp.amount) || 0,
          created_at: exp.created_at || exp.tx_date
        });
      });

      // Vendor Payments (Debits to Vendor)
      const vpRes = await query(`
        SELECT
          vp.id, vp.payment_date as tx_date, vp.amount,
          vp.payment_method, vp.reference_number, vp.created_at
        FROM vendor_payments vp
        WHERE vp.vendor_id = $1 AND vp.company_id = $2
      `, [party_id, companyId]);

      vpRes.rows.forEach(vp => {
        let bankName = primaryBankName;
        if (vp.payment_method === 'cash') {
          bankName = 'Cash';
        }
        allTransactions.push({
          id: `vp-${vp.id}`,
          date: vp.tx_date,
          particulars: `To ${bankName}`,
          vch_type: 'Payment',
          vch_no: vp.reference_number || `${vp.id}`,
          debit: parseFloat(vp.amount) || 0,
          credit: 0,
          created_at: vp.created_at || vp.tx_date
        });
      });

      // Vouchers for Vendor (bank_payment, cash_payment, debit_note, credit_note, journal)
      const vchRes = await query(`
        SELECT
          v.id, v.voucher_number, v.voucher_date as tx_date, v.voucher_type,
          v.amount, v.narration, v.created_at, v.party_side,
          debit_ba.account_name as debit_acc, debit_ba.bank_name as debit_bank,
          credit_ba.account_name as credit_acc, credit_ba.bank_name as credit_bank,
          dl.name as debit_led, cl.name as credit_led
        FROM vouchers v
        LEFT JOIN bank_accounts debit_ba ON v.debit_account_id = debit_ba.id AND debit_ba.company_id = v.company_id
        LEFT JOIN bank_accounts credit_ba ON v.credit_account_id = credit_ba.id AND credit_ba.company_id = v.company_id
        LEFT JOIN ledgers dl ON v.debit_ledger_id = dl.id AND dl.company_id = v.company_id
        LEFT JOIN ledgers cl ON v.credit_ledger_id = cl.id AND cl.company_id = v.company_id
        WHERE v.party_type = 'vendor' AND v.party_id = $1 AND v.status = 'posted'
          AND (v.reference_type != 'expense' OR v.reference_id IS NULL)
          AND v.company_id = $2
      `, [party_id, companyId]);

      vchRes.rows.forEach(v => {
        const amt = parseFloat(v.amount) || 0;
        if (v.party_side) {
          allTransactions.push(partySideRow(v));
        } else if (['bank_payment', 'cash_payment'].includes(v.voucher_type)) {
          const bankName = (v.credit_bank || v.credit_acc || primaryBankName).toUpperCase();
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: `To ${bankName}`,
            vch_type: 'Payment',
            vch_no: v.voucher_number,
            debit: amt,
            credit: 0,
            created_at: v.created_at
          });
        } else if (v.voucher_type === 'debit_note') {
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: 'To Debit Note',
            vch_type: 'Debit Note',
            vch_no: v.voucher_number,
            debit: amt,
            credit: 0,
            created_at: v.created_at
          });
        } else if (v.voucher_type === 'credit_note') {
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: 'By Credit Note',
            vch_type: 'Credit Note',
            vch_no: v.voucher_number,
            debit: 0,
            credit: amt,
            created_at: v.created_at
          });
        } else if (v.voucher_type === 'journal') {
          allTransactions.push({
            id: `vch-${v.id}`,
            date: v.tx_date,
            particulars: v.narration ? `To ${v.narration}` : 'To Journal',
            vch_type: 'Journal',
            vch_no: v.voucher_number,
            debit: amt,
            credit: 0,
            created_at: v.created_at
          });
        }
      });

    } else if (party_type === 'bank_account') {
      const vchRes = await query(`
        SELECT
          v.id, v.voucher_number, v.voucher_date as tx_date, v.voucher_type,
          v.amount, v.party_name, v.narration, v.created_at,
          v.debit_account_id, v.credit_account_id,
          debit_ba.account_name as debit_acc, credit_ba.account_name as credit_acc,
          dl.name as debit_led, cl.name as credit_led
        FROM vouchers v
        LEFT JOIN bank_accounts debit_ba ON v.debit_account_id = debit_ba.id AND debit_ba.company_id = v.company_id
        LEFT JOIN bank_accounts credit_ba ON v.credit_account_id = credit_ba.id AND credit_ba.company_id = v.company_id
        LEFT JOIN ledgers dl ON v.debit_ledger_id = dl.id AND dl.company_id = v.company_id
        LEFT JOIN ledgers cl ON v.credit_ledger_id = cl.id AND cl.company_id = v.company_id
        WHERE (v.debit_account_id = $1 OR v.credit_account_id = $1) AND v.status = 'posted' AND v.company_id = $2
      `, [party_id, companyId]);

      vchRes.rows.forEach(v => {
        const amt = parseFloat(v.amount) || 0;
        const isDebit = String(v.debit_account_id) === String(party_id);
        allTransactions.push({
          id: `vch-${v.id}`,
          date: v.tx_date,
          particulars: isDebit
            ? `To ${v.party_name || v.credit_acc || v.credit_led || 'Receipt'}`
            : `By ${v.party_name || v.debit_acc || v.debit_led || 'Payment'}`,
          vch_type: v.voucher_type === 'contra' ? 'Contra' : (isDebit ? 'Receipt' : 'Payment'),
          vch_no: v.voucher_number,
          debit: isDebit ? amt : 0,
          credit: isDebit ? 0 : amt,
          created_at: v.created_at
        });
      });
    } else if (party_type === 'ledger') {
      const vchRes = await query(`
        SELECT
          v.id, v.voucher_number, v.voucher_date as tx_date, v.voucher_type,
          v.amount, v.party_name, v.party_side, v.narration, v.created_at,
          v.debit_ledger_id, v.credit_ledger_id,
          debit_ba.account_name as debit_acc, credit_ba.account_name as credit_acc,
          dl.name as debit_led, cl.name as credit_led
        FROM vouchers v
        LEFT JOIN bank_accounts debit_ba ON v.debit_account_id = debit_ba.id AND debit_ba.company_id = v.company_id
        LEFT JOIN bank_accounts credit_ba ON v.credit_account_id = credit_ba.id AND credit_ba.company_id = v.company_id
        LEFT JOIN ledgers dl ON v.debit_ledger_id = dl.id AND dl.company_id = v.company_id
        LEFT JOIN ledgers cl ON v.credit_ledger_id = cl.id AND cl.company_id = v.company_id
        WHERE (v.debit_ledger_id = $1 OR v.credit_ledger_id = $1) AND v.status = 'posted' AND v.company_id = $2
      `, [party_id, companyId]);

      vchRes.rows.forEach(v => {
        const amt = parseFloat(v.amount) || 0;
        const isDebit = String(v.debit_ledger_id) === String(party_id);
        const other = isDebit
          ? (v.credit_acc || v.credit_led || (v.party_side === 'credit' ? v.party_name : null) || v.narration || 'Journal')
          : (v.debit_acc || v.debit_led || (v.party_side === 'debit' ? v.party_name : null) || v.narration || 'Journal');
        allTransactions.push({
          id: `vch-${v.id}`,
          date: v.tx_date,
          particulars: `${isDebit ? 'To' : 'By'} ${other}`,
          vch_type: VCH_TYPE_LABELS[v.voucher_type] || v.voucher_type,
          vch_no: v.voucher_number,
          debit: isDebit ? amt : 0,
          credit: isDebit ? 0 : amt,
          created_at: v.created_at
        });
      });

      // Auto-linked ledgers: entries recorded in Expenses / Payroll / Bank Entries
      allTransactions.push(...(await linkedEntries(party, companyId)));
    }

    // Sort all transactions chronologically
    allTransactions.sort((a, b) => {
      const diff = new Date(a.date) - new Date(b.date);
      if (diff !== 0) return diff;
      return new Date(a.created_at) - new Date(b.created_at);
    });

    // 4. Pre-Period Opening Balance Calculation
    let initialBalance = 0;
    if (party.opening_balance) {
      const obDateStr = toDateString(party.opening_balance_date);
      const targetToStr = toDateString(to_date);
      if (!obDateStr || !targetToStr || obDateStr <= targetToStr) {
        const defaultSide = party_type === 'vendor'
          ? 'Cr'
          : (party_type === 'ledger' && ['income', 'liability', 'capital'].includes(party.nature) ? 'Cr' : 'Dr');
        initialBalance = toDrCrSigned(party.opening_balance, party.opening_balance_side, defaultSide);
      }
    }

    let prePeriodDebit = 0;
    let prePeriodCredit = 0;
    const periodTransactions = [];

    const fromDateStr = toDateString(from_date);
    const toDateStr = toDateString(to_date);

    allTransactions.forEach(tx => {
      const txDateStr = toDateString(tx.date);
      if (fromDateStr && txDateStr < fromDateStr) {
        prePeriodDebit += tx.debit;
        prePeriodCredit += tx.credit;
      } else if (!toDateStr || txDateStr <= toDateStr) {
        periodTransactions.push({
          ...tx,
          date_formatted: formatAccountingDate(tx.date)
        });
      }
    });

    const netPrePeriod = (initialBalance + prePeriodDebit) - prePeriodCredit;

    // 5. Build Financial Year Segments
    const fyMap = new Map();
    periodTransactions.forEach(tx => {
      const fy = getFinancialYear(tx.date);
      if (!fyMap.has(fy)) fyMap.set(fy, []);
      fyMap.get(fy).push(tx);
    });

    // If no transactions in period, ensure at least one segment exists
    if (fyMap.size === 0) {
      const defaultFy = from_date ? getFinancialYear(from_date) : getFinancialYear(new Date().toISOString());
      fyMap.set(defaultFy, []);
    }

    const segments = [];
    const sortedFys = Array.from(fyMap.keys()).sort();

    let rollingBalance = netPrePeriod;

    sortedFys.forEach((fy) => {
      const rawRows = fyMap.get(fy) || [];
      const segOpeningAmt = Math.abs(rollingBalance);

      // Determine Opening side according to account classification:
      let segOpeningSide = 'debit';
      let segOpeningParticulars = 'To Opening Balance';

      if (creditNatured) {
        // Creditor: normal balance is Credit (we owe vendor)
        segOpeningSide = rollingBalance <= 0 ? 'credit' : 'debit';
        segOpeningParticulars = segOpeningSide === 'credit' ? 'By Opening Balance' : 'To Opening Balance';
      } else {
        // Debtor / Bank: normal balance is Debit (customer owes us / positive cash)
        segOpeningSide = rollingBalance >= 0 ? 'debit' : 'credit';
        segOpeningParticulars = segOpeningSide === 'debit' ? 'To Opening Balance' : 'By Opening Balance';
      }

      let segDebitTotal = segOpeningSide === 'debit' ? segOpeningAmt : 0;
      let segCreditTotal = segOpeningSide === 'credit' ? segOpeningAmt : 0;

      // Calculate on-screen progressive running balance for each transaction row
      let curBalance = (segOpeningSide === 'debit' ? 1 : -1) * segOpeningAmt;
      if (creditNatured) {
        curBalance = (segOpeningSide === 'credit' ? 1 : -1) * segOpeningAmt;
      }

      const rows = rawRows.map(r => {
        segDebitTotal += r.debit;
        segCreditTotal += r.credit;

        if (creditNatured) {
          // Credit increases payable, Debit decreases payable
          curBalance += (r.credit - r.debit);
          const runningAmt = Math.abs(curBalance);
          const runningSide = curBalance >= 0 ? 'Cr' : 'Dr';
          return {
            ...r,
            running_balance: runningAmt,
            running_balance_side: runningSide
          };
        } else {
          // Client or Bank: Debit increases receivable, Credit decreases receivable
          curBalance += (r.debit - r.credit);
          const runningAmt = Math.abs(curBalance);
          const runningSide = curBalance >= 0 ? 'Dr' : 'Cr';
          return {
            ...r,
            running_balance: runningAmt,
            running_balance_side: runningSide
          };
        }
      });

      const segClosingAmt = Math.abs(segDebitTotal - segCreditTotal);
      // If debit > credit, closing entry is on credit side (By Closing Balance) to balance columns
      const segClosingSide = segDebitTotal >= segCreditTotal ? 'credit' : 'debit';
      const segClosingParticulars = segDebitTotal >= segCreditTotal ? 'By Closing Balance' : 'To Closing Balance';

      // The equalized total is the maximum of the two sides
      const equalizedTotal = Math.max(segDebitTotal, segCreditTotal);

      // Determine date range text for segment
      const [startYear] = fy.split('-');
      const fyStart = `1-Apr-${startYear.slice(-2)}`;
      const fyEnd = `31-Mar-${String(Number(startYear) + 1).slice(-2)}`;

      segments.push({
        financial_year: fy,
        period_label: `${fyStart} to ${fyEnd}`,
        opening_balance: segOpeningAmt > 0 ? {
          amount: segOpeningAmt,
          side: segOpeningSide,
          particulars: segOpeningParticulars,
          date_formatted: fyStart
        } : null,
        rows,
        subtotal_debit: segDebitTotal - (segOpeningSide === 'debit' ? segOpeningAmt : 0),
        subtotal_credit: segCreditTotal - (segOpeningSide === 'credit' ? segOpeningAmt : 0),
        closing_balance: {
          amount: segClosingAmt,
          side: segClosingSide,
          particulars: segClosingParticulars
        },
        equalized_total: equalizedTotal
      });

      // Rolling balance forward for next FY (net debit - credit)
      rollingBalance = (segDebitTotal >= segCreditTotal ? 1 : -1) * segClosingAmt;
    });

    // Period summary
    const periodFromFormatted = from_date ? formatAccountingDate(from_date) : (periodTransactions[0] ? periodTransactions[0].date_formatted : formatAccountingDate(new Date()));
    const periodToFormatted = to_date ? formatAccountingDate(to_date) : (periodTransactions[periodTransactions.length - 1] ? periodTransactions[periodTransactions.length - 1].date_formatted : formatAccountingDate(new Date()));

    // Determine final balance Dr/Cr side accurately for Party vs Vendor
    let finalBalSide = 'Dr';
    if (creditNatured) {
      finalBalSide = rollingBalance <= 0 ? 'Cr' : 'Dr';
    } else {
      finalBalSide = rollingBalance >= 0 ? 'Dr' : 'Cr';
    }

    res.json({
      success: true,
      data: {
        agency,
        party,
        period: {
          from: from_date || null,
          to: to_date || null,
          from_formatted: periodFromFormatted,
          to_formatted: periodToFormatted,
          display: `${periodFromFormatted} to ${periodToFormatted}`
        },
        segments,
        total_transactions: periodTransactions.length,
        final_balance: Math.abs(rollingBalance),
        final_balance_side: finalBalSide
      }
    });

  } catch (error) {
    logError(error, req, { feature: 'account-ledger' });
    logger.error('Account ledger generation error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate account ledger' });
  }
});

module.exports = router;
