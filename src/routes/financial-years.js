const express = require('express');
const router = express.Router();
const Joi = require('joi');
const PDFDocument = require('pdfkit');
const { authMiddleware, requirePermission, requireCompanyContext } = require('../middleware/auth');
const { logError } = require('../utils/errorLogger');
const { listAvailableFYs, parseFYLabel, formatAccountingDate } = require('../utils/financialYear');
const { getCompanyProfile } = require('../utils/companyProfile');
const { sendReport } = require('../utils/tableExport');
const { generateTallyStylePDF } = require('../utils/tallyReportPdf');
const { query } = require('../database/connection');
const fyService = require('../services/reports/financialYearService');

router.use(authMiddleware);
router.use(requireCompanyContext);
router.use(requirePermission('view_reports', 'view_balance_sheet', 'view_pl_account', 'manage_vouchers', 'manage_settings'));

const canManageOB = requirePermission('manage_vouchers', 'manage_bank_accounts', 'manage_settings', 'manage_invoices', 'manage_expenses');

const fmtMoney = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ─── List & Manage Financial Years ───────────────────────────────────────────

router.get('/', async (req, res) => {
  try {
    const years = await listAvailableFYs(req.companyId);
    res.json({ success: true, data: years });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to list financial years' });
  }
});

router.post('/', requirePermission('manage_settings', 'manage_vouchers'), async (req, res) => {
  try {
    const schema = Joi.object({
      label: Joi.string().pattern(/^\d{4}-\d{2}$/).required(),
      set_active: Joi.boolean().default(false),
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ success: false, message: error.details[0].message });

    const parsed = parseFYLabel(value.label);
    if (!parsed) return res.status(400).json({ success: false, message: 'Invalid Financial Year (expected YYYY-YY, e.g. 2025-26)' });

    if (value.set_active) {
      await query(`UPDATE financial_years SET is_active = 0 WHERE company_id = $1`, [req.companyId]);
    }
    await query(
      `INSERT INTO financial_years (company_id, label, start_date, end_date, is_active)
       VALUES ($1, $2, $3, $4, $5)
       ON DUPLICATE KEY UPDATE is_active = IF($5 = 1, 1, is_active)`,
      [req.companyId, parsed.label, parsed.startDate, parsed.endDate, value.set_active ? 1 : 0]
    );
    const years = await listAvailableFYs(req.companyId);
    res.status(201).json({ success: true, data: years, message: `Financial Year ${parsed.label} saved` });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to create financial year' });
  }
});

router.post('/:label/close', requirePermission('manage_settings', 'manage_vouchers'), async (req, res) => {
  try {
    const parsed = parseFYLabel(req.params.label);
    if (!parsed) return res.status(400).json({ success: false, message: 'Invalid Financial Year label' });

    // Hard block — no override. A year that hasn't ended yet cannot be closed,
    // full stop: closing it would immediately reject every new entry dated
    // today, and there is no confirmation worth letting someone click through.
    const todayStr = new Date().toISOString().split('T')[0];
    if (parsed.endDate >= todayStr) {
      return res.status(409).json({
        success: false,
        code: 'FY_NOT_ENDED',
        message: `Financial Year ${parsed.label} runs until ${parsed.endDate} and hasn't ended yet, so it can't be closed. Come back after ${parsed.endDate}.`,
      });
    }

    const years = await fyService.setFinancialYearClosed({
      fyLabel: parsed.label,
      isClosed: true,
      notes: req.body?.notes,
      userId: req.user.userId,
      companyId: req.companyId,
    });
    res.json({ success: true, data: years, message: `Financial Year ${parsed.label} closed & locked` });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to close financial year' });
  }
});

router.post('/:label/reopen', requirePermission('manage_settings'), async (req, res) => {
  try {
    const parsed = parseFYLabel(req.params.label);
    if (!parsed) return res.status(400).json({ success: false, message: 'Invalid Financial Year label' });
    const years = await fyService.setFinancialYearClosed({
      fyLabel: parsed.label,
      isClosed: false,
      notes: req.body?.notes,
      userId: req.user.userId,
      companyId: req.companyId,
    });
    res.json({ success: true, data: years, message: `Financial Year ${parsed.label} reopened` });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to reopen financial year' });
  }
});

// ─── Overview & Closing Readiness ────────────────────────────────────────────

