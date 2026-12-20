"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Banknote, CreditCard, Landmark, Wallet, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { recordInvoicePaymentAction } from "@/actions/invoice-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { formatCurrency } from "@/lib/inventory/formatters";
import {
  getAuthoritativeCurrencyExponent,
  toScaledBigInt,
} from "@/lib/invoices/financial-calc";
import { generateClientUuid } from "@/lib/invoices/formatters";
import { recordInvoicePaymentSchemaForCurrency } from "@/lib/validations/invoice-schemas";
import type {
  InvoicePaymentMethod,
  RecordInvoicePaymentResult,
} from "@/types/invoices";

export interface InvoicePaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  invoiceId: string;
  invoiceNumber: string;
  currency: string;
  totalAmount: number;
  paidAmount: number;
  outstandingBalance: number;
  defaultPaymentDate: string;
  onSuccess: (result: RecordInvoicePaymentResult) => void;
}

const PAYMENT_METHOD_OPTIONS: Array<{
  value: InvoicePaymentMethod;
  label: string;
}> = [
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "other", label: "Other" },
];

export function InvoicePaymentModal({
  isOpen,
  onClose,
  slug,
  invoiceId,
  invoiceNumber,
  currency,
  totalAmount,
  paidAmount,
  outstandingBalance,
  defaultPaymentDate,
  onSuccess,
}: InvoicePaymentModalProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const decimals = useMemo(() => getAuthoritativeCurrencyExponent(currency), [currency]);
  const amountStep = decimals === 0 ? "1" : decimals === 3 ? "0.001" : decimals === 4 ? "0.0001" : "0.01";

  const [paymentMethod, setPaymentMethod] = useState<InvoicePaymentMethod>("bank_transfer");
  const [amountRaw, setAmountRaw] = useState<string>(String(outstandingBalance));
  const [paymentDate, setPaymentDate] = useState<string>(defaultPaymentDate);
  const [referenceNo, setReferenceNo] = useState<string>("");
  const [notes, setNotes] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  // Preserve exact UUID for retries of the same logical submission; rotate on material input changes.
  const idempotencyStateRef = useRef<{ fingerprint: string; key: string } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setPaymentMethod("bank_transfer");
    setAmountRaw(String(outstandingBalance));
    setPaymentDate(defaultPaymentDate);
    setReferenceNo("");
    setNotes("");
    setErrorBanner(null);
    setFieldErrors({});
    setIsSubmitting(false);
    idempotencyStateRef.current = null;
  }, [isOpen, outstandingBalance, defaultPaymentDate]);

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

  const parsedEnteredAmount = Number(amountRaw.trim());
  const previewAmount =
    amountRaw.trim() !== "" && Number.isFinite(parsedEnteredAmount) && parsedEnteredAmount >= 0
      ? parsedEnteredAmount
      : 0;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting) return;

    setErrorBanner(null);
    setFieldErrors({});

    const trimmedAmount = amountRaw.trim();
    const numericAmount = trimmedAmount === "" ? Number.NaN : Number(trimmedAmount);
    const trimmedRef = referenceNo.trim();
    const trimmedNotes = notes.trim();
    const normalizedRef = trimmedRef.length > 0 ? trimmedRef : null;
    const normalizedNotes = trimmedNotes.length > 0 ? trimmedNotes : null;

    const fingerprint = JSON.stringify([
      invoiceId,
      paymentMethod,
      trimmedAmount,
      paymentDate,
      normalizedRef ?? "",
      normalizedNotes ?? "",
    ]);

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

    const candidate = {
      invoiceId,
      paymentMethod,
      amount: numericAmount,
      paymentDate,
      referenceNo: normalizedRef,
      notes: normalizedNotes,
      idempotencyKey,
    };

    const parsed = recordInvoicePaymentSchemaForCurrency(currency).safeParse(candidate);
    if (!parsed.success) {
      const flat = parsed.error.flatten();
      setFieldErrors(flat.fieldErrors);
      setErrorBanner(
        flat.formErrors[0] ||
          Object.values(flat.fieldErrors)[0]?.[0] ||
          "Please fix the payment details below."
      );
      return;
    }

    // Precision-safe scaled integer overpayment check (UX guard; server FOR UPDATE RPC remains authoritative).
    try {
      const enteredScaled = toScaledBigInt(parsed.data.amount, decimals);
      const balanceScaled = toScaledBigInt(outstandingBalance, decimals);
      if (enteredScaled > balanceScaled) {
        const msg = `Payment amount exceeds the remaining balance of ${formatCurrency(
          outstandingBalance,
          currency
        )}.`;
        setFieldErrors({ amount: [msg] });
        setErrorBanner(msg);
        return;
      }
    } catch {
      const msg = "Invalid payment amount precision.";
      setFieldErrors({ amount: [msg] });
      setErrorBanner(msg);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await recordInvoicePaymentAction(slug, parsed.data);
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
        "A network or unexpected error occurred while recording the payment. You can safely retry."
      );
      setIsSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="record-payment-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-lg rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-2xl overflow-hidden">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-zinc-800">
          <div>
            <h2
              id="record-payment-modal-title"
              className="text-lg font-semibold text-gray-900 dark:text-zinc-50"
            >
              Record Invoice Payment
            </h2>
            <p className="text-xs text-gray-500 dark:text-zinc-400 font-mono mt-0.5">
              {invoiceNumber}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close payment modal"
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="p-6 space-y-5">
          {/* Authoritative Financial Context */}
          <div className="rounded-lg border border-gray-200 dark:border-zinc-800 bg-gray-50/80 dark:bg-zinc-950/60 p-4 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div>
              <span className="text-gray-500 dark:text-zinc-400 block">Invoice Total</span>
              <span className="font-semibold text-gray-900 dark:text-zinc-100 tabular-nums mt-0.5 block">
                {formatCurrency(totalAmount, currency)}
              </span>
            </div>
            <div>
              <span className="text-gray-500 dark:text-zinc-400 block">Total Paid</span>
              <span className="font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums mt-0.5 block">
                {formatCurrency(paidAmount, currency)}
              </span>
            </div>
            <div>
              <span className="text-gray-500 dark:text-zinc-400 block">Remaining Due</span>
              <span className="font-bold text-amber-700 dark:text-amber-400 tabular-nums mt-0.5 block">
                {formatCurrency(outstandingBalance, currency)}
              </span>
            </div>
            <div>
              <span className="text-gray-500 dark:text-zinc-400 block">Entering</span>
              <span className="font-bold text-blue-700 dark:text-blue-400 tabular-nums mt-0.5 block">
                {formatCurrency(previewAmount, currency)}
              </span>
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

          {/* Method & Amount */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="payment-method-select"
                className="block text-xs font-medium text-gray-700 dark:text-zinc-300 mb-1"
              >
                Payment Method <span className="text-red-500">*</span>
              </label>
              <div className="relative">
                <select
                  id="payment-method-select"
                  value={paymentMethod}
                  disabled={isSubmitting}
                  onChange={(e) => setPaymentMethod(e.target.value as InvoicePaymentMethod)}
                  className="w-full h-10 rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                >
                  {PAYMENT_METHOD_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              {fieldErrors.paymentMethod && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                  {fieldErrors.paymentMethod[0]}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="payment-amount-input"
                className="block text-xs font-medium text-gray-700 dark:text-zinc-300 mb-1"
              >
                Amount ({currency}) <span className="text-red-500">*</span>
              </label>
              <Input
                id="payment-amount-input"
                type="number"
                step={amountStep}
                min="0"
                value={amountRaw}
                disabled={isSubmitting}
                onChange={(e) => setAmountRaw(e.target.value)}
                aria-invalid={Boolean(fieldErrors.amount)}
              />
              {fieldErrors.amount && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                  {fieldErrors.amount[0]}
                </p>
              )}
            </div>
          </div>

          {/* Date & Reference */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="payment-date-input"
                className="block text-xs font-medium text-gray-700 dark:text-zinc-300 mb-1"
              >
                Payment Date <span className="text-red-500">*</span>
              </label>
              <Input
                id="payment-date-input"
                type="date"
                value={paymentDate}
                disabled={isSubmitting}
                onChange={(e) => setPaymentDate(e.target.value)}
                aria-invalid={Boolean(fieldErrors.paymentDate)}
              />
              {fieldErrors.paymentDate && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                  {fieldErrors.paymentDate[0]}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="payment-reference-input"
                className="block text-xs font-medium text-gray-700 dark:text-zinc-300 mb-1"
              >
                Reference Number{" "}
                {paymentMethod === "cash" ? (
                  <span className="text-gray-400 font-normal">(Optional)</span>
                ) : (
                  <span className="text-red-500">*</span>
                )}
              </label>
              <Input
                id="payment-reference-input"
                type="text"
                maxLength={120}
                value={referenceNo}
                disabled={isSubmitting}
                placeholder={
                  paymentMethod === "cash"
                    ? "Optional cash voucher / receipt #"
                    : "e.g. TXN-984312"
                }
                onChange={(e) => setReferenceNo(e.target.value)}
                aria-invalid={Boolean(fieldErrors.referenceNo)}
              />
              {fieldErrors.referenceNo && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                  {fieldErrors.referenceNo[0]}
                </p>
              )}
            </div>
          </div>

          {/* Notes */}
          <div>
            <label
              htmlFor="payment-notes-input"
              className="block text-xs font-medium text-gray-700 dark:text-zinc-300 mb-1"
            >
              Notes <span className="text-gray-400 font-normal">(Optional, max 500 chars)</span>
            </label>
            <textarea
              id="payment-notes-input"
              rows={2}
              maxLength={500}
              value={notes}
              disabled={isSubmitting}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Payment memo or reconciliation details..."
              className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            />
            {fieldErrors.notes && (
              <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                {fieldErrors.notes[0]}
              </p>
            )}
          </div>

          {/* Selected method hint */}
          <div className="flex items-center gap-2 text-[11px] text-gray-500 dark:text-zinc-400">
            {paymentMethod === "cash" ? (
              <Banknote className="h-3.5 w-3.5 shrink-0" />
            ) : paymentMethod === "card" ? (
              <CreditCard className="h-3.5 w-3.5 shrink-0" />
            ) : paymentMethod === "bank_transfer" ? (
              <Landmark className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Wallet className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>
              {paymentMethod === "cash"
                ? "Cash payments do not require a reference number."
                : "Non-cash payments require an organization-unique active reference number."}
            </span>
          </div>

          {/* Actions */}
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
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {isSubmitting ? "Recording Payment..." : "Record Payment"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
