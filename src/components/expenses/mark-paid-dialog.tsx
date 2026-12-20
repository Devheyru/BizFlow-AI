"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, CreditCard, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { markExpensePaidAction } from "@/actions/expense-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { generateClientUuid } from "@/lib/invoices/formatters";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import { markExpensePaidSchema } from "@/lib/validations/expense-schemas";
import type { ExpenseListItem, ExpenseRecord, MarkExpensePaidResult } from "@/types/expenses";
import type { InvoicePaymentMethod } from "@/types/invoices";

export interface MarkPaidDialogProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  expense: Pick<
    ExpenseRecord | ExpenseListItem,
    "id" | "expenseNumber" | "title" | "totalAmount" | "currency" | "paymentStatus" | "lifecycleStatus"
  > | null;
  defaultPaymentDate: string;
  onSuccess: (result: MarkExpensePaidResult) => void | Promise<void>;
}

const METHODS: Array<{ value: InvoicePaymentMethod; label: string }> = [
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "other", label: "Other" },
];

export function MarkPaidDialog({
  isOpen,
  onClose,
  slug,
  expense,
  defaultPaymentDate,
  onSuccess,
}: MarkPaidDialogProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const [paymentDate, setPaymentDate] = useState(defaultPaymentDate);
  const [paymentMethod, setPaymentMethod] = useState<InvoicePaymentMethod>("bank_transfer");
  const [referenceNo, setReferenceNo] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  const idempotencyStateRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const expenseId = expense?.id ?? "";

  useEffect(() => {
    if (!isOpen) return;
    setPaymentDate(defaultPaymentDate);
    setPaymentMethod("bank_transfer");
    setReferenceNo("");
    setIsSubmitting(false);
    setErrorBanner(null);
    setFieldErrors({});
    idempotencyStateRef.current = null;
  }, [isOpen, expenseId, defaultPaymentDate]);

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

  if (!isOpen || !expense) return null;

  const isNonCash = paymentMethod !== "cash";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting || !expense) return;

    setErrorBanner(null);
    setFieldErrors({});

    const cleanRef = referenceNo.trim() || null;
    const fingerprint = JSON.stringify([expense.id, paymentDate, paymentMethod, cleanRef]);
    const idempotencyKey =
      idempotencyStateRef.current?.fingerprint === fingerprint
        ? idempotencyStateRef.current.key
        : generateClientUuid();
    idempotencyStateRef.current = { fingerprint, key: idempotencyKey };

    const parsed = markExpensePaidSchema.safeParse({
      expenseId: expense.id,
      paymentDate,
      paymentMethod,
      referenceNo: cleanRef,
      idempotencyKey,
    });

    if (!parsed.success) {
      setFieldErrors(parsed.error.flatten().fieldErrors as Record<string, string[]>);
      setErrorBanner(parsed.error.issues[0]?.message || "Invalid settlement details.");
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await markExpensePaidAction(slug, parsed.data);
      if (!res.success) {
        setErrorBanner(res.error.message);
        if (res.error.details) setFieldErrors(res.error.details);
        return;
      }
      invalidateOrgQueries();
      await onSuccess(res.data);
      onClose();
    } catch {
      setErrorBanner("An unexpected error occurred while marking the expense as paid.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Mark Expense Paid ${expense.expenseNumber}`}
    >
      <div className="relative w-full max-w-md rounded-xl bg-white dark:bg-zinc-900 shadow-2xl border border-gray-200 dark:border-zinc-800 p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <CreditCard className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
                Mark Expense as Paid
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                {expense.expenseNumber} · {expense.title}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close mark paid dialog"
            className="h-8 w-8 p-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="rounded-lg bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900/50 px-3.5 py-2.5 flex items-center justify-between text-xs">
          <span className="text-emerald-900 dark:text-emerald-200 font-medium">
            Settlement Amount
          </span>
          <span className="text-sm font-bold text-emerald-900 dark:text-emerald-100 tabular-nums">
            {formatExactCurrency(expense.totalAmount, expense.currency)}
          </span>
        </div>

        {errorBanner && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900/50 dark:bg-red-950/30 p-3 text-xs text-red-700 dark:text-red-300 flex items-center gap-2"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{errorBanner}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor="mark-paid-date" className="text-xs font-medium">
              Payment Date *
            </Label>
            <Input
              id="mark-paid-date"
              type="date"
              value={paymentDate}
              onChange={(e) => setPaymentDate(e.target.value)}
              disabled={isSubmitting}
              required
            />
            {fieldErrors.paymentDate?.[0] && (
              <p className="text-xs text-red-600">{fieldErrors.paymentDate[0]}</p>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor="mark-paid-method" className="text-xs font-medium">
              Payment Method *
            </Label>
            <select
              id="mark-paid-method"
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value as InvoicePaymentMethod)}
              disabled={isSubmitting}
              className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs"
            >
              {METHODS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <Label htmlFor="mark-paid-ref" className="text-xs font-medium">
              Reference Number {isNonCash ? "*" : "(optional)"}
            </Label>
            <Input
              id="mark-paid-ref"
              value={referenceNo}
              onChange={(e) => setReferenceNo(e.target.value)}
              placeholder={isNonCash ? "Required e.g. BANK-4410" : "Optional receipt #"}
              maxLength={120}
              disabled={isSubmitting}
              required={isNonCash}
            />
            {fieldErrors.referenceNo?.[0] && (
              <p className="text-xs text-red-600">{fieldErrors.referenceNo[0]}</p>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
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
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  Confirming...
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5 mr-1.5" />
                  Confirm Paid
                </>
              )}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