router.get('/overview', async (req, res) => {
  try {
    const data = await fyService.getFYOverview({ fy: req.query.fy, companyId: req.companyId });
    res.json({ success: true, data });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to load financial year overview' });
  }
});

// ─── Opening Balances Setup ──────────────────────────────────────────────────

router.get('/opening-balances', async (req, res) => {
  try {
    const data = await fyService.getOpeningBalances(req.companyId);
    res.json({ success: true, data });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to load opening balances' });
  }
});

router.put('/opening-balances', canManageOB, async (req, res) => {
  try {
    const entrySchema = Joi.object({
      id: Joi.number().integer().positive().required(),
      opening_balance: Joi.number().min(0).required(),
      opening_balance_side: Joi.string().valid('Dr', 'Cr').required(),
      opening_balance_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow('', null).optional(),
    });
    const schema = Joi.object({
      bank_accounts: Joi.array().items(entrySchema).default([]),
      ledgers: Joi.array().items(entrySchema).default([]),
      clients: Joi.array().items(entrySchema).default([]),
      vendors: Joi.array().items(entrySchema).default([]),
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ success: false, message: error.details[0].message });

    const data = await fyService.saveOpeningBalances(value, req.companyId);
    res.json({ success: true, data, message: 'Opening balances updated successfully' });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to save opening balances' });
  }
});

// ─── Party-wise FY Summary (Clients & Vendors) ───────────────────────────────

router.get('/reports/party-summary', async (req, res) => {
  try {
    const partyType = req.query.party_type === 'vendor' ? 'vendor' : 'client';
    const data = await fyService.getPartySummary({
      fy: req.query.fy,
      fromDate: req.query.from_date,
      toDate: req.query.to_date,
      partyType,
      companyId: req.companyId,
    });
    res.json({ success: true, data });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to generate party FY summary' });
  }
});

router.get('/reports/party-summary/export', async (req, res) => {
  try {
    const partyType = req.query.party_type === 'vendor' ? 'vendor' : 'client';
    const format = (req.query.format || 'pdf').toLowerCase();
    const data = await fyService.getPartySummary({
      fy: req.query.fy,
      fromDate: req.query.from_date,
      toDate: req.query.to_date,
      partyType,
      companyId: req.companyId,
    });

    const label = partyType === 'vendor' ? 'Sundry Creditors (Vendors)' : 'Sundry Debtors (Clients)';
    const columns = [
      { key: 'party_name', label: 'Party Name', width: 2.5, align: 'left' },
      { key: 'opening_str', label: 'Opening Bal.', width: 1.3, align: 'right' },
      { key: 'period_debit', label: partyType === 'vendor' ? 'Paid (Dr)' : 'Billed (Dr)', width: 1.2, align: 'right', money: true },
      { key: 'period_credit', label: partyType === 'vendor' ? 'Purchased (Cr)' : 'Received (Cr)', width: 1.2, align: 'right', money: true },
      { key: 'closing_str', label: 'Closing Bal.', width: 1.3, align: 'right' },
    ];
    const fmtSide = (amt, side) => (amt > 0 ? `${fmtMoney(amt)} ${side}` : '0.00');
    const rows = data.rows.map((r) => ({
      party_name: r.party_name,
      opening_str: fmtSide(r.opening_amount, r.opening_side),
      period_debit: r.period_debit,
      period_credit: r.period_credit,
      closing_str: fmtSide(r.closing_amount, r.closing_side),
    }));

    return sendReport(res, format, {
      filename: `${partyType}-FY-Summary-${data.financial_year}`,
      title: `${label} — FY Summary`,
      subtitleLines: [`FY ${data.financial_year} (${formatAccountingDate(data.from_date)} to ${formatAccountingDate(data.to_date)})`],
      sections: [{
        columns: columns.map((c) => ({ ...c, excelWidth: c.key === 'party_name' ? 36 : 18 })),
        rows,
        totalsRow: {
          party_name: `Total (${data.totals.count} Parties)`,
          opening_str: fmtSide(data.totals.opening.amount, data.totals.opening.side),
          period_debit: data.totals.period_debit,
          period_credit: data.totals.period_credit,
          closing_str: fmtSide(data.totals.closing.amount, data.totals.closing.side),
        },
      }],
    }, req.companyId);
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to export party FY summary' });
  }
});

