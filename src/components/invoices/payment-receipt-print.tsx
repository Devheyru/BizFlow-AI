"use client";

import React, { useEffect } from "react";
import { Printer, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatCalendarDate } from "@/lib/invoices/formatters";
import {
  formatExactCurrency,
  formatPaymentMethodLabel,
} from "@/lib/invoices/print-formatters";
import type { PaymentReceipt } from "@/types/invoices";

export interface PaymentReceiptPrintProps {
  receipt: PaymentReceipt;
  onClose?: () => void;
}

/**
 * Immutable Single-Payment Receipt Print View (`T050`, `FR-038`, `FR-023`, `AC-04`, `SEC-010`).
 *
 * CRITICAL INVARIANT: Always displays the payment's persisted `payment.balanceAfterPayment`
 * snapshot, NEVER the invoice's later live `outstandingBalance`. Subsequent payments on the
 * same invoice must never alter an earlier receipt's historical balance-after-payment value.
 */
export function PaymentReceiptPrint({
  receipt,
  onClose,
}: PaymentReceiptPrintProps) {
  const { payment, invoice, organization } = receipt;
  const currency = invoice.currency || organization.currency || "USD";
  const isReversed = payment.status === "reversed";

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
      className="payment-receipt-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 print:p-0 print:bg-white print:static print:inset-auto"
      role="dialog"
      aria-modal="true"
      aria-label={`Payment Receipt ${payment.paymentNumber}`}
    >
      <div className="payment-receipt-shell relative flex max-h-[90vh] w-full max-w-lg flex-col rounded-xl bg-white shadow-2xl dark:bg-zinc-900 print:shadow-none print:max-w-none print:w-full print:max-h-none print:h-auto print:rounded-none">
        {/* Interactive Modal Controls (Hidden in Print) */}
        <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4 dark:border-zinc-800 print:hidden">
          <div className="flex items-center gap-2">
            <Printer className="h-5 w-5 text-gray-700 dark:text-zinc-300" />
            <span className="font-semibold text-gray-900 dark:text-zinc-100">
              Payment Receipt — {payment.paymentNumber}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={handlePrint} className="gap-1.5">
              <Printer className="h-4 w-4" />
              Print Receipt
            </Button>
            {onClose && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClose}
                aria-label="Close payment receipt"
                className="h-8 w-8 p-0 text-gray-500 hover:text-gray-900 dark:hover:text-zinc-100"
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        {/* Printable Receipt Content */}
        <div className="payment-receipt-scroll flex-1 overflow-y-auto bg-gray-100 p-6 dark:bg-zinc-950 print:bg-white print:p-0 print:overflow-visible">
          <article
            id="payment-receipt-print-area"
            className="mx-auto w-full max-w-md bg-white text-black p-6 shadow-md print:shadow-none print:max-w-none print:p-6 space-y-5 border border-gray-200 print:border-0"
          >
            {/* Reversed Status Notice */}
            {isReversed && (
              <div className="rounded border border-red-400 bg-red-50 px-3 py-2 text-center text-xs font-bold uppercase tracking-wider text-red-800 print:border-black print:bg-white print:text-black">
                PAYMENT REVERSED (VOID RECEIPT)
              </div>
            )}

            {/* Organization Metadata */}
            <header className="text-center border-b border-dashed border-gray-400 pb-4 space-y-1">
              <h2 className="text-lg font-bold uppercase tracking-tight text-black">
                {organization.name}
              </h2>
              {organization.address && (
                <p className="text-xs text-gray-700 print:text-black whitespace-pre-line">
                  {organization.address}
                </p>
              )}
              {organization.phone && (
                <p className="text-xs text-gray-700 print:text-black">
                  Tel: {organization.phone}
                </p>
              )}
              {organization.email && (
                <p className="text-xs text-gray-700 print:text-black">
                  {organization.email}
                </p>
              )}
              {organization.taxId && (
                <p className="text-xs text-gray-700 print:text-black">
                  Tax ID: {organization.taxId}
                </p>
              )}
              <p className="pt-2 text-xs font-bold uppercase tracking-widest text-black">
                Official Payment Receipt
              </p>
            </header>

            {/* Payment Receipt Details */}
            <section className="space-y-2 text-xs border-b border-dashed border-gray-400 pb-4">
              <div className="flex justify-between gap-4">
                <span className="text-gray-600 print:text-black">Receipt Number</span>
                <span className="font-mono font-bold text-black">
                  {payment.paymentNumber}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-gray-600 print:text-black">Payment Date</span>
                <span className="font-medium text-black">
                  {formatCalendarDate(payment.paymentDate)}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-gray-600 print:text-black">Payment Method</span>
                <span className="font-medium text-black">
                  {formatPaymentMethodLabel(payment.paymentMethod)}
                </span>
              </div>
              {payment.referenceNo && (
                <div className="flex justify-between gap-4">
                  <span className="text-gray-600 print:text-black">Reference</span>
                  <span className="font-mono font-medium text-black">
                    {payment.referenceNo}
                  </span>
                </div>
              )}
              <div className="flex justify-between gap-4">
                <span className="text-gray-600 print:text-black">Status</span>
                <span className="font-semibold uppercase text-black">
                  {isReversed ? "Reversed" : "Recorded"}
                </span>
              </div>
              {isReversed && payment.reversalReason && (
                <div className="pt-1 text-[11px] text-red-800 print:text-black">
                  Reversal Reason: {payment.reversalReason}
                </div>
              )}
            </section>

            {/* Linked Invoice & Customer Snapshot */}
            <section className="space-y-1.5 text-xs border-b border-dashed border-gray-400 pb-4">
              <div className="flex justify-between gap-4">
                <span className="text-gray-600 print:text-black">Invoice Number</span>
                <span className="font-mono font-semibold text-black">
                  {invoice.invoiceNumber ?? "—"}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-gray-600 print:text-black">Customer</span>
                <span className="font-medium text-black text-right">
                  {invoice.customerNameSnapshot}
                </span>
              </div>
              {invoice.customerEmailSnapshot && (
                <div className="flex justify-between gap-4">
                  <span className="text-gray-600 print:text-black">Customer Email</span>
                  <span className="text-black text-right">
                    {invoice.customerEmailSnapshot}
                  </span>
                </div>
              )}
              {invoice.customerPhoneSnapshot && (
                <div className="flex justify-between gap-4">
                  <span className="text-gray-600 print:text-black">Customer Phone</span>
                  <span className="text-black text-right">
                    {invoice.customerPhoneSnapshot}
                  </span>
                </div>
              )}
            </section>

            {/* Immutable Payment Financial Snapshot */}
            <section className="space-y-2 text-sm border-b border-dashed border-gray-400 pb-4">
              <div className="flex justify-between items-baseline">
                <span className="text-xs text-gray-700 print:text-black">
                  Invoice Total
                </span>
                <span className="text-xs tabular-nums text-black">
                  {formatExactCurrency(invoice.totalAmount, currency)}
                </span>
              </div>
              <div className="flex justify-between items-baseline font-bold">
                <span className="text-black">Amount Paid</span>
                <span
                  data-testid="receipt-amount-paid"
                  className="tabular-nums text-base text-black"
                >
                  {formatExactCurrency(payment.amount, currency)}
                </span>
              </div>
              <div className="flex justify-between items-baseline rounded bg-gray-50 px-2.5 py-2 border border-gray-200 print:bg-white print:border-black">
                <span className="text-xs font-semibold text-black">
                  Balance After Payment
                </span>
                <span
                  data-testid="receipt-balance-after-payment"
                  className="tabular-nums font-bold text-black"
                >
                  {formatExactCurrency(payment.balanceAfterPayment, currency)}
                </span>
              </div>
            </section>

            {/* Payment Notes & Footer */}
            {payment.notes && (
              <section className="text-xs text-gray-700 print:text-black">
                <p className="font-semibold uppercase text-[10px] tracking-wider">Notes</p>
                <p className="whitespace-pre-wrap mt-0.5">{payment.notes}</p>
              </section>
            )}

            <footer className="text-center text-[11px] text-gray-600 print:text-black space-y-1">
              <p className="font-semibold text-black">Thank you for your payment.</p>
              <p>
                This immutable receipt reflects the invoice balance recorded at payment
                settlement.
              </p>
            </footer>
          </article>
        </div>
      </div>

      {/* Dedicated Print Media Styles */}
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
          header:not(#payment-receipt-print-area *),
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
          .payment-receipt-overlay,
          .payment-receipt-shell,
          .payment-receipt-scroll {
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
          #payment-receipt-print-area {
            margin: 0 auto !important;
            max-width: 140mm !important;
            box-shadow: none !important;
            break-inside: avoid;
            page-break-inside: avoid;
          }
        }
      `}</style>
    </div>
  );
}
