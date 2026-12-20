"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Loader2, Lock, Receipt, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createExpenseAction, updateExpenseAction } from "@/actions/expense-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { getCurrencyExponent } from "@/lib/inventory/formatters";
import { generateClientUuid } from "@/lib/invoices/formatters";
import {
  formatExactCurrency,
  sumExactDecimalsToScale4String,
} from "@/lib/invoices/print-formatters";
import {
  createExpenseSchemaForCurrency,
  updateExpenseSchemaForCurrency,
} from "@/lib/validations/expense-schemas";
import type { ExpenseCategory, ExpenseRecord } from "@/types/expenses";
import type { InvoicePaymentMethod } from "@/types/invoices";

export interface ExpenseFormModalProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  mode: "create" | "edit";
  expense?: ExpenseRecord | null;
  categories: ExpenseCategory[];
  currency: string;
  defaultExpenseDate: string;
  onSuccess: (createdExpenseId?: string) => void | Promise<void>;
}

const PAYMENT_METHOD_OPTIONS: Array<{ value: InvoicePaymentMethod; label: string }> = [
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "other", label: "Other" },
];

export function ExpenseFormModal({
  isOpen,
  onClose,
  slug,
  mode,
  expense,
  categories,
  currency,
  defaultExpenseDate,
  onSuccess,
}: ExpenseFormModalProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const activeCategories = useMemo(
    () => categories.filter((c) => c.status === "active"),
    [categories]
  );

  // Include current category if editing an expense linked to a subsequently archived category
  const selectableCategories = useMemo(() => {
    if (
      mode === "edit" &&
      expense &&
      !activeCategories.some((c) => c.id === expense.categoryId)
    ) {
      return [
        {
          id: expense.categoryId,
          organizationId: expense.organizationId,
          name: `${expense.categoryName} (Archived)`,
          description: null,
          status: expense.categoryStatus,
          isSystemDefault: false,
          createdBy: expense.createdBy,
          createdAt: expense.createdAt,
          updatedAt: expense.updatedAt,
        },
        ...activeCategories,
      ];
    }
    return activeCategories;
  }, [mode, expense, activeCategories]);

  const isPaidEditLocked = mode === "edit" && expense?.paymentStatus === "paid";
  const currencyExponent = getCurrencyExponent(currency);
  const amountStep =
    currencyExponent === 0 ? "1" : `0.${"0".repeat(currencyExponent - 1)}1`;

  const [title, setTitle] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [netAmountInput, setNetAmountInput] = useState("");
  const [taxAmountInput, setTaxAmountInput] = useState("0");
  const [expenseDate, setExpenseDate] = useState(defaultExpenseDate);
  const [payeeName, setPayeeName] = useState("");
  const [description, setDescription] = useState("");
  const [paymentStatus, setPaymentStatus] = useState<"unpaid" | "paid">("unpaid");
  const [paymentDate, setPaymentDate] = useState(defaultExpenseDate);
  const [paymentMethod, setPaymentMethod] = useState<InvoicePaymentMethod>("bank_transfer");
  const [referenceNo, setReferenceNo] = useState("");

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  const idempotencyStateRef = useRef<{ fingerprint: string; key: string } | null>(null);

  const wasOpenRef = useRef(false);
  const loadedExpenseKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      loadedExpenseKeyRef.current = null;
      return;
    }

    const nextKey = `${mode}:${expense?.id ?? "new"}`;
    if (wasOpenRef.current && loadedExpenseKeyRef.current === nextKey) {
      // Preserve in-progress form edits if parent props re-render while modal remains open;
      // only backfill default category if none is selected yet and categories just loaded.
      if (mode === "create" && !categoryId && activeCategories[0]?.id) {
        setCategoryId(activeCategories[0].id);
      }
      return;
    }

    wasOpenRef.current = true;
    loadedExpenseKeyRef.current = nextKey;

    if (mode === "edit" && expense) {
      setTitle(expense.title);
      setCategoryId(expense.categoryId);
      setNetAmountInput(String(expense.netAmount));
      setTaxAmountInput(String(expense.taxAmount));
      setExpenseDate(expense.expenseDate);
      setPayeeName(expense.payeeName ?? "");
      setDescription(expense.description ?? "");
      setPaymentStatus(expense.paymentStatus);
      setPaymentDate(expense.paymentDate ?? defaultExpenseDate);
      setPaymentMethod(expense.paymentMethod ?? "bank_transfer");
      setReferenceNo(expense.referenceNo ?? "");
    } else {
      setTitle("");
      setCategoryId(activeCategories[0]?.id ?? "");
      setNetAmountInput("");
      setTaxAmountInput("0");
      setExpenseDate(defaultExpenseDate);
      setPayeeName("");
      setDescription("");
      setPaymentStatus("unpaid");
      setPaymentDate(defaultExpenseDate);
      setPaymentMethod("bank_transfer");
      setReferenceNo("");
    }

    setIsSubmitting(false);
    setErrorBanner(null);
    setFieldErrors({});
    idempotencyStateRef.current = null;
  }, [isOpen, mode, expense, activeCategories, defaultExpenseDate, categoryId]);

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

  const previewTotalDisplay = useMemo(() => {
    const cleanNet = netAmountInput.trim();
    const cleanTax = taxAmountInput.trim() === "" ? "0" : taxAmountInput.trim();
    if (!cleanNet) return null;
    try {
      const exactTotal = sumExactDecimalsToScale4String([cleanNet, cleanTax], "preview");
      return formatExactCurrency(exactTotal, currency, "preview total");
    } catch {
      return null;
    }
  }, [netAmountInput, taxAmountInput, currency]);

  if (!isOpen) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting) return;

    setErrorBanner(null);
    setFieldErrors({});

    const parsedNet = netAmountInput.trim() === "" ? Number.NaN : Number(netAmountInput);
    const parsedTax = taxAmountInput.trim() === "" ? 0 : Number(taxAmountInput);

    if (mode === "edit" && expense) {
      const payload = {
        expenseId: expense.id,
        title: title.trim(),
        categoryId,
        netAmount: isPaidEditLocked ? expense.netAmount : parsedNet,
        taxAmount: isPaidEditLocked ? expense.taxAmount : parsedTax,
        expenseDate: isPaidEditLocked ? expense.expenseDate : expenseDate,
        payeeName: payeeName.trim() || null,
        description: description.trim() || null,
      };

      const check = updateExpenseSchemaForCurrency(currency).safeParse(payload);
      if (!check.success) {
        setFieldErrors(check.error.flatten().fieldErrors as Record<string, string[]>);
        setErrorBanner(check.error.issues[0]?.message || "Please check highlighted fields.");
        return;
      }

      setIsSubmitting(true);
      try {
        const res = await updateExpenseAction(slug, check.data);
        if (!res.success) {
          setErrorBanner(res.error.message);
          if (res.error.details) setFieldErrors(res.error.details);
          return;
        }
        invalidateOrgQueries();
        await onSuccess(res.data.expenseId);
        onClose();
      } catch {
        setErrorBanner("An unexpected error occurred while updating the expense.");
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    // Create mode
    const basePayload = {
      title: title.trim(),
      categoryId,
      netAmount: parsedNet,
      taxAmount: parsedTax,
      expenseDate,
      payeeName: payeeName.trim() || null,
      description: description.trim() || null,
      paymentStatus,
      paymentDate: paymentStatus === "paid" ? paymentDate : null,
      paymentMethod: paymentStatus === "paid" ? paymentMethod : null,
      referenceNo: paymentStatus === "paid" ? referenceNo.trim() || null : null,
    };

    const fingerprint = JSON.stringify(basePayload);
    const idempotencyKey =
      idempotencyStateRef.current?.fingerprint === fingerprint
        ? idempotencyStateRef.current.key
        : generateClientUuid();
    idempotencyStateRef.current = { fingerprint, key: idempotencyKey };

    const fullPayload = { ...basePayload, idempotencyKey };
    const check = createExpenseSchemaForCurrency(currency).safeParse(fullPayload);
    if (!check.success) {
      setFieldErrors(check.error.flatten().fieldErrors as Record<string, string[]>);
      setErrorBanner(check.error.issues[0]?.message || "Please check highlighted fields.");
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await createExpenseAction(slug, check.data);
      if (!res.success) {
        setErrorBanner(res.error.message);
        if (res.error.details) setFieldErrors(res.error.details);
        return;
      }
      invalidateOrgQueries();
      await onSuccess(res.data.expenseId);
      onClose();
    } catch {
      setErrorBanner("An unexpected error occurred while creating the expense.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={mode === "edit" ? "Edit Expense" : "Record Business Expense"}
    >
      <div className="relative flex max-h-[92vh] w-full max-w-xl flex-col rounded-xl bg-white dark:bg-zinc-900 shadow-2xl border border-gray-200 dark:border-zinc-800">
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-zinc-800 px-6 py-4">
          <div className="flex items-center gap-2">
            <Receipt className="h-5 w-5 text-blue-600 dark:text-blue-400" />
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
                {mode === "edit"
                  ? `Edit Expense ${expense?.expenseNumber ?? ""}`
                  : "Record Business Expense"}
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                Currency: {currency}. Additive explicit tax applies cleanly without affecting inventory.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close expense modal"
            className="h-8 w-8 p-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-4">
          {isPaidEditLocked && (
            <div
              role="note"
              className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/30 p-3 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2"
            >
              <Lock className="h-4 w-4 shrink-0 mt-0.5" />
              <span>
                <strong>Paid Expense Financial Lock:</strong> Net amount, additive tax,
                expense date, and settlement details are locked. To fix an amount or
                settlement mistake, use <strong>Correct Paid Expense</strong>.
              </span>
            </div>
          )}

          {errorBanner && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300 flex items-center gap-2"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{errorBanner}</span>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="expense-title" className="text-xs font-medium">
              Title *
            </Label>
            <Input
              id="expense-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Monthly Electricity Bill"
              maxLength={255}
              disabled={isSubmitting}
              required
            />
            {fieldErrors.title?.[0] && (
              <p className="text-xs text-red-600">{fieldErrors.title[0]}</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="expense-category" className="text-xs font-medium">
                Category *
              </Label>
              <select
                id="expense-category"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                disabled={isSubmitting || selectableCategories.length === 0}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                required
              >
                <option value="">Select category...</option>
                {selectableCategories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
              {fieldErrors.categoryId?.[0] && (
                <p className="text-xs text-red-600">{fieldErrors.categoryId[0]}</p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="expense-date" className="text-xs font-medium">
                Expense Date *
              </Label>
              <Input
                id="expense-date"
                type="date"
                value={expenseDate}
                onChange={(e) => setExpenseDate(e.target.value)}
                disabled={isSubmitting || isPaidEditLocked}
                required
              />
              {fieldErrors.expenseDate?.[0] && (
                <p className="text-xs text-red-600">{fieldErrors.expenseDate[0]}</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="expense-net-amount" className="text-xs font-medium">
                Net Amount ({currency}) *
              </Label>
              <Input
                id="expense-net-amount"
                type="number"
                step={amountStep}
                min="0"
                value={netAmountInput}
                onChange={(e) => setNetAmountInput(e.target.value)}
                disabled={isSubmitting || isPaidEditLocked}
                required
              />
              {fieldErrors.netAmount?.[0] && (
                <p className="text-xs text-red-600">{fieldErrors.netAmount[0]}</p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="expense-tax-amount" className="text-xs font-medium">
                Additive Tax Amount ({currency})
              </Label>
              <Input
                id="expense-tax-amount"
                type="number"
                step={amountStep}
                min="0"
                value={taxAmountInput}
                onChange={(e) => setTaxAmountInput(e.target.value)}
                disabled={isSubmitting || isPaidEditLocked}
              />
              {fieldErrors.taxAmount?.[0] && (
                <p className="text-xs text-red-600">{fieldErrors.taxAmount[0]}</p>
              )}
            </div>
          </div>

          {previewTotalDisplay && (
            <div className="rounded-md bg-gray-50 dark:bg-zinc-800/60 px-3 py-2 flex items-center justify-between text-xs">
              <span className="text-gray-600 dark:text-zinc-400">
                Total Expense (Net + Additive Tax)
              </span>
              <span className="font-semibold text-gray-900 dark:text-zinc-100 tabular-nums">
                {previewTotalDisplay}
              </span>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="expense-payee" className="text-xs font-medium">
              Vendor / Payee Name (optional)
            </Label>
            <Input
              id="expense-payee"
              value={payeeName}
              onChange={(e) => setPayeeName(e.target.value)}
              placeholder="e.g. City Power Utility"
              maxLength={255}
              disabled={isSubmitting}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="expense-description" className="text-xs font-medium">
              Description / Notes (optional)
            </Label>
            <textarea
              id="expense-description"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Receipt details or business purpose"
              maxLength={1000}
              disabled={isSubmitting}
              className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>

          {mode === "create" && (
            <div className="rounded-lg border border-gray-200 dark:border-zinc-800 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs font-semibold">Payment Status</Label>
                <div className="flex items-center rounded-md border border-gray-200 dark:border-zinc-700 p-0.5">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setPaymentStatus("unpaid")}
                    className={`px-3 py-1 rounded text-xs font-medium transition-colors ${
                      paymentStatus === "unpaid"
                        ? "bg-amber-600 text-white"
                        : "text-gray-600 dark:text-zinc-400"
                    }`}
                  >
                    Unpaid
                  </button>
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setPaymentStatus("paid")}
                    className={`px-3 py-1 rounded text-xs font-medium transition-colors ${
                      paymentStatus === "paid"
                        ? "bg-emerald-600 text-white"
                        : "text-gray-600 dark:text-zinc-400"
                    }`}
                  >
                    Paid Immediately
                  </button>
                </div>
              </div>

              {paymentStatus === "paid" && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                  <div className="space-y-1">
                    <Label htmlFor="expense-pay-date" className="text-xs">
                      Payment Date *
                    </Label>
                    <Input
                      id="expense-pay-date"
                      type="date"
                      value={paymentDate}
                      onChange={(e) => setPaymentDate(e.target.value)}
                      disabled={isSubmitting}
                      required
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="expense-pay-method" className="text-xs">
                      Method *
                    </Label>
                    <select
                      id="expense-pay-method"
                      value={paymentMethod}
                      onChange={(e) =>
                        setPaymentMethod(e.target.value as InvoicePaymentMethod)
                      }
                      disabled={isSubmitting}
                      className="flex h-9 w-full rounded-md border border-input bg-background px-2.5 py-1 text-sm shadow-xs"
                    >
                      {PAYMENT_METHOD_OPTIONS.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="expense-pay-ref" className="text-xs">
                      Reference {paymentMethod !== "cash" ? "*" : "(optional)"}
                    </Label>
                    <Input
                      id="expense-pay-ref"
                      value={referenceNo}
                      onChange={(e) => setReferenceNo(e.target.value)}
                      placeholder={paymentMethod === "cash" ? "Optional" : "e.g. TXN-123"}
                      maxLength={120}
                      disabled={isSubmitting}
                      required={paymentMethod !== "cash"}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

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
            <Button type="submit" size="sm" disabled={isSubmitting}>
              {isSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  {mode === "edit" ? "Saving..." : "Recording..."}
                </>
              ) : mode === "edit" ? (
                "Save Changes"
              ) : (
                "Record Expense"
              )}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
