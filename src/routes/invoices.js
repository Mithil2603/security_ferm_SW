const logger = require("../utils/logger.js");
const express = require("express");
const router = express.Router();
const Decimal = require("decimal.js");
const { query } = require("../database/connection");
const { authMiddleware, requirePermission, requireCompanyContext } = require("../middleware/auth");
const { validate, schemas } = require("../middleware/validators");
const { sendEmail } = require("../utils/email");
const { generateInvoicePDF } = require("../utils/pdfGenerator");
const { saveStatement } = require("../utils/statementSaver");
const { logError } = require("../utils/errorLogger");
const { getCompanyProfile } = require("../utils/companyProfile");
const {
  recordClientReceipt,
} = require("../services/payments/paymentTransactionService");
const { checkFYOpenForDate } = require("../utils/financialYear");

router.use(authMiddleware);
router.use(requireCompanyContext);
router.use(requirePermission("manage_invoices"));

async function generateInvoiceNumber(dateString = null, companyId) {
  const targetDate = dateString ? new Date(dateString) : new Date();
  const year = targetDate.getFullYear();
  const month = targetDate.getMonth() + 1;
  const shortYear = year.toString().slice(-2);
  const padMonth = String(month).padStart(2, "0");
  const prefix = `INV-${shortYear}${padMonth}-`;

  // Financial year starts on April 1st.
  const fyStartYear = month < 4 ? year - 1 : year;
  const fyStartDate = `${fyStartYear}-04-01`;
  const fyEndDate = `${fyStartYear + 1}-04-01`;

  const result = await query(
    `SELECT invoice_number FROM invoices
     WHERE invoice_number LIKE 'INV-%'
       AND invoice_date >= $1
       AND invoice_date < $2
       AND company_id = $3
     ORDER BY id DESC LIMIT 1`,
    [fyStartDate, fyEndDate, companyId],
  );

  let sequence = 1;
  if (result.rows.length > 0) {
    const lastInvoice = result.rows[0].invoice_number;
    const parts = lastInvoice.split("-");
    if (parts.length >= 3) {
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq)) {
        sequence = lastSeq + 1;
      }
    }
  }

  const paddedSequence = sequence.toString().padStart(4, "0");

  return `${prefix}${paddedSequence}`;
}

async function getRoundOffSetting() {
  try {
    const result = await query(
      "SELECT setting_value FROM system_settings WHERE setting_key = 'invoice_round_off_enabled'",
      [],
    );
    if (result.rows.length === 0) return true; // default: preserve existing round-off behavior
    return result.rows[0].setting_value === "true";
  } catch (err) {
    return true;
  }
}

function applyRoundOff(rawAmount, roundOffEnabled) {
  const total_amount = parseFloat(Number(rawAmount).toFixed(2));
  if (!roundOffEnabled) {
    return { total_amount, round_off: 0, final_amount: total_amount };
  }
  const final_amount = Math.round(total_amount);
  const round_off = parseFloat((final_amount - total_amount).toFixed(2));
  return { total_amount, round_off, final_amount };
}

// Manual round-off: the user picks the final billed amount (e.g. 11227 →
// 11200) and the difference is booked as round_off. GST/taxable values are
// untouched. Returns null when no custom amount was given, or { error } when
// the value is unusable.
function parseCustomFinalAmount(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = parseFloat(value);
  if (!Number.isFinite(n) || n < 0) {
    return { error: "Rounded bill amount must be a valid non-negative number" };
  }
  return { value: parseFloat(n.toFixed(2)) };
}

function applyCustomRoundOff(rawTotal, customFinal) {
  const total_amount = parseFloat(Number(rawTotal).toFixed(2));
  const final_amount = customFinal;
  const round_off = parseFloat((final_amount - total_amount).toFixed(2));
  return { total_amount, round_off, final_amount };
}

// GST used to be hardcoded to exactly 18% (9%+9% or 18% IGST) everywhere an
// invoice could be created — this now applies whatever rate the caller
// supplies (defaulting to 18 so existing behavior is unchanged for anyone
// who doesn't pass one), so every invoice-creation branch in this file
// computes tax the same way instead of duplicating and re-hardcoding it.
//
// It also accepts an optional direct amount override: if the caller already
// knows the exact CGST/SGST/IGST rupee amounts they want (rather than a rate
// to calculate from), passing `manualAmounts` uses those figures as-is and
// simply derives the "rate" label from them, for the effective_tax_rate/GSTR
// exports — so a user can specify GST either as a % or as a ₹ amount,
// whichever is more convenient for that particular invoice.
function computeGstSplit(taxableValue, tax_type, tax_rate, manualAmounts) {
  if (
    manualAmounts &&
    (manualAmounts.cgst_amount !== undefined ||
      manualAmounts.sgst_amount !== undefined ||
      manualAmounts.igst_amount !== undefined)
  ) {
    const cgst = parseFloat(manualAmounts.cgst_amount) || 0;
    const sgst = parseFloat(manualAmounts.sgst_amount) || 0;
    const igst = parseFloat(manualAmounts.igst_amount) || 0;
    const totalGst = cgst + sgst + igst;
    const effectiveRate =
      taxableValue > 0
        ? parseFloat(((totalGst / taxableValue) * 100).toFixed(2))
        : 0;
    return { cgst, sgst, igst, tax_rate: effectiveRate };
  }

  const rate = parseFloat(tax_rate);
  const effectiveRate =
    tax_type === "none" ? 0 : isNaN(rate) || rate < 0 ? 18 : rate;
  let cgst = 0,
    sgst = 0,
    igst = 0;
  if (tax_type === "cgst_sgst") {
    cgst = parseFloat(((taxableValue * effectiveRate) / 200).toFixed(2));
    sgst = parseFloat(((taxableValue * effectiveRate) / 200).toFixed(2));
  } else if (tax_type === "igst") {
    igst = parseFloat(((taxableValue * effectiveRate) / 100).toFixed(2));
  }
  return { cgst, sgst, igst, tax_rate: effectiveRate };
}

