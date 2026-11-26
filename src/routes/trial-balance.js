const logger = require('../utils/logger.js');
const express = require('express');
const router = express.Router();
const { authMiddleware, requirePermission, requireCompanyContext } = require('../middleware/auth');
const { logError } = require('../utils/errorLogger');
const { buildTrialBalance } = require('../utils/trialBalance');
const { getCompanyProfile } = require('../utils/companyProfile');
const { generateTallyStylePDF } = require('../utils/tallyReportPdf');
const { sendExcel } = require('../utils/tableExport');

router.use(authMiddleware);
router.use(requireCompanyContext);
router.use(requirePermission('view_balance_sheet', 'view_reports'));

const formatDateLong = (dateStr) => {
  try {
    return new Date(dateStr).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' }).replace(/ /g, '-');
  } catch { return dateStr; }
};

function toRows(groups, isFull) {
  const rows = [];
  const pickValues = (r) => (isFull
    ? {
        particulars: r.name,
        opening_debit: r.opening_debit,
        opening_credit: r.opening_credit,
        period_debit: r.period_debit,
        period_credit: r.period_credit,
        debit: r.debit,
        credit: r.credit,
      }
    : { particulars: r.name, debit: r.debit, credit: r.credit });

  groups.forEach((g) => {
    rows.push({ type: 'group', indent: 0, values: pickValues(g) });
    g.items.forEach((it) => {
      rows.push({ type: 'detail', indent: 1, values: pickValues(it) });
    });
  });
  return rows;
}

router.get('/', async (req, res) => {
  try {
    const { fy, from_date, as_on_date } = req.query;
    const opts = (fy || from_date)
      ? { fy, fromDate: from_date, toDate: as_on_date }
      : (as_on_date || new Date().toISOString().split('T')[0]);
    const data = await buildTrialBalance(opts, req.companyId);
    res.json({ success: true, data });
  } catch (error) {
    logError(error, req, { feature: 'trial-balance' });
    logger.error('Trial balance error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate trial balance' });
  }
});

router.get('/export', async (req, res) => {
  try {
    const { fy, from_date, as_on_date, mode } = req.query;
    const isFull = mode === 'full';
    const format = (req.query.format || 'pdf').toLowerCase();
    const opts = (fy || from_date)
      ? { fy, fromDate: from_date, toDate: as_on_date }
      : (as_on_date || new Date().toISOString().split('T')[0]);

    const data = await buildTrialBalance(opts, req.companyId);
    const companyProfile = await getCompanyProfile(req.companyId);

    const subtitle = `FY ${data.financial_year}  (${formatDateLong(data.from_date)} to ${formatDateLong(data.as_on_date)})`;

    const columns = isFull
      ? [
          { key: 'particulars', label: 'Particulars', width: 2.2, align: 'left' },
          { key: 'opening_debit', label: 'Op. Debit', width: 0.9, align: 'right', money: true },
          { key: 'opening_credit', label: 'Op. Credit', width: 0.9, align: 'right', money: true },
          { key: 'period_debit', label: 'Tx. Debit', width: 0.9, align: 'right', money: true },
          { key: 'period_credit', label: 'Tx. Credit', width: 0.9, align: 'right', money: true },
          { key: 'debit', label: 'Cl. Debit', width: 0.9, align: 'right', money: true },
          { key: 'credit', label: 'Cl. Credit', width: 0.9, align: 'right', money: true },
        ]
      : [
          { key: 'particulars', label: 'Particulars', width: 3, align: 'left' },
          { key: 'debit', label: 'Debit', width: 1, align: 'right', money: true },
          { key: 'credit', label: 'Credit', width: 1, align: 'right', money: true },
        ];

    const totalsValues = isFull
      ? {
          particulars: 'Grand Total',
          opening_debit: data.grand_total_opening_debit,
          opening_credit: data.grand_total_opening_credit,
          period_debit: data.grand_total_period_debit,
          period_credit: data.grand_total_period_credit,
          debit: data.grand_total_debit,
          credit: data.grand_total_credit,
        }
      : {
          particulars: 'Grand Total',
          debit: data.grand_total_debit,
          credit: data.grand_total_credit,
        };

    const rows = toRows(data.groups, isFull);
    rows.push({ type: 'total', indent: 0, values: totalsValues });

    const fileSuffix = fy ? `FY-${data.financial_year}` : data.as_on_date;

    if (format === 'xlsx' || format === 'excel') {
      return sendExcel(res, {
        filename: `Trial-Balance-${fileSuffix}`,
        title: 'Trial Balance',
        subtitleLines: [subtitle],
        sections: [{
          columns: columns.map((c) => ({ ...c, excelWidth: c.key === 'particulars' ? 38 : 15 })),
          rows: rows.filter((r) => r.type !== 'total').map((r) => r.values),
          totalsRow: totalsValues,
        }],
      });
    }

    const chunks = [];
    generateTallyStylePDF(
      {
        companyProfile,
        title: 'Trial Balance',
        subtitle,
        columns,
        rows,
        groupHeader: isFull ? 'Opening  |  Transactions  |  Closing Balance' : 'Closing Balance',
      },
      (c) => chunks.push(c),
      () => {
        const buf = Buffer.concat(chunks);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Length', buf.length);
        res.setHeader('Content-Disposition', `attachment; filename="Trial-Balance-${fileSuffix}.pdf"`);
        res.end(buf);
      }
    );
  } catch (error) {
    logError(error, req, { feature: 'trial-balance' });
    logger.error('Trial balance export error:', error);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to export trial balance' });
  }
});

module.exports = router;