// ─── Year-End Balance Confirmation Letter PDF ────────────────────────────────

router.get('/reports/party-confirmation', async (req, res) => {
  try {
    const partyType = req.query.party_type === 'vendor' ? 'vendor' : 'client';
    const partyId = parseInt(req.query.party_id, 10);
    if (!partyId) return res.status(400).json({ success: false, message: 'party_id is required' });

    const [summary, companyProfile] = await Promise.all([
      fyService.getPartySummary({ fy: req.query.fy, partyType, companyId: req.companyId }),
      getCompanyProfile(req.companyId),
    ]);
    const partyRow = summary.rows.find((r) => String(r.party_id) === String(partyId)) || {
      party_name: partyType === 'vendor' ? 'Vendor' : 'Client',
      opening_amount: 0, opening_side: partyType === 'vendor' ? 'Cr' : 'Dr',
      period_debit: 0, period_credit: 0,
      closing_amount: 0, closing_side: partyType === 'vendor' ? 'Cr' : 'Dr',
    };

    const doc = new PDFDocument({ margin: 45, size: 'A4' });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => {
      const buf = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Content-Disposition', `attachment; filename="Balance-Confirmation-${summary.financial_year}.pdf"`);
      res.end(buf);
    });

    const w = doc.page.width - 90;
    const x0 = 45;

    doc.font('Helvetica-Bold').fontSize(15).text((companyProfile?.agency_name || 'Company').toUpperCase(), x0, 45, { width: w, align: 'center' });
    if (companyProfile?.agency_address) {
      doc.font('Helvetica').fontSize(9).text(companyProfile.agency_address.replace(/\n/g, ', '), { width: w, align: 'center' });
    }
    if (companyProfile?.gst_number) {
      doc.font('Helvetica-Bold').fontSize(9).text(`GSTIN: ${companyProfile.gst_number}`, { width: w, align: 'center' });
    }

    doc.moveDown(1);
    doc.moveTo(x0, doc.y).lineTo(x0 + w, doc.y).lineWidth(1).stroke();
    doc.moveDown(0.8);

    doc.font('Helvetica-Bold').fontSize(13).text('CONFIRMATION OF ACCOUNTS', { width: w, align: 'center', underline: true });
    doc.font('Helvetica').fontSize(9.5).text(`Financial Year ${summary.financial_year} (${formatAccountingDate(summary.from_date)} to ${formatAccountingDate(summary.to_date)})`, { width: w, align: 'center' });

    doc.moveDown(1.5);
    doc.font('Helvetica-Bold').fontSize(10).text('To,');
    doc.text(partyRow.party_name);
    if (partyRow.sublabel) doc.font('Helvetica').fontSize(9.5).text(partyRow.sublabel);
    if (partyRow.gst_number) doc.font('Helvetica').fontSize(9.5).text(`GSTIN: ${partyRow.gst_number}`);

    doc.moveDown(1);
    doc.font('Helvetica').fontSize(10).text(
      `Dear Sir/Madam,\n\nGiven below is the summary of your account in our books of accounts for Financial Year ${summary.financial_year}. Kindly verify and confirm the closing balance as at ${formatAccountingDate(summary.to_date)}.`,
      { width: w, align: 'left', lineGap: 3 }
    );

    doc.moveDown(1);
    const boxY = doc.y;
    const rows = [
      ['Opening Balance as on ' + formatAccountingDate(summary.from_date), `${fmtMoney(partyRow.opening_amount)} ${partyRow.opening_side || ''}`.trim()],
      [partyType === 'vendor' ? 'Add / Less: Payments & Debits (Dr)' : 'Add: Total Billed / Debits during FY (Dr)', `${fmtMoney(partyRow.period_debit)} Dr`],
      [partyType === 'vendor' ? 'Add: Total Purchases / Credits during FY (Cr)' : 'Less: Receipts & Credits during FY (Cr)', `${fmtMoney(partyRow.period_credit)} Cr`],
      ['Closing Balance as on ' + formatAccountingDate(summary.to_date), `${fmtMoney(partyRow.closing_amount)} ${partyRow.closing_side || ''}`.trim()],
    ];

    rows.forEach(([label, val], idx) => {
      const y = boxY + idx * 26;
      doc.rect(x0, y, w, 26).lineWidth(0.75).stroke();
      doc.moveTo(x0 + w * 0.65, y).lineTo(x0 + w * 0.65, y + 26).stroke();
      doc.font(idx === 3 ? 'Helvetica-Bold' : 'Helvetica').fontSize(10)
        .text(label, x0 + 10, y + 7, { width: w * 0.65 - 20 });
      doc.font(idx === 3 ? 'Helvetica-Bold' : 'Helvetica').fontSize(10)
        .text(`Rs. ${val}`, x0 + w * 0.65 + 10, y + 7, { width: w * 0.35 - 20, align: 'right' });
    });

    doc.y = boxY + rows.length * 26 + 24;
    doc.font('Helvetica').fontSize(9.5).text(
      'I/We hereby confirm that the above balance agrees with our books of accounts.\n(In case of any discrepancy, please revert with statement details within 15 days.)',
      x0, doc.y, { width: w, lineGap: 2 }
    );

    const sigY = doc.y + 55;
    doc.font('Helvetica-Bold').fontSize(10).text(`For ${companyProfile?.agency_name || 'Company'}`, x0, sigY, { width: w / 2 });
    doc.font('Helvetica-Bold').fontSize(10).text(`Confirmed by ${partyRow.party_name}`, x0 + w / 2, sigY, { width: w / 2, align: 'right' });
    doc.font('Helvetica').fontSize(9).text('Authorized Signatory', x0, sigY + 35, { width: w / 2 });
    doc.font('Helvetica').fontSize(9).text('Signature & Stamp', x0 + w / 2, sigY + 35, { width: w / 2, align: 'right' });

    doc.end();
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate confirmation letter' });
  }
});

