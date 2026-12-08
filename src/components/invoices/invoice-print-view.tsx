"use client";

import React, { useEffect } from "react";
import { Printer, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatCalendarDate, getInvoiceStatusBadge } from "@/lib/invoices/formatters";
import {
  compareExactDecimals,
  formatExactCurrency,
  formatPaymentMethodLabel,
  formatQuantityNumber,
  formatRatePercent,
  sumExactDecimalsToScale4String,
} from "@/lib/invoices/print-formatters";
import type { InvoiceDetail } from "@/types/invoices";

export interface InvoicePrintViewProps {
  detail: InvoiceDetail;
  canViewPayments?: boolean;
  onClose?: () => void;
}

/**
 * Browser `@media print` A4/Letter invoice view (`T049`, `FR-036`, `FR-037`, `SEC-010`).
 * Renders organization metadata, captured customer snapshot, itemized line breakdown,
 * discounts, taxes, payments, notes, and instructions matching persisted DB state verbatim.
 */
export function InvoicePrintView({
  detail,
  canViewPayments = false,
  onClose,
}: InvoicePrintViewProps) {
  const { invoice, organization, items, payments } = detail;
  const currency = invoice.currency || organization.currency || "USD";
  const sortedItems = [...items].sort((a, b) => a.sortOrder - b.sortOrder);
  const lineDiscountsTotal = sumExactDecimalsToScale4String(
    sortedItems.map((item) => item.lineDiscountAmount),
    "item.lineDiscountAmount"
  );
  const statusMeta = getInvoiceStatusBadge(invoice.status);
  const displayNumber = invoice.invoiceNumber ?? "DRAFT INVOICE";
  const showDraftBanner = invoice.status === "draft";
  const showCancelledBanner = invoice.status === "cancelled";

  useEffect(() => {
    if (!onClose) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const handlePrint = () => {
    window.print();
  };

  return (
    <div
      className="invoice-print-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 print:p-0 print:bg-white print:static print:inset-auto"
      role="dialog"
      aria-modal="true"
      aria-label={`Printable Invoice ${displayNumber}`}
    >
      <div className="invoice-print-shell relative flex max-h-[92vh] w-full max-w-4xl flex-col rounded-xl bg-white shadow-2xl dark:bg-zinc-900 print:shadow-none print:max-w-none print:w-full print:max-h-none print:h-auto print:rounded-none">
        {/* Interactive Modal Controls (Hidden when printing) */}
        <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4 dark:border-zinc-800 print:hidden">
          <div className="flex items-center gap-2">
            <Printer className="h-5 w-5 text-gray-700 dark:text-zinc-300" />
            <span className="font-semibold text-gray-900 dark:text-zinc-100">
              Invoice Print Preview — {displayNumber}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={handlePrint} className="gap-1.5">
              <Printer className="h-4 w-4" />
              Print
            </Button>
            {onClose && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClose}
                aria-label="Close invoice print preview"
                className="h-8 w-8 p-0 text-gray-500 hover:text-gray-900 dark:hover:text-zinc-100"
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        {/* Scrollable Sheet Wrapper */}
        <div className="invoice-print-scroll flex-1 overflow-y-auto bg-gray-100 p-6 dark:bg-zinc-950 print:bg-white print:p-0 print:overflow-visible">
          <article
            id="invoice-print-area"
            className="mx-auto w-full max-w-[210mm] bg-white text-black p-8 sm:p-10 shadow-md print:shadow-none print:p-0 print:max-w-none print:bg-white print:text-black space-y-6"
          >
            {/* Draft / Cancelled Banner */}
            {(showDraftBanner || showCancelledBanner) && (
              <div
                className={`rounded border px-3 py-2 text-center text-xs font-bold uppercase tracking-widest ${
                  showCancelledBanner
                    ? "border-red-400 bg-red-50 text-red-800 print:border-black print:bg-white print:text-black"
                    : "border-amber-400 bg-amber-50 text-amber-800 print:border-black print:bg-white print:text-black"
                }`}
              >
                {showCancelledBanner ? "CANCELLED INVOICE" : "DRAFT PREVIEW — NOT AN OFFICIAL ISSUED INVOICE"}
              </div>
            )}

            {/* Organization & Invoice Header */}
            <header className="invoice-print-block flex flex-col sm:flex-row sm:items-start justify-between gap-6 border-b border-gray-300 pb-5">
              <div className="space-y-1">
                <h2 className="text-xl font-bold tracking-tight text-black">
                  {organization.name}
                </h2>
                {organization.address && (
                  <p className="text-xs text-gray-700 print:text-black whitespace-pre-line">
                    {organization.address}
                  </p>
                )}
                {organization.phone && (
                  <p className="text-xs text-gray-700 print:text-black">
                    Phone: {organization.phone}
                  </p>
                )}
                {organization.email && (
                  <p className="text-xs text-gray-700 print:text-black">
                    Email: {organization.email}
                  </p>
                )}
                {organization.taxId && (
                  <p className="text-xs text-gray-700 print:text-black font-medium">
                    Tax ID: {organization.taxId}
                  </p>
                )}
              </div>

              <div className="sm:text-right space-y-1">
                <p className="text-2xl font-bold tracking-tight text-black">INVOICE</p>
                <p className="font-mono text-sm font-semibold text-black">
                  {displayNumber}
                </p>
                <p className="text-xs text-gray-700 print:text-black">
                  Status:{" "}
                  <strong className="uppercase">{statusMeta.label}</strong>
                  {invoice.isOverdue ? " · OVERDUE" : ""}
                </p>
                <p className="text-xs text-gray-700 print:text-black">
                  Issue Date: {formatCalendarDate(invoice.issueDate)}
                </p>
                <p className="text-xs text-gray-700 print:text-black">
                  Due Date: {formatCalendarDate(invoice.dueDate)}
                </p>
                <p className="text-xs text-gray-700 print:text-black">
                  Currency: {currency}
                </p>
              </div>
            </header>

            {/* Bill To Snapshot & Balance Callout */}
            <section className="invoice-print-block grid grid-cols-1 sm:grid-cols-2 gap-6">
              <div className="space-y-1">
                <p className="text-[11px] font-bold uppercase tracking-wider text-gray-600 print:text-black">
                  Bill To
                </p>
                <p className="text-sm font-semibold text-black">
                  {invoice.customerNameSnapshot}
                </p>
                {invoice.customerEmailSnapshot && (
                  <p className="text-xs text-gray-700 print:text-black">
                    {invoice.customerEmailSnapshot}
                  </p>
                )}
                {invoice.customerPhoneSnapshot && (
                  <p className="text-xs text-gray-700 print:text-black">
                    {invoice.customerPhoneSnapshot}
                  </p>
                )}
              </div>

              <div className="sm:text-right border border-gray-300 rounded p-3 bg-gray-50 print:bg-white">
                <p className="text-[11px] font-bold uppercase tracking-wider text-gray-600 print:text-black">
                  Balance Due
                </p>
                <p className="text-xl font-bold text-black tabular-nums mt-0.5">
                  {formatExactCurrency(invoice.outstandingBalance, currency)}
                </p>
                <p className="text-[11px] text-gray-600 print:text-black tabular-nums">
                  Total: {formatExactCurrency(invoice.totalAmount, currency)}
                </p>
              </div>
            </section>

            {/* Line Items Table */}
            <section>
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-y border-gray-400 bg-gray-100 print:bg-gray-100 text-left">
                    <th className="py-2 px-2 font-semibold text-black">#</th>
                    <th className="py-2 px-2 font-semibold text-black">Description</th>
                    <th className="py-2 px-2 text-right font-semibold text-black">Qty</th>
                    <th className="py-2 px-2 text-right font-semibold text-black">
                      Unit Price
                    </th>
                    <th className="py-2 px-2 text-right font-semibold text-black">
                      Discount
                    </th>
                    <th className="py-2 px-2 text-right font-semibold text-black">Tax</th>
                    <th className="py-2 px-2 text-right font-semibold text-black">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {sortedItems.map((item, idx) => (
                    <tr key={item.id} className="invoice-print-row align-top">
                      <td className="py-2 px-2 text-gray-600 print:text-black">
                        {idx + 1}
                      </td>
                      <td className="py-2 px-2 text-black">
                        <div className="font-medium">{item.description}</div>
                        {item.skuSnapshot && (
                          <div className="font-mono text-[10px] text-gray-600 print:text-black">
                            SKU: {item.skuSnapshot}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums text-black whitespace-nowrap">
                        {formatQuantityNumber(item.quantity)}
                        {item.unitOfMeasureSnapshot
                          ? ` ${item.unitOfMeasureSnapshot}`
                          : ""}
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums text-black whitespace-nowrap">
                        {formatExactCurrency(item.unitPrice, currency)}
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums text-black whitespace-nowrap">
                        {formatExactCurrency(item.lineDiscountAmount, currency)}
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums text-black whitespace-nowrap">
                        {invoice.isTaxExempt
                          ? "Exempt"
                          : item.isTaxable
                          ? formatExactCurrency(item.allocatedTaxAmount, currency)
                          : "Non-Tax"}
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums font-semibold text-black whitespace-nowrap">
                        {formatExactCurrency(item.totalPrice, currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            {/* Totals Breakdown */}
            <section className="invoice-print-block flex justify-end">
              <div className="w-full sm:w-80 space-y-1.5 text-xs border-t border-gray-300 pt-3">
                <div className="flex justify-between">
                  <span className="text-gray-700 print:text-black">Subtotal</span>
                  <span className="tabular-nums font-medium text-black">
                    {formatExactCurrency(invoice.subtotal, currency)}
                  </span>
                </div>
                {compareExactDecimals(lineDiscountsTotal, "0", "lineDiscountsTotal") >
                  0 && (
                  <div className="flex justify-between">
                    <span className="text-gray-700 print:text-black">
                      Line Discounts (incl.)
                    </span>
                    <span className="tabular-nums text-black">
                      -{formatExactCurrency(lineDiscountsTotal, currency)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-gray-700 print:text-black">
                    Invoice Discount
                  </span>
                  <span className="tabular-nums text-black">
                    {compareExactDecimals(
                      invoice.invoiceDiscountAmount,
                      "0",
                      "invoice.invoiceDiscountAmount"
                    ) > 0
                      ? `-${formatExactCurrency(
                          invoice.invoiceDiscountAmount,
                          currency
                        )}`
                      : formatExactCurrency("0", currency)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-700 print:text-black">Taxable Amount</span>
                  <span className="tabular-nums text-black">
                    {formatExactCurrency(invoice.taxableAmount, currency)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-700 print:text-black">
                    {invoice.isTaxExempt
                      ? "Tax (Tax Exempt)"
                      : `${invoice.taxName || "Tax"} (${formatRatePercent(
                          invoice.taxRate
                        )}%${invoice.isTaxInclusive ? " Incl." : ""})`}
                  </span>
                  <span className="tabular-nums text-black">
                    {formatExactCurrency(invoice.taxAmount, currency)}
                  </span>
                </div>
                <div className="flex justify-between border-t border-gray-400 pt-1.5 font-bold text-sm text-black">
                  <span>Total</span>
                  <span className="tabular-nums">
                    {formatExactCurrency(invoice.totalAmount, currency)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-700 print:text-black">Paid to Date</span>
                  <span className="tabular-nums text-black">
                    {formatExactCurrency(invoice.paidAmount, currency)}
                  </span>
                </div>
                <div className="flex justify-between border-t border-gray-400 pt-1.5 font-bold text-sm text-black">
                  <span>Balance Due</span>
                  <span className="tabular-nums">
                    {formatExactCurrency(invoice.outstandingBalance, currency)}
                  </span>
                </div>
              </div>
            </section>

            {/* Payment History Summary (when permitted and non-empty) */}
            {canViewPayments && payments.length > 0 && (
              <section className="invoice-print-block space-y-2 border-t border-gray-300 pt-4">
                <h3 className="text-xs font-bold uppercase tracking-wider text-gray-700 print:text-black">
                  Payments Recorded
                </h3>
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-gray-300 text-left">
                      <th className="py-1.5 pr-2 font-semibold">Receipt #</th>
                      <th className="py-1.5 px-2 font-semibold">Date</th>
                      <th className="py-1.5 px-2 font-semibold">Method</th>
                      <th className="py-1.5 px-2 font-semibold">Reference</th>
                      <th className="py-1.5 px-2 font-semibold">Status</th>
                      <th className="py-1.5 px-2 text-right font-semibold">Amount</th>
                      <th className="py-1.5 pl-2 text-right font-semibold">
                        Balance After
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200">
                    {payments.map((pmt) => (
                      <tr key={pmt.id}>
                        <td className="py-1.5 pr-2 font-mono">{pmt.paymentNumber}</td>
                        <td className="py-1.5 px-2">
                          {formatCalendarDate(pmt.paymentDate)}
                        </td>
                        <td className="py-1.5 px-2">
                          {formatPaymentMethodLabel(pmt.paymentMethod)}
                        </td>
                        <td className="py-1.5 px-2 font-mono">
                          {pmt.referenceNo || "—"}
                        </td>
                        <td className="py-1.5 px-2 uppercase">
                          {pmt.status === "reversed" ? "Reversed" : "Recorded"}
                        </td>
                        <td className="py-1.5 px-2 text-right tabular-nums">
                          {formatExactCurrency(pmt.amount, currency)}
                        </td>
                        <td className="py-1.5 pl-2 text-right tabular-nums font-medium">
                          {formatExactCurrency(pmt.balanceAfterPayment, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {/* Notes, Payment Instructions & Cancellation */}
            {(invoice.notes ||
              invoice.paymentInstructions ||
              (invoice.status === "cancelled" && invoice.cancellationReason)) && (
              <footer className="invoice-print-block space-y-3 border-t border-gray-300 pt-4 text-xs text-gray-800 print:text-black">
                {invoice.status === "cancelled" && invoice.cancellationReason && (
                  <div>
                    <p className="font-bold uppercase text-red-800 print:text-black">
                      Cancellation Reason
                    </p>
                    <p className="whitespace-pre-wrap">{invoice.cancellationReason}</p>
                  </div>
                )}
                {invoice.notes && (
                  <div>
                    <p className="font-bold uppercase tracking-wider text-[11px]">Notes</p>
                    <p className="whitespace-pre-wrap">{invoice.notes}</p>
                  </div>
                )}
                {invoice.paymentInstructions && (
                  <div>
                    <p className="font-bold uppercase tracking-wider text-[11px]">
                      Payment Instructions
                    </p>
                    <p className="whitespace-pre-wrap">{invoice.paymentInstructions}</p>
                  </div>
                )}
              </footer>
            )}
          </article>
        </div>
      </div>

      {/* Dedicated A4/Letter Print Media Rules */}
      <style>{`
        @media print {
          html,
          body {
            margin: 0 !important;
            padding: 0 !important;
            background: white !important;
            color: black !important;
            height: auto !important;
            overflow: visible !important;
          }
          body > div > header,
          header:not(#invoice-print-area *),
          nav,
          aside {
            display: none !important;
          }
          main {
            padding: 0 !important;
            margin: 0 !important;
            max-width: none !important;
            width: 100% !important;
          }
          .invoice-print-overlay,
          .invoice-print-shell,
          .invoice-print-scroll {
            position: static !important;
            display: block !important;
            max-height: none !important;
            height: auto !important;
            overflow: visible !important;
            padding: 0 !important;
            margin: 0 !important;
            width: 100% !important;
            box-shadow: none !important;
          }
          #invoice-print-area {
            margin: 0 !important;
            padding: 12mm !important;
            width: 100% !important;
            max-width: none !important;
            box-shadow: none !important;
          }
          .invoice-print-block,
          .invoice-print-row {
            break-inside: avoid;
            page-break-inside: avoid;
          }
        }
      `}</style>
    </div>
  );
}
