"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Clock,
  DollarSign,
  FileText,
  FolderKanban,
  Loader2,
  RefreshCw,
  TrendingDown,
  Wallet,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getInvoicesExpensesSummaryAction } from "@/actions/financial-summary-actions";
import {
  getSummaryDatePresetRange,
  type SummaryDatePreset,
} from "@/lib/expenses/summary-helpers";
import { formatCalendarDate } from "@/lib/invoices/formatters";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import { summaryDateRangeSchema } from "@/lib/validations/expense-schemas";
import type { InvoicesExpensesSummary } from "@/types/expenses";

export interface FinancialSummaryDashboardProps {
  slug: string;
  workspace: "invoices" | "expenses";
  initialSummary: InvoicesExpensesSummary | null;
  initialFromDate: string;
  initialToDate: string;
  orgTimezone: string;
  initialError?: string | null;
  refreshTrigger?: number;
}

const PRESETS: Array<{ key: SummaryDatePreset; label: string }> = [
  { key: "today", label: "Today" },
  { key: "this_month", label: "This Month" },
  { key: "last_30_days", label: "Last 30 Days" },
  { key: "this_year", label: "This Year" },
];

function safeFormatMoney(amount: number, currency: string): string {
  try {
    return formatExactCurrency(amount, currency);
  } catch {
    return `${currency} —`;
  }
}

