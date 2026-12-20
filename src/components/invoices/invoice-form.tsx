"use client";

import React, { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  Plus,
  Trash2,
  Save,
  Send,
  AlertCircle,
  AlertTriangle,
  Package,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomerPicker } from "@/components/customers/customer-picker";
import { createInvoiceAction, issueInvoiceAction, updateInvoiceAction } from "@/actions/invoice-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { formatCurrency } from "@/lib/inventory/formatters";
import {
  calculateInvoiceTotals,
  getAuthoritativeCurrencyExponent,
  roundToCurrency,
} from "@/lib/invoices/financial-calc";
import {
  addDaysToCalendarDate,
  generateClientUuid,
} from "@/lib/invoices/formatters";
import {
  createInvoiceSchemaForCurrency,
  updateInvoiceSchemaForCurrency,
} from "@/lib/validations/invoice-schemas";
import type { CustomerRecord } from "@/types/customers";
import type { InvoiceDetail } from "@/types/invoices";

export interface InvoiceCatalogProduct {
  id: string;
  name: string;
  sku: string;
  sellingPrice: number;
  unitOfMeasure: string;
}

export interface InvoiceTaxSettingsSnapshot {
  taxName: string;
  defaultTaxRate: number;
  isTaxInclusive: boolean;
}

export interface InvoiceFormProps {
  mode: "create" | "edit";
  slug: string;
  currency: string;
  defaultIssueDate: string;
  taxSettings: InvoiceTaxSettingsSnapshot;
  products: InvoiceCatalogProduct[];
  canCreateCustomer: boolean;
  canIssue?: boolean;
  initialInvoice?: InvoiceDetail["invoice"];
  initialItems?: InvoiceDetail["items"];
  initialCustomer?: CustomerRecord | null;
}

interface DraftLineState {
  key: string;
  productId: string | null;
  skuSnapshot: string | null;
  unitOfMeasureSnapshot: string | null;
  description: string;
  quantity: string;
  unitPrice: string;
  lineDiscountAmount: string;
  isTaxable: boolean;
}

function parseNumericField(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const parsed = Number(trimmed);
  return parsed;
}

