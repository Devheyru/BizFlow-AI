"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, Ban, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { voidExpenseAction } from "@/actions/expense-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { generateClientUuid } from "@/lib/invoices/formatters";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import { voidExpenseSchema } from "@/lib/validations/expense-schemas";
import type { ExpenseListItem, ExpenseRecord, VoidExpenseResult } from "@/types/expenses";

export interface VoidExpenseDialogProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  expense: Pick<
    ExpenseRecord | ExpenseListItem,
    "id" | "expenseNumber" | "title" | "totalAmount" | "currency" | "paymentStatus" | "lifecycleStatus"
  > | null;
  onSuccess: (result: VoidExpenseResult) => void | Promise<void>;
}

export function VoidExpenseDialog({
  isOpen,
  onClose,
  slug,
  expense,
  onSuccess,
}: VoidExpenseDialogProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const [reason, setReason] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  const idempotencyStateRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const expenseId = expense?.id ?? "";

  useEffect(() => {
    if (!isOpen) return;
    setReason("");
    setIsSubmitting(false);
    setErrorBanner(null);
    setFieldErrors({});
    idempotencyStateRef.current = null;
  }, [isOpen, expenseId]);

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

  const isPaidBlocked = expense.paymentStatus === "paid";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting || !expense || isPaidBlocked) return;

    setErrorBanner(null);
    setFieldErrors({});

    const trimmedReason = reason.trim();
    const fingerprint = JSON.stringify([expense.id, trimmedReason]);
    const idempotencyKey =
      idempotencyStateRef.current?.fingerprint === fingerprint
        ? idempotencyStateRef.current.key
        : generateClientUuid();
    idempotencyStateRef.current = { fingerprint, key: idempotencyKey };

    const parsed = voidExpenseSchema.safeParse({
      expenseId: expense.id,
      reason: trimmedReason,
      idempotencyKey,
    });
    if (!parsed.success) {
      setFieldErrors(parsed.error.flatten().fieldErrors as Record<string, string[]>);
      setErrorBanner(
        parsed.error.issues[0]?.message || "Void reason must be between 3 and 255 characters."
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await voidExpenseAction(slug, parsed.data);
      if (!res.success) {
        setErrorBanner(res.error.message);
        return;
      }
      invalidateOrgQueries();
      await onSuccess(res.data);
      onClose();
    } catch {
      setErrorBanner("An unexpected error occurred while voiding the expense.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Void Expense ${expense.expenseNumber}`}
    >
      <div className="relative w-full max-w-md rounded-xl bg-white dark:bg-zinc-900 shadow-2xl border border-gray-200 dark:border-zinc-800 p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <Ban className="h-5 w-5 text-red-600 dark:text-red-400" />
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
                Void Unpaid Expense
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                {expense.expenseNumber} ·{" "}
                {formatExactCurrency(expense.totalAmount, expense.currency)}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close void expense dialog"
            className="h-8 w-8 p-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {isPaidBlocked ? (
          <div
            role="alert"
            className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/30 p-3.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Paid Expense Cannot Be Voided Directly</p>
              <p className="mt-1">
                Settled expenses cannot be voided via <code>void_expense</code> (`P0087`).
                Close this dialog and choose <strong>Correct Paid Expense</strong> to
                issue an audited replacement record instead.
              </p>
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-red-200 bg-red-50/70 dark:border-red-900/50 dark:bg-red-950/20 p-3 text-xs text-red-900 dark:text-red-200">
            Voiding is permanent. This expense will be excluded from active expense totals,
            and its attachments and record will remain read-only for audit history.
          </div>
        )}

        {errorBanner && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900/50 dark:bg-red-950/30 p-3 text-xs text-red-700 dark:text-red-300 flex items-center gap-2"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{errorBanner}</span>
          </div>
        )}

        {!isPaidBlocked && (
          <form onSubmit={handleSubmit} className="space-y-3.5">
            <div className="space-y-1">
              <Label htmlFor="void-expense-reason" className="text-xs font-medium">
                Void Reason (3–255 characters) *
              </Label>
              <textarea
                id="void-expense-reason"
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Duplicate draft bill entered by mistake"
                maxLength={255}
                disabled={isSubmitting}
                required
                className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs"
              />
              {fieldErrors.reason?.[0] && (
                <p className="text-xs text-red-600">{fieldErrors.reason[0]}</p>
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
                variant="destructive"
                size="sm"
                disabled={isSubmitting || reason.trim().length < 3}
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                    Voiding...
                  </>
                ) : (
                  "Confirm Void"
                )}
              </Button>
            </div>
          </form>
        )}

        {isPaidBlocked && (
          <div className="flex justify-end">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Close
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
