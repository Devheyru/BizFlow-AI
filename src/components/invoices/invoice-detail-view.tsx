"use client";

import React, { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import {
  ArrowLeft,
  Ban,
  Calendar,
  CheckCircle2,
  Clock,
  CreditCard,
  Download,
  Edit3,
  FileText,
  History,
  Loader2,
  Lock,
  Printer,
  RotateCcw,
  Send,
  ShieldCheck,
  Trash2,
  User,
  AlertCircle,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  deleteDraftInvoiceAction,
  issueInvoiceAction,
} from "@/actions/invoice-actions";
import { CancelInvoiceDialog } from "@/components/invoices/cancel-invoice-dialog";
import { InvoicePaymentModal } from "@/components/invoices/invoice-payment-modal";
import { InvoicePrintView } from "@/components/invoices/invoice-print-view";
import { PaymentReceiptPrint } from "@/components/invoices/payment-receipt-print";
import { ReversePaymentDialog } from "@/components/invoices/reverse-payment-dialog";
import { formatCurrency } from "@/lib/inventory/formatters";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import {
  formatCalendarDate,
  generateClientUuid,
  getInvoiceStatusBadge,
  OVERDUE_BADGE_CLASS,
} from "@/lib/invoices/formatters";
import { formatPaymentMethodLabel } from "@/lib/invoices/print-formatters";
import type {
  CancelInvoiceResult,
  InvoiceDetail,
  InvoicePaymentRecord,
  InvoicePaymentStatus,
  RecordInvoicePaymentResult,
  ReverseInvoicePaymentResult,
} from "@/types/invoices";

export interface InvoiceAuditEventItem {
  id: string;
  eventType: string;
  actorName: string | null;
  createdAt: string;
  metadata: Record<string, unknown>;
}

export interface InvoiceDetailViewProps {
  slug: string;
  detail: InvoiceDetail;
  auditEvents: InvoiceAuditEventItem[];
  canUpdate: boolean;
  canIssue: boolean;
  canCancel?: boolean;
  canViewCustomer: boolean;
  canViewPayments?: boolean;
  canRecordPayment?: boolean;
  canReversePayment?: boolean;
  defaultPaymentDate?: string;
  paymentsLoading?: boolean;
  paymentsError?: string | null;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatAuditEventLabel(eventType: string): string {
  switch (eventType) {
    case "invoice.created":
      return "Draft Created";
    case "invoice.updated":
      return "Draft Updated";
    case "invoice.issued":
      return "Invoice Issued";
    case "invoice.draft_deleted":
      return "Draft Deleted";
    case "invoice.cancelled":
      return "Invoice Cancelled";
    case "invoice_payment.recorded":
      return "Payment Recorded";
    case "invoice_payment.reversed":
      return "Payment Reversed";
    default:
      return eventType.replaceAll(".", " ");
  }
}

function getPaymentStatusBadge(status: InvoicePaymentStatus): {
  label: string;
  className: string;
} {
  if (status === "reversed") {
    return {
      label: "Reversed",
      className:
        "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950/40 dark:text-red-300 dark:ring-red-500/30",
    };
  }
  return {
    label: "Recorded",
    className:
      "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-500/30",
  };
}

export function InvoiceDetailView({
  slug,
  detail,
  auditEvents,
  canUpdate,
  canIssue,
  canCancel = false,
  canViewCustomer,
  canViewPayments = false,
  canRecordPayment = false,
  canReversePayment = false,
  defaultPaymentDate,
  paymentsLoading = false,
  paymentsError = null,
}: InvoiceDetailViewProps) {
  const router = useRouter();
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const [isRefreshing, startRefreshTransition] = useTransition();
  const { invoice, items, payments } = detail;
  const isOverdue = invoice.isOverdue;
  const lineDiscountsTotal = items.reduce(
    (sum, item) => sum + item.lineDiscountAmount,
    0
  );

  const issueIdempotencyKeyRef = useRef<string>(generateClientUuid());
  const [confirmMode, setConfirmMode] = useState<"issue" | "delete" | null>(null);
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isCancelDialogOpen, setIsCancelDialogOpen] = useState(false);
  const [reversingPayment, setReversingPayment] = useState<InvoicePaymentRecord | null>(null);
  const [isInvoicePrintOpen, setIsInvoicePrintOpen] = useState(false);
  const [receiptPayment, setReceiptPayment] = useState<InvoicePaymentRecord | null>(null);
  const [paymentNotice, setPaymentNotice] = useState<string | null>(null);
  const [isMutating, setIsMutating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isDraft = invoice.status === "draft";
  const isCancelled = invoice.status === "cancelled";
  const isPayable = invoice.status === "issued" || invoice.status === "partially_paid";
  const hasActivePayments =
    invoice.paidAmount > 0 || payments.some((p) => p.status === "recorded");
  const canOpenCancel =
    canCancel && (invoice.status === "issued" || invoice.status === "partially_paid");
  const isPrintPreviewOpen = isInvoicePrintOpen || receiptPayment !== null;
  const pdfDownloadUrl = isDraft
    ? `/${slug}/invoices/${invoice.id}/pdf?preview=draft`
    : `/${slug}/invoices/${invoice.id}/pdf`;
  const statusMeta = getInvoiceStatusBadge(invoice.status);
  const currency = invoice.currency;
  const resolvedDefaultPaymentDate =
    defaultPaymentDate || getOrgLocalDateString(detail.organization.timezone || "UTC");

  function handlePaymentSuccess(result: RecordInvoicePaymentResult) {
    setActionError(null);
    setPaymentNotice(
      result.isReplay
        ? `Payment ${result.paymentNumber} already recorded (idempotent replay).`
        : `Payment ${result.paymentNumber} recorded successfully.`
    );
    startRefreshTransition(() => {
      router.refresh();
    });
  }

  function handleCancelSuccess(result: CancelInvoiceResult) {
    setActionError(null);
    setPaymentNotice(
      result.isReplay
        ? `Invoice ${result.invoiceNumber ?? ""} cancellation already recorded (idempotent replay).`
        : `Invoice ${result.invoiceNumber ?? ""} cancelled successfully.`
    );
    startRefreshTransition(() => {
      router.refresh();
    });
  }

  function handleReverseSuccess(result: ReverseInvoicePaymentResult) {
    setActionError(null);
    setPaymentNotice(
      result.isReplay
        ? `Payment ${result.paymentNumber} reversal already recorded (idempotent replay; internal billing-ledger correction only).`
        : `Payment ${result.paymentNumber} reversed (internal billing-ledger correction only). Invoice balance updated.`
    );
    startRefreshTransition(() => {
      router.refresh();
    });
  }

  async function handleConfirmIssue() {
    setActionError(null);
    setIsMutating(true);
    try {
      const res = await issueInvoiceAction(slug, {
        invoiceId: invoice.id,
        idempotencyKey: issueIdempotencyKeyRef.current,
      });
      if (!res.success) {
        setActionError(res.error.message);
        setIsMutating(false);
        return;
      }
      setConfirmMode(null);
      setIsMutating(false);
      invalidateOrgQueries();
      router.refresh();
    } catch {
      setActionError("An unexpected error occurred while issuing the invoice.");
      setIsMutating(false);
    }
  }

  async function handleConfirmDelete() {
    setActionError(null);
    setIsMutating(true);
    try {
      const res = await deleteDraftInvoiceAction(slug, invoice.id);
      if (!res.success) {
        setActionError(res.error.message);
        setIsMutating(false);
        return;
      }
      setConfirmMode(null);
      invalidateOrgQueries();
      router.push(`/${slug}/invoices`);
      router.refresh();
    } catch {
      setActionError("An unexpected error occurred while deleting the draft.");
      setIsMutating(false);
    }
  }

  return (
    <>
      <div className={isPrintPreviewOpen ? "space-y-6 print:hidden" : "space-y-6"}>
        {/* Top Bar & Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <Link
            href={`/${slug}/invoices`}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-gray-600 hover:text-gray-900 dark:text-zinc-400 dark:hover:text-zinc-100"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to Invoices
          </Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-gray-900 dark:text-zinc-50 font-mono">
              {invoice.invoiceNumber ?? "Draft Invoice"}
            </h1>
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ring-1 ring-inset ${statusMeta.className}`}
            >
              {statusMeta.label}
            </span>
            {isOverdue && (
              <span
                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ring-1 ring-inset ${OVERDUE_BADGE_CLASS}`}
              >
                Overdue
              </span>
            )}
          </div>
        </div>

        {/* Print, PDF Export, Draft, Collection & Cancellation Actions */}
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setReceiptPayment(null);
              setIsInvoicePrintOpen(true);
            }}
          >
            <Printer className="h-4 w-4 mr-1.5" />
            Print Invoice
          </Button>
          <a
            href={pdfDownloadUrl}
            download
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-gray-200 bg-white px-3 h-8 text-xs font-medium text-gray-800 shadow-xs hover:bg-gray-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800 transition-colors"
            aria-label={isDraft ? "Download Draft PDF" : "Download PDF"}
          >
            <Download className="h-4 w-4" />
            {isDraft ? "Download Draft PDF" : "Download PDF"}
          </a>
          {isDraft && canUpdate && (
            <Link href={`/${slug}/invoices/${invoice.id}/edit`}>
              <Button variant="outline" size="sm">
                <Edit3 className="h-4 w-4 mr-1.5" />
                Edit Draft
              </Button>
            </Link>
          )}
          {isDraft && canUpdate && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setActionError(null);
                setConfirmMode("delete");
              }}
              className="text-red-600 border-red-200 hover:bg-red-50 dark:text-red-400 dark:border-red-900/50 dark:hover:bg-red-950/30"
            >
              <Trash2 className="h-4 w-4 mr-1.5" />
              Delete Draft
            </Button>
          )}
          {isDraft && canIssue && (
            <Button
              size="sm"
              onClick={() => {
                setActionError(null);
                setConfirmMode("issue");
              }}
              className="bg-blue-600 hover:bg-blue-700 text-white"
            >
              <Send className="h-4 w-4 mr-1.5" />
              Issue Invoice
            </Button>
          )}
          {canOpenCancel && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setActionError(null);
                setPaymentNotice(null);
                setIsCancelDialogOpen(true);
              }}
              className="text-red-600 border-red-200 hover:bg-red-50 dark:text-red-400 dark:border-red-900/50 dark:hover:bg-red-950/30"
            >
              <Ban className="h-4 w-4 mr-1.5" />
              Cancel Invoice
            </Button>
          )}
          {isPayable && canRecordPayment && (
            <Button
              size="sm"
              onClick={() => {
                setActionError(null);
                setPaymentNotice(null);
                setIsPaymentModalOpen(true);
              }}
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              <CreditCard className="h-4 w-4 mr-1.5" />
              Record Payment
            </Button>
          )}
        </div>
      </div>

      {/* Payment Recorded Success Notice */}
      {paymentNotice && (
        <div
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{paymentNotice}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss payment confirmation"
            onClick={() => setPaymentNotice(null)}
            className="rounded p-1 hover:bg-emerald-100 dark:hover:bg-emerald-900/40"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Inline Action Error Banner (outside modal if needed) */}
      {actionError && confirmMode === null && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300 flex items-center gap-2"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Immutability / Cancellation Notice for Finalized Invoices */}
      {isCancelled ? (
        <div
          role="status"
          className="rounded-lg border border-red-200 bg-red-50/80 px-4 py-3 text-xs sm:text-sm text-red-900 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200 flex items-start gap-2.5"
        >
          <Ban className="h-4 w-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
          <div className="space-y-0.5">
            <p className="font-semibold">
              Invoice Cancelled
              {invoice.cancelledAt ? ` on ${formatDateTime(invoice.cancelledAt)}` : ""}
            </p>
            {invoice.cancellationReason && (
              <p>
                Cancellation reason:{" "}
                <span className="font-medium">{invoice.cancellationReason}</span>
              </p>
            )}
          </div>
        </div>
      ) : (
        !isDraft && (
          <div className="rounded-lg border border-blue-200 bg-blue-50/70 px-4 py-3 text-xs sm:text-sm text-blue-800 dark:border-blue-900/40 dark:bg-blue-950/20 dark:text-blue-200 flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0" />
            <span>
              This document has been finalized ({statusMeta.label}) and is immutable. Customer
              and tax snapshots reflect the values at issuance.
            </span>
          </div>
        )
      )}

      {/* Metadata Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Customer Snapshot Card */}
        <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm space-y-2">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
            <User className="h-3.5 w-3.5" />
            <span>Billed To (Snapshot)</span>
          </div>
          <div className="pt-1">
            {invoice.customerId && canViewCustomer ? (
              <Link
                href={`/${slug}/customers/${invoice.customerId}`}
                className="text-base font-semibold text-blue-600 hover:underline dark:text-blue-400"
              >
                {invoice.customerNameSnapshot}
              </Link>
            ) : (
              <p className="text-base font-semibold text-gray-900 dark:text-zinc-100">
                {invoice.customerNameSnapshot}
              </p>
            )}
            {invoice.customerEmailSnapshot && (
              <p className="text-sm text-gray-600 dark:text-zinc-400 mt-0.5">
                {invoice.customerEmailSnapshot}
              </p>
            )}
            {invoice.customerPhoneSnapshot && (
              <p className="text-sm text-gray-600 dark:text-zinc-400">
                {invoice.customerPhoneSnapshot}
              </p>
            )}
            {!invoice.customerEmailSnapshot && !invoice.customerPhoneSnapshot && (
              <p className="text-xs text-gray-400 dark:text-zinc-500 mt-1">
                No email or phone recorded on snapshot
              </p>
            )}
          </div>
        </div>

        {/* Dates Card */}
        <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
            <Calendar className="h-3.5 w-3.5" />
            <span>Document Dates</span>
          </div>
          <dl className="space-y-1.5 text-sm pt-1">
            <div className="flex justify-between gap-2">
              <dt className="text-gray-500 dark:text-zinc-400">Issue Date</dt>
              <dd className="font-medium text-gray-900 dark:text-zinc-100">
                {formatCalendarDate(invoice.issueDate)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-gray-500 dark:text-zinc-400">Due Date</dt>
              <dd
                className={`font-medium ${
                  isOverdue
                    ? "text-red-600 dark:text-red-400"
                    : "text-gray-900 dark:text-zinc-100"
                }`}
              >
                {formatCalendarDate(invoice.dueDate)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-gray-500 dark:text-zinc-400">Issued At</dt>
              <dd className="font-medium text-gray-900 dark:text-zinc-100">
                {invoice.issuedAt ? formatDateTime(invoice.issuedAt) : "Not yet issued"}
              </dd>
            </div>
          </dl>
        </div>

        {/* Tax Snapshot & Currency Card */}
        <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
            <FileText className="h-3.5 w-3.5" />
            <span>Tax & Currency Snapshot</span>
          </div>
          <dl className="space-y-1.5 text-sm pt-1">
            <div className="flex justify-between gap-2">
              <dt className="text-gray-500 dark:text-zinc-400">Currency</dt>
              <dd className="font-mono font-medium text-gray-900 dark:text-zinc-100">
                {invoice.currency}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-gray-500 dark:text-zinc-400">Tax Rule</dt>
              <dd className="font-medium text-gray-900 dark:text-zinc-100">
                {invoice.taxName} ({invoice.taxRate}%)
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-gray-500 dark:text-zinc-400">Mode</dt>
              <dd className="font-medium text-gray-900 dark:text-zinc-100">
                {invoice.isTaxExempt
                  ? "Tax Exempt"
                  : invoice.isTaxInclusive
                    ? "Tax-Inclusive"
                    : "Tax-Exclusive"}
              </dd>
            </div>
          </dl>
        </div>
      </div>

      {/* Line Items Table */}
      <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-200 dark:border-zinc-800 flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
            Line Items ({items.length})
          </h2>
        </div>

        {/* Desktop Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200 dark:divide-zinc-800 text-sm">
            <thead className="bg-gray-50 dark:bg-zinc-950/60">
              <tr>
                <th className="px-5 py-3 text-left font-medium text-gray-500 dark:text-zinc-400">
                  Item / Description
                </th>
                <th className="px-4 py-3 text-right font-medium text-gray-500 dark:text-zinc-400">
                  Qty
                </th>
                <th className="px-4 py-3 text-right font-medium text-gray-500 dark:text-zinc-400">
                  Unit Price
                </th>
                <th className="px-4 py-3 text-right font-medium text-gray-500 dark:text-zinc-400">
                  Discount
                </th>
                <th className="px-4 py-3 text-center font-medium text-gray-500 dark:text-zinc-400">
                  Taxable
                </th>
                <th className="px-5 py-3 text-right font-medium text-gray-500 dark:text-zinc-400">
                  Line Total
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
              {items.map((item) => (
                <tr key={item.id}>
                  <td className="px-5 py-3.5 align-top">
                    <div className="font-medium text-gray-900 dark:text-zinc-100">
                      {item.description}
                    </div>
                    {(item.skuSnapshot || item.unitOfMeasureSnapshot) && (
                      <div className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5 flex flex-wrap gap-2">
                        {item.skuSnapshot && (
                          <span className="font-mono">SKU: {item.skuSnapshot}</span>
                        )}
                        {item.unitOfMeasureSnapshot && (
                          <span>Unit: {item.unitOfMeasureSnapshot}</span>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3.5 text-right tabular-nums text-gray-700 dark:text-zinc-300">
                    {item.quantity}
                  </td>
                  <td className="px-4 py-3.5 text-right tabular-nums text-gray-700 dark:text-zinc-300">
                    {formatCurrency(item.unitPrice, currency)}
                  </td>
                  <td className="px-4 py-3.5 text-right tabular-nums text-gray-600 dark:text-zinc-400">
                    {item.lineDiscountAmount > 0
                      ? `-${formatCurrency(item.lineDiscountAmount, currency)}`
                      : "—"}
                  </td>
                  <td className="px-4 py-3.5 text-center">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                        item.isTaxable && !invoice.isTaxExempt
                          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                          : "bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-zinc-400"
                      }`}
                    >
                      {item.isTaxable && !invoice.isTaxExempt ? "Yes" : "No"}
                    </span>
                  </td>
                  <td className="px-5 py-3.5 text-right font-semibold tabular-nums text-gray-900 dark:text-zinc-100">
                    {formatCurrency(item.totalPrice, currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Mobile Card View */}
        <div className="md:hidden divide-y divide-gray-200 dark:divide-zinc-800">
          {items.map((item) => (
            <div key={item.id} className="p-4 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-medium text-gray-900 dark:text-zinc-100">
                    {item.description}
                  </p>
                  {item.skuSnapshot && (
                    <p className="text-xs font-mono text-gray-500 dark:text-zinc-400">
                      SKU: {item.skuSnapshot}
                    </p>
                  )}
                </div>
                <span className="font-semibold tabular-nums text-gray-900 dark:text-zinc-100">
                  {formatCurrency(item.totalPrice, currency)}
                </span>
              </div>
              <div className="text-xs text-gray-600 dark:text-zinc-400 flex flex-wrap gap-x-4 gap-y-1">
                <span>
                  {item.quantity} × {formatCurrency(item.unitPrice, currency)}
                </span>
                {item.lineDiscountAmount > 0 && (
                  <span>
                    Disc: -{formatCurrency(item.lineDiscountAmount, currency)}
                  </span>
                )}
                <span>
                  {item.isTaxable && !invoice.isTaxExempt ? "Taxable" : "Non-taxable"}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Totals & Notes Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Notes & Payment Instructions */}
        <div className="lg:col-span-2 rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm space-y-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
            Notes & Instructions
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400 mb-1">
                Notes
              </p>
              <p className="text-gray-700 dark:text-zinc-300 whitespace-pre-wrap">
                {invoice.notes || "No notes added."}
              </p>
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400 mb-1">
                Payment Instructions
              </p>
              <p className="text-gray-700 dark:text-zinc-300 whitespace-pre-wrap">
                {invoice.paymentInstructions || "No payment instructions specified."}
              </p>
            </div>
          </div>
        </div>

        {/* Financial Summary */}
        <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm space-y-3">
          <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
            Financial Summary
          </h2>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between text-gray-600 dark:text-zinc-400">
              <dt>Subtotal</dt>
              <dd className="tabular-nums font-medium text-gray-900 dark:text-zinc-100">
                {formatCurrency(invoice.subtotal, currency)}
              </dd>
            </div>
            {lineDiscountsTotal > 0 && (
              <div className="flex justify-between text-gray-600 dark:text-zinc-400">
                <dt>Line Discounts</dt>
                <dd className="tabular-nums">
                  -{formatCurrency(lineDiscountsTotal, currency)}
                </dd>
              </div>
            )}
            {invoice.invoiceDiscountAmount > 0 && (
              <div className="flex justify-between text-gray-600 dark:text-zinc-400">
                <dt>Invoice Discount</dt>
                <dd className="tabular-nums">
                  -{formatCurrency(invoice.invoiceDiscountAmount, currency)}
                </dd>
              </div>
            )}
            <div className="flex justify-between text-gray-600 dark:text-zinc-400">
              <dt>Taxable Base</dt>
              <dd className="tabular-nums">
                {formatCurrency(invoice.taxableAmount, currency)}
              </dd>
            </div>
            <div className="flex justify-between text-gray-600 dark:text-zinc-400">
              <dt>
                {invoice.isTaxExempt
                  ? "Tax (Exempt)"
                  : `${invoice.taxName} (${invoice.taxRate}%)`}
              </dt>
              <dd className="tabular-nums">
                {formatCurrency(invoice.taxAmount, currency)}
              </dd>
            </div>
            <div className="pt-2 border-t border-gray-200 dark:border-zinc-800 flex justify-between text-base font-bold text-gray-900 dark:text-zinc-50">
              <dt>Total</dt>
              <dd className="tabular-nums">
                {formatCurrency(invoice.totalAmount, currency)}
              </dd>
            </div>
            {!isDraft && (
              <>
                <div className="flex justify-between text-xs text-gray-500 dark:text-zinc-400 pt-1">
                  <dt>Amount Paid</dt>
                  <dd className="tabular-nums">
                    {formatCurrency(invoice.paidAmount, currency)}
                  </dd>
                </div>
                <div className="flex justify-between text-sm font-semibold text-gray-900 dark:text-zinc-100">
                  <dt>Balance Due</dt>
                  <dd className="tabular-nums">
                    {formatCurrency(invoice.outstandingBalance, currency)}
                  </dd>
                </div>
              </>
            )}
          </dl>
        </div>
      </div>

      {/* Payment History Section (T043, FR-020..FR-023) */}
      {!isDraft && (
        <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-gray-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CreditCard className="h-4 w-4 text-gray-500 dark:text-zinc-400" />
              <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
                Payment History
              </h2>
              {canViewPayments && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-400">
                  {payments.length}
                </span>
              )}
            </div>
            {(paymentsLoading || isRefreshing) && (
              <div
                role="status"
                className="inline-flex items-center gap-1.5 text-xs text-blue-600 dark:text-blue-400"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Refreshing payment history...</span>
              </div>
            )}
          </div>

          {!canViewPayments ? (
            <div className="px-5 py-6 flex items-center gap-2 text-xs sm:text-sm text-gray-500 dark:text-zinc-400">
              <Lock className="h-4 w-4 shrink-0" />
              <span>
                Payment history requires the{" "}
                <code className="font-mono text-xs">invoice_payments:read</code> permission.
              </span>
            </div>
          ) : paymentsError ? (
            <div
              role="alert"
              className="m-5 rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300 flex items-center gap-2"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{paymentsError}</span>
            </div>
          ) : paymentsLoading && payments.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-gray-500 dark:text-zinc-400 flex items-center justify-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading payment records...</span>
            </div>
          ) : payments.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-gray-500 dark:text-zinc-400">
              No payments have been recorded for this invoice yet.
            </div>
          ) : (
            <>
              {/* Desktop Payment History Table */}
              <div className="hidden md:block overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 dark:divide-zinc-800 text-sm">
                  <thead className="bg-gray-50 dark:bg-zinc-950/60">
                    <tr>
                      <th className="px-5 py-3 text-left font-medium text-gray-500 dark:text-zinc-400">
                        Payment #
                      </th>
                      <th className="px-4 py-3 text-left font-medium text-gray-500 dark:text-zinc-400">
                        Date
                      </th>
                      <th className="px-4 py-3 text-left font-medium text-gray-500 dark:text-zinc-400">
                        Method
                      </th>
                      <th className="px-4 py-3 text-left font-medium text-gray-500 dark:text-zinc-400">
                        Reference
                      </th>
                      <th className="px-4 py-3 text-center font-medium text-gray-500 dark:text-zinc-400">
                        Status
                      </th>
                      <th className="px-4 py-3 text-right font-medium text-gray-500 dark:text-zinc-400">
                        Amount
                      </th>
                      <th className="px-5 py-3 text-right font-medium text-gray-500 dark:text-zinc-400">
                        Balance After Payment
                      </th>
                      <th className="px-5 py-3 text-right font-medium text-gray-500 dark:text-zinc-400 print:hidden">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
                    {payments.map((payment) => {
                      const pBadge = getPaymentStatusBadge(payment.status);
                      const isReversed = payment.status === "reversed";
                      return (
                        <tr
                          key={payment.id}
                          className={
                            isReversed
                              ? "bg-red-50/30 dark:bg-red-950/10"
                              : undefined
                          }
                        >
                          <td className="px-5 py-3 font-mono text-xs font-semibold text-gray-900 dark:text-zinc-100 whitespace-nowrap">
                            <div>{payment.paymentNumber}</div>
                            {isReversed && payment.reversalReason && (
                              <div className="font-sans font-normal text-[11px] text-red-700 dark:text-red-300 mt-0.5 max-w-xs truncate" title={payment.reversalReason}>
                                Reversed: {payment.reversalReason}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-gray-600 dark:text-zinc-400 whitespace-nowrap">
                            {formatCalendarDate(payment.paymentDate)}
                          </td>
                          <td className="px-4 py-3 text-gray-800 dark:text-zinc-200 whitespace-nowrap">
                            {formatPaymentMethodLabel(payment.paymentMethod)}
                          </td>
                          <td className="px-4 py-3 font-mono text-xs text-gray-600 dark:text-zinc-400">
                            {payment.referenceNo || "—"}
                          </td>
                          <td className="px-4 py-3 text-center">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ring-1 ring-inset ${pBadge.className}`}
                            >
                              {pBadge.label}
                            </span>
                          </td>
                          <td
                            className={`px-4 py-3 text-right tabular-nums font-medium whitespace-nowrap ${
                              isReversed
                                ? "line-through text-gray-400 dark:text-zinc-500"
                                : "text-gray-900 dark:text-zinc-100"
                            }`}
                          >
                            {formatCurrency(payment.amount, currency)}
                          </td>
                          <td className="px-5 py-3 text-right tabular-nums font-semibold text-gray-900 dark:text-zinc-100 whitespace-nowrap">
                            {formatCurrency(payment.balanceAfterPayment, currency)}
                          </td>
                          <td className="px-5 py-3 text-right whitespace-nowrap print:hidden">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                aria-label={`Print receipt ${payment.paymentNumber}`}
                                onClick={() => {
                                  setIsInvoicePrintOpen(false);
                                  setReceiptPayment(payment);
                                }}
                                className="h-7 px-2.5 text-xs"
                              >
                                <Printer className="h-3 w-3 mr-1" />
                                Print Receipt
                              </Button>
                              {canReversePayment &&
                                !isCancelled &&
                                payment.status === "recorded" && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    aria-label={`Reverse payment ${payment.paymentNumber}`}
                                    onClick={() => setReversingPayment(payment)}
                                    className="h-7 px-2.5 text-xs text-amber-700 border-amber-200 hover:bg-amber-50 dark:text-amber-300 dark:border-amber-900/60 dark:hover:bg-amber-950/30"
                                  >
                                    <RotateCcw className="h-3 w-3 mr-1" />
                                    Reverse
                                  </Button>
                                )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Payment History Cards */}
              <div className="md:hidden divide-y divide-gray-200 dark:divide-zinc-800">
                {payments.map((payment) => {
                  const pBadge = getPaymentStatusBadge(payment.status);
                  const isReversed = payment.status === "reversed";
                  return (
                    <div
                      key={payment.id}
                      className={`p-4 space-y-2 text-sm ${
                        isReversed ? "bg-red-50/30 dark:bg-red-950/10" : ""
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="font-mono text-xs font-semibold text-gray-900 dark:text-zinc-100">
                            {payment.paymentNumber}
                          </p>
                          <p className="text-xs text-gray-500 dark:text-zinc-400">
                            {formatCalendarDate(payment.paymentDate)} ·{" "}
                            {formatPaymentMethodLabel(payment.paymentMethod)}
                          </p>
                        </div>
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ring-1 ring-inset ${pBadge.className}`}
                        >
                          {pBadge.label}
                        </span>
                      </div>
                      {payment.referenceNo && (
                        <p className="font-mono text-xs text-gray-600 dark:text-zinc-400">
                          Ref: {payment.referenceNo}
                        </p>
                      )}
                      {isReversed && payment.reversalReason && (
                        <p className="text-xs text-red-700 dark:text-red-300">
                          Reversal reason: {payment.reversalReason}
                        </p>
                      )}
                      <div className="flex items-center justify-between pt-1 text-xs">
                        <span className="text-gray-600 dark:text-zinc-400">
                          Paid:{" "}
                          <strong
                            className={`tabular-nums ${
                              isReversed
                                ? "line-through text-gray-400 dark:text-zinc-500"
                                : "text-gray-900 dark:text-zinc-100"
                            }`}
                          >
                            {formatCurrency(payment.amount, currency)}
                          </strong>
                        </span>
                        <span className="text-gray-600 dark:text-zinc-400">
                          Balance after:{" "}
                          <strong className="text-gray-900 dark:text-zinc-100 tabular-nums">
                            {formatCurrency(payment.balanceAfterPayment, currency)}
                          </strong>
                        </span>
                      </div>
                      <div className="pt-1 flex justify-end gap-2 print:hidden">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`Print receipt ${payment.paymentNumber} (mobile)`}
                          onClick={() => {
                            setIsInvoicePrintOpen(false);
                            setReceiptPayment(payment);
                          }}
                          className="h-7 px-2.5 text-xs"
                        >
                          <Printer className="h-3 w-3 mr-1" />
                          Print Receipt
                        </Button>
                        {canReversePayment && !isCancelled && payment.status === "recorded" && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Reverse payment ${payment.paymentNumber} (mobile)`}
                            onClick={() => setReversingPayment(payment)}
                            className="h-7 px-2.5 text-xs text-amber-700 border-amber-200 hover:bg-amber-50 dark:text-amber-300 dark:border-amber-900/60 dark:hover:bg-amber-950/30"
                          >
                            <RotateCcw className="h-3 w-3 mr-1" />
                            Reverse
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* Document Lifecycle & Audit Trail */}
      <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm space-y-4">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-gray-500 dark:text-zinc-400" />
          <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
            Audit & Lifecycle History
          </h2>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm bg-gray-50 dark:bg-zinc-950/60 rounded-lg p-3.5 border border-gray-100 dark:border-zinc-800">
          <div>
            <span className="text-xs text-gray-500 dark:text-zinc-400 block">Created</span>
            <span className="font-medium text-gray-900 dark:text-zinc-100">
              {formatDateTime(invoice.createdAt)}
            </span>
          </div>
          <div>
            <span className="text-xs text-gray-500 dark:text-zinc-400 block">
              Last Updated
            </span>
            <span className="font-medium text-gray-900 dark:text-zinc-100">
              {formatDateTime(invoice.updatedAt)}
            </span>
          </div>
          <div>
            <span className="text-xs text-gray-500 dark:text-zinc-400 block">Issued</span>
            <span className="font-medium text-gray-900 dark:text-zinc-100">
              {invoice.issuedAt ? formatDateTime(invoice.issuedAt) : "Not issued"}
            </span>
          </div>
        </div>

        {auditEvents.length > 0 ? (
          <ul className="divide-y divide-gray-100 dark:divide-zinc-800 text-sm">
            {auditEvents.map((ev) => {
              const reasonMeta =
                typeof ev.metadata.reason === "string" && ev.metadata.reason.trim().length > 0
                  ? ev.metadata.reason.trim()
                  : null;
              return (
                <li
                  key={ev.id}
                  className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-blue-500 shrink-0" />
                    <span className="font-medium text-gray-900 dark:text-zinc-100">
                      {formatAuditEventLabel(ev.eventType)}
                    </span>
                    {ev.actorName && (
                      <span className="text-xs text-gray-500 dark:text-zinc-400">
                        by {ev.actorName}
                      </span>
                    )}
                    {reasonMeta && (
                      <span className="text-xs text-gray-500 dark:text-zinc-400">
                        — {reasonMeta}
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-gray-500 dark:text-zinc-400 flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5" />
                    {formatDateTime(ev.createdAt)}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-xs text-gray-500 dark:text-zinc-400">
            Detailed organization audit log entries are visible to workspace owners and
            administrators.
          </p>
        )}
      </div>

      {/* Confirm Issue Modal */}
      {confirmMode === "issue" && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="issue-invoice-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xl space-y-4">
            <h3
              id="issue-invoice-title"
              className="text-lg font-semibold text-gray-900 dark:text-zinc-50"
            >
              Issue Invoice?
            </h3>
            <p className="text-sm text-gray-600 dark:text-zinc-400">
              Issuing this invoice will assign an immutable sequential invoice number (
              <span className="font-mono">INV-YYYYMMDD-XXXX</span>) and lock the draft from
              further edits or deletion.
            </p>
            {actionError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
              >
                {actionError}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={isMutating}
                onClick={() => setConfirmMode(null)}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={isMutating}
                onClick={handleConfirmIssue}
                className="bg-blue-600 hover:bg-blue-700 text-white"
              >
                {isMutating ? "Issuing..." : "Confirm Issue"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Delete Draft Modal */}
      {confirmMode === "delete" && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-draft-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xl space-y-4">
            <h3
              id="delete-draft-title"
              className="text-lg font-semibold text-gray-900 dark:text-zinc-50"
            >
              Delete Draft Invoice?
            </h3>
            <p className="text-sm text-gray-600 dark:text-zinc-400">
              This will permanently remove the draft invoice and its line items. This action
              cannot be undone.
            </p>
            {actionError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
              >
                {actionError}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={isMutating}
                onClick={() => setConfirmMode(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={isMutating}
                onClick={handleConfirmDelete}
              >
                {isMutating ? "Deleting..." : "Confirm Delete"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Record Payment Modal (T042) */}
      {isPayable && canRecordPayment && (
        <InvoicePaymentModal
          isOpen={isPaymentModalOpen}
          onClose={() => setIsPaymentModalOpen(false)}
          slug={slug}
          invoiceId={invoice.id}
          invoiceNumber={invoice.invoiceNumber ?? "Invoice"}
          currency={currency}
          totalAmount={invoice.totalAmount}
          paidAmount={invoice.paidAmount}
          outstandingBalance={invoice.outstandingBalance}
          defaultPaymentDate={resolvedDefaultPaymentDate}
          onSuccess={handlePaymentSuccess}
        />
      )}

      {/* Cancel Issued Invoice Modal (T045) */}
      {canOpenCancel && (
        <CancelInvoiceDialog
          isOpen={isCancelDialogOpen}
          onClose={() => setIsCancelDialogOpen(false)}
          slug={slug}
          invoiceId={invoice.id}
          invoiceNumber={invoice.invoiceNumber}
          hasActivePayments={hasActivePayments}
          paidAmount={invoice.paidAmount}
          currency={currency}
          onSuccess={handleCancelSuccess}
        />
      )}

      {/* Reverse Payment Modal (T046) */}
      {canReversePayment && !isCancelled && (
        <ReversePaymentDialog
          isOpen={reversingPayment !== null}
          onClose={() => setReversingPayment(null)}
          slug={slug}
          payment={reversingPayment}
          invoiceNumber={invoice.invoiceNumber}
          currency={currency}
          onSuccess={handleReverseSuccess}
        />
      )}
      </div>

      {/* Browser Printable Invoice Modal (T049, T052) */}
      {isInvoicePrintOpen && (
        <InvoicePrintView
          detail={detail}
          canViewPayments={canViewPayments}
          onClose={() => setIsInvoicePrintOpen(false)}
        />
      )}

      {/* Immutable Per-Payment Printable Receipt Modal (T050, T052) */}
      {receiptPayment && (
        <PaymentReceiptPrint
          receipt={{
            payment: receiptPayment,
            invoice: {
              id: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              issueDate: invoice.issueDate,
              dueDate: invoice.dueDate,
              totalAmount: invoice.totalAmount,
              currency,
              customerNameSnapshot: invoice.customerNameSnapshot,
              customerEmailSnapshot: invoice.customerEmailSnapshot,
              customerPhoneSnapshot: invoice.customerPhoneSnapshot,
            },
            organization: detail.organization,
          }}
          onClose={() => setReceiptPayment(null)}
        />
      )}
    </>
  );
}
