const express = require('express');
const router = express.Router();
const { query } = require('../database/connection');
const { authMiddleware, requireCompanyContext } = require('../middleware/auth');
const { logError } = require('../utils/errorLogger');

router.use(authMiddleware);
router.use(requireCompanyContext);

function hasPerm(user, ...perms) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  let userPerms = [];
  if (Array.isArray(user.permissions)) {
    userPerms = user.permissions;
  } else if (typeof user.permissions === 'string') {
    try { userPerms = JSON.parse(user.permissions || '[]'); } catch (_) { userPerms = []; }
  }
  if (userPerms.includes('*')) return true;
  return perms.some((p) => userPerms.includes(p));
}

/**
 * GET /api/search?q=<query>
 * Unified company-scoped global search across Invoices, Clients, Employees,
 * Vendors, Vouchers, Purchase Bills, Ledgers & Bank Accounts.
 */
router.get('/', async (req, res) => {
  try {
    const rawQ = String(req.query.q || '').trim();
    if (rawQ.length < 1) {
      return res.json({
        success: true,
        data: { invoices: [], clients: [], employees: [], vendors: [], vouchers: [], purchase_bills: [], ledgers: [] },
      });
    }

    const q = rawQ.slice(0, 80);
    const like = `%${q}%`;
    const cid = req.companyId;
    const empty = Promise.resolve({ rows: [] });

    const canInvoices = hasPerm(req.user, 'manage_invoices', 'view_reports');
    const canEmployees = hasPerm(req.user, 'manage_employees', 'manage_payroll');
    const canVendors = hasPerm(req.user, 'manage_expenses', 'view_reports');
    const canVouchers = hasPerm(req.user, 'manage_vouchers', 'view_vouchers', 'create_vouchers', 'edit_vouchers', 'view_reports');

    const [invRes, cliRes, empRes, venRes, vchRes, poRes, ledRes, bankRes] = await Promise.all([
      canInvoices
        ? query(
            `SELECT i.id, i.invoice_number, i.client_id, c.name AS client_name,
                    i.final_amount, i.payment_due, i.status, i.invoice_date, i.site_name
               FROM invoices i
               JOIN clients c ON i.client_id = c.id AND c.company_id = i.company_id
              WHERE i.company_id = $1
                AND (i.invoice_number LIKE $2 OR c.name LIKE $2 OR COALESCE(i.site_name, '') LIKE $2)
              ORDER BY i.invoice_date DESC, i.id DESC
              LIMIT 5`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,

      canInvoices
        ? query(
            `SELECT id, name, city, phone, gst_number, is_active
               FROM clients
              WHERE company_id = $1
                AND (name LIKE $2 OR COALESCE(phone, '') LIKE $2 OR COALESCE(city, '') LIKE $2 OR COALESCE(gst_number, '') LIKE $2)
              ORDER BY is_active DESC, name ASC
              LIMIT 5`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,

      canEmployees
        ? query(
            `SELECT id, employee_id, full_name, designation, phone, is_active
               FROM employees
              WHERE company_id = $1
                AND (full_name LIKE $2 OR COALESCE(employee_id, '') LIKE $2 OR COALESCE(phone, '') LIKE $2)
              ORDER BY is_active DESC, full_name ASC
              LIMIT 5`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,

      canVendors
        ? query(
            `SELECT id, name, display_name, vendor_code, tax_id, is_active
               FROM vendors
              WHERE company_id = $1
                AND (name LIKE $2 OR COALESCE(display_name, '') LIKE $2 OR COALESCE(vendor_code, '') LIKE $2)
              ORDER BY is_active DESC, name ASC
              LIMIT 5`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,

      canVouchers
        ? query(
            `SELECT id, voucher_number, voucher_type, voucher_date, amount, party_name, status
               FROM vouchers
              WHERE company_id = $1
                AND (voucher_number LIKE $2 OR COALESCE(party_name, '') LIKE $2 OR COALESCE(narration, '') LIKE $2)
              ORDER BY voucher_date DESC, id DESC
              LIMIT 5`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,

      canVendors
        ? query(
            `SELECT po.id, COALESCE(NULLIF(po.bill_number, ''), po.po_number) AS bill_no,
                    po.po_date, po.total_amount, po.status, v.name AS vendor_name
               FROM purchase_orders po
               LEFT JOIN vendors v ON po.vendor_id = v.id AND v.company_id = po.company_id
              WHERE po.company_id = $1
                AND (COALESCE(po.bill_number, '') LIKE $2 OR po.po_number LIKE $2 OR COALESCE(v.name, '') LIKE $2)
              ORDER BY po.po_date DESC, po.id DESC
              LIMIT 5`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,

      canVouchers
        ? query(
            `SELECT l.id, l.name, g.name AS group_name, g.nature
               FROM ledgers l
               JOIN ledger_groups g ON g.id = l.group_id
              WHERE l.company_id = $1 AND l.is_active = 1 AND l.name LIKE $2
              ORDER BY l.name ASC
              LIMIT 4`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,

      canVouchers
        ? query(
            `SELECT id, account_name AS name, account_type, bank_name
               FROM bank_accounts
              WHERE company_id = $1 AND is_active = 1
                AND (account_name LIKE $2 OR COALESCE(bank_name, '') LIKE $2)
              ORDER BY account_name ASC
              LIMIT 3`,
            [cid, like]
          ).catch(() => ({ rows: [] }))
        : empty,
    ]);

    const ledgers = [
      ...bankRes.rows.map((b) => ({
        id: b.id,
        party_type: 'bank_account',
        name: b.name,
        group_name: b.account_type === 'cash' ? 'Cash-in-Hand' : (b.bank_name || 'Bank Account'),
      })),
      ...ledRes.rows.map((l) => ({
        id: l.id,
        party_type: 'ledger',
        name: l.name,
        group_name: l.group_name,
      })),
    ];

    res.json({
      success: true,
      data: {
        invoices: invRes.rows,
        clients: cliRes.rows,
        employees: empRes.rows,
        vendors: venRes.rows,
        vouchers: vchRes.rows,
        purchase_bills: poRes.rows,
        ledgers,
      },
    });
  } catch (err) {
    logError(err, req, { feature: 'global-search' });
    res.status(500).json({ success: false, message: 'Search failed' });
  }
});

module.exports = router;