// ─── Cash & Bank FY Summary ──────────────────────────────────────────────────

router.get('/reports/cash-bank-summary', async (req, res) => {
  try {
    const data = await fyService.getCashBankSummary({
      fy: req.query.fy,
      fromDate: req.query.from_date,
      toDate: req.query.to_date,
      companyId: req.companyId,
    });
    res.json({ success: true, data });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to generate cash & bank summary' });
  }
});

router.get('/reports/cash-bank-summary/export', async (req, res) => {
  try {
    const format = (req.query.format || 'pdf').toLowerCase();
    const data = await fyService.getCashBankSummary({
      fy: req.query.fy,
      fromDate: req.query.from_date,
      toDate: req.query.to_date,
      companyId: req.companyId,
    });
    const columns = [
      { key: 'account_name', label: 'Account', width: 2.3, align: 'left' },
      { key: 'opening', label: 'Opening (1 Apr)', width: 1.2, align: 'right', money: true },
      { key: 'receipts', label: 'Receipts (Dr)', width: 1.2, align: 'right', money: true },
      { key: 'payments', label: 'Payments (Cr)', width: 1.2, align: 'right', money: true },
      { key: 'closing', label: 'Closing (31 Mar)', width: 1.2, align: 'right', money: true },
    ];
    return sendReport(res, format, {
      filename: `Cash-Bank-FY-Summary-${data.financial_year}`,
      title: 'Cash & Bank Summary',
      subtitleLines: [`FY ${data.financial_year} (${formatAccountingDate(data.from_date)} to ${formatAccountingDate(data.to_date)})`],
      sections: [
        {
          name: 'Account-wise Summary',
          columns: columns.map((c) => ({ ...c, excelWidth: c.key === 'account_name' ? 34 : 18 })),
          rows: data.accounts,
          totalsRow: { account_name: 'Total Cash & Bank', ...data.totals },
        },
        {
          name: 'Month-wise Flow (Apr - Mar)',
          columns: [
            { key: 'month', label: 'Month', width: 1.5, align: 'left', excelWidth: 16 },
            { key: 'opening', label: 'Opening', width: 1.2, align: 'right', money: true, excelWidth: 16 },
            { key: 'receipts', label: 'Receipts', width: 1.2, align: 'right', money: true, excelWidth: 16 },
            { key: 'payments', label: 'Payments', width: 1.2, align: 'right', money: true, excelWidth: 16 },
            { key: 'closing', label: 'Closing', width: 1.2, align: 'right', money: true, excelWidth: 16 },
          ],
          rows: data.monthly,
        },
      ],
    }, req.companyId);
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to export cash & bank summary' });
  }
});

