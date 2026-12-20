"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, Info, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { reverseInvoicePaymentAction } from "@/actions/invoice-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { formatCurrency } from "@/lib/inventory/formatters";
import { formatCalendarDate, generateClientUuid } from "@/lib/invoices/formatters";
import { reverseInvoicePaymentSchema } from "@/lib/validations/invoice-schemas";
import type {
  InvoicePaymentMethod,
  InvoicePaymentRecord,
  ReverseInvoicePaymentResult,
} from "@/types/invoices";

export interface ReversePaymentDialogProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  payment: InvoicePaymentRecord | null;
  invoiceNumber: string | null;
  currency: string;
  onSuccess: (result: ReverseInvoicePaymentResult) => void;
}

function formatMethodLabel(method: InvoicePaymentMethod): string {
  switch (method) {
    case "cash":
      return "Cash";
    case "card":
      return "Card";
    case "bank_transfer":
      return "Bank Transfer";
    case "other":
      return "Other";
  }
}

export function ReversePaymentDialog({
  isOpen,
  onClose,
  slug,
  payment,
  invoiceNumber,
  currency,
  onSuccess,
}: ReversePaymentDialogProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const [reason, setReason] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  // Preserve exact idempotency UUID across retries of identical (payment.id, trimmedReason).
  const idempotencyStateRef = useRef<{ fingerprint: string; key: string } | null>(null);

  const paymentId = payment?.id ?? "";

  useEffect(() => {
    if (!isOpen) return;
    setReason("");
    setIsSubmitting(false);
    setErrorBanner(null);
    setFieldErrors({});
    idempotencyStateRef.current = null;
  }, [isOpen, paymentId]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen || !payment) {
    return null;
  }

  const trimmedLen = reason.trim().length;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting || !payment) return;

    setErrorBanner(null);
    setFieldErrors({});

    const trimmedReason = reason.trim();
    const fingerprint = JSON.stringify([payment.id, trimmedReason]);
    let idempotencyKey: string;
    if (
      idempotencyStateRef.current &&
      idempotencyStateRef.current.fingerprint === fingerprint
    ) {
      idempotencyKey = idempotencyStateRef.current.key;
    } else {
      idempotencyKey = generateClientUuid();
      idempotencyStateRef.current = { fingerprint, key: idempotencyKey };
    }

    const parsed = reverseInvoicePaymentSchema.safeParse({
      paymentId: payment.id,
      reason: trimmedReason,
      idempotencyKey,
    });

    if (!parsed.success) {
      const flat = parsed.error.flatten();
      setFieldErrors(flat.fieldErrors);
      setErrorBanner(
        flat.formErrors[0] ||
          Object.values(flat.fieldErrors)[0]?.[0] ||
          "Please enter a valid reversal reason (3–255 characters)."
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await reverseInvoicePaymentAction(slug, parsed.data);
      if (!res.success) {
        setErrorBanner(res.error.message);
        if (res.error.details) {
          setFieldErrors(res.error.details);
        }
        setIsSubmitting(false);
        return;
      }

      idempotencyStateRef.current = null;
      setIsSubmitting(false);
      invalidateOrgQueries();
      onSuccess(res.data);
      onClose();
    } catch {
      setErrorBanner(
        "A network or unexpected error occurred while reversing this payment. You can safely retry."
      );
      setIsSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="reverse-payment-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-lg rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-2xl overflow-hidden">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <div className="rounded-lg bg-amber-50 dark:bg-amber-950/40 p-2 text-amber-700 dark:text-amber-400">
              <RotateCcw className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="reverse-payment-modal-title"
                className="text-lg font-semibold text-gray-900 dark:text-zinc-50"
              >
                Reverse Payment Record
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400 font-mono mt-0.5">
                {payment.paymentNumber} · {invoiceNumber ?? "Invoice"}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close reverse payment dialog"
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="p-6 space-y-4">
          {/* Selected Payment Summary */}
          <div className="rounded-lg border border-gray-200 dark:border-zinc-800 bg-gray-50/80 dark:bg-zinc-950/60 p-4 grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <span className="text-gray-500 dark:text-zinc-400 block">Payment Amount</span>
              <span className="font-semibold text-gray-900 dark:text-zinc-100 tabular-nums mt-0.5 block">
                {formatCurrency(payment.amount, currency)}
              </span>
            </div>
            <div>
              <span className="text-gray-500 dark:text-zinc-400 block">Method & Date</span>
              <span className="font-medium text-gray-900 dark:text-zinc-100 mt-0.5 block">
                {formatMethodLabel(payment.paymentMethod)} ·{" "}
                {formatCalendarDate(payment.paymentDate)}
              </span>
            </div>
            <div>
              <span className="text-gray-500 dark:text-zinc-400 block">Reference</span>
              <span className="font-mono text-gray-700 dark:text-zinc-300 mt-0.5 block">
                {payment.referenceNo || "—"}
              </span>
            </div>
          </div>

          {/* Mandatory Internal Billing-Ledger Correction Disclosure (FR-022, T046) */}
          <div className="rounded-lg border border-blue-200 bg-blue-50/80 p-3.5 text-xs sm:text-sm text-blue-900 dark:border-blue-900/50 dark:bg-blue-950/30 dark:text-blue-200 flex items-start gap-2.5">
            <Info className="h-4 w-4 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
            <div className="space-y-1">
              <p className="font-semibold">Internal Billing-Ledger Correction Only</p>
              <p>
                Reversing marks <span className="font-mono">{payment.paymentNumber}</span> as{" "}
                <strong>Reversed</strong> and restores{" "}
                <strong className="tabular-nums">{formatCurrency(payment.amount, currency)}</strong>{" "}
                to the invoice balance for audit accuracy. It does not issue an external bank
                refund, card payout, or POS cash drawer disbursement.
              </p>
            </div>
          </div>

          {errorBanner && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs sm:text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 flex items-start gap-2"
            >
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{errorBanner}</span>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1">
              <label
                htmlFor="reverse-payment-reason-input"
                className="block text-xs font-medium text-gray-700 dark:text-zinc-300"
              >
                Reversal Reason <span className="text-red-500">*</span>
              </label>
              <span className="text-[11px] text-gray-400 tabular-nums">
                {trimmedLen}/255
              </span>
            </div>
            <textarea
              id="reverse-payment-reason-input"
              rows={3}
              maxLength={255}
              value={reason}
              disabled={isSubmitting}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why this payment entry is being reversed (3–255 characters)..."
              aria-invalid={Boolean(fieldErrors.reason)}
              className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-amber-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            />
            {fieldErrors.reason && (
              <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                {fieldErrors.reason[0]}
              </p>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-200 dark:border-zinc-800">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isSubmitting}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={isSubmitting}
              isLoading={isSubmitting}
              className="bg-amber-600 hover:bg-amber-700 text-white"
            >
              {isSubmitting ? "Reversing Payment..." : "Confirm Reversal"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
