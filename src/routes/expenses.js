const logger = require('../utils/logger.js');
const express = require('express');
const router = express.Router();
const { query } = require('../database/connection');
const { authMiddleware, requirePermission, requireCompanyContext } = require('../middleware/auth');
const { validate, schemas } = require('../middleware/validators');
const { saveStatement } = require('../utils/statementSaver');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { logError } = require('../utils/errorLogger');
const { recordVendorPayment } = require('../services/payments/paymentTransactionService');
const gstService = require('../services/gst/gstComplianceService');

const storageConfig = require('../utils/storageConfig');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, storageConfig.getUploadDir()),
  filename: (req, file, cb) => cb(null, `expense_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${path.extname(file.originalname)}`)
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowedExts = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.xlsx'];
    if (allowedMimes.includes((file.mimetype || '').toLowerCase()) || allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only PDF, JPG, PNG, WEBP, and XLSX receipts are allowed.'));
    }
  }
});

router.use(authMiddleware);
router.use(requireCompanyContext);
router.use(requirePermission('manage_expenses'));

// GET /api/expenses
router.get('/', async (req, res) => {
  try {
    const { category, status, from_date, to_date, page = 1, limit = 50 } = req.query;
    let conditions = ['e.company_id = $1'];
    let params = [req.companyId];
    let pc = 2;

    if (category) { conditions.push(`e.category = $${pc}`); params.push(category); pc++; }
    if (status) { conditions.push(`e.status = $${pc}`); params.push(status); pc++; }
    if (from_date) { conditions.push(`e.expense_date >= $${pc}`); params.push(from_date); pc++; }
    if (to_date) { conditions.push(`e.expense_date <= $${pc}`); params.push(to_date); pc++; }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const result = await query(
      `SELECT e.*, u.full_name as created_by_name, a.full_name as approver_name, v.name as vendor_name
       FROM expenses e
       LEFT JOIN users u ON e.created_by = u.id
       LEFT JOIN users a ON e.approver_id = a.id
       LEFT JOIN vendors v ON e.vendor_id = v.id AND v.company_id = e.company_id
       ${where}
       ORDER BY e.expense_date DESC, e.created_at DESC
       LIMIT $${pc} OFFSET $${pc + 1}`,
      [...params, parseInt(limit), offset]
    );

    const countResult = await query(`SELECT COUNT(*) AS count FROM expenses e ${where}`, params);
    const sumResult = await query(`SELECT COALESCE(SUM(amount), 0) as total FROM expenses e ${where}`, params);

    const totalCount = parseInt(countResult.rows[0]?.count || 0);
    const limitNum = parseInt(limit) || 20;
    const pageNum = parseInt(page) || 1;
    const totalPages = Math.ceil(totalCount / limitNum) || 1;

    res.json({
      success: true,
      data: result.rows,
      total_amount: parseFloat(sumResult.rows[0]?.total || 0),
      pagination: { total: totalCount, page: pageNum, limit: limitNum, pages: totalPages }
    });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    logger.error('Get expenses error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch expenses' });
  }
});

// GET /api/expenses/categories
router.get('/categories', async (req, res) => {
  try {
    const result = await query('SELECT * FROM expense_categories WHERE is_active = 1 AND company_id = $1 ORDER BY name ASC', [req.companyId]);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    logger.error('Get expense categories error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch categories' });
  }
});

// POST /api/expenses/categories
router.post('/categories', async (req, res) => {
  try {
    const { name, description } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Category name is required' });
    const result = await query(
      'INSERT INTO expense_categories (name, company_id) VALUES ($1, $2) RETURNING *',
      [name.toLowerCase().replace(/\s+/g, '_'), req.companyId]
    );
    res.status(201).json({ success: true, data: result.rows[0], message: 'Category added' });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    if (error.code === 'ER_DUP_ENTRY' || (error.message && error.message.includes('UNIQUE constraint failed'))) {
      return res.status(400).json({ success: false, message: 'Category already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to add category' });
  }
});

// DELETE /api/expenses/categories/:id
router.delete('/categories/:id', requirePermission('manage_expenses'), async (req, res) => {
  try {
    const result = await query('UPDATE expense_categories SET is_active = 0 WHERE id = $1 AND company_id = $2', [req.params.id, req.companyId]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, message: 'Category not found' });

    const updated = await query('SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2', [req.params.id, req.companyId]);
    res.json({ success: true, data: updated.rows[0], message: 'Category deactivated successfully' });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    res.status(500).json({ success: false, message: 'Failed to delete category' });
  }
});