function calculateInvoiceAmounts(
  monthly_rate,
  billing_period_start,
  billing_period_end,
  tax_type = "none",
  discount_amount = 0,
  is_rcm_applicable = false,
  client = null,
  absentGuardDays = 0,
  roundOffEnabled = true,
  tax_rate = 18,
) {
  const start = new Date(billing_period_start);
  const end = new Date(billing_period_end);
  const daysInPeriod = Math.max(
    1,
    Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1,
  );
  const daysInMonth = new Date(
    start.getFullYear(),
    start.getMonth() + 1,
    0,
  ).getDate();

  let rawSubtotal;
  const guards = client?.employee_count || 1;
  const dailyRatePerGuard =
    client?.rate_per_day > 0
      ? client.rate_per_day
      : monthly_rate > 0
        ? monthly_rate / (guards * daysInMonth)
        : 0;

  if (client?.rate_per_day > 0) {
    const totalGuardDays = guards * daysInPeriod;
    const billableGuardDays = Math.max(
      0,
      totalGuardDays - (parseFloat(absentGuardDays) || 0),
    );
    rawSubtotal = new Decimal(dailyRatePerGuard)
      .times(billableGuardDays)
      .toDecimalPlaces(2);
  } else {
    const dailyRate = new Decimal(monthly_rate || 0).dividedBy(daysInMonth);
    let sub = dailyRate.times(daysInPeriod);
    if (parseFloat(absentGuardDays) > 0 && dailyRatePerGuard > 0) {
      const deduction = new Decimal(dailyRatePerGuard).times(
        parseFloat(absentGuardDays),
      );
      sub = Decimal.max(0, sub.minus(deduction));
    }
    rawSubtotal = sub.toDecimalPlaces(2);
  }

  const discountDec = new Decimal(discount_amount || 0);
  const taxable_amount = Decimal.max(0, rawSubtotal.minus(discountDec));
  const final_taxable = taxable_amount.greaterThan(0)
    ? taxable_amount
    : new Decimal(0);

  let cgst_amount = new Decimal(0);
  let sgst_amount = new Decimal(0);
  let igst_amount = new Decimal(0);
  const rateDec = new Decimal(
    tax_type === "none"
      ? 0
      : isNaN(parseFloat(tax_rate)) || parseFloat(tax_rate) < 0
        ? 18
        : tax_rate,
  );

  if (tax_type === "cgst_sgst") {
    cgst_amount = final_taxable
      .times(rateDec)
      .dividedBy(200)
      .toDecimalPlaces(2);
    sgst_amount = final_taxable
      .times(rateDec)
      .dividedBy(200)
      .toDecimalPlaces(2);
  } else if (tax_type === "igst") {
    igst_amount = final_taxable
      .times(rateDec)
      .dividedBy(100)
      .toDecimalPlaces(2);
  }

  let total_amount = final_taxable;
  if (!is_rcm_applicable) {
    total_amount = total_amount
      .plus(cgst_amount)
      .plus(sgst_amount)
      .plus(igst_amount);
  }

  const raw_total = parseFloat(total_amount.toDecimalPlaces(2).toString());
  const { round_off, final_amount } = applyRoundOff(raw_total, roundOffEnabled);

  return {
    daysInPeriod,
    amount_subtotal: parseFloat(rawSubtotal.toString()),
    cgst_amount: parseFloat(cgst_amount.toString()),
    sgst_amount: parseFloat(sgst_amount.toString()),
    igst_amount: parseFloat(igst_amount.toString()),
    tax_rate: parseFloat(rateDec.toString()),
    total_amount: raw_total,
    round_off: round_off,
    final_amount: final_amount,
  };
}

// GET /api/invoices
router.get("/", async (req, res) => {
  try {
    const {
      client_id,
      status,
      from_date,
      to_date,
      search,
      page = 1,
      limit = 50,
    } = req.query;
    let conditions = ["i.company_id = $1"];
    let params = [req.companyId];
    let pc = 2;

    if (search) {
      conditions.push(
        `(i.invoice_number LIKE $${pc} OR c.name LIKE $${pc} OR i.site_name LIKE $${pc})`,
      );
      params.push(`%${search}%`);
      pc++;
    }
    if (client_id) {
      conditions.push(`i.client_id = $${pc}`);
      params.push(client_id);
      pc++;
    }
    if (status) {
      conditions.push(`i.status = $${pc}`);
      params.push(status);
      pc++;
    }
    if (from_date) {
      conditions.push(`i.invoice_date >= $${pc}`);
      params.push(from_date);
      pc++;
    }
    if (to_date) {
      conditions.push(`i.invoice_date <= $${pc}`);
      params.push(to_date);
      pc++;
    }

    const where = `WHERE ${conditions.join(" AND ")}`;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const result = await query(
      `SELECT i.*, c.name as client_name, c.email as client_email, c.phone as client_phone,
        c.address as client_address, c.city as client_city, c.contact_person,
        ba.bank_name, ba.account_name as bank_account_name, ba.account_number as bank_account_number, ba.ifsc_code as bank_ifsc_code
       FROM invoices i
       JOIN clients c ON i.client_id = c.id AND c.company_id = i.company_id
       LEFT JOIN bank_accounts ba ON i.bank_account_id = ba.id AND ba.company_id = i.company_id
       ${where}
       ORDER BY i.invoice_date DESC, i.created_at DESC
       LIMIT $${pc} OFFSET $${pc + 1}`,
      [...params, parseInt(limit), offset],
    );

    const countResult = await query(
      `SELECT COUNT(*) AS count FROM invoices i JOIN clients c ON i.client_id = c.id AND c.company_id = i.company_id ${where}`,
      params,
    );

    const parseBillItems = (inv) => {
      let items = [];
      if (inv.bill_items) {
        try {
          items =
            typeof inv.bill_items === "string"
              ? JSON.parse(inv.bill_items)
              : inv.bill_items;
        } catch (e) {
          items = [];
        }
      }
      return Array.isArray(items) ? items : [];
    };

    res.json({
      success: true,
      data: result.rows.map((r) => ({ ...r, bill_items: parseBillItems(r) })),
      pagination: {
        total: parseInt(countResult.rows[0].count),
        page: parseInt(page),
        limit: parseInt(limit),
      },
    });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Get invoices error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch invoices" });
  }
});

// GET /api/invoices/:id
router.get("/:id", async (req, res) => {
  try {
    const result = await query(
      `SELECT i.*, c.name as client_name, c.email as client_email, c.phone as client_phone,
        c.address as client_address, c.city as client_city, c.state as client_state,
        c.contact_person, c.gst_number as client_gst,
        ba.bank_name, ba.account_name as bank_account_name, ba.account_number as bank_account_number, ba.ifsc_code as bank_ifsc_code
       FROM invoices i
       JOIN clients c ON i.client_id = c.id AND c.company_id = i.company_id
       LEFT JOIN bank_accounts ba ON i.bank_account_id = ba.id AND ba.company_id = i.company_id
       WHERE i.id = $1 AND i.company_id = $2`,
      [req.params.id, req.companyId],
    );
    if (result.rowCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }

    // Also fetch payments
    const payments = await query(
      "SELECT * FROM payments WHERE invoice_id = $1 AND company_id = $2 ORDER BY payment_date DESC",
      [req.params.id, req.companyId],
    );

    const inv = result.rows[0];
    let items = [];
    if (inv.bill_items) {
      try {
        items =
          typeof inv.bill_items === "string"
            ? JSON.parse(inv.bill_items)
            : inv.bill_items;
      } catch (e) {
        items = [];
      }
    }

    res.json({
      success: true,
      data: {
        ...inv,
        bill_items: Array.isArray(items) ? items : [],
        payments: payments.rows,
      },
    });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch invoice" });
  }
});

