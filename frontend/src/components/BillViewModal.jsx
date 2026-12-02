import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Printer, Download, Edit, AlertCircle, XCircle } from 'lucide-react';
import { numberToIndianWords } from '../utils/numberToIndianWords';
import { getApiBaseUrl, getServerBaseUrl } from '../utils/apiUrl';
import { toast, confirmDialog } from '../context/ToastContext';
import api from '../services/api';

export default function BillViewModal({ isOpen, onClose, invoice, onEdit, onCancelled }) {
  const [logoUrl, setLogoUrl] = useState(null);
  const [showInvoiceLogo, setShowInvoiceLogo] = useState(true);

  useEffect(() => {
    if (!isOpen) return;
    api.get('/settings/system/agency_settings')
      .then((res) => {
        if (res?.data) {
          const parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
          setLogoUrl(parsed?.agency_logo_url ? `${getServerBaseUrl()}${parsed.agency_logo_url}` : null);
          setShowInvoiceLogo(parsed?.logo_locations?.invoice !== false);
        }
      })
      .catch((err) => console.warn('Failed to load agency settings for bill preview:', err));
  }, [isOpen]);

  if (!isOpen || !invoice) return null;

  const effectiveLogoUrl = showInvoiceLogo ? logoUrl : null;

  const agencyName = 'EAGLE EYE SECURITY SERVICE';
  const agencyAddress = 'Office Adress:- 418, SHIVALIK SATYAMEV, BOPAL-AMBLI JUNCTION, AHMEDABAD-380058';
  const agencyMobile = 'MOBILE NO.8320931124';
  const agencyEmail = 'EMAIL.ID:- info@eagleeyesecuritygroup.in';
  const agencyGst = 'GST NO. 24AVYPP2011K1ZB';
  const agencyPan = 'PAN NO. AVYPP2011K';

  // Bank Details (selected or default IndusInd)
  const bankAccountName = invoice.bank_account_name || agencyName;
  const bankName = invoice.bank_name || 'Indusind Bank';
  const bankAccountNo = invoice.bank_account_number || '252528112019';
  const bankIfsc = invoice.bank_ifsc_code || 'INDB0000676';

  // Format Bill Date: DD-MM-YYYY
  const formatDisplayDate = (dStr) => {
    if (!dStr) return '';
    try {
      const d = new Date(dStr);
      if (isNaN(d.getTime())) return String(dStr);
      const day = String(d.getDate()).padStart(2, '0');
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const year = d.getFullYear();
      return `${day}-${month}-${year}`;
    } catch (_) {
      return String(dStr);
    }
  };

  const billDate = formatDisplayDate(invoice.invoice_date);

  // Client Details
  const clientName = invoice.client_name || invoice.name || 'Client Name';
  const rawClientAddress = [
    invoice.client_address || invoice.address,
    invoice.client_city || invoice.city,
    invoice.client_state || invoice.state,
    invoice.postal_code
  ].filter(Boolean).join(', ');

  let siteName = invoice.site_name || invoice.site || '';
  if (!siteName && (invoice.notes || invoice.client_notes)) {
    const noteStr = `${invoice.notes || ''} ${invoice.client_notes || ''}`;
    const mNote = noteStr.match(/(?:Site\s*name\s*:\s*-?|Site\s*:\s*-?)\s*([^,\n\r]+)/i);
    if (mNote) siteName = mNote[1].trim();
  }
  if (!siteName && rawClientAddress) {
    const mAddr = rawClientAddress.match(/(?:Site\s*name\s*:\s*-?|Site\s*:\s*-?)\s*([^,\n\r]+)/i);
    if (mAddr) siteName = mAddr[1].trim();
  }

  // Clean address by stripping any embedded "Site name: ..." or "Site: ..."
  const clientAddress = rawClientAddress
    .replace(/(?:^|\n|\r|,|\s)*(?:Site\s*name\s*:\s*-?|Site\s*:\s*-?)[^\n\r]+/gi, '')
    .trim()
    .replace(/^[,-\s]+|[,-\s]+$/g, '')
    .trim();

  const clientGst = invoice.client_gst || invoice.gst_number || 'N/A';

  // RCM
  const isRcm = Boolean(invoice.is_rcm_applicable);

  // Math & Line items
  const guardsCount = invoice.guards_count || invoice.employee_count || 1;
  const guardsFormatted = String(guardsCount).padStart(2, '0');

  // Days
  let billingDays = 30;
  if (invoice.billing_period_start && invoice.billing_period_end) {
    const s = new Date(invoice.billing_period_start);
    const e = new Date(invoice.billing_period_end);
    billingDays = Math.max(1, Math.ceil((e - s) / (1000 * 60 * 60 * 24)) + 1);
  }
  const totalDays = invoice.total_duty_days || invoice.duty_days_worked || (guardsCount * billingDays);

  const subtotal = parseFloat(invoice.amount_subtotal) || 0;
  const finalAmount = parseFloat(invoice.final_amount) || 0;

  let monthlyRateVal = invoice.monthly_rate || 0;
  let ratePerDayVal = invoice.rate_per_day || 0;

  if (!ratePerDayVal && totalDays > 0 && subtotal > 0) {
    ratePerDayVal = subtotal / totalDays;
  }
  if (!monthlyRateVal && ratePerDayVal > 0) {
    monthlyRateVal = ratePerDayVal * 31;
  }

  const perDayRateDisplay = monthlyRateVal > 0 ? `${Math.round(monthlyRateVal)}/-` : (subtotal > 0 ? `${Math.round(subtotal)}/-` : '');
  const rateDisplay = ratePerDayVal > 0 ? parseFloat(ratePerDayVal).toFixed(2) : (subtotal > 0 && totalDays > 0 ? (subtotal / totalDays).toFixed(2) : '');

  const particularText = invoice.particular || 'Security Guard';
  const hsnCode = invoice.hsn_code || '998525';

  const displayItems = (() => {
    if (invoice.bill_items) {
      try {
        const arr = typeof invoice.bill_items === 'string' ? JSON.parse(invoice.bill_items) : invoice.bill_items;
        if (Array.isArray(arr) && arr.length > 0) return arr;
      } catch (_) {}
    }
    return [{
      particular: particularText,
      monthly_rate: monthlyRateVal,
      guards_count: guardsCount,
      rate_per_day: ratePerDayVal,
      hsn_code: hsnCode,
      total_duty_days: totalDays,
      amount: subtotal
    }];
  })();

  const amountInWords = numberToIndianWords(finalAmount);

  const getAmtScaleClass = (valStr, isBold = false) => {
    const len = String(valStr || '').length;
    if (len > 12) return 'text-[9.5px] sm:text-[11px]';
    if (len > 9) return 'text-[11px] sm:text-xs';
    return isBold ? 'text-xs sm:text-sm font-bold' : 'text-xs sm:text-sm';
  };

  // Actions
  const handlePrint = () => {
    window.print();
  };

  const handleDownloadPDF = () => {
    const token = localStorage.getItem('token') || sessionStorage.getItem('token');
    const url = `${getApiBaseUrl()}/invoices/${invoice.id}/pdf${token ? `?token=${token}` : ''}`;
    window.open(url, '_blank');
  };

  const handleCancelInvoice = async () => {
    const confirmed = await confirmDialog({
      title: 'Cancel Bill',
      message: `Are you sure you want to cancel invoice ${invoice.invoice_number}? This marks the bill as cancelled and clears payment due.`,
      confirmText: 'Yes, Cancel Bill',
      variant: 'danger'
    });
    if (!confirmed) return;

    try {
      await api.post(`/invoices/${invoice.id}/cancel`);
      toast.success(`Invoice ${invoice.invoice_number} cancelled`);
      if (onCancelled) onCancelled();
      onClose();
    } catch (err) {
      toast.error(err.response?.data?.message || err.message || 'Failed to cancel invoice');
    }
  };

  const isCancelled = invoice.status === 'cancelled';

  // Shared bill markup, rendered once for the on-screen preview and once
  // (via portal) for print — keeping both perfectly in sync, including the logo.
  const renderBillDocument = () => (
    <div className="w-full max-w-[780px] mx-auto relative bg-white print:flex print:flex-col print:flex-1 print:min-h-0 print:w-full print:max-w-full">
      {/* Cancelled Watermark */}
      {isCancelled && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-20">
          <span className="text-7xl md:text-8xl font-black text-red-500/20 border-8 border-red-500/25 rounded-2xl px-8 py-4 -rotate-12 select-none uppercase tracking-widest">
            CANCELLED
          </span>
        </div>
      )}

      {/* Top Company Header (Logo, Maroon Title, Black Address/Phone/Mobile/Email, Blue GST/PAN) */}
      <div className="mb-3.5">
        <div className="flex items-center justify-between gap-2 text-xs sm:text-sm font-bold text-[#1a365d] tracking-wide mb-3.5">
          <span>{agencyGst}</span>
          <span>{agencyPan}</span>
        </div>
        <div className={effectiveLogoUrl ? 'grid grid-cols-[112px_1fr_16px] items-center gap-3 pt-1.5' : 'text-center pt-1.5'}>
          {effectiveLogoUrl && (
            <div className="flex items-center justify-start">
              <img src={effectiveLogoUrl} alt="Agency Logo" className="h-24 sm:h-28 w-auto max-w-full object-contain shrink-0" />
            </div>
          )}
          <div className="text-center min-w-0 space-y-1.5 pt-1">
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-wide text-[#B2282B] font-serif uppercase leading-tight">
              {agencyName}
            </h1>
            <p className="text-[11px] sm:text-xs text-black font-normal leading-snug">
              {agencyAddress}
            </p>
            <p className="flex flex-wrap items-center justify-center gap-x-6 gap-y-0.5 text-[11px] sm:text-xs text-black font-normal leading-snug">
              <span>{agencyMobile}</span>
              <span>{agencyEmail}</span>
            </p>
          </div>
          {effectiveLogoUrl && <div aria-hidden="true" />}
        </div>
      </div>

      {/* Boxed Grid Layout - Exact 62% / 38% Column Alignment Across All Sections */}
      <div className="border border-black bg-white print:flex print:flex-col print:flex-1 print:min-h-0">
        {/* Row 1: PARTY NAME & INVOICE BILL */}
        <div className="flex flex-row border-b border-black font-bold">
          <div className="w-[62%] py-2 px-2.5 text-xs sm:text-sm border-r border-black uppercase tracking-wider text-slate-800">
            PARTY NAME
          </div>
          <div className="w-[38%] py-2 px-2 text-xs sm:text-sm text-center uppercase tracking-wider">
            INVOICE BILL
          </div>
        </div>

        {/* Row 2: Client Name (Left) & RCM BILL (Right) */}
        <div className="flex flex-row border-b border-black font-bold min-h-[42px]">
          <div className="w-[62%] py-3 px-2.5 border-r border-black flex items-center">
            <h2 className="text-sm sm:text-base font-bold text-black leading-snug">
              {clientName.endsWith('.') ? clientName : `${clientName}.`}
            </h2>
          </div>
          <div className="w-[38%] py-3 px-2 flex items-center justify-center text-center">
            <div className="text-sm sm:text-base font-extrabold tracking-wider">
              RCM BILL &nbsp;&nbsp; {isRcm ? 'YES' : 'NO'}
            </div>
          </div>
        </div>

        {/* Row 3: Client Address & Site Name (Left) & INVOICE NO. (Right) */}
        <div className="flex flex-row border-b border-black min-h-[54px]">
          <div className="w-[62%] py-2.5 px-2.5 border-r border-black flex flex-col justify-center space-y-1.5 text-xs text-slate-800 leading-snug">
            <div>{clientAddress || '—'}</div>
            {siteName && (
              <div className="font-bold text-black">
                Site name: - <span className="font-semibold">{siteName}</span>
              </div>
            )}
          </div>
          <div className="w-[38%] py-2.5 px-3 flex items-center font-bold text-xs sm:text-sm uppercase tracking-tight">
            INVOICE NO. {invoice.invoice_number}
          </div>
        </div>

        {/* Row 4: GST No (Left) | Bill Date (Right) */}
        <div className="flex flex-row border-b border-black font-bold text-xs sm:text-sm min-h-[40px]">
          <div className="w-[62%] py-3 px-2.5 border-r border-black flex items-center">
            <div className="uppercase tracking-tight">
              GST NO. {clientGst}
            </div>
          </div>
          <div className="w-[38%] py-3 px-3 flex items-center">
            <div className="uppercase tracking-tight">
              BILL DATE: - {billDate}
            </div>
          </div>
        </div>

        {/* Items Table Header */}
        <div className="flex flex-row border-b border-black text-center text-[11px] sm:text-xs font-bold bg-white">
          <div className="w-[5%] py-2 px-1 border-r border-black flex items-center justify-center">No.</div>
          <div className="w-[27%] py-2 px-1 border-r border-black flex items-center justify-center">Particular</div>
          <div className="w-[12%] py-2 px-1 border-r border-black flex flex-col justify-center leading-tight">
            <span>Monthly</span>
            <span>Rate</span>
          </div>
          <div className="w-[8%] py-2 px-1 border-r border-black flex items-center justify-center">No.of</div>
          <div className="w-[10%] py-2 px-1 border-r border-black flex flex-col justify-center leading-tight">
            <span>Per Day</span>
            <span>Rate</span>
          </div>
          <div className="w-[11%] py-2 px-1 border-r border-black flex flex-col justify-center leading-tight">
            <span>HSN</span>
            <span>CODE</span>
          </div>
          <div className="w-[11%] py-2 px-1 border-r border-black flex flex-col justify-center leading-tight">
            <span>Total</span>
            <span>Day</span>
          </div>
          <div className="w-[16%] py-2 px-1 flex items-center justify-center">Amount</div>
        </div>

        {/* Items Table Data Rows */}
        <div className={`flex flex-col text-xs sm:text-sm print:flex-1 print:min-h-0 ${displayItems.length <= 4 ? 'min-h-[140px] sm:min-h-[160px]' : ''}`}>
          {displayItems.map((it, idx) => {
            const m = parseFloat(it.monthly_rate);
            const r = parseFloat(it.rate_per_day);
            const amt = parseFloat(it.amount) || 0;
            const amtStr = amt.toFixed(2);
            const amtClass = getAmtScaleClass(amtStr, true);

            return (
              <div key={idx} className="flex flex-row min-h-[26px] sm:min-h-[28px] items-stretch border-b border-black/20 last:border-b-0 print-avoid-break">
                <div className="w-[5%] py-1 px-1 text-center border-r border-black flex items-center justify-center font-medium">
                  {String(idx + 1).padStart(2, '0')}
                </div>
                <div className="w-[27%] py-1 px-2 text-left border-r border-black flex items-center font-medium truncate">
                  {it.particular || 'Security Guard'}
                </div>
                <div className="w-[12%] py-1 px-1 text-center border-r border-black flex items-center justify-center font-medium">
                  {m > 0 ? `${Math.round(m)}/-` : ''}
                </div>
                <div className="w-[8%] py-1 px-1 text-center border-r border-black flex items-center justify-center font-medium">
                  {String(it.guards_count || 1).padStart(2, '0')}
                </div>
                <div className="w-[10%] py-1 px-1 text-center border-r border-black flex items-center justify-center font-medium tabular-nums">
                  {r > 0 ? r.toFixed(2) : ''}
                </div>
                <div className="w-[11%] py-1 px-1 text-center border-r border-black flex items-center justify-center font-medium">
                  {it.hsn_code || '998525'}
                </div>
                <div className="w-[11%] py-1 px-1 text-center border-r border-black flex items-center justify-center font-medium tabular-nums">
                  {it.total_duty_days ?? ''}
                </div>
                <div className={`w-[16%] py-1 pr-2 pl-1 text-right flex items-center justify-end tabular-nums truncate ${amtClass}`}>
                  {amtStr}
                </div>
              </div>
            );
          })}

          {/* Continuous vertical column dividers filling remaining table space */}
          <div className={`flex flex-row flex-1 ${displayItems.length <= 4 ? 'min-h-[50px]' : 'min-h-[16px]'}`}>
            <div className="w-[5%] border-r border-black"></div>
            <div className="w-[27%] border-r border-black"></div>
            <div className="w-[12%] border-r border-black"></div>
            <div className="w-[8%] border-r border-black"></div>
            <div className="w-[10%] border-r border-black"></div>
            <div className="w-[11%] border-r border-black"></div>
            <div className="w-[11%] border-r border-black"></div>
            <div className="w-[16%]"></div>
          </div>
        </div>

        {/* Bottom Section: Bank Details (Left 62%) & Totals Table (Right 38%) */}
        <div className="flex flex-row border-t border-black print-avoid-break">
          {/* Left: Bank Details with proper clearance so IFSC Code never touches the line */}
          <div className="w-[62%] border-r border-black p-3 sm:p-3.5 text-xs sm:text-[13px] leading-tight flex flex-col justify-start space-y-1.5">
            <p className="font-bold">Bank Details:-</p>
            <p className="font-bold">NAME:- {bankAccountName}</p>
            <p className="font-bold">A/c No. {bankAccountNo}</p>
            <p className="font-bold">Bank Name :- {bankName}</p>
            <p className="font-bold pb-1.5">IFSC Code:- {bankIfsc}</p>
          </div>

          {/* Right: Totals Mini-Table with vertical & horizontal dividers */}
          <div className="w-[38%] flex flex-col text-xs sm:text-sm">
            {/* TOTAL */}
            <div className="flex-1 flex flex-row border-b border-black font-bold items-stretch min-h-[30px]">
              <div style={{ width: '57.895%' }} className="pl-2 border-r border-black flex items-center">TOTAL</div>
              <div style={{ width: '42.105%' }} className={`pr-2 text-right tabular-nums truncate flex items-center justify-end ${getAmtScaleClass(subtotal.toFixed(2), true)}`}>
                {subtotal.toFixed(2)}
              </div>
            </div>

            {/* SGST */}
            <div className="flex-1 flex flex-row border-b border-black font-bold items-stretch min-h-[26px]">
              <div style={{ width: '57.895%' }} className="pl-2 border-r border-black flex items-center">{invoice.tax_type === 'igst' ? 'IGST \u00A0 18%' : 'SGST \u00A0 9%'}</div>
              <div style={{ width: '42.105%' }} className={`pr-2 text-right tabular-nums truncate flex items-center justify-end ${getAmtScaleClass(invoice.sgst_amount || invoice.igst_amount, true)}`}>
                {!isRcm && invoice.tax_type === 'cgst_sgst' && invoice.sgst_amount > 0 
                  ? parseFloat(invoice.sgst_amount).toFixed(2) 
                  : (invoice.tax_type === 'igst' && invoice.igst_amount > 0 ? parseFloat(invoice.igst_amount).toFixed(2) : '')}
              </div>
            </div>

            {/* CGST */}
            <div className="flex-1 flex flex-row border-b border-black font-bold items-stretch min-h-[26px]">
              <div style={{ width: '57.895%' }} className="pl-2 border-r border-black flex items-center">CGST &nbsp; 9%</div>
              <div style={{ width: '42.105%' }} className={`pr-2 text-right tabular-nums truncate flex items-center justify-end ${getAmtScaleClass(invoice.cgst_amount, true)}`}>
                {!isRcm && invoice.tax_type === 'cgst_sgst' && invoice.cgst_amount > 0 ? parseFloat(invoice.cgst_amount).toFixed(2) : ''}
              </div>
            </div>

            {/* GROUND TOTAL */}
            <div className="flex-1 flex flex-row font-bold text-xs sm:text-sm items-stretch min-h-[28px] bg-slate-50/50">
              <div style={{ width: '57.895%' }} className="pl-2 border-r border-black flex items-center uppercase tracking-tight">GROUND TOTAL</div>
              <div style={{ width: '42.105%' }} className={`pr-2 text-right tabular-nums font-extrabold flex items-center justify-end ${getAmtScaleClass(finalAmount.toFixed(2), true)}`}>
                {finalAmount.toFixed(2)}
              </div>
            </div>
          </div>
        </div>

        {/* Amount in Words: Full-Width Row Bounded By Horizontal Lines (Exact Benchmark Layout) */}
        <div className="border-t border-black py-2.5 px-2.5 sm:px-3 text-xs sm:text-sm font-bold leading-snug print-avoid-break">
          <span>Rs in word:-</span> {amountInWords}
        </div>
      </div>

      {/* Footer Notes & Sign Off (Outside Below Box) */}
      <div className="flex justify-between items-center text-xs sm:text-sm font-bold mt-1.5 px-1 text-black print-avoid-break">
        <div>
          Note:- Subject to Ahmedabad Jurisdiction Only.
        </div>
        <div className="text-right">
          For, {agencyName}
        </div>
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm overflow-y-auto animate-fade-in print:hidden">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-4xl my-auto overflow-hidden flex flex-col max-h-[96vh]">
        {/* Top Header / Action Toolbar (Hidden during Print) */}
        <div className="px-6 py-3.5 bg-slate-800 text-white flex flex-wrap items-center justify-between gap-3 shrink-0 print:hidden">
          <div className="flex items-center gap-3">
            <span className="font-bold text-base tracking-wide flex items-center gap-2">
              Bill Preview: {invoice.invoice_number}
            </span>
            {isCancelled && (
              <span className="bg-red-500 text-white text-xs font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                Cancelled
              </span>
            )}
            {isRcm && (
              <span className="bg-amber-400 text-slate-900 text-xs font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                RCM Bill
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrint}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold rounded-lg shadow-sm transition-colors cursor-pointer"
            >
              <Printer className="w-4 h-4" /> Print Bill
            </button>
            <button
              type="button"
              onClick={handleDownloadPDF}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded-lg shadow-sm transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4" /> PDF
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                if (onEdit) onEdit(invoice);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold rounded-lg shadow-sm transition-colors cursor-pointer"
            >
              <Edit className="w-4 h-4" /> Edit
            </button>
            {!isCancelled && (
              <button
                type="button"
                onClick={handleCancelInvoice}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-rose-700 hover:bg-rose-600 text-white text-xs font-semibold rounded-lg shadow-sm transition-colors cursor-pointer"
              >
                <XCircle className="w-4 h-4" /> Cancel Bill
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1 text-slate-300 hover:text-white rounded-lg hover:bg-slate-700 transition-colors ml-2"
              title="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* On-screen preview */}
        <div className="p-4 sm:p-8 overflow-y-auto flex-1 bg-white text-black font-sans select-text">
          {renderBillDocument()}
        </div>
      </div>

      {/* Print-only copy, portaled outside #root so hiding #root at print time
          leaves exactly one clean, normally-flowing copy on the page (fixes
          both the oversized/misaligned print layout and the multi-page
          duplication caused by printing descendants of a position:fixed modal). */}
      {typeof document !== 'undefined' && createPortal(
        <div className="hidden print:block bg-white">
          <style dangerouslySetInnerHTML={{ __html: `
            @media print {
              #root { display: none !important; }
              @page { size: A4; margin: 10mm; }
              html, body {
                margin: 0 !important;
                padding: 0 !important;
                background: #fff !important;
                -webkit-print-color-adjust: exact;
                print-color-adjust: exact;
              }
              .print-avoid-break {
                break-inside: avoid !important;
                page-break-inside: avoid !important;
              }
            }
          `}} />
          <div className="p-0 print:flex print:flex-col print:min-h-[273mm]">
            {renderBillDocument()}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
