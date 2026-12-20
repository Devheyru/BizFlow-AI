"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, Ban, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cancelInvoiceAction } from "@/actions/invoice-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { formatCurrency } from "@/lib/inventory/formatters";
import { generateClientUuid } from "@/lib/invoices/formatters";
import { cancelInvoiceSchema } from "@/lib/validations/invoice-schemas";
import type { CancelInvoiceResult } from "@/types/invoices";

export interface CancelInvoiceDialogProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  invoiceId: string;
  invoiceNumber: string | null;
  hasActivePayments: boolean;
  paidAmount: number;
  currency: string;
  onSuccess: (result: CancelInvoiceResult) => void;
}

export function CancelInvoiceDialog({
  isOpen,
  onClose,
  slug,
  invoiceId,
  invoiceNumber,
  hasActivePayments,
  paidAmount,
  currency,
  onSuccess,
}: CancelInvoiceDialogProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const [reason, setReason] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  // Preserve exact idempotency UUID across retries of identical (invoiceId, trimmedReason).
  const idempotencyStateRef = useRef<{ fingerprint: string; key: string } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setReason("");
    setIsSubmitting(false);
    setErrorBanner(null);
    setFieldErrors({});
    idempotencyStateRef.current = null;
  }, [isOpen, invoiceId]);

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

  if (!isOpen) {
    return null;
  }

  const trimmedLen = reason.trim().length;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting || hasActivePayments) return;

    setErrorBanner(null);
    setFieldErrors({});

    const trimmedReason = reason.trim();
    const fingerprint = JSON.stringify([invoiceId, trimmedReason]);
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

    const parsed = cancelInvoiceSchema.safeParse({
      invoiceId,
      reason: trimmedReason,
      idempotencyKey,
    });

    if (!parsed.success) {
      const flat = parsed.error.flatten();
      setFieldErrors(flat.fieldErrors);
      setErrorBanner(
        flat.formErrors[0] ||
          Object.values(flat.fieldErrors)[0]?.[0] ||
          "Please enter a valid cancellation reason (3–255 characters)."
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await cancelInvoiceAction(slug, parsed.data);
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
        "A network or unexpected error occurred while cancelling the invoice. You can safely retry."
      );
      setIsSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="cancel-invoice-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-lg rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-2xl overflow-hidden">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <div className="rounded-lg bg-red-50 dark:bg-red-950/40 p-2 text-red-600 dark:text-red-400">
              <Ban className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="cancel-invoice-modal-title"
                className="text-lg font-semibold text-gray-900 dark:text-zinc-50"
              >
                Cancel Issued Invoice
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400 font-mono mt-0.5">
                {invoiceNumber ?? invoiceId}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close cancel invoice dialog"
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="p-6 space-y-4">
          {hasActivePayments ? (
            <div
              role="alert"
              className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-xs sm:text-sm text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200 flex items-start gap-2.5"
            >
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" />
              <div className="space-y-1">
                <p className="font-semibold">Cannot Cancel Invoice with Active Payments</p>
                <p>
                  Invoices with active recorded payments (
                  <strong className="tabular-nums">{formatCurrency(paidAmount, currency)}</strong>
                  ) cannot be cancelled. Reverse all active payments in the Payment History
                  table first before cancelling this invoice.
                </p>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-gray-200 bg-gray-50/80 p-3.5 text-xs sm:text-sm text-gray-700 dark:border-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-300">
              Cancelling permanently transitions{" "}
              <span className="font-mono font-semibold">{invoiceNumber ?? "this invoice"}</span> to{" "}
              <strong>Cancelled</strong> while retaining its invoice number and full audit history.
              This action cannot be undone.
            </div>
          )}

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
                htmlFor="cancel-invoice-reason-input"
                className="block text-xs font-medium text-gray-700 dark:text-zinc-300"
              >
                Cancellation Reason <span className="text-red-500">*</span>
              </label>
              <span className="text-[11px] text-gray-400 tabular-nums">
                {trimmedLen}/255
              </span>
            </div>
            <textarea
              id="cancel-invoice-reason-input"
              rows={3}
              maxLength={255}
              value={reason}
              disabled={isSubmitting || hasActivePayments}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why this issued invoice is being cancelled (3–255 characters)..."
              aria-invalid={Boolean(fieldErrors.reason)}
              className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-red-500 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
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
              Close
            </Button>
            <Button
              type="submit"
              variant="destructive"
              size="sm"
              disabled={isSubmitting || hasActivePayments}
              isLoading={isSubmitting}
            >
              {isSubmitting ? "Cancelling Invoice..." : "Confirm Cancellation"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
