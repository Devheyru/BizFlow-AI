"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowRightLeft, Info, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { correctPaidExpenseAction } from "@/actions/expense-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { getCurrencyExponent } from "@/lib/inventory/formatters";
import { generateClientUuid } from "@/lib/invoices/formatters";
import {
  formatExactCurrency,
  sumExactDecimalsToScale4String,
} from "@/lib/invoices/print-formatters";
import { correctPaidExpenseSchemaForCurrency } from "@/lib/validations/expense-schemas";
import type {
  CorrectPaidExpenseResult,
  ExpenseCategory,
  ExpenseRecord,
} from "@/types/expenses";
import type { InvoicePaymentMethod } from "@/types/invoices";

export interface CorrectPaidExpenseModalProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  expense: ExpenseRecord | null;
  categories: ExpenseCategory[];
  currency: string;
  defaultDate: string;
  onSuccess: (result: CorrectPaidExpenseResult) => void | Promise<void>;
}

const METHODS: Array<{ value: InvoicePaymentMethod; label: string }> = [
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "other", label: "Other" },
];

export function CorrectPaidExpenseModal({
  isOpen,
  onClose,
  slug,
  expense,
  categories,
  currency,
  defaultDate,
  onSuccess,
}: CorrectPaidExpenseModalProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const activeCategories = useMemo(
    () => categories.filter((c) => c.status === "active"),
    [categories]
  );

  const currencyExponent = getCurrencyExponent(currency);
  const amountStep =
    currencyExponent === 0 ? "1" : `0.${"0".repeat(currencyExponent - 1)}1`;

  const [reason, setReason] = useState("");
  const [title, setTitle] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [netAmountInput, setNetAmountInput] = useState("");
  const [taxAmountInput, setTaxAmountInput] = useState("0");
  const [expenseDate, setExpenseDate] = useState(defaultDate);
  const [payeeName, setPayeeName] = useState("");
  const [description, setDescription] = useState("");
  const [paymentDate, setPaymentDate] = useState(defaultDate);
  const [paymentMethod, setPaymentMethod] = useState<InvoicePaymentMethod>("bank_transfer");
  const [referenceNo, setReferenceNo] = useState("");

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  const idempotencyStateRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const wasOpenRef = useRef(false);
  const loadedExpenseIdRef = useRef<string>("");
  const expenseId = expense?.id ?? "";

  useEffect(() => {
    if (!isOpen || !expense) {
      wasOpenRef.current = false;
      loadedExpenseIdRef.current = "";
      return;
    }
    if (wasOpenRef.current && loadedExpenseIdRef.current === expense.id) {
      return;
    }
    wasOpenRef.current = true;
    loadedExpenseIdRef.current = expense.id;

    setReason("");
    setTitle(expense.title);
    setCategoryId(
      activeCategories.some((c) => c.id === expense.categoryId)
        ? expense.categoryId
        : activeCategories[0]?.id ?? ""
    );
    setNetAmountInput(String(expense.netAmount));
    setTaxAmountInput(String(expense.taxAmount));
    setExpenseDate(expense.expenseDate);
    setPayeeName(expense.payeeName ?? "");
    setDescription(expense.description ?? "");
    setPaymentDate(expense.paymentDate ?? defaultDate);
    setPaymentMethod(expense.paymentMethod ?? "bank_transfer");
    setReferenceNo(expense.referenceNo ?? "");
    setIsSubmitting(false);
    setErrorBanner(null);
    setFieldErrors({});
    idempotencyStateRef.current = null;
  }, [isOpen, expenseId, expense, activeCategories, defaultDate]);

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

  const previewTotal = useMemo(() => {
    const cleanNet = netAmountInput.trim();
    const cleanTax = taxAmountInput.trim() === "" ? "0" : taxAmountInput.trim();
    if (!cleanNet) return null;
    try {
      const sum = sumExactDecimalsToScale4String([cleanNet, cleanTax], "replacement total");
      return formatExactCurrency(sum, currency, "replacement total");
    } catch {
      return null;
    }
  }, [netAmountInput, taxAmountInput, currency]);

  if (!isOpen || !expense) return null;

  const isEligible =
    expense.lifecycleStatus === "active" && expense.paymentStatus === "paid";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting || !expense || !isEligible) return;

    setErrorBanner(null);
    setFieldErrors({});

    const parsedNet = netAmountInput.trim() === "" ? Number.NaN : Number(netAmountInput);
    const parsedTax = taxAmountInput.trim() === "" ? 0 : Number(taxAmountInput);

    const basePayload = {
      expenseId: expense.id,
      reason: reason.trim(),
      title: title.trim(),
      categoryId,
      netAmount: parsedNet,
      taxAmount: parsedTax,
      expenseDate,
      payeeName: payeeName.trim() || null,
      description: description.trim() || null,
      paymentDate,
      paymentMethod,
      referenceNo: referenceNo.trim() || null,
    };

    const fingerprint = JSON.stringify(basePayload);
    const idempotencyKey =
      idempotencyStateRef.current?.fingerprint === fingerprint
        ? idempotencyStateRef.current.key
        : generateClientUuid();
    idempotencyStateRef.current = { fingerprint, key: idempotencyKey };

    const check = correctPaidExpenseSchemaForCurrency(currency).safeParse({
      ...basePayload,
      idempotencyKey,
    });
    if (!check.success) {
      setFieldErrors(check.error.flatten().fieldErrors as Record<string, string[]>);
      setErrorBanner(
        check.error.issues[0]?.message || "Please verify correction reason and inputs."
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await correctPaidExpenseAction(slug, check.data);
      if (!res.success) {
        setErrorBanner(res.error.message);
        if (res.error.details) setFieldErrors(res.error.details);
        return;
      }
      invalidateOrgQueries();
      await onSuccess(res.data);
      onClose();
    } catch {
      setErrorBanner("An unexpected error occurred while correcting the paid expense.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Correct Paid Expense ${expense.expenseNumber}`}
    >
      <div className="relative flex max-h-[92vh] w-full max-w-2xl flex-col rounded-xl bg-white dark:bg-zinc-900 shadow-2xl border border-gray-200 dark:border-zinc-800">
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-zinc-800 px-6 py-4">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="h-5 w-5 text-blue-600 dark:text-blue-400" />
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
                Correct Paid Expense ({expense.expenseNumber})
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                Original recorded total:{" "}
                <strong className="tabular-nums">
                  {formatExactCurrency(expense.totalAmount, currency)}
                </strong>
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close correct paid expense modal"
            className="h-8 w-8 p-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-4">
          <div className="rounded-lg border border-blue-200 bg-blue-50/70 dark:border-blue-900/50 dark:bg-blue-950/20 p-3.5 text-xs text-blue-900 dark:text-blue-200 flex items-start gap-2.5">
            <Info className="h-4 w-4 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold">
                Audited Linked Replacement (No Financial History Rewrite)
              </p>
              <p>
                This action preserves original expense{" "}
                <span className="font-mono font-semibold">{expense.expenseNumber}</span>{" "}
                and its settlement/attachment history immutably with status{" "}
                <code>corrected</code> (linked via <code>corrected_by_expense_id</code>),
                and inserts a new active replacement record linked via{" "}
                <code>supersedes_expense_id</code>. Active totals count only the
                replacement without issuing external bank refunds.
              </p>
            </div>
          </div>

          {!isEligible && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700"
            >
              Only active paid expenses are eligible for paid expense correction.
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

          <div className="space-y-1">
            <Label htmlFor="correction-reason" className="text-xs font-medium">
              Correction Reason (3–255 characters) *
            </Label>
            <Input
              id="correction-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Typo in paid receipt amount ($500.00 instead of $50.00)"
              maxLength={255}
              disabled={isSubmitting || !isEligible}
              required
            />
            {fieldErrors.reason?.[0] && (
              <p className="text-xs text-red-600">{fieldErrors.reason[0]}</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="corr-title" className="text-xs font-medium">
                Replacement Title *
              </Label>
              <Input
                id="corr-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={255}
                disabled={isSubmitting || !isEligible}
                required
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="corr-category" className="text-xs font-medium">
                Active Category *
              </Label>
              <select
                id="corr-category"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                disabled={isSubmitting || !isEligible}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs"
                required
              >
                <option value="">Select active category...</option>
                {activeCategories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {expense.categoryStatus === "archived" && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  Original category ({expense.categoryName}) is archived; replacement requires an active category.
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <Label htmlFor="corr-net" className="text-xs font-medium">
                Corrected Net ({currency}) *
              </Label>
              <Input
                id="corr-net"
                type="number"
                step={amountStep}
                min="0"
                value={netAmountInput}
                onChange={(e) => setNetAmountInput(e.target.value)}
                disabled={isSubmitting || !isEligible}
                required
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="corr-tax" className="text-xs font-medium">
                Corrected Tax ({currency})
              </Label>
              <Input
                id="corr-tax"
                type="number"
                step={amountStep}
                min="0"
                value={taxAmountInput}
                onChange={(e) => setTaxAmountInput(e.target.value)}
                disabled={isSubmitting || !isEligible}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="corr-date" className="text-xs font-medium">
                Expense Date *
              </Label>
              <Input
                id="corr-date"
                type="date"
                value={expenseDate}
                onChange={(e) => setExpenseDate(e.target.value)}
                disabled={isSubmitting || !isEligible}
                required
              />
            </div>
          </div>

          {previewTotal && (
            <div className="rounded-md bg-gray-50 dark:bg-zinc-800/60 px-3 py-2 flex items-center justify-between text-xs">
              <span className="text-gray-600 dark:text-zinc-400">
                Replacement Total Amount
              </span>
              <span className="font-bold text-gray-900 dark:text-zinc-100 tabular-nums">
                {previewTotal}
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="corr-payee" className="text-xs font-medium">
                Payee Name (optional)
              </Label>
              <Input
                id="corr-payee"
                value={payeeName}
                onChange={(e) => setPayeeName(e.target.value)}
                maxLength={255}
                disabled={isSubmitting || !isEligible}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="corr-desc" className="text-xs font-medium">
                Description (optional)
              </Label>
              <Input
                id="corr-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={1000}
                disabled={isSubmitting || !isEligible}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 border-t border-gray-200 dark:border-zinc-800 pt-3">
            <div className="space-y-1">
              <Label htmlFor="corr-pay-date" className="text-xs font-medium">
                Payment Date *
              </Label>
              <Input
                id="corr-pay-date"
                type="date"
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
                disabled={isSubmitting || !isEligible}
                required
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="corr-pay-method" className="text-xs font-medium">
                Payment Method *
              </Label>
              <select
                id="corr-pay-method"
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as InvoicePaymentMethod)}
                disabled={isSubmitting || !isEligible}
                className="flex h-9 w-full rounded-md border border-input bg-background px-2.5 py-1 text-sm shadow-xs"
              >
                {METHODS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <Label htmlFor="corr-pay-ref" className="text-xs font-medium">
                Reference {paymentMethod !== "cash" ? "*" : "(optional)"}
              </Label>
              <Input
                id="corr-pay-ref"
                value={referenceNo}
                onChange={(e) => setReferenceNo(e.target.value)}
                maxLength={120}
                disabled={isSubmitting || !isEligible}
                required={paymentMethod !== "cash"}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-gray-200 dark:border-zinc-800">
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
              disabled={isSubmitting || !isEligible || reason.trim().length < 3}
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  Creating Replacement...
                </>
              ) : (
                "Confirm Paid Correction"
              )}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