// POST /api/invoices
router.post("/", validate(schemas.createInvoice), async (req, res) => {
  try {
    const {
      client_id,
      billing_period_start,
      billing_period_end,
      invoice_date,
      is_rcm_applicable,
      discount_amount,
      notes,
      invoice_type = "regular",
      is_ad_hoc,
      amount_subtotal,
      fixed_amount,
      guards_count,
      rate_per_guard,
      duty_days_worked,
      absent_guard_days = 0,
      absence_deduction = 0,
      tax_rate,
      cgst_amount: manualCgst,
      sgst_amount: manualSgst,
      igst_amount: manualIgst,
    } = req.body;
    // Normalize tax_type: GST_18 is treated as cgst_sgst (18% split)
    const raw_tax_type = req.body.tax_type;
    const tax_type =
      raw_tax_type === "GST_18" ? "cgst_sgst" : raw_tax_type || "none";
    // A caller may specify GST either as a % rate (the common case) or as
    // exact ₹ amounts directly — whichever is more convenient for that bill.
    const manualGstAmounts =
      manualCgst !== undefined ||
      manualSgst !== undefined ||
      manualIgst !== undefined
        ? {
            cgst_amount: manualCgst,
            sgst_amount: manualSgst,
            igst_amount: manualIgst,
          }
        : null;

    if (!client_id || !billing_period_start || !billing_period_end) {
      return res.status(400).json({
        success: false,
        message: "Client ID, billing period start and end are required",
      });
    }

    const customFinal = parseCustomFinalAmount(req.body.rounded_final_amount);
    if (customFinal?.error) {
      return res
        .status(400)
        .json({ success: false, message: customFinal.error });
    }

    // Multiple bills for the same client / site are permitted (e.g. multi-site billing, separate shifts, or supplementary bills)

    // Get client details
    const clientResult = await query(
      "SELECT * FROM clients WHERE id = $1 AND is_active = 1 AND company_id = $2",
      [client_id, req.companyId],
    );
    if (clientResult.rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Client not found or inactive" });
    }
    const client = clientResult.rows[0];
    const roundOffEnabled = await getRoundOffSetting();

    const isEventInvoice =
      invoice_type === "event" ||
      Boolean(is_ad_hoc) ||
      client.client_type === "event";
    let amounts;
    let isAdhocVal = 0;
    let finalDutyDays = null;

    if (isEventInvoice) {
      // EVENT INVOICE: Take FULL PAYMENT directly without monthly bifurcation
      let sub = 0;
      if (
        fixed_amount !== undefined &&
        fixed_amount !== "" &&
        fixed_amount !== null
      ) {
        sub = parseFloat(fixed_amount) || 0;
      } else if (
        amount_subtotal !== undefined &&
        amount_subtotal !== "" &&
        amount_subtotal !== null
      ) {
        sub = parseFloat(amount_subtotal) || 0;
      } else if (guards_count && rate_per_guard && duty_days_worked) {
        sub =
          parseFloat(guards_count) *
          parseFloat(rate_per_guard) *
          parseFloat(duty_days_worked);
      } else if (client.monthly_rate > 0) {
        sub = parseFloat(client.monthly_rate);
      }
      sub = parseFloat(sub.toFixed(2));

      const disc = parseFloat(discount_amount) || 0;
      const taxable = Math.max(0, sub - disc);
      const {
        cgst,
        sgst,
        igst,
        tax_rate: effRate,
      } = computeGstSplit(taxable, tax_type, tax_rate, manualGstAmounts);

      let total = taxable;
      if (!is_rcm_applicable) {
        total += cgst + sgst + igst;
      }
      total = parseFloat(total.toFixed(2));
      const { round_off: roundOff, final_amount: roundedFinal } = applyRoundOff(
        total,
        roundOffEnabled,
      );

      amounts = {
        amount_subtotal: sub,
        cgst_amount: cgst,
        sgst_amount: sgst,
        igst_amount: igst,
        tax_rate: effRate,
        total_amount: total,
        round_off: roundOff,
        final_amount: roundedFinal,
      };
      isAdhocVal = 1;
      const daysCount =
        Math.ceil(
          (new Date(billing_period_end) - new Date(billing_period_start)) /
            (1000 * 60 * 60 * 24),
        ) + 1;
      finalDutyDays = duty_days_worked
        ? parseFloat(duty_days_worked)
        : daysCount;
    } else {
      // REGULAR INVOICE: If manual amount_subtotal was specified, use it; otherwise calculate based on client contract and absence deduction
      if (
        amount_subtotal !== undefined &&
        amount_subtotal !== "" &&
        amount_subtotal !== null &&
        !isNaN(parseFloat(amount_subtotal)) &&
        parseFloat(amount_subtotal) >= 0
      ) {
        const customSub = parseFloat(parseFloat(amount_subtotal).toFixed(2));
        const disc = parseFloat(discount_amount) || 0;
        const taxable = Math.max(0, customSub - disc);
        const {
          cgst,
          sgst,
          igst,
          tax_rate: effRate,
        } = computeGstSplit(taxable, tax_type, tax_rate, manualGstAmounts);
        let total = taxable;
        if (!is_rcm_applicable) {
          total += cgst + sgst + igst;
        }
        total = parseFloat(total.toFixed(2));
        const { round_off: roundOff, final_amount: roundedFinal } =
          applyRoundOff(total, roundOffEnabled);

        amounts = {
          daysInPeriod:
            Math.ceil(
              (new Date(billing_period_end) - new Date(billing_period_start)) /
                (1000 * 60 * 60 * 24),
            ) + 1,
          amount_subtotal: customSub,
          cgst_amount: cgst,
          sgst_amount: sgst,
          igst_amount: igst,
          tax_rate: effRate,
          total_amount: total,
          round_off: roundOff,
          final_amount: roundedFinal,
        };
      } else {
        amounts = calculateInvoiceAmounts(
          client.monthly_rate,
          billing_period_start,
          billing_period_end,
          tax_type,
          discount_amount,
          is_rcm_applicable,
          client,
          absent_guard_days,
          roundOffEnabled,
          tax_rate,
        );
        if (manualGstAmounts) {
          const {
            cgst,
            sgst,
            igst,
            tax_rate: effRate,
          } = computeGstSplit(
            amounts.amount_subtotal,
            tax_type,
            tax_rate,
            manualGstAmounts,
          );
          let total = amounts.amount_subtotal;
          if (!is_rcm_applicable) total += cgst + sgst + igst;
          total = parseFloat(total.toFixed(2));
          const { round_off, final_amount } = applyRoundOff(
            total,
            roundOffEnabled,
          );
          amounts = {
            ...amounts,
            cgst_amount: cgst,
            sgst_amount: sgst,
            igst_amount: igst,
            tax_rate: effRate,
            total_amount: total,
            round_off,
            final_amount,
          };
        }
      }
      isAdhocVal = 0;
      finalDutyDays = null;
    }

    // Process bill_items if provided (multi-category guard billing)
    let parsedBillItems = null;
    if (req.body.bill_items) {
      try {
        parsedBillItems =
          typeof req.body.bill_items === "string"
            ? JSON.parse(req.body.bill_items)
            : req.body.bill_items;
      } catch (e) {
        parsedBillItems = null;
      }
    }

    if (Array.isArray(parsedBillItems) && parsedBillItems.length > 0) {
      const itemsSubtotal = parsedBillItems.reduce(
        (sum, item) => sum + (parseFloat(item.amount) || 0),
        0,
      );
      if (itemsSubtotal > 0) {
        const sub = parseFloat(itemsSubtotal.toFixed(2));
        const disc = parseFloat(discount_amount) || 0;
        const taxable = Math.max(0, sub - disc);
        const {
          cgst,
          sgst,
          igst,
          tax_rate: effRate,
        } = computeGstSplit(taxable, tax_type, tax_rate, manualGstAmounts);
        let total = taxable;
        if (!is_rcm_applicable) {
          total += cgst + sgst + igst;
        }
        total = parseFloat(total.toFixed(2));
        const { round_off: roundOff, final_amount: roundedFinal } =
          applyRoundOff(total, roundOffEnabled);

        amounts = {
          daysInPeriod: amounts?.daysInPeriod || 30,
          amount_subtotal: sub,
          cgst_amount: cgst,
          sgst_amount: sgst,
          igst_amount: igst,
          tax_rate: effRate,
          total_amount: total,
          round_off: roundOff,
          final_amount: roundedFinal,
        };
      }
    }

    if (customFinal) {
      const { round_off, final_amount } = applyCustomRoundOff(
        amounts.total_amount,
        customFinal.value,
      );
      amounts = { ...amounts, round_off, final_amount };
    }

    let finalNotes = notes || "";
    if (parseFloat(absent_guard_days) > 0) {
      const deductionNote = `[Guards: ${client.employee_count || 1} | Absences: ${absent_guard_days} days | Deduction: -₹${parseFloat(absence_deduction || 0).toLocaleString("en-IN")}]`;
      finalNotes = finalNotes
        ? `${finalNotes} ${deductionNote}`
        : deductionNote;
    }

    const inv_date = invoice_date || new Date().toISOString().split("T")[0];

    const fyLockError = await checkFYOpenForDate(inv_date, req.companyId);
    if (fyLockError) {
      return res.status(403).json({ success: false, message: fyLockError });
    }

    // Manual Invoice Numbering: do not auto-increment if specified
    let invoice_number;
    if (req.body.invoice_number && String(req.body.invoice_number).trim()) {
      invoice_number = String(req.body.invoice_number).trim().toUpperCase();
      const existingNo = await query(
        "SELECT id FROM invoices WHERE invoice_number = $1 AND company_id = $2",
        [invoice_number, req.companyId],
      );
      if (existingNo.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Invoice number ${invoice_number} already exists. Please choose a different number.`,
        });
      }
    } else {
      invoice_number = await generateInvoiceNumber(inv_date, req.companyId);
    }

    const due_date = new Date(
      new Date(inv_date).getTime() +
        (parseInt(process.env.INVOICE_DUE_DAYS) || 30) * 24 * 60 * 60 * 1000,
    )
      .toISOString()
      .split("T")[0];

    // Chosen bank account, or the company's designated default (falling
    // back to the first active bank-type account if none is set yet).
    let finalBankId = req.body.bank_account_id
      ? parseInt(req.body.bank_account_id)
      : null;
    if (!finalBankId) {
      const defaultBank = await query(
        "SELECT id FROM bank_accounts WHERE company_id = $1 AND account_type = 'bank' AND is_active = 1 ORDER BY is_default DESC, id ASC LIMIT 1",
        [req.companyId],
      );
      if (defaultBank.rows.length > 0) {
        finalBankId = defaultBank.rows[0].id;
      }
    }

    let finalGuardsCount = req.body.guards_count
      ? parseInt(req.body.guards_count)
      : client.employee_count || 1;
    let finalRatePerDay =
      req.body.rate_per_day !== undefined && req.body.rate_per_day !== ""
        ? parseFloat(req.body.rate_per_day)
        : client.rate_per_day ||
          (amounts.daysInPeriod > 0 && client.monthly_rate > 0
            ? parseFloat(
                (
                  client.monthly_rate /
                  (finalGuardsCount * amounts.daysInPeriod)
                ).toFixed(2),
              )
            : 0);
    let finalMonthlyRate =
      req.body.monthly_rate !== undefined && req.body.monthly_rate !== ""
        ? parseFloat(req.body.monthly_rate)
        : client.monthly_rate || 0;
    let finalParticular = req.body.particular || "Security Guard";
    let finalHsnCode = req.body.hsn_code || "998525";
    let finalSiteName = req.body.site_name || "";
    let finalTotalDutyDays = req.body.total_duty_days
      ? parseFloat(req.body.total_duty_days)
      : finalDutyDays || finalGuardsCount * (amounts.daysInPeriod || 30);

    if (Array.isArray(parsedBillItems) && parsedBillItems.length > 0) {
      if (parsedBillItems[0].particular)
        finalParticular = parsedBillItems[0].particular;
      if (parsedBillItems[0].monthly_rate)
        finalMonthlyRate = parseFloat(parsedBillItems[0].monthly_rate);
      if (parsedBillItems[0].rate_per_day)
        finalRatePerDay = parseFloat(parsedBillItems[0].rate_per_day);
      if (parsedBillItems[0].hsn_code)
        finalHsnCode = parsedBillItems[0].hsn_code;
      finalGuardsCount =
        parsedBillItems.reduce(
          (s, i) => s + (parseInt(i.guards_count) || 0),
          0,
        ) || finalGuardsCount;
      finalTotalDutyDays =
        parsedBillItems.reduce(
          (s, i) => s + (parseFloat(i.total_duty_days) || 0),
          0,
        ) || finalTotalDutyDays;
    }

    const result = await query(
      `INSERT INTO invoices (
        invoice_number, client_id, invoice_date, due_date, billing_period_start, billing_period_end,
        amount_subtotal, tax_type, cgst_amount, sgst_amount, igst_amount, is_rcm_applicable, total_amount, discount_amount, round_off, final_amount, payment_due, notes, is_ad_hoc, duty_days_worked, created_by,
        site_name, bank_account_id, particular, rate_per_day, monthly_rate, guards_count, hsn_code, total_duty_days, bill_items, tds_rate, tax_rate, company_id
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33) RETURNING *`,
      [
        invoice_number,
        client_id,
        inv_date,
        due_date,
        billing_period_start,
        billing_period_end,
        amounts.amount_subtotal,
        tax_type || "none",
        amounts.cgst_amount,
        amounts.sgst_amount,
        amounts.igst_amount,
        is_rcm_applicable ? 1 : 0,
        amounts.total_amount,
        discount_amount || 0,
        amounts.round_off || 0,
        amounts.final_amount,
        amounts.final_amount,
        finalNotes,
        isAdhocVal,
        finalDutyDays,
        req.user.userId,
        finalSiteName,
        finalBankId,
        finalParticular,
        finalRatePerDay,
        finalMonthlyRate,
        finalGuardsCount,
        finalHsnCode,
        finalTotalDutyDays,
        parsedBillItems ? JSON.stringify(parsedBillItems) : null,
        req.body.tds_rate || 0,
        amounts.tax_rate ?? 0,
        req.companyId,
      ],
    );

    const createdInvoice = result.rows[0];

    // Auto-save Invoice statement
    saveStatement({
      domain: "invoice",
      statement_number: invoice_number,
      title: `Invoice for ${client.name} - ${billing_period_start} to ${billing_period_end}`,
      reference_id: createdInvoice.id,
      reference_type: "invoice",
      statement_data: {
        ...createdInvoice,
        client_name: client.name,
        client_address: client.address,
        client_city: client.city,
        client_state: client.state,
        client_gst: client.gst_number,
        client_phone: client.phone,
        client_email: client.email,
      },
      total_amount: amounts.final_amount,
      tax_amount:
        amounts.cgst_amount + amounts.sgst_amount + amounts.igst_amount,
      period_from: billing_period_start,
      period_to: billing_period_end,
      party_name: client.name,
      party_id: client.id,
      generated_by: req.user.userId,
      company_id: req.companyId,
    });

    // Auto-save GST entry if tax is applied
    if (tax_type === "cgst_sgst" || tax_type === "igst") {
      saveStatement({
        domain: "gst",
        statement_number: `GST-${invoice_number}`,
        title: `GST Entry: ${client.name} - ${invoice_number}`,
        reference_id: createdInvoice.id,
        reference_type: "invoice",
        statement_data: {
          invoice_number,
          client_name: client.name,
          client_gst: client.gst_number,
          taxable_value: amounts.amount_subtotal,
          tax_type,
          cgst: amounts.cgst_amount,
          sgst: amounts.sgst_amount,
          igst: amounts.igst_amount,
          total: amounts.final_amount,
          is_rcm: is_rcm_applicable,
        },
        total_amount: amounts.final_amount,
        tax_amount:
          amounts.cgst_amount + amounts.sgst_amount + amounts.igst_amount,
        period_from: billing_period_start,
        period_to: billing_period_end,
        party_name: client.name,
        party_id: client.id,
        generated_by: req.user.userId,
        company_id: req.companyId,
      });
    }

    res.status(201).json({
      success: true,
      data: createdInvoice,
      message: "Invoice created successfully",
    });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Create invoice error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to create invoice" });
  }
});

// POST /api/invoices/:id/payment
router.post(
  "/:id/payment",
  validate(schemas.recordPayment),
  async (req, res) => {
    try {
      // Support 'amount' as alias for 'amount_paid', 'reference_number' as alias for 'transaction_reference'
      const amount_paid = req.body.amount_paid || req.body.amount;
      const transaction_reference =
        req.body.transaction_reference || req.body.reference_number;
      const {
        tds_deducted = 0,
        payment_date,
        payment_method,
        notes,
        bank_account_id,
        attachment_url,
      } = req.body;
      if (!amount_paid || !payment_method) {
        return res.status(400).json({
          success: false,
          message: "Amount and payment method are required",
        });
      }

      let updatedInv;
      try {
        const result = await recordClientReceipt(
          {
            invoice_id: req.params.id,
            amount_paid,
            tds_deducted,
            payment_date,
            payment_method,
            bank_account_id,
            transaction_reference,
            attachment_url,
            notes,
          },
          req.user.userId,
          req.companyId,
        );
        updatedInv = result.invoice;
      } catch (serviceErr) {
        if (serviceErr.message === "Invoice not found") {
          return res
            .status(404)
            .json({ success: false, message: "Invoice not found" });
        }
        return res
          .status(400)
          .json({ success: false, message: serviceErr.message });
      }

      // Auto-save Payment Receipt statement
      const payDate = payment_date || new Date().toISOString().split("T")[0];
      saveStatement({
        domain: "invoice",
        statement_number: `PMT-${updatedInv.invoice_number}-${payDate}`,
        title: `Payment Receipt: ${updatedInv.client_name} - ₹${parseFloat(amount_paid).toLocaleString()}`,
        reference_id: updatedInv.id,
        reference_type: "payment",
        statement_data: {
          invoice_number: updatedInv.invoice_number,
          client_name: updatedInv.client_name,
          amount_paid: parseFloat(amount_paid),
          tds_deducted: parseFloat(tds_deducted),
          payment_method,
          transaction_reference,
          payment_date: payDate,
          invoice_total: updatedInv.final_amount,
          total_received: updatedInv.payment_received,
          total_tds: updatedInv.tds_deducted,
          remaining_due: updatedInv.payment_due,
          status: updatedInv.status,
        },
        total_amount: parseFloat(amount_paid),
        party_name: updatedInv.client_name,
        party_id: updatedInv.client_id,
        generated_by: req.user.userId,
        company_id: req.companyId,
      });

      // Auto-save TDS Certificate if TDS was deducted
      if (parseFloat(tds_deducted) > 0) {
        saveStatement({
          domain: "tds",
          statement_number: `TDS-${updatedInv.client_name.replace(/\s+/g, "_")}-${payDate}`,
          title: `TDS Certificate: ${updatedInv.client_name} - ₹${parseFloat(tds_deducted).toLocaleString()}`,
          reference_id: updatedInv.id,
          reference_type: "payment",
          statement_data: {
            invoice_number: updatedInv.invoice_number,
            client_name: updatedInv.client_name,
            client_gst: updatedInv.client_gst,
            payment_amount: parseFloat(amount_paid),
            tds_amount: parseFloat(tds_deducted),
            payment_method,
            transaction_reference,
            payment_date: payDate,
          },
          total_amount: parseFloat(amount_paid),
          tax_amount: parseFloat(tds_deducted),
          party_name: updatedInv.client_name,
          party_id: updatedInv.client_id,
          generated_by: req.user.userId,
          company_id: req.companyId,
        });
      }

      res.json({
        success: true,
        data: updatedInv,
        message: "Payment recorded successfully",
      });
    } catch (error) {
      logError(error, typeof req !== "undefined" ? req : {}, {
        feature: "invoices",
      });
      logger.error("Record payment error:", error);
      res
        .status(500)
        .json({ success: false, message: "Failed to record payment" });
    }
  },
);

// POST /api/invoices/calculate
router.post("/calculate", async (req, res) => {
  try {
    const {
      client_id,
      billing_period_start,
      billing_period_end,
      discount_amount = 0,
      is_rcm_applicable = false,
    } = req.body;
    const raw_tax_type = req.body.tax_type || "none";
    const tax_type = raw_tax_type === "GST_18" ? "cgst_sgst" : raw_tax_type;
    const clientResult = await query(
      "SELECT monthly_rate FROM clients WHERE id = $1 AND company_id = $2",
      [client_id, req.companyId],
    );
    if (clientResult.rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Client not found" });
    }
    const amounts = calculateInvoiceAmounts(
      clientResult.rows[0].monthly_rate,
      billing_period_start,
      billing_period_end,
      tax_type,
      discount_amount,
      is_rcm_applicable,
    );
    res.json({ success: true, data: amounts });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    res.status(500).json({ success: false, message: "Calculation failed" });
  }
});

// DELETE /api/invoices/:id
router.delete("/:id", async (req, res) => {
  try {
    // Delete associated payments first to satisfy foreign key constraints
    await query("DELETE FROM payments WHERE invoice_id = $1 AND company_id = $2", [req.params.id, req.companyId]);

    // We do a hard delete for invoices, but ensure it exists first
    const result = await query("DELETE FROM invoices WHERE id = $1 AND company_id = $2", [
      req.params.id,
      req.companyId,
    ]);
    if (result.rowCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }

    res.json({ success: true, message: "Invoice deleted successfully" });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Delete invoice error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to delete invoice" });
  }
});

// GET /api/invoices/:id/pdf
router.get("/:id/pdf", async (req, res) => {
  try {
    const result = await query(
      `SELECT i.*, c.name, c.address, c.city, c.state, c.postal_code, c.email, c.phone, c.gst_number,
        ba.bank_name, ba.account_name as bank_account_name, ba.account_number as bank_account_number, ba.ifsc_code as bank_ifsc_code
       FROM invoices i
       JOIN clients c ON i.client_id = c.id AND c.company_id = i.company_id
       LEFT JOIN bank_accounts ba ON i.bank_account_id = ba.id AND ba.company_id = i.company_id
       WHERE i.id = $1 AND i.company_id = $2`,
      [req.params.id, req.companyId],
    );

    if (result.rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }

    const invoice = result.rows[0];
    const client = {
      name: invoice.name,
      address: invoice.address,
      city: invoice.city,
      state: invoice.state,
      postal_code: invoice.postal_code,
      email: invoice.email,
      phone: invoice.phone,
      gst_number: invoice.gst_number,
    };

    const agencySettings = await getCompanyProfile(req.companyId);

    const chunks = [];
    generateInvoicePDF(
      invoice,
      client,
      agencySettings,
      (chunk) => chunks.push(chunk),
      () => {
        const pdfBuffer = Buffer.concat(chunks);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Length", pdfBuffer.length);
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="Invoice-${invoice.invoice_number}.pdf"`,
        );
        res.end(pdfBuffer);
      },
    );
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Generate invoice PDF error:", error);
    if (!res.headersSent) {
      res
        .status(500)
        .json({ success: false, message: "Failed to generate PDF" });
    }
  }
});