export function FinancialSummaryDashboard({
  slug,
  workspace,
  initialSummary,
  initialFromDate,
  initialToDate,
  orgTimezone,
  initialError = null,
  refreshTrigger = 0,
}: FinancialSummaryDashboardProps) {
  const [summary, setSummary] = useState<InvoicesExpensesSummary | null>(initialSummary);
  const [fromInput, setFromInput] = useState<string>(initialFromDate);
  const [toInput, setToInput] = useState<string>(initialToDate);
  const [appliedFrom, setAppliedFrom] = useState<string>(
    initialSummary?.fromDate ?? initialFromDate
  );
  const [appliedTo, setAppliedTo] = useState<string>(
    initialSummary?.toDate ?? initialToDate
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(initialError);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  // Track whether the user has manually refined the summary period in client state so a background
  // router.refresh() after list mutations does not clobber their selected custom date range.
  const hasCustomRangeRef = useRef(false);
  const lastInitialRangeRef = useRef(`${initialFromDate}..${initialToDate}`);
  const appliedRangeRef = useRef({
    from: initialSummary?.fromDate ?? initialFromDate,
    to: initialSummary?.toDate ?? initialToDate,
  });
  const lastHandledRefreshTriggerRef = useRef(refreshTrigger);

  useEffect(() => {
    const nextKey = `${initialFromDate}..${initialToDate}`;
    const rangePropChanged = nextKey !== lastInitialRangeRef.current;
    lastInitialRangeRef.current = nextKey;

    if (rangePropChanged) {
      hasCustomRangeRef.current = false;
      const nextFrom = initialSummary?.fromDate ?? initialFromDate;
      const nextTo = initialSummary?.toDate ?? initialToDate;
      appliedRangeRef.current = { from: nextFrom, to: nextTo };
      setFromInput(initialFromDate);
      setToInput(initialToDate);
      setAppliedFrom(nextFrom);
      setAppliedTo(nextTo);
      setSummary(initialSummary);
      setErrorMsg(initialError);
      return;
    }

    if (!hasCustomRangeRef.current) {
      setSummary(initialSummary);
      setErrorMsg(initialError);
    }
  }, [initialSummary, initialFromDate, initialToDate, initialError]);

  const fetchSummaryRange = useCallback(
    async (nextFrom: string, nextTo: string) => {
      const parsed = summaryDateRangeSchema.safeParse({
        fromDate: nextFrom,
        toDate: nextTo,
      });

      if (!parsed.success) {
        const flattened = parsed.error.flatten();
        const message =
          flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Please select a valid date range (start date on or before end date).";
        setErrorMsg(message);
        return;
      }

      setIsLoading(true);
      setErrorMsg(null);

      try {
        const res = await getInvoicesExpensesSummaryAction(
          slug,
          parsed.data.fromDate,
          parsed.data.toDate
        );
        if (!res.success) {
          setErrorMsg(res.error.message);
          return;
        }
        appliedRangeRef.current = { from: res.data.fromDate, to: res.data.toDate };
        setSummary(res.data);
        setAppliedFrom(res.data.fromDate);
        setAppliedTo(res.data.toDate);
        hasCustomRangeRef.current =
          res.data.fromDate !== initialFromDate || res.data.toDate !== initialToDate;
      } catch {
        setErrorMsg("Unable to load operational financial summary.");
      } finally {
        setIsLoading(false);
      }
    },
    [slug, initialFromDate, initialToDate]
  );

  const fetchSummaryRangeRef = useRef(fetchSummaryRange);
  fetchSummaryRangeRef.current = fetchSummaryRange;

  // Refresh active summary period once per trigger increment (without re-firing on range state updates)
  useEffect(() => {
    if (refreshTrigger > lastHandledRefreshTriggerRef.current) {
      lastHandledRefreshTriggerRef.current = refreshTrigger;
      void fetchSummaryRangeRef.current(
        appliedRangeRef.current.from,
        appliedRangeRef.current.to
      );
    }
  }, [refreshTrigger]);

  const handleApplySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void fetchSummaryRange(fromInput, toInput);
  };

  const handlePresetSelect = (preset: SummaryDatePreset) => {
    const range = getSummaryDatePresetRange(preset, orgTimezone);
    setFromInput(range.fromDate);
    setToInput(range.toDate);
    void fetchSummaryRange(range.fromDate, range.toDate);
  };

  const displayCurrency = summary?.currency ?? "";
  const displayTimezone = summary?.timezone ?? orgTimezone;

  const hasPeriodInvoiceActivity = summary
    ? summary.periodInvoices.issuedCount > 0 ||
      summary.periodInvoices.collectedPaymentsCount > 0
    : false;

  const hasPeriodExpenseActivity = summary
    ? summary.periodExpenses.activeCount > 0
    : false;

  return (
    <section
      aria-label="Operational Financial Summary"
      aria-busy={isLoading}
      data-testid="financial-summary-dashboard"
      className="rounded-xl border border-gray-200 bg-white p-4 sm:p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-5"
    >
      {/* Header & Date-Range Controls */}
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4 border-b border-gray-100 dark:border-gray-800 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {workspace === "invoices"
                ? "Billing & Receivables Summary"
                : "Operational Expenses Summary"}
            </h2>
            {displayCurrency && (
              <span className="inline-flex items-center rounded-md bg-gray-100 px-2 py-0.5 text-xs font-mono font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                {displayCurrency}
              </span>
            )}
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                Period:{" "}
                <strong className="font-medium text-gray-700 dark:text-gray-300">
                  {formatCalendarDate(appliedFrom)} – {formatCalendarDate(appliedTo)}
                </strong>
              </span>
            </span>
            <span aria-hidden="true">·</span>
            <span>Timezone: {displayTimezone}</span>
          </p>
        </div>

        {/* Period Date Filter Form */}
        <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick summary date presets">
            {PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                disabled={isLoading}
                onClick={() => handlePresetSelect(p.key)}
                className="rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {p.label}
              </button>
            ))}
          </div>

          <form
            onSubmit={handleApplySubmit}
            className="flex flex-wrap items-end gap-2"
            noValidate
          >
            <div>
              <label
                htmlFor="summary-from-date"
                className="block text-[11px] font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Summary From
              </label>
              <Input
                id="summary-from-date"
                type="date"
                value={fromInput}
                disabled={isLoading}
                onChange={(e) => setFromInput(e.target.value)}
                className="h-9 text-xs w-36"
              />
            </div>

            <div>
              <label
                htmlFor="summary-to-date"
                className="block text-[11px] font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Summary To
              </label>
              <Input
                id="summary-to-date"
                type="date"
                value={toInput}
                disabled={isLoading}
                onChange={(e) => setToInput(e.target.value)}
                className="h-9 text-xs w-36"
              />
            </div>

            <Button
              type="submit"
              variant="secondary"
              size="sm"
              disabled={isLoading}
              className="h-9 gap-1.5"
            >
              {isLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>Apply Period</span>
            </Button>
          </form>
        </div>
      </div>

      {/* Error State (preserves list & lets user retry cleanly) */}
      {errorMsg && (
        <div
          role="status"
          aria-live="polite"
          data-testid="summary-error-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isLoading}
            onClick={() => void fetchSummaryRange(fromInput, toInput)}
            className="h-7 text-xs"
          >
            Retry
          </Button>
        </div>
      )}

      {/* Loading Skeleton when no summary data loaded yet */}
      {isLoading && !summary && (
        <div
          className="grid grid-cols-1 sm:grid-cols-3 gap-3 animate-pulse"
          aria-label="Loading financial summary"
        >
          {[1, 2, 3].map((k) => (
            <div
              key={k}
              className="h-24 rounded-lg border border-gray-200 bg-gray-50 dark:border-gray-800 dark:bg-gray-800/50"
            />
          ))}
        </div>
      )}

      {summary && (
        <div className="space-y-5">
          {workspace === "invoices" ? (
            <>
              {/* INVOICES VIEW SECTION 1: PERIOD ACTIVITY */}
              <div className="space-y-2.5" data-testid="summary-period-activity">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    Period Activity ({formatCalendarDate(summary.fromDate)} –{" "}
                    {formatCalendarDate(summary.toDate)})
                  </h3>
                  <span className="text-[11px] text-gray-500 dark:text-gray-400">
                    Excludes draft & cancelled invoices and reversed payments
                  </span>
                </div>

                {!hasPeriodInvoiceActivity && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 px-3 py-2">
                    No issued invoices or collected payments recorded for this date range.
                  </p>
                )}

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                  {/* Issued Invoices in Period */}
                  <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-800 dark:bg-gray-800/40">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Issued in Period</span>
                      <FileText className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-period-issued-total"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(summary.periodInvoices.issuedTotal, summary.currency)}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.periodInvoices.issuedCount} invoice
                      {summary.periodInvoices.issuedCount === 1 ? "" : "s"} · Paid:{" "}
                      {summary.periodInvoices.paidCount} (
                      {safeFormatMoney(summary.periodInvoices.paidTotal, summary.currency)}) · Part:{" "}
                      {summary.periodInvoices.partiallyPaidCount} (
                      {safeFormatMoney(
                        summary.periodInvoices.partiallyPaidTotal,
                        summary.currency
                      )}
                      )
                    </p>
                  </div>

                  {/* Collected Payments in Period */}
                  <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-800 dark:bg-gray-800/40">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Payments Collected in Period</span>
                      <Wallet className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-period-collected-total"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(
                        summary.periodInvoices.collectedPaymentsTotal,
                        summary.currency
                      )}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.periodInvoices.collectedPaymentsCount} recorded payment
                      {summary.periodInvoices.collectedPaymentsCount === 1 ? "" : "s"} by payment
                      date
                    </p>
                  </div>

                  {/* Period Active Expenses Cross-Summary */}
                  <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-800 dark:bg-gray-800/40">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Active Expenses in Period</span>
                      <TrendingDown className="h-4 w-4 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-period-expenses-total"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(summary.periodExpenses.activeTotal, summary.currency)}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.periodExpenses.activeCount} active · Paid:{" "}
                      {safeFormatMoney(summary.periodExpenses.paidTotal, summary.currency)} · Unpaid:{" "}
                      {safeFormatMoney(summary.periodExpenses.unpaidTotal, summary.currency)}
                    </p>
                  </div>
                </div>
              </div>

              {/* INVOICES VIEW SECTION 2: CURRENT RECEIVABLES AS OF TODAY (DATE-INDEPENDENT) */}
              <div
                className="rounded-lg border border-blue-100 bg-blue-50/40 p-4 dark:border-blue-900/40 dark:bg-blue-950/20 space-y-2.5"
                data-testid="summary-current-receivables"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-blue-800 dark:text-blue-300">
                    Current Receivables — As of Today ({formatCalendarDate(summary.asOfDate)})
                  </h3>
                  <span className="inline-flex items-center rounded-full bg-blue-100 px-2 py-0.5 text-[11px] font-medium text-blue-800 dark:bg-blue-900/60 dark:text-blue-200">
                    Point-in-time balance · Independent of period dates
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div className="rounded-lg border border-blue-200/80 bg-white p-3.5 dark:border-blue-900/50 dark:bg-gray-900">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Open Receivables</span>
                      <DollarSign className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-open-receivables-total"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(
                        summary.currentReceivables.openBalanceTotal,
                        summary.currency
                      )}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.currentReceivables.openInvoiceCount} open invoice
                      {summary.currentReceivables.openInvoiceCount === 1 ? "" : "s"} (issued &
                      partially paid)
                    </p>
                  </div>

                  <div className="rounded-lg border border-red-200/80 bg-white p-3.5 dark:border-red-900/50 dark:bg-gray-900">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Overdue Receivables</span>
                      <Clock className="h-4 w-4 text-red-600 dark:text-red-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-overdue-receivables-total"
                      className={`mt-1.5 text-xl font-bold tabular-nums ${
                        summary.currentReceivables.overdueInvoiceCount > 0
                          ? "text-red-600 dark:text-red-400"
                          : "text-gray-900 dark:text-gray-100"
                      }`}
                    >
                      {safeFormatMoney(
                        summary.currentReceivables.overdueBalanceTotal,
                        summary.currency
                      )}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.currentReceivables.overdueInvoiceCount} overdue invoice
                      {summary.currentReceivables.overdueInvoiceCount === 1 ? "" : "s"} (due before{" "}
                      {formatCalendarDate(summary.asOfDate)})
                    </p>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <>
              {/* EXPENSES VIEW SECTION 1: PERIOD ACTIVE EXPENSES */}
              <div className="space-y-2.5" data-testid="summary-period-expenses">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    Period Expense Totals ({formatCalendarDate(summary.fromDate)} –{" "}
                    {formatCalendarDate(summary.toDate)})
                  </h3>
                  <span className="text-[11px] text-gray-500 dark:text-gray-400">
                    Active expenses only · Excludes voided & corrected records
                  </span>
                </div>

                {!hasPeriodExpenseActivity && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 px-3 py-2">
                    No active expenses recorded in this period.
                  </p>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                  <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-800 dark:bg-gray-800/40">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Active Expenses Total</span>
                      <TrendingDown className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-expenses-active-total"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(summary.periodExpenses.activeTotal, summary.currency)}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.periodExpenses.activeCount} active expense
                      {summary.periodExpenses.activeCount === 1 ? "" : "s"}
                    </p>
                  </div>

                  <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-800 dark:bg-gray-800/40">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Paid Expenses</span>
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-expenses-paid-total"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(summary.periodExpenses.paidTotal, summary.currency)}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.periodExpenses.paidCount} settled expense
                      {summary.periodExpenses.paidCount === 1 ? "" : "s"}
                    </p>
                  </div>

                  <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-800 dark:bg-gray-800/40">
                    <div className="flex items-center justify-between text-xs font-medium text-gray-600 dark:text-gray-400">
                      <span>Unpaid Expenses</span>
                      <Clock className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-expenses-unpaid-total"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(summary.periodExpenses.unpaidTotal, summary.currency)}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      {summary.periodExpenses.unpaidCount} awaiting settlement
                    </p>
                  </div>

                  <div className="rounded-lg border border-blue-100 bg-blue-50/50 p-4 dark:border-blue-900/40 dark:bg-blue-950/20">
                    <div className="flex items-center justify-between text-xs font-medium text-blue-800 dark:text-blue-300">
                      <span>Open Receivables (As of Today)</span>
                      <Wallet className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                    </div>
                    <p
                      data-testid="kpi-expenses-open-receivables"
                      className="mt-1.5 text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums"
                    >
                      {safeFormatMoney(
                        summary.currentReceivables.openBalanceTotal,
                        summary.currency
                      )}
                    </p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      As of {formatCalendarDate(summary.asOfDate)} · Period collected:{" "}
                      {safeFormatMoney(
                        summary.periodInvoices.collectedPaymentsTotal,
                        summary.currency
                      )}
                    </p>
                  </div>
                </div>
              </div>

              {/* EXPENSES VIEW SECTION 2: CATEGORY BREAKDOWN */}
              <div className="space-y-2.5" data-testid="summary-expense-categories">
                <div className="flex items-center gap-2">
                  <FolderKanban className="h-4 w-4 text-gray-500 dark:text-gray-400" aria-hidden="true" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    Category Breakdown ({formatCalendarDate(summary.fromDate)} –{" "}
                    {formatCalendarDate(summary.toDate)})
                  </h3>
                </div>

                {summary.periodExpenses.byCategory.length === 0 ? (
                  <p className="text-xs text-gray-500 dark:text-gray-400 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 px-3 py-2">
                    No categorized active expenses recorded in this period.
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-gray-50 text-gray-600 dark:bg-gray-800/70 dark:text-gray-400">
                        <tr>
                          <th scope="col" className="px-3.5 py-2.5 font-medium">
                            Category
                          </th>
                          <th scope="col" className="px-3.5 py-2.5 font-medium text-right">
                            Count
                          </th>
                          <th scope="col" className="px-3.5 py-2.5 font-medium text-right">
                            Paid
                          </th>
                          <th scope="col" className="px-3.5 py-2.5 font-medium text-right">
                            Unpaid
                          </th>
                          <th scope="col" className="px-3.5 py-2.5 font-medium text-right">
                            Total
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                        {summary.periodExpenses.byCategory.map((cat) => (
                          <tr
                            key={cat.categoryId}
                            className="bg-white hover:bg-gray-50/70 dark:bg-gray-900 dark:hover:bg-gray-800/40"
                          >
                            <td className="px-3.5 py-2.5 font-medium text-gray-900 dark:text-gray-100">
                              <div className="flex items-center gap-2">
                                <span>{cat.categoryName}</span>
                                {cat.categoryStatus === "archived" && (
                                  <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium text-gray-600 ring-1 ring-inset ring-gray-500/20 dark:bg-gray-800 dark:text-gray-300">
                                    Archived
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3.5 py-2.5 text-right tabular-nums text-gray-600 dark:text-gray-400">
                              {cat.expenseCount}
                            </td>
                            <td className="px-3.5 py-2.5 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                              {safeFormatMoney(cat.paidAmount, summary.currency)}
                            </td>
                            <td className="px-3.5 py-2.5 text-right tabular-nums text-amber-700 dark:text-amber-400">
                              {safeFormatMoney(cat.unpaidAmount, summary.currency)}
                            </td>
                            <td className="px-3.5 py-2.5 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                              {safeFormatMoney(cat.totalAmount, summary.currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