// GET /api/expenses/:id
router.get('/:id', async (req, res) => {
  try {
    const result = await query(
      `SELECT e.*, u.full_name as created_by_name, a.full_name as approver_name, v.name as vendor_name
       FROM expenses e
       LEFT JOIN users u ON e.created_by = u.id
       LEFT JOIN users a ON e.approver_id = a.id
       LEFT JOIN vendors v ON e.vendor_id = v.id AND v.company_id = e.company_id
       WHERE e.id = $1 AND e.company_id = $2`,
      [req.params.id, req.companyId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Expense not found' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    res.status(500).json({ success: false, message: 'Failed to fetch expense' });
  }
});

// POST /api/expenses
router.post('/', upload.single('receipt_file'), validate(schemas.createExpense), async (req, res) => {
  try {
    const { expense_date, description, amount, payment_method, vendor_id, receipt_number, notes, tax_type, tax_rate, tds_rate } = req.body;
    const is_rcm_applicable = req.body.is_rcm_applicable === 'true' || req.body.is_rcm_applicable === true;
    let { category } = req.body;

    // Normalize category
    if (category) category = category.trim().toLowerCase().replace(/\s+/g, '_');

    let receipt_url = req.file ? `/uploads/${req.file.filename}` : null;

    if (!expense_date || !category || !description || !amount || !payment_method) {
      return res.status(400).json({ success: false, message: 'Date, category, description, amount, and payment method are required' });
    }
    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Amount must be a positive number' });
    }

    const fyLockError = await checkFYOpenForDate(expense_date, req.companyId);
    if (fyLockError) {
      return res.status(403).json({ success: false, message: fyLockError });
    }

    const parsedVendorId = vendor_id && !isNaN(parseInt(vendor_id)) && parseInt(vendor_id) > 0 ? parseInt(vendor_id) : null;
    const parsedReceiptNo = receipt_number ? String(receipt_number).trim() : null;
    const parsedNotes = notes ? String(notes).trim() : null;

    // GST is optional: bill amount is treated as GST-inclusive (mirrors invoices),
    // so the payment module can later prorate this bill's fixed tax split.
    const finalTaxType = tax_type && tax_type !== 'none' ? tax_type : 'none';
    let cgst_amount = 0, sgst_amount = 0, igst_amount = 0;
    if (finalTaxType !== 'none' && tax_rate) {
      const rate = parseFloat(tax_rate) || 0;
      const taxableValue = parsedAmount / (1 + rate / 100);
      const gst = gstService.calculateGST(taxableValue, rate, finalTaxType);
      cgst_amount = gst.cgst; sgst_amount = gst.sgst; igst_amount = gst.igst;
    }

    const result = await query(
      `INSERT INTO expenses (expense_date, category, description, amount, payment_method, vendor_id, receipt_number, notes, receipt_url, created_by,
        tax_type, tax_rate, cgst_amount, sgst_amount, igst_amount, is_rcm_applicable, tds_rate, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [expense_date, category, description, parsedAmount, payment_method, parsedVendorId, parsedReceiptNo, parsedNotes, receipt_url, req.user.userId,
       finalTaxType, tax_rate || 0, cgst_amount, sgst_amount, igst_amount, is_rcm_applicable ? 1 : 0, tds_rate || 0, req.companyId]
    );

    res.status(201).json({ success: true, data: result.rows[0], message: 'Expense recorded successfully' });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    logger.error('Create expense error:', error);
    res.status(500).json({ success: false, message: 'Failed to create expense: ' + (error.message || '') });
  }
});

// PUT /api/expenses/:id
router.put('/:id', upload.single('receipt_file'), async (req, res) => {
  try {
    const { expense_date, description, amount, payment_method, vendor_id, receipt_number, notes } = req.body;
    let { category } = req.body;
    
    // Normalize category
    if (category) category = category.trim().toLowerCase().replace(/\s+/g, '_');

    let receipt_url = req.file ? `/uploads/${req.file.filename}` : null;
    
    const parsedVendorId = vendor_id && !isNaN(parseInt(vendor_id)) && parseInt(vendor_id) > 0 ? parseInt(vendor_id) : null;
    const parsedAmount = parseFloat(amount);
    const parsedReceiptNo = receipt_number ? String(receipt_number).trim() : null;
    const parsedNotes = notes ? String(notes).trim() : null;

    if (expense_date) {
      const fyLockError = await checkFYOpenForDate(expense_date, req.companyId);
      if (fyLockError) {
        return res.status(403).json({ success: false, message: fyLockError });
      }
    }

    let updateQuery, params;
    if (receipt_url) {
      updateQuery = `UPDATE expenses SET expense_date=$1, category=$2, description=$3, amount=$4, payment_method=$5,
        vendor_id=$6, receipt_number=$7, notes=$8, receipt_url=$9 WHERE id=$10 AND company_id=$11 AND status='pending'`;
      params = [expense_date, category, description, parsedAmount, payment_method, parsedVendorId, parsedReceiptNo, parsedNotes, receipt_url, req.params.id, req.companyId];
    } else {
      updateQuery = `UPDATE expenses SET expense_date=$1, category=$2, description=$3, amount=$4, payment_method=$5,
        vendor_id=$6, receipt_number=$7, notes=$8 WHERE id=$9 AND company_id=$10 AND status='pending'`;
      params = [expense_date, category, description, parsedAmount, payment_method, parsedVendorId, parsedReceiptNo, parsedNotes, req.params.id, req.companyId];
    }

    const result = await query(updateQuery, params);
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: 'Expense not found or cannot be edited (only pending expenses can be edited)' });
    }
    const updated = await query('SELECT * FROM expenses WHERE id = $1 AND company_id = $2', [req.params.id, req.companyId]);
    res.json({ success: true, data: updated.rows[0], message: 'Expense updated successfully' });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    res.status(500).json({ success: false, message: 'Failed to update expense' });
  }
});

// PUT /api/expenses/:id/approve
router.put('/:id/approve', async (req, res) => {
  try {
    const { approval_notes } = req.body;
    const result = await query(
      `UPDATE expenses SET status='approved', approver_id=$1, approval_date=CURRENT_TIMESTAMP, approval_notes=$2
       WHERE id=$3 AND company_id=$4 AND status='pending'`,
      [req.user.userId, approval_notes, req.params.id, req.companyId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: 'Expense not found or already processed' });
    }
    const updated = await query(
      `SELECT e.*, v.name as vendor_name FROM expenses e LEFT JOIN vendors v ON e.vendor_id = v.id AND v.company_id = e.company_id WHERE e.id = $1 AND e.company_id = $2`,
      [req.params.id, req.companyId]
    );
    const exp = updated.rows[0];

    // Auto-save Vendor statement on approval
    saveStatement({
      domain: 'vendor',
      statement_number: `VS-${(exp.vendor_name || 'Unknown').replace(/\s+/g, '_')}-${exp.expense_date}`,
      title: `Vendor Expense Approved: ${exp.vendor_name || 'Unknown'} - ${exp.description}`,
      reference_id: exp.id,
      reference_type: 'expense_approved',
      statement_data: exp,
      total_amount: parseFloat(exp.amount),
      party_name: exp.vendor_name || 'Unknown',
      party_id: exp.vendor_id,
      generated_by: req.user.userId,
      company_id: req.companyId
    });

    res.json({ success: true, data: exp, message: 'Expense approved' });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    res.status(500).json({ success: false, message: 'Failed to approve expense' });
  }
});

// PUT /api/expenses/:id/reject
router.put('/:id/reject', async (req, res) => {
  try {
    const { approval_notes } = req.body;
    const result = await query(
      `UPDATE expenses SET status='rejected', approver_id=$1, approval_date=CURRENT_TIMESTAMP, approval_notes=$2
       WHERE id=$3 AND company_id=$4 AND status='pending'`,
      [req.user.userId, approval_notes, req.params.id, req.companyId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: 'Expense not found or already processed' });
    }
    const updated = await query('SELECT * FROM expenses WHERE id = $1 AND company_id = $2', [req.params.id, req.companyId]);
    res.json({ success: true, data: updated.rows[0], message: 'Expense rejected' });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    res.status(500).json({ success: false, message: 'Failed to reject expense' });
  }
});

// DELETE /api/expenses/:id
router.delete('/:id', async (req, res) => {
  try {
    const result = await query(
      "DELETE FROM expenses WHERE id = $1 AND company_id = $2 AND status = 'pending'",
      [req.params.id, req.companyId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: 'Expense not found or cannot be deleted' });
    }
    res.json({ success: true, message: 'Expense deleted successfully' });
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    res.status(500).json({ success: false, message: 'Failed to delete expense' });
  }
});

// POST /api/expenses/:id/pay
router.post('/:id/pay', async (req, res) => {
  try {
    const {
      amount, payment_method, payment_date, reference_number, notes,
      bank_account_id, attachment_url, tds_amount, tax_type, tax_rate, is_rcm_applicable
    } = req.body;

    try {
      const result = await recordVendorPayment(
        {
          expense_id: req.params.id, amount, payment_method, payment_date,
          reference_number, notes, bank_account_id, attachment_url, tds_amount,
          tax_type, tax_rate, is_rcm_applicable
        },
        req.user.userId,
        req.companyId
      );
      res.json({ success: true, data: result.expense, message: 'Payment recorded successfully' });
    } catch (serviceErr) {
      if (serviceErr.message === 'Expense not found') {
        return res.status(404).json({ success: false, message: serviceErr.message });
      }
      return res.status(400).json({ success: false, message: serviceErr.message });
    }
  } catch (error) {
    logError(error, typeof req !== 'undefined' ? req : {}, { feature: 'expenses' });
    logger.error('Pay expense error:', error);
    res.status(500).json({ success: false, message: 'Failed to record payment' });
  }
});

module.exports = router;