// POST /api/invoices/:id/email
router.post("/:id/email", async (req, res) => {
  try {
    const result = await query(
      `SELECT i.*, c.name as client_name, c.email as client_email
       FROM invoices i
       JOIN clients c ON i.client_id = c.id AND c.company_id = i.company_id
       WHERE i.id = $1 AND i.company_id = $2`,
      [req.params.id, req.companyId],
    );

    if (result.rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }

    const invoice = result.rows[0];

    if (!invoice.client_email) {
      return res.status(400).json({
        success: false,
        message: "Client has no email address configured",
      });
    }

    // Fetch template from the company's own profile (per-company now, not global)
    const companyResult = await query(
      "SELECT invoice_email_template FROM companies WHERE id = $1",
      [req.companyId],
    );
    let template = companyResult.rows[0]?.invoice_email_template || "";

    if (!template) {
      // Fallback template
      template = `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <h2 style="color: #0f766e;">Invoice {{invoice_number}}</h2>
        <p>Dear {{client_name}},</p>
        <p>Please find the details of your latest invoice below:</p>
        
        <table style="width: 100%; border-collapse: collapse; margin-top: 20px; margin-bottom: 20px;">
          <tr style="border-bottom: 1px solid #ddd;">
            <td style="padding: 10px 0; font-weight: bold;">Billing Period:</td>
            <td style="padding: 10px 0; text-align: right;">{{billing_period}}</td>
          </tr>
          <tr style="border-bottom: 1px solid #ddd;">
            <td style="padding: 10px 0; font-weight: bold;">Subtotal:</td>
            <td style="padding: 10px 0; text-align: right;">₹{{subtotal}}</td>
          </tr>
          <tr style="border-bottom: 1px solid #ddd;">
            <td style="padding: 10px 0; font-weight: bold;">Tax ({{tax_rate}}%):</td>
            <td style="padding: 10px 0; text-align: right;">₹{{tax_amount}}</td>
          </tr>
          <tr style="border-bottom: 2px solid #0f766e; background-color: #f0fdfa;">
            <td style="padding: 12px 10px; font-weight: bold; font-size: 16px;">Total Amount:</td>
            <td style="padding: 12px 10px; text-align: right; font-weight: bold; font-size: 16px; color: #0f766e;">₹{{total_amount}}</td>
          </tr>
        </table>
        
        <p style="margin-top: 30px;">Amount Due: <strong>₹{{amount_due}}</strong></p>
        <p>Due Date: <strong>{{due_date}}</strong></p>
        
        <p style="margin-top: 40px; font-size: 12px; color: #777;">Thank you for your business!<br>Security Agency Administration</p>
      </div>
      `;
    }

    // Replace placeholders
    const billingPeriodStr = `${new Date(invoice.billing_period_start).toLocaleDateString()} to ${new Date(invoice.billing_period_end).toLocaleDateString()}`;
    const emailHtml = template
      .replace(/{{client_name}}/g, invoice.client_name)
      .replace(/{{invoice_number}}/g, invoice.invoice_number)
      .replace(/{{billing_period}}/g, billingPeriodStr)
      .replace(
        /{{subtotal}}/g,
        parseFloat(invoice.amount_subtotal).toLocaleString("en-IN"),
      )
      .replace(/{{tax_rate}}/g, invoice.tax_rate)
      .replace(
        /{{tax_amount}}/g,
        parseFloat(invoice.tax_amount).toLocaleString("en-IN"),
      )
      .replace(
        /{{total_amount}}/g,
        parseFloat(invoice.final_amount).toLocaleString("en-IN"),
      )
      .replace(
        /{{amount_due}}/g,
        parseFloat(invoice.payment_due).toLocaleString("en-IN"),
      )
      .replace(
        /{{due_date}}/g,
        new Date(invoice.due_date).toLocaleDateString(),
      );

    const client = {
      name: invoice.client_name,
      address: invoice.address,
      city: invoice.city,
      state: invoice.state,
      postal_code: invoice.postal_code,
      email: invoice.client_email,
      phone: invoice.phone,
      gst_number: invoice.gst_number,
    };

    const agencySettings = await getCompanyProfile(req.companyId);

    // Generate PDF to memory buffer
    const chunks = [];
    await new Promise((resolve, reject) => {
      try {
        generateInvoicePDF(
          invoice,
          client,
          agencySettings,
          (chunk) => chunks.push(chunk),
          () => resolve(),
        );
      } catch (err) {
        logError(err, typeof req !== "undefined" ? req : {}, {
          feature: "invoices",
        });
        reject(err);
      }
    });

    const pdfBuffer = Buffer.concat(chunks);

    try {
      await sendEmail({
        to: invoice.client_email,
        subject: `Invoice ${invoice.invoice_number} from Security Agency`,
        html: emailHtml,
        text: `Invoice ${invoice.invoice_number} is ready. Total amount: ₹${invoice.final_amount}. Amount due: ₹${invoice.payment_due}. Due date: ${new Date(invoice.due_date).toLocaleDateString()}.`,
        attachments: [
          {
            filename: `Invoice-${invoice.invoice_number}.pdf`,
            content: pdfBuffer,
            contentType: "application/pdf",
          },
        ],
      });
      res.json({ success: true, message: "Invoice sent successfully" });
    } catch (emailErr) {
      logError(emailErr, typeof req !== "undefined" ? req : {}, {
        feature: "invoices",
      });
      res
        .status(500)
        .json({ success: false, message: `Email failed: ${emailErr.message}` });
    }
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Email invoice error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to send invoice email" });
  }
});