export function InvoiceForm({
  mode,
  slug,
  currency,
  defaultIssueDate,
  taxSettings,
  products,
  canCreateCustomer,
  canIssue = false,
  initialInvoice,
  initialItems,
  initialCustomer = null,
}: InvoiceFormProps) {
  const router = useRouter();
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const currencyDecimals = getAuthoritativeCurrencyExponent(currency);

  // Stable idempotency keys preserved across re-renders & network retries
  const draftIdempotencyKeyRef = useRef<string>(generateClientUuid());
  const issueIdempotencyKeyRef = useRef<string>(generateClientUuid());
  const persistedDraftIdRef = useRef<string | null>(initialInvoice?.id ?? null);

  const [selectedCustomer, setSelectedCustomer] = useState<CustomerRecord | null>(
    initialCustomer
  );
  const [issueDate, setIssueDate] = useState<string>(
    initialInvoice?.issueDate ?? defaultIssueDate
  );
  const [dueDate, setDueDate] = useState<string>(
    initialInvoice?.dueDate ?? addDaysToCalendarDate(defaultIssueDate, 14)
  );
  const [invoiceDiscountRaw, setInvoiceDiscountRaw] = useState<string>(
    initialInvoice ? String(initialInvoice.invoiceDiscountAmount) : "0"
  );
  const [isTaxExempt, setIsTaxExempt] = useState<boolean>(
    initialInvoice?.isTaxExempt ?? false
  );
  const [notes, setNotes] = useState<string>(initialInvoice?.notes ?? "");
  const [paymentInstructions, setPaymentInstructions] = useState<string>(
    initialInvoice?.paymentInstructions ?? ""
  );

  const [lines, setLines] = useState<DraftLineState[]>(() => {
    if (initialItems && initialItems.length > 0) {
      return [...initialItems]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((item, idx) => ({
          key: item.id || `line-${idx}`,
          productId: item.productId,
          skuSnapshot: item.skuSnapshot,
          unitOfMeasureSnapshot: item.unitOfMeasureSnapshot,
          description: item.description,
          quantity: String(item.quantity),
          unitPrice: String(item.unitPrice),
          lineDiscountAmount: String(item.lineDiscountAmount),
          isTaxable: item.isTaxable,
        }));
    }
    return [
      {
        key: "line-initial-0",
        productId: null,
        skuSnapshot: null,
        unitOfMeasureSnapshot: null,
        description: "",
        quantity: "1",
        unitPrice: "0",
        lineDiscountAmount: "0",
        isTaxable: true,
      },
    ];
  });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitActionType, setSubmitActionType] = useState<"draft" | "issue" | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  const isLockedNonDraft =
    mode === "edit" && initialInvoice !== undefined && initialInvoice.status !== "draft";

  // Live financial preview via Phase 2 BigInt parity engine (rejects invalid input rather than clamping)
  const previewState = useMemo(() => {
    try {
      const normalizedLines = lines.map((line, idx) => ({
        sortOrder: idx,
        productId: line.productId,
        description: line.description.trim() || "Line item",
        quantity: parseNumericField(line.quantity),
        unitPrice: parseNumericField(line.unitPrice),
        lineDiscountAmount:
          line.lineDiscountAmount.trim() === ""
            ? 0
            : parseNumericField(line.lineDiscountAmount),
        isTaxable: line.isTaxable,
      }));

      const invDisc =
        invoiceDiscountRaw.trim() === "" ? 0 : parseNumericField(invoiceDiscountRaw);

      const totals = calculateInvoiceTotals({
        items: normalizedLines,
        invoiceDiscountAmount: invDisc,
        taxRate: taxSettings.defaultTaxRate,
        isTaxInclusive: taxSettings.isTaxInclusive,
        isTaxExempt,
        currency,
      });

      return { ok: true as const, totals };
    } catch (err: unknown) {
      return {
        ok: false as const,
        message:
          err instanceof Error
            ? err.message
            : "Enter valid non-negative numeric values to calculate totals.",
      };
    }
  }, [lines, invoiceDiscountRaw, taxSettings, isTaxExempt, currency]);

  const handleProductPrefill = (index: number, productId: string) => {
    if (!productId) {
      setLines((prev) =>
        prev.map((row, idx) =>
          idx === index
            ? {
                ...row,
                productId: null,
                skuSnapshot: null,
                unitOfMeasureSnapshot: null,
              }
            : row
        )
      );
      return;
    }

    const product = products.find((p) => p.id === productId);
    if (!product) return;

    const prefillPrice = roundToCurrency(product.sellingPrice, currencyDecimals);
    setLines((prev) =>
      prev.map((row, idx) =>
        idx === index
          ? {
              ...row,
              productId: product.id,
              skuSnapshot: product.sku,
              unitOfMeasureSnapshot: product.unitOfMeasure,
              description: product.name,
              unitPrice: String(prefillPrice),
            }
          : row
      )
    );
  };

  const handleAddLine = () => {
    if (lines.length >= 200) return;
    setLines((prev) => [
      ...prev,
      {
        key: `line-${generateClientUuid()}`,
        productId: null,
        skuSnapshot: null,
        unitOfMeasureSnapshot: null,
        description: "",
        quantity: "1",
        unitPrice: "0",
        lineDiscountAmount: "0",
        isTaxable: true,
      },
    ]);
  };

  const handleRemoveLine = (index: number) => {
    if (lines.length <= 1) return;
    setLines((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleMoveLine = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= lines.length) return;
    setLines((prev) => {
      const next = [...prev];
      const current = next[index]!;
      next[index] = next[target]!;
      next[target] = current;
      return next;
    });
  };

  const handleSubmit = async (issueAfterSave: boolean) => {
    if (isSubmitting || isLockedNonDraft) return;
    setFormError(null);
    setFieldErrors({});

    if (!selectedCustomer) {
      setFormError("Please select an active customer for this invoice.");
      setFieldErrors({ customerId: ["Customer selection is required."] });
      return;
    }

    if (selectedCustomer.status === "archived") {
      setFormError("Archived customers cannot be billed on a draft invoice. Select an active customer.");
      setFieldErrors({ customerId: ["Selected customer is archived."] });
      return;
    }

    const rawItems = lines.map((line, idx) => ({
      sortOrder: idx,
      productId: line.productId,
      description: line.description.trim(),
      quantity: parseNumericField(line.quantity),
      unitPrice: parseNumericField(line.unitPrice),
      lineDiscountAmount:
        line.lineDiscountAmount.trim() === "" ? 0 : parseNumericField(line.lineDiscountAmount),
      isTaxable: line.isTaxable,
    }));

    const invDiscount =
      invoiceDiscountRaw.trim() === "" ? 0 : parseNumericField(invoiceDiscountRaw);

    const activeInvoiceId = persistedDraftIdRef.current;

    if (activeInvoiceId) {
      const updateCandidate = {
        invoiceId: activeInvoiceId,
        customerId: selectedCustomer.id,
        issueDate,
        dueDate,
        items: rawItems,
        invoiceDiscountAmount: invDiscount,
        isTaxExempt,
        notes: notes.trim() || null,
        paymentInstructions: paymentInstructions.trim() || null,
      };
      const parsedUpdate = updateInvoiceSchemaForCurrency(currency).safeParse(updateCandidate);
      if (!parsedUpdate.success) {
        const flat = parsedUpdate.error.flatten();
        setFormError(
          flat.formErrors[0] ||
            Object.values(flat.fieldErrors)[0]?.[0] ||
            "Please fix the validation errors highlighted below."
        );
        setFieldErrors(flat.fieldErrors);
        return;
      }
    } else {
      const createCandidate = {
        customerId: selectedCustomer.id,
        issueDate,
        dueDate,
        items: rawItems,
        invoiceDiscountAmount: invDiscount,
        isTaxExempt,
        notes: notes.trim() || null,
        paymentInstructions: paymentInstructions.trim() || null,
        idempotencyKey: draftIdempotencyKeyRef.current,
      };
      const parsedCreate = createInvoiceSchemaForCurrency(currency).safeParse(createCandidate);
      if (!parsedCreate.success) {
        const flat = parsedCreate.error.flatten();
        setFormError(
          flat.formErrors[0] ||
            Object.values(flat.fieldErrors)[0]?.[0] ||
            "Please fix the validation errors highlighted below."
        );
        setFieldErrors(flat.fieldErrors);
        return;
      }
    }

    setIsSubmitting(true);
    setSubmitActionType(issueAfterSave ? "issue" : "draft");

    try {
      let savedId = persistedDraftIdRef.current;

      if (savedId) {
        const updateRes = await updateInvoiceAction(slug, {
          invoiceId: savedId,
          customerId: selectedCustomer.id,
          issueDate,
          dueDate,
          items: rawItems,
          invoiceDiscountAmount: invDiscount,
          isTaxExempt,
          notes: notes.trim() || null,
          paymentInstructions: paymentInstructions.trim() || null,
        });

        if (!updateRes.success) {
          setFormError(updateRes.error.message);
          if (updateRes.error.details) setFieldErrors(updateRes.error.details);
          setIsSubmitting(false);
          setSubmitActionType(null);
          return;
        }
        savedId = updateRes.data.invoiceId;
      } else {
        const createRes = await createInvoiceAction(slug, {
          customerId: selectedCustomer.id,
          issueDate,
          dueDate,
          items: rawItems,
          invoiceDiscountAmount: invDiscount,
          isTaxExempt,
          notes: notes.trim() || null,
          paymentInstructions: paymentInstructions.trim() || null,
          idempotencyKey: draftIdempotencyKeyRef.current,
        });

        if (!createRes.success) {
          setFormError(createRes.error.message);
          if (createRes.error.details) setFieldErrors(createRes.error.details);
          setIsSubmitting(false);
          setSubmitActionType(null);
          return;
        }
        savedId = createRes.data.invoiceId;
        persistedDraftIdRef.current = savedId;
      }

      if (issueAfterSave && canIssue) {
        const issueRes = await issueInvoiceAction(slug, {
          invoiceId: savedId,
          idempotencyKey: issueIdempotencyKeyRef.current,
        });

        if (!issueRes.success) {
          setFormError(
            `Draft saved, but issuance failed: ${issueRes.error.message}`
          );
          setIsSubmitting(false);
          setSubmitActionType(null);
          return;
        }
      }

      invalidateOrgQueries();
      router.push(`/${slug}/invoices/${savedId}`);
      router.refresh();
    } catch {
      setFormError("An unexpected error occurred while saving the invoice.");
      setIsSubmitting(false);
      setSubmitActionType(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <Link
            href={
              mode === "edit" && initialInvoice
                ? `/${slug}/invoices/${initialInvoice.id}`
                : `/${slug}/invoices`
            }
            className="inline-flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100 mb-2"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{mode === "edit" ? "Back to Invoice Detail" : "Back to Invoices"}</span>
          </Link>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
            {mode === "edit" ? "Edit Draft Invoice" : "New Draft Invoice"}
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
            All billing amounts use organization currency{" "}
            <span className="font-mono font-semibold">{currency}</span> ({currencyDecimals} decimal
            {currencyDecimals === 1 ? "" : "s"}).
          </p>
        </div>
      </div>

      {isLockedNonDraft && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <AlertTriangle className="h-5 w-5 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Immutable Invoice</p>
            <p className="text-xs mt-0.5">
              This invoice is no longer a draft ({initialInvoice?.status}) and cannot be modified.
            </p>
          </div>
        </div>
      )}

      {formError && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold">Unable to save invoice</p>
            <p className="text-xs">{formError}</p>
          </div>
        </div>
      )}

      {/* Customer & Header Details */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-4">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Customer & Billing Dates
            </h2>

            <div>
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1.5">
                Bill To Customer <span className="text-red-500">*</span>
              </label>
              <CustomerPicker
                slug={slug}
                selectedCustomer={selectedCustomer}
                onSelectCustomer={(c) => setSelectedCustomer(c)}
                canCreateCustomer={canCreateCustomer}
                disabled={isSubmitting || isLockedNonDraft}
              />
              {fieldErrors.customerId && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                  {fieldErrors.customerId[0]}
                </p>
              )}
              {selectedCustomer?.status === "archived" && (
                <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                  This customer is archived. Choose an active customer before saving or issuing.
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="invoice-issue-date"
                  className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                >
                  Issue Date <span className="text-red-500">*</span>
                </label>
                <Input
                  id="invoice-issue-date"
                  type="date"
                  value={issueDate}
                  disabled={isSubmitting || isLockedNonDraft}
                  onChange={(e) => setIssueDate(e.target.value)}
                />
                {fieldErrors.issueDate && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                    {fieldErrors.issueDate[0]}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="invoice-due-date"
                  className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                >
                  Due Date <span className="text-red-500">*</span>
                </label>
                <Input
                  id="invoice-due-date"
                  type="date"
                  value={dueDate}
                  disabled={isSubmitting || isLockedNonDraft}
                  onChange={(e) => setDueDate(e.target.value)}
                />
                {fieldErrors.dueDate && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                    {fieldErrors.dueDate[0]}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Line Items Builder */}
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  Line Items
                </h2>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Prefill from active catalog products or enter custom descriptions.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleAddLine}
                disabled={isSubmitting || isLockedNonDraft || lines.length >= 200}
                className="gap-1.5"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Line</span>
              </Button>
            </div>

            <div className="space-y-4">
              {lines.map((line, idx) => {
                const linePreview = previewState.ok
                  ? previewState.totals.items[idx]
                  : undefined;

                return (
                  <div
                    key={line.key}
                    data-testid={`invoice-line-${idx}`}
                    className="rounded-lg border border-gray-200 bg-gray-50/50 p-4 dark:border-gray-800 dark:bg-gray-800/30 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-gray-500 dark:text-gray-400">
                          Line #{idx + 1}
                        </span>
                        {line.skuSnapshot && (
                          <span className="inline-flex items-center gap-1 rounded bg-blue-50 px-2 py-0.5 text-[11px] font-mono text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                            <Package className="h-3 w-3" />
                            <span>{line.skuSnapshot}</span>
                            {line.unitOfMeasureSnapshot && (
                              <span>({line.unitOfMeasureSnapshot})</span>
                            )}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Move line ${idx + 1} up`}
                          disabled={idx === 0 || isSubmitting || isLockedNonDraft}
                          onClick={() => handleMoveLine(idx, -1)}
                          className="h-7 w-7 p-0"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Move line ${idx + 1} down`}
                          disabled={idx === lines.length - 1 || isSubmitting || isLockedNonDraft}
                          onClick={() => handleMoveLine(idx, 1)}
                          className="h-7 w-7 p-0"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove line ${idx + 1}`}
                          disabled={lines.length <= 1 || isSubmitting || isLockedNonDraft}
                          onClick={() => handleRemoveLine(idx)}
                          className="h-7 w-7 p-0 text-red-600 hover:text-red-700 dark:text-red-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label
                          htmlFor={`line-product-${idx}`}
                          className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                        >
                          Catalog Product Prefill (Optional)
                        </label>
                        <select
                          id={`line-product-${idx}`}
                          value={line.productId || ""}
                          disabled={isSubmitting || isLockedNonDraft}
                          onChange={(e) => handleProductPrefill(idx, e.target.value)}
                          className="w-full rounded-md border border-gray-300 bg-white px-2.5 py-2 text-xs text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                        >
                          <option value="">Custom line item (no catalog link)</option>
                          {products.map((product) => (
                            <option key={product.id} value={product.id}>
                              {product.name} ({product.sku}) — {formatCurrency(product.sellingPrice, currency)}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor={`line-description-${idx}`}
                          className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                        >
                          Description <span className="text-red-500">*</span>
                        </label>
                        <Input
                          id={`line-description-${idx}`}
                          value={line.description}
                          maxLength={255}
                          disabled={isSubmitting || isLockedNonDraft}
                          placeholder="Product or service description"
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, description: e.target.value } : r))
                            )
                          }
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 items-end">
                      <div>
                        <label
                          htmlFor={`line-quantity-${idx}`}
                          className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                        >
                          Quantity
                        </label>
                        <Input
                          id={`line-quantity-${idx}`}
                          type="number"
                          step="any"
                          value={line.quantity}
                          disabled={isSubmitting || isLockedNonDraft}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, quantity: e.target.value } : r))
                            )
                          }
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={`line-price-${idx}`}
                          className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                        >
                          Unit Price
                        </label>
                        <Input
                          id={`line-price-${idx}`}
                          type="number"
                          step="any"
                          value={line.unitPrice}
                          disabled={isSubmitting || isLockedNonDraft}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, unitPrice: e.target.value } : r))
                            )
                          }
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={`line-discount-${idx}`}
                          className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                        >
                          Line Discount
                        </label>
                        <Input
                          id={`line-discount-${idx}`}
                          type="number"
                          step="any"
                          value={line.lineDiscountAmount}
                          disabled={isSubmitting || isLockedNonDraft}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, lineDiscountAmount: e.target.value } : r
                              )
                            )
                          }
                        />
                      </div>

                      <div className="flex items-center h-9">
                        <label className="inline-flex items-center gap-2 text-xs font-medium text-gray-700 dark:text-gray-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={line.isTaxable}
                            disabled={isSubmitting || isLockedNonDraft}
                            onChange={(e) =>
                              setLines((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, isTaxable: e.target.checked } : r
                                )
                              )
                            }
                            className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                          />
                          <span>Taxable</span>
                        </label>
                      </div>

                      <div className="text-right">
                        <span className="block text-[11px] text-gray-500 dark:text-gray-400">
                          Line Total
                        </span>
                        <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                          {linePreview
                            ? formatCurrency(linePreview.totalPrice, currency)
                            : "—"}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Notes & Payment Instructions */}
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-4">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Notes & Payment Instructions
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="invoice-notes"
                  className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                >
                  Customer Notes (Optional)
                </label>
                <textarea
                  id="invoice-notes"
                  rows={3}
                  maxLength={1000}
                  value={notes}
                  disabled={isSubmitting || isLockedNonDraft}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Thank you for your business..."
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-xs text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                />
              </div>

              <div>
                <label
                  htmlFor="invoice-payment-instructions"
                  className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
                >
                  Payment Instructions (Optional)
                </label>
                <textarea
                  id="invoice-payment-instructions"
                  rows={3}
                  maxLength={1000}
                  value={paymentInstructions}
                  disabled={isSubmitting || isLockedNonDraft}
                  onChange={(e) => setPaymentInstructions(e.target.value)}
                  placeholder="Bank transfer details, reference guidelines..."
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-xs text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Right Column: Settings, Live Financial Preview & Actions */}
        <div className="space-y-6">
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-4">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Discounts & Tax Preview
            </h2>

            <div>
              <label
                htmlFor="invoice-discount-amount"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Invoice Discount ({currency})
              </label>
              <Input
                id="invoice-discount-amount"
                type="number"
                step="any"
                value={invoiceDiscountRaw}
                disabled={isSubmitting || isLockedNonDraft}
                onChange={(e) => setInvoiceDiscountRaw(e.target.value)}
              />
              {fieldErrors.invoiceDiscountAmount && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                  {fieldErrors.invoiceDiscountAmount[0]}
                </p>
              )}
            </div>

            <div className="pt-1">
              <label className="inline-flex items-start gap-2.5 text-xs text-gray-700 dark:text-gray-300 cursor-pointer">
                <input
                  id="invoice-tax-exempt"
                  type="checkbox"
                  checked={isTaxExempt}
                  disabled={isSubmitting || isLockedNonDraft}
                  onChange={(e) => setIsTaxExempt(e.target.checked)}
                  className="h-4 w-4 mt-0.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
                <span>
                  <span className="font-medium block">Tax-Exempt Invoice</span>
                  <span className="text-gray-500 dark:text-gray-400">
                    Overrides organization rate ({taxSettings.taxName}{" "}
                    {taxSettings.defaultTaxRate}%) to 0%.
                  </span>
                </span>
              </label>
            </div>

            <div className="border-t border-gray-200 dark:border-gray-800 pt-4 space-y-2.5 text-xs">
              {previewState.ok ? (
                <>
                  <div className="flex items-center justify-between text-gray-600 dark:text-gray-400">
                    <span>Subtotal</span>
                    <span className="font-medium text-gray-900 dark:text-gray-100">
                      {formatCurrency(previewState.totals.subtotal, currency)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-gray-600 dark:text-gray-400">
                    <span>Invoice Discount</span>
                    <span className="font-medium text-gray-900 dark:text-gray-100">
                      -{formatCurrency(previewState.totals.invoiceDiscountAmount, currency)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-gray-600 dark:text-gray-400">
                    <span>Taxable Amount</span>
                    <span className="font-medium text-gray-900 dark:text-gray-100">
                      {formatCurrency(previewState.totals.taxableAmount, currency)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-gray-600 dark:text-gray-400">
                    <span>
                      {taxSettings.taxName} (
                      {isTaxExempt ? "0% Exempt" : `${taxSettings.defaultTaxRate}%`}
                      {!isTaxExempt && taxSettings.isTaxInclusive ? " Incl." : ""})
                    </span>
                    <span className="font-medium text-gray-900 dark:text-gray-100">
                      {formatCurrency(previewState.totals.taxAmount, currency)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between border-t border-gray-200 dark:border-gray-800 pt-2.5 text-sm font-bold text-gray-900 dark:text-gray-100">
                    <span>Estimated Total</span>
                    <span>{formatCurrency(previewState.totals.totalAmount, currency)}</span>
                  </div>
                </>
              ) : (
                <div
                  role="status"
                  className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300"
                >
                  {previewState.message}
                </div>
              )}
            </div>

            <div className="border-t border-gray-200 dark:border-gray-800 pt-4 space-y-2.5">
              <Button
                type="button"
                className="w-full gap-1.5"
                variant={canIssue ? "outline" : "default"}
                disabled={isSubmitting || isLockedNonDraft}
                isLoading={isSubmitting && submitActionType === "draft"}
                onClick={() => handleSubmit(false)}
              >
                <Save className="h-4 w-4" />
                <span>{mode === "edit" ? "Save Draft Changes" : "Save as Draft"}</span>
              </Button>

              {canIssue && (
                <Button
                  type="button"
                  className="w-full gap-1.5"
                  disabled={isSubmitting || isLockedNonDraft}
                  isLoading={isSubmitting && submitActionType === "issue"}
                  onClick={() => handleSubmit(true)}
                >
                  <Send className="h-4 w-4" />
                  <span>{mode === "edit" ? "Save & Issue Invoice" : "Save & Issue"}</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