// ─── Day Book ────────────────────────────────────────────────────────────────

router.get('/reports/day-book', async (req, res) => {
  try {
    const data = await fyService.getDayBook({
      fy: req.query.fy,
      fromDate: req.query.from_date,
      toDate: req.query.to_date,
      voucherType: req.query.voucher_type,
      search: req.query.search,
      limit: req.query.limit,
      companyId: req.companyId,
    });
    res.json({ success: true, data });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to load day book' });
  }
});

router.get('/reports/day-book/export', async (req, res) => {
  try {
    const format = (req.query.format || 'pdf').toLowerCase();
    const data = await fyService.getDayBook({
      fy: req.query.fy,
      fromDate: req.query.from_date,
      toDate: req.query.to_date,
      voucherType: req.query.voucher_type,
      search: req.query.search,
      limit: 2000,
      companyId: req.companyId,
    });
    const columns = [
      { key: 'date_formatted', label: 'Date', width: 0.9, align: 'left' },
      { key: 'voucher_number', label: 'Vch No.', width: 1.1, align: 'left' },
      { key: 'voucher_type', label: 'Type', width: 1.0, align: 'left' },
      { key: 'debit_name', label: 'Debit A/c', width: 1.6, align: 'left' },
      { key: 'credit_name', label: 'Credit A/c', width: 1.6, align: 'left' },
      { key: 'amount', label: 'Amount', width: 1.1, align: 'right', money: true },
    ];
    return sendReport(res, format, {
      filename: `Day-Book-FY-${data.financial_year}`,
      title: 'Day Book / Voucher Register',
      subtitleLines: [`FY ${data.financial_year} (${formatAccountingDate(data.from_date)} to ${formatAccountingDate(data.to_date)})`],
      sections: [{
        columns: columns.map((c) => ({ ...c, excelWidth: 20 })),
        rows: data.rows,
        totalsRow: {
          date_formatted: 'Total',
          voucher_number: `${data.totals.count} Entries`,
          voucher_type: '',
          debit_name: '',
          credit_name: '',
          amount: data.totals.total_amount,
        },
      }],
    }, req.companyId);
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to export day book' });
  }
});

// ─── Statutory & Tax Annual Summary ──────────────────────────────────────────

router.get('/reports/statutory-summary', async (req, res) => {
  try {
    const data = await fyService.getStatutorySummary({ fy: req.query.fy, companyId: req.companyId });
    res.json({ success: true, data });
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    res.status(500).json({ success: false, message: 'Failed to generate statutory summary' });
  }
});

router.get('/reports/statutory-summary/export', async (req, res) => {
  try {
    const format = (req.query.format || 'pdf').toLowerCase();
    const data = await fyService.getStatutorySummary({ fy: req.query.fy, companyId: req.companyId });
    const columns = [
      { key: 'month', label: 'Month', width: 1.0, align: 'left' },
      { key: 'taxable_sales', label: 'Taxable Sales', width: 1.2, align: 'right', money: true },
      { key: 'output_gst', label: 'Output GST', width: 1.1, align: 'right', money: true },
      { key: 'input_gst', label: 'Input GST', width: 1.0, align: 'right', money: true },
      { key: 'net_gst_payable', label: 'Net GST', width: 1.0, align: 'right', money: true },
      { key: 'tds_receivable', label: 'TDS Recv.', width: 1.0, align: 'right', money: true },
      { key: 'pf_total', label: 'PF', width: 0.9, align: 'right', money: true },
      { key: 'esi_total', label: 'ESIC', width: 0.9, align: 'right', money: true },
    ];
    return sendReport(res, format, {
      filename: `Statutory-FY-Summary-${data.financial_year}`,
      title: 'Annual GST, TDS & Payroll Statutory Summary',
      subtitleLines: [`FY ${data.financial_year} (${formatAccountingDate(data.from_date)} to ${formatAccountingDate(data.to_date)})`],
      sections: [{
        columns: columns.map((c) => ({ ...c, excelWidth: 16 })),
        rows: data.months,
        totalsRow: { month: 'Annual Total', ...data.totals },
      }],
    }, req.companyId);
  } catch (err) {
    logError(err, req, { feature: 'financial-years' });
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to export statutory summary' });
  }
});

module.exports = router;