// POST /api/invoices/event (Direct Event Invoicing)
router.post("/event", async (req, res) => {
  try {
    const {
      client_id: reqClientId,
      client_name,
      phone,
      email,
      address,
      city,
      state,
      gst_number,
      guards_count,
      rate_per_guard,
      days_worked,
      fixed_amount,
      tax_type,
      tax_rate,
      cgst_amount: manualCgst,
      sgst_amount: manualSgst,
      igst_amount: manualIgst,
      is_rcm_applicable,
      notes,
      invoice_date,
      event_date,
      billing_period_start,
      billing_period_end,
    } = req.body;
    const manualGstAmounts =
      manualCgst !== undefined ||
      manualSgst !== undefined ||
      manualIgst !== undefined
        ? {
            cgst_amount: manualCgst,
            sgst_amount: manualSgst,
            igst_amount: manualIgst,
          }
        : null;

    let client_id = reqClientId;

    if (!client_id) {
      if (!client_name) {
        return res.status(400).json({
          success: false,
          message: "Client name or Client ID is required",
        });
      }

      // Check if client exists
      const clientCheck = await query(
        "SELECT id FROM clients WHERE company_id = $1 AND (name = $2 OR (phone = $3 AND phone IS NOT NULL AND phone != ''))",
        [req.companyId, client_name, phone],
      );

      if (clientCheck.rows.length > 0) {
        client_id = clientCheck.rows[0].id;
      } else {
        const newClient = await query(
          `INSERT INTO clients (name, address, city, state, email, phone, gst_number, client_type, monthly_rate, contract_start_date, company_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'event', 0, CURRENT_DATE, $8) RETURNING id`,
          [
            client_name,
            address || "N/A",
            city || "N/A",
            state || "Gujarat",
            email,
            phone,
            gst_number,
            req.companyId,
          ],
        );
        client_id = newClient.rows[0].id;
      }
    }

    // Calculate full event payment without bifurcation
    let amount_subtotal = 0;
    if (
      fixed_amount !== undefined &&
      fixed_amount !== "" &&
      fixed_amount !== null
    ) {
      amount_subtotal = parseFloat(fixed_amount) || 0;
    } else if (guards_count && rate_per_guard && days_worked) {
      amount_subtotal = parseFloat(
        (
          parseFloat(guards_count) *
          parseFloat(rate_per_guard) *
          parseFloat(days_worked)
        ).toFixed(2),
      );
    } else {
      return res.status(400).json({
        success: false,
        message: "Either fixed amount or guards, rate, and days are required",
      });
    }

    const {
      cgst: cgst_amount,
      sgst: sgst_amount,
      igst: igst_amount,
      tax_rate: effectiveTaxRate,
    } = computeGstSplit(amount_subtotal, tax_type, tax_rate, manualGstAmounts);

    let total_amount = amount_subtotal;
    if (!is_rcm_applicable) {
      total_amount += cgst_amount + sgst_amount + igst_amount;
    }
    total_amount = parseFloat(total_amount.toFixed(2));
    const customFinal = parseCustomFinalAmount(req.body.rounded_final_amount);
    if (customFinal?.error) {
      return res
        .status(400)
        .json({ success: false, message: customFinal.error });
    }
    const roundOffEnabled = await getRoundOffSetting();
    const { round_off: roundOff, final_amount: roundedFinal } = customFinal
      ? applyCustomRoundOff(total_amount, customFinal.value)
      : applyRoundOff(total_amount, roundOffEnabled);

    const inv_date = invoice_date || new Date().toISOString().split("T")[0];

    const eventFyLockError = await checkFYOpenForDate(inv_date, req.companyId);
    if (eventFyLockError) {
      return res.status(403).json({ success: false, message: eventFyLockError });
    }

    const b_start = billing_period_start || event_date || inv_date;
    const b_end = billing_period_end || event_date || inv_date;
    const dueDays = parseInt(process.env.INVOICE_DUE_DAYS) || 30;
    const due_date = new Date(
      new Date(inv_date).getTime() + dueDays * 24 * 60 * 60 * 1000,
    )
      .toISOString()
      .split("T")[0];

    // Manual Invoice Numbering: do not auto-increment if specified
    let invoice_number;
    if (req.body.invoice_number && String(req.body.invoice_number).trim()) {
      invoice_number = String(req.body.invoice_number).trim().toUpperCase();
      const existingNo = await query(
        "SELECT id FROM invoices WHERE invoice_number = $1 AND company_id = $2",
        [invoice_number, req.companyId],
      );
      if (existingNo.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Invoice number ${invoice_number} already exists. Please choose a different number.`,
        });
      }
    } else {
      invoice_number = await generateInvoiceNumber(inv_date, req.companyId);
    }

    let finalBankId = req.body.bank_account_id
      ? parseInt(req.body.bank_account_id)
      : null;
    if (!finalBankId) {
      const defaultBank = await query(
        "SELECT id FROM bank_accounts WHERE company_id = $1 AND account_type = 'bank' AND is_active = 1 ORDER BY is_default DESC, id ASC LIMIT 1",
        [req.companyId],
      );
      if (defaultBank.rows.length > 0) {
        finalBankId = defaultBank.rows[0].id;
      }
    }

    const finalGuards = guards_count ? parseInt(guards_count) : 1;
    const finalRate = rate_per_guard ? parseFloat(rate_per_guard) : 0;
    const finalDays = days_worked ? parseFloat(days_worked) : 1;
    const finalSiteName = req.body.site_name || "";
    const finalParticular = req.body.particular || "Security Guard";
    const finalHsn = req.body.hsn_code || "998525";

    // Create Invoice (Full payment, is_ad_hoc = 1)
    const result = await query(
      `INSERT INTO invoices (
        invoice_number, client_id, invoice_date, due_date,
        billing_period_start, billing_period_end,
        amount_subtotal, total_amount, round_off, final_amount, payment_due,
        tax_type, cgst_amount, sgst_amount, igst_amount, is_rcm_applicable,
        duty_days_worked, is_ad_hoc, notes, created_by,
        site_name, bank_account_id, particular, rate_per_day, monthly_rate, guards_count, hsn_code, total_duty_days, tax_rate, company_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 1, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29)
      RETURNING *`,
      [
        invoice_number,
        client_id,
        inv_date,
        due_date,
        b_start,
        b_end,
        amount_subtotal,
        total_amount,
        roundOff,
        roundedFinal,
        roundedFinal,
        tax_type || "none",
        cgst_amount,
        sgst_amount,
        igst_amount,
        is_rcm_applicable ? 1 : 0,
        finalDays,
        notes,
        req.user.userId,
        finalSiteName,
        finalBankId,
        finalParticular,
        finalRate,
        0,
        finalGuards,
        finalHsn,
        finalGuards * finalDays,
        effectiveTaxRate,
        req.companyId,
      ],
    );

    const createdInvoice = result.rows[0];

    // Auto-save statement for accounting ledger
    const cInfo = await query("SELECT * FROM clients WHERE id = $1 AND company_id = $2", [
      client_id,
      req.companyId,
    ]);
    const clientData = cInfo.rows[0] || {};

    saveStatement({
      domain: "invoice",
      statement_number: invoice_number,
      title: `Event Invoice for ${clientData.name || client_name} - ${b_start} to ${b_end}`,
      reference_id: createdInvoice.id,
      reference_type: "invoice",
      statement_data: {
        ...createdInvoice,
        client_name: clientData.name || client_name,
        client_address: clientData.address,
        client_city: clientData.city,
        client_state: clientData.state,
        client_gst: clientData.gst_number,
        client_phone: clientData.phone,
        client_email: clientData.email,
      },
      total_amount: total_amount,
      tax_amount: cgst_amount + sgst_amount + igst_amount,
      period_from: b_start,
      period_to: b_end,
      party_name: clientData.name || client_name,
      party_id: client_id,
      generated_by: req.user.userId,
      company_id: req.companyId,
    });

    res.status(201).json({
      success: true,
      message: "Event invoice generated",
      data: createdInvoice,
    });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Event invoice error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to generate event invoice" });
  }
});

// PUT /api/invoices/:id (Edit Invoice)
router.put("/:id", async (req, res) => {
  try {
    const {
      invoice_number: new_invoice_number,
      invoice_date,
      billing_period_start,
      billing_period_end,
      amount_subtotal,
      discount_amount,
      tax_type,
      tax_rate,
      cgst_amount: manualCgst,
      sgst_amount: manualSgst,
      igst_amount: manualIgst,
      is_rcm_applicable,
      due_date,
      notes,
      duty_days_worked,
      site_name,
      bank_account_id,
      particular,
      rate_per_day,
      monthly_rate,
      guards_count,
      total_duty_days,
      hsn_code,
      bill_items,
      status: new_status,
    } = req.body;
    const manualGstAmounts =
      manualCgst !== undefined ||
      manualSgst !== undefined ||
      manualIgst !== undefined
        ? {
            cgst_amount: manualCgst,
            sgst_amount: manualSgst,
            igst_amount: manualIgst,
          }
        : null;

    const invoiceCheck = await query("SELECT * FROM invoices WHERE id = $1 AND company_id = $2", [
      req.params.id,
      req.companyId,
    ]);
    if (invoiceCheck.rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const invoice = invoiceCheck.rows[0];

    const effectiveInvDate = invoice_date || invoice.invoice_date;
    const fyLockError =
      (await checkFYOpenForDate(invoice.invoice_date, req.companyId)) ||
      (await checkFYOpenForDate(effectiveInvDate, req.companyId));
    if (fyLockError) {
      return res.status(403).json({ success: false, message: fyLockError });
    }

    // Process bill_items if provided
    let parsedBillItems = undefined;
    if (bill_items !== undefined) {
      try {
        parsedBillItems =
          typeof bill_items === "string" ? JSON.parse(bill_items) : bill_items;
      } catch (e) {
        parsedBillItems = null;
      }
    }

    // Check custom invoice number uniqueness if changed
    let finalInvoiceNumber = invoice.invoice_number;
    if (
      new_invoice_number &&
      String(new_invoice_number).trim().toUpperCase() !== invoice.invoice_number
    ) {
      const trimmedNo = String(new_invoice_number).trim().toUpperCase();
      const numCheck = await query(
        "SELECT id FROM invoices WHERE invoice_number = $1 AND id != $2 AND company_id = $3",
        [trimmedNo, req.params.id, req.companyId],
      );
      if (numCheck.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Invoice number ${trimmedNo} already exists on another invoice.`,
        });
      }
      finalInvoiceNumber = trimmedNo;
    }

    let sub = parseFloat(
      amount_subtotal !== undefined && amount_subtotal !== ""
        ? amount_subtotal
        : invoice.amount_subtotal,
    );
    if (Array.isArray(parsedBillItems) && parsedBillItems.length > 0) {
      const itemsSum = parsedBillItems.reduce(
        (sum, item) => sum + (parseFloat(item.amount) || 0),
        0,
      );
      if (itemsSum > 0) {
        sub = parseFloat(itemsSum.toFixed(2));
      }
    }

    const disc = parseFloat(
      discount_amount !== undefined && discount_amount !== ""
        ? discount_amount
        : invoice.discount_amount || 0,
    );
    const taxType = tax_type || invoice.tax_type;
    const effectiveTaxRateInput =
      tax_rate !== undefined && tax_rate !== "" ? tax_rate : invoice.tax_rate;

    const taxable_value = Math.max(0, sub - disc);
    const {
      cgst: cgst_amount,
      sgst: sgst_amount,
      igst: igst_amount,
      tax_rate: newTaxRate,
    } = computeGstSplit(
      taxable_value,
      taxType,
      effectiveTaxRateInput,
      manualGstAmounts,
    );

    const applyRcm =
      is_rcm_applicable === undefined
        ? invoice.is_rcm_applicable
        : is_rcm_applicable
          ? 1
          : 0;

    let final_amount = taxable_value;
    if (!applyRcm) {
      final_amount += cgst_amount + sgst_amount + igst_amount;
    }
    const total_amount = parseFloat(
      (taxable_value + cgst_amount + sgst_amount + igst_amount).toFixed(2),
    );
    const raw_final = parseFloat(final_amount.toFixed(2));
    const customFinal = parseCustomFinalAmount(req.body.rounded_final_amount);
    if (customFinal?.error) {
      return res
        .status(400)
        .json({ success: false, message: customFinal.error });
    }
    const roundOffEnabled = await getRoundOffSetting();
    const roundResult = customFinal
      ? applyCustomRoundOff(raw_final, customFinal.value)
      : applyRoundOff(raw_final, roundOffEnabled);
    final_amount = roundResult.final_amount;
    const round_off = roundResult.round_off;

    // Recalculate payment due
    let status = new_status || invoice.status;
    let payment_due;

    if (status === "cancelled") {
      payment_due = 0;
    } else {
      payment_due = parseFloat(
        (
          final_amount -
          (invoice.payment_received || 0) -
          (invoice.tds_deducted || 0) -
          (invoice.settlement_round_off || 0)
        ).toFixed(2),
      );
      if (payment_due <= 0.5) {
        payment_due = 0;
        status = "paid";
      } else if (payment_due < final_amount && payment_due > 0) {
        status = "partially_paid";
      }
    }

    const finalSiteName =
      site_name !== undefined ? site_name : invoice.site_name || "";
    const finalBankId =
      bank_account_id !== undefined
        ? bank_account_id
          ? parseInt(bank_account_id)
          : null
        : invoice.bank_account_id;
    let finalParticular =
      particular !== undefined
        ? particular
        : invoice.particular || "Security Guard";
    let finalRatePerDay =
      rate_per_day !== undefined
        ? parseFloat(rate_per_day)
        : invoice.rate_per_day || 0;
    let finalMonthlyRate =
      monthly_rate !== undefined
        ? parseFloat(monthly_rate)
        : invoice.monthly_rate || 0;
    let finalGuardsCount =
      guards_count !== undefined
        ? parseInt(guards_count)
        : invoice.guards_count || 1;
    let finalTotalDutyDays =
      total_duty_days !== undefined
        ? parseFloat(total_duty_days)
        : invoice.total_duty_days || invoice.duty_days_worked || 0;
    let finalHsnCode =
      hsn_code !== undefined ? hsn_code : invoice.hsn_code || "998525";

    if (Array.isArray(parsedBillItems) && parsedBillItems.length > 0) {
      if (parsedBillItems[0].particular)
        finalParticular = parsedBillItems[0].particular;
      if (parsedBillItems[0].monthly_rate !== undefined)
        finalMonthlyRate = parseFloat(parsedBillItems[0].monthly_rate) || 0;
      if (parsedBillItems[0].rate_per_day !== undefined)
        finalRatePerDay = parseFloat(parsedBillItems[0].rate_per_day) || 0;
      if (parsedBillItems[0].hsn_code)
        finalHsnCode = parsedBillItems[0].hsn_code;
      finalGuardsCount =
        parsedBillItems.reduce(
          (s, it) => s + (parseInt(it.guards_count) || 0),
          0,
        ) || finalGuardsCount;
      finalTotalDutyDays =
        parsedBillItems.reduce(
          (s, it) => s + (parseFloat(it.total_duty_days) || 0),
          0,
        ) || finalTotalDutyDays;
    }

    const billItemsToSave =
      parsedBillItems !== undefined
        ? parsedBillItems
          ? JSON.stringify(parsedBillItems)
          : null
        : invoice.bill_items
          ? typeof invoice.bill_items === "string"
            ? invoice.bill_items
            : JSON.stringify(invoice.bill_items)
          : null;

    const result = await query(
      `UPDATE invoices SET
        invoice_number = $1, invoice_date = $2, billing_period_start = $3, billing_period_end = $4,
        amount_subtotal = $5, discount_amount = $6, total_amount = $7, round_off = $8, final_amount = $9,
        payment_due = $10, tax_type = $11, cgst_amount = $12, sgst_amount = $13, igst_amount = $14,
        is_rcm_applicable = $15, due_date = $16, notes = $17, duty_days_worked = $18,
        status = $19, site_name = $20, bank_account_id = $21, particular = $22,
        rate_per_day = $23, monthly_rate = $24, guards_count = $25, total_duty_days = $26,
        hsn_code = $27, bill_items = $28, tds_rate = $29, tax_rate = $30, updated_at = CURRENT_TIMESTAMP
       WHERE id = $31 AND company_id = $32 RETURNING *`,
      [
        finalInvoiceNumber,
        invoice_date || invoice.invoice_date,
        billing_period_start || invoice.billing_period_start,
        billing_period_end || invoice.billing_period_end,
        sub,
        disc,
        total_amount,
        round_off,
        final_amount,
        Math.max(0, payment_due),
        taxType,
        cgst_amount,
        sgst_amount,
        igst_amount,
        applyRcm,
        due_date || invoice.due_date,
        notes !== undefined ? notes : invoice.notes,
        duty_days_worked || invoice.duty_days_worked,
        status,
        finalSiteName,
        finalBankId,
        finalParticular,
        finalRatePerDay,
        finalMonthlyRate,
        finalGuardsCount,
        finalTotalDutyDays,
        finalHsnCode,
        billItemsToSave,
        req.body.tds_rate !== undefined
          ? req.body.tds_rate
          : invoice.tds_rate || 0,
        newTaxRate,
        req.params.id,
        req.companyId,
      ],
    );

    const updatedRow = result.rows[0];
    let resBillItems = [];
    if (updatedRow.bill_items) {
      try {
        resBillItems =
          typeof updatedRow.bill_items === "string"
            ? JSON.parse(updatedRow.bill_items)
            : updatedRow.bill_items;
      } catch (e) {
        resBillItems = [];
      }
    }

    res.json({
      success: true,
      message: "Invoice updated successfully",
      data: {
        ...updatedRow,
        bill_items: Array.isArray(resBillItems) ? resBillItems : [],
      },
    });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Update invoice error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to update invoice" });
  }
});

// POST /api/invoices/:id/cancel (Cancel Bill)
router.post("/:id/cancel", async (req, res) => {
  try {
    const invoiceCheck = await query("SELECT * FROM invoices WHERE id = $1 AND company_id = $2", [
      req.params.id,
      req.companyId,
    ]);
    if (invoiceCheck.rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const inv = invoiceCheck.rows[0];
    if (inv.status === "cancelled") {
      return res.json({
        success: true,
        message: "Invoice is already cancelled",
        data: inv,
      });
    }

    const cancelFyLockError = await checkFYOpenForDate(inv.invoice_date, req.companyId);
    if (cancelFyLockError) {
      return res.status(403).json({ success: false, message: cancelFyLockError });
    }

    const result = await query(
      `UPDATE invoices SET status = 'cancelled', payment_due = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND company_id = $2 RETURNING *`,
      [req.params.id, req.companyId],
    );

    res.json({
      success: true,
      message: `Invoice ${inv.invoice_number} has been cancelled`,
      data: result.rows[0],
    });
  } catch (error) {
    logError(error, typeof req !== "undefined" ? req : {}, {
      feature: "invoices",
    });
    logger.error("Cancel invoice error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to cancel invoice" });
  }
});

router.calculateInvoiceAmounts = calculateInvoiceAmounts;
module.exports = router;
