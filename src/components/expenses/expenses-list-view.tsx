"use client";

import React, { useCallback, useEffect, useState, useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  ArrowRightLeft,
  Ban,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Edit2,
  Eye,
  FolderKanban,
  Loader2,
  Paperclip,
  Plus,
  Receipt,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  getExpenseCategoriesAction,
  getExpenseDetailAction,
} from "@/actions/expense-actions";
import {
  getExpenseLifecycleBadge,
  getExpensePaymentStatusBadge,
  type ExpenseBadgeDescriptor,
} from "@/lib/expenses/formatters";
import { formatCalendarDate } from "@/lib/invoices/formatters";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import { ExpenseAttachmentsPanel } from "@/components/expenses/expense-attachments-panel";
import { ExpenseCategoriesModal } from "@/components/expenses/expense-categories-modal";
import { ExpenseFormModal } from "@/components/expenses/expense-form-modal";
import { MarkPaidDialog } from "@/components/expenses/mark-paid-dialog";
import { VoidExpenseDialog } from "@/components/expenses/void-expense-dialog";
import { CorrectPaidExpenseModal } from "@/components/expenses/correct-paid-expense-modal";
import { FinancialSummaryDashboard } from "@/components/financials/financial-summary-dashboard";
import { resolveDefaultSummaryDateRange } from "@/lib/expenses/summary-helpers";
import type {
  CorrectPaidExpenseResult,
  ExpenseCategory,
  ExpenseDetail,
  ExpenseLifecycleStatus,
  ExpenseListItem,
  ExpensePaymentStatus,
  ExpenseRecord,
  InvoicesExpensesSummary,
  MarkExpensePaidResult,
  PaginatedExpensesList,
  VoidExpenseResult,
} from "@/types/expenses";

export interface ExpensesListViewProps {
  slug: string;
  initialData: PaginatedExpensesList;
  initialCategories: ExpenseCategory[];
  currency: string;
  defaultExpenseDate: string;
  canCreate: boolean;
  canUpdate: boolean;
  canPay: boolean;
  canVoid: boolean;
  canViewCategories: boolean;
  canManageCategories: boolean;
  canViewFinancialSummary?: boolean;
  initialSummary?: InvoicesExpensesSummary | null;
  initialSummaryFrom?: string;
  initialSummaryTo?: string;
  orgTimezone?: string;
  summaryError?: string | null;
  initialExpenseId?: string | null;
  errorMessage?: string | null;
}

const LIFECYCLE_TABS: Array<{ value: "all" | ExpenseLifecycleStatus; label: string }> = [
  { value: "all", label: "All Lifecycles" },
  { value: "active", label: "Active" },
  { value: "voided", label: "Voided" },
  { value: "corrected", label: "Corrected" },
];

const PAYMENT_OPTIONS: Array<{ value: "all" | ExpensePaymentStatus; label: string }> = [
  { value: "all", label: "All Settlements" },
  { value: "unpaid", label: "Unpaid" },
  { value: "paid", label: "Paid" },
];

const SORT_OPTIONS: Array<{
  value: string;
  sortBy: "expense_date" | "created_at" | "expense_number" | "total_amount";
  sortOrder: "asc" | "desc";
  label: string;
}> = [
  { value: "expense_date:desc", sortBy: "expense_date", sortOrder: "desc", label: "Expense Date (Newest)" },
  { value: "expense_date:asc", sortBy: "expense_date", sortOrder: "asc", label: "Expense Date (Oldest)" },
  { value: "created_at:desc", sortBy: "created_at", sortOrder: "desc", label: "Created (Newest)" },
  { value: "created_at:asc", sortBy: "created_at", sortOrder: "asc", label: "Created (Oldest)" },
  { value: "total_amount:desc", sortBy: "total_amount", sortOrder: "desc", label: "Total Amount (High–Low)" },
  { value: "total_amount:asc", sortBy: "total_amount", sortOrder: "asc", label: "Total Amount (Low–High)" },
  { value: "expense_number:asc", sortBy: "expense_number", sortOrder: "asc", label: "Expense # (A–Z)" },
  { value: "expense_number:desc", sortBy: "expense_number", sortOrder: "desc", label: "Expense # (Z–A)" },
];

function getBadgeClassName(variant: ExpenseBadgeDescriptor["variant"]): string {
  switch (variant) {
    case "default":
      return "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-500/30";
    case "warning":
      return "bg-amber-50 text-amber-700 ring-amber-600/20 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-500/30";
    case "destructive":
      return "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950/40 dark:text-red-300 dark:ring-red-500/30";
    case "secondary":
      return "bg-indigo-50 text-indigo-700 ring-indigo-600/20 dark:bg-indigo-950/40 dark:text-indigo-300 dark:ring-indigo-500/30";
    case "outline":
    default:
      return "bg-gray-100 text-gray-700 ring-gray-500/20 dark:bg-gray-800 dark:text-gray-300 dark:ring-gray-600/30";
  }
}

function formatPaymentMethodLabel(method: string | null): string {
  switch (method) {
    case "cash":
      return "Cash";
    case "card":
      return "Card";
    case "bank_transfer":
      return "Bank Transfer";
    case "other":
      return "Other";
    default:
      return "—";
  }
}

function formatTimestamp(iso: string | null): string {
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

export function ExpensesListView({
  slug,
  initialData,
  initialCategories,
  currency,
  defaultExpenseDate,
  canCreate,
  canUpdate,
  canPay,
  canVoid,
  canViewCategories,
  canManageCategories,
  canViewFinancialSummary = false,
  initialSummary = null,
  initialSummaryFrom,
  initialSummaryTo,
  orgTimezone = "UTC",
  summaryError = null,
  initialExpenseId = null,
  errorMessage,
}: ExpensesListViewProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();

  const currentSearch = searchParams.get("search") ?? "";
  const currentLifecycle =
    (searchParams.get("lifecycleStatus") as "all" | ExpenseLifecycleStatus | null) ?? "all";
  const currentPayment =
    (searchParams.get("paymentStatus") as "all" | ExpensePaymentStatus | null) ?? "all";
  const currentCategoryId = searchParams.get("categoryId") ?? "";
  const currentFromDate = searchParams.get("fromDate") ?? "";
  const currentToDate = searchParams.get("toDate") ?? "";
  const currentSortBy = searchParams.get("sortBy") ?? "expense_date";
  const currentSortOrder = searchParams.get("sortOrder") ?? "desc";

  // Controlled filter inputs synced with URL search params
  const [searchTerm, setSearchTerm] = useState(currentSearch);
  const [lifecycleFilter, setLifecycleFilter] = useState<"all" | ExpenseLifecycleStatus>(
    currentLifecycle
  );
  const [paymentFilter, setPaymentFilter] = useState<"all" | ExpensePaymentStatus>(currentPayment);
  const [categoryFilter, setCategoryFilter] = useState(currentCategoryId);
  const [fromDate, setFromDate] = useState(currentFromDate);
  const [toDate, setToDate] = useState(currentToDate);
  const [sortBy, setSortBy] = useState(currentSortBy);
  const [sortOrder, setSortOrder] = useState(currentSortOrder);

  // Categories list state (kept fresh when categories modal mutates)
  const [categories, setCategories] = useState<ExpenseCategory[]>(initialCategories);
  useEffect(() => {
    setCategories(initialCategories);
  }, [initialCategories]);

  useEffect(() => {
    setSearchTerm(currentSearch);
    setLifecycleFilter(currentLifecycle);
    setPaymentFilter(currentPayment);
    setCategoryFilter(currentCategoryId);
    setFromDate(currentFromDate);
    setToDate(currentToDate);
    setSortBy(currentSortBy);
    setSortOrder(currentSortOrder);
  }, [
    currentSearch,
    currentLifecycle,
    currentPayment,
    currentCategoryId,
    currentFromDate,
    currentToDate,
    currentSortBy,
    currentSortOrder,
  ]);

  // Workspace banners & row loading feedback
  const [actionError, setActionError] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [loadingRowId, setLoadingRowId] = useState<string | null>(null);
  const [summaryRefreshTrigger, setSummaryRefreshTrigger] = useState(0);

  // Modal & drawer state
  const [isCategoriesOpen, setIsCategoriesOpen] = useState(false);
  const [formModalState, setFormModalState] = useState<{
    isOpen: boolean;
    mode: "create" | "edit";
    expense: ExpenseRecord | null;
  }>({
    isOpen: false,
    mode: "create",
    expense: null,
  });

  const [markPaidTarget, setMarkPaidTarget] = useState<ExpenseListItem | ExpenseRecord | null>(null);
  const [voidTarget, setVoidTarget] = useState<ExpenseListItem | ExpenseRecord | null>(null);
  const [correctTarget, setCorrectTarget] = useState<ExpenseRecord | null>(null);

  // Detail modal state
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<ExpenseDetail | null>(null);

  const applyFilters = (
    updates?: Partial<{
      search: string;
      lifecycleStatus: "all" | ExpenseLifecycleStatus;
      paymentStatus: "all" | ExpensePaymentStatus;
      categoryId: string;
      fromDate: string;
      toDate: string;
      sortBy: string;
      sortOrder: string;
      page: number;
      pageSize: number;
    }>
  ) => {
    const params = new URLSearchParams(searchParams.toString());

    const nextSearch = updates?.search !== undefined ? updates.search : searchTerm;
    const nextLifecycle =
      updates?.lifecycleStatus !== undefined ? updates.lifecycleStatus : lifecycleFilter;
    const nextPayment = updates?.paymentStatus !== undefined ? updates.paymentStatus : paymentFilter;
    const nextCategory = updates?.categoryId !== undefined ? updates.categoryId : categoryFilter;
    const nextFromDate = updates?.fromDate !== undefined ? updates.fromDate : fromDate;
    const nextToDate = updates?.toDate !== undefined ? updates.toDate : toDate;
    const nextSortBy = updates?.sortBy !== undefined ? updates.sortBy : sortBy;
    const nextSortOrder = updates?.sortOrder !== undefined ? updates.sortOrder : sortOrder;
    const nextPage = updates?.page !== undefined ? updates.page : 1;
    const nextPageSize = updates?.pageSize !== undefined ? updates.pageSize : initialData.pageSize;

    if (nextSearch.trim()) params.set("search", nextSearch.trim());
    else params.delete("search");

    if (nextLifecycle && nextLifecycle !== "all") params.set("lifecycleStatus", nextLifecycle);
    else params.delete("lifecycleStatus");

    if (nextPayment && nextPayment !== "all") params.set("paymentStatus", nextPayment);
    else params.delete("paymentStatus");

    if (nextCategory) params.set("categoryId", nextCategory);
    else params.delete("categoryId");

    if (nextFromDate) params.set("fromDate", nextFromDate);
    else params.delete("fromDate");

    if (nextToDate) params.set("toDate", nextToDate);
    else params.delete("toDate");

    if (nextSortBy && nextSortBy !== "expense_date") params.set("sortBy", nextSortBy);
    else params.delete("sortBy");

    if (nextSortOrder && nextSortOrder !== "desc") params.set("sortOrder", nextSortOrder);
    else params.delete("sortOrder");

    if (nextPage > 1) params.set("page", String(nextPage));
    else params.delete("page");

    if (nextPageSize && nextPageSize !== 20) params.set("pageSize", String(nextPageSize));
    else params.delete("pageSize");

    params.delete("expenseId");

    startTransition(() => {
      const qs = params.toString();
      router.push(qs ? `/${slug}/expenses?${qs}` : `/${slug}/expenses`);
    });
  };

  const handleResetFilters = () => {
    setSearchTerm("");
    setLifecycleFilter("all");
    setPaymentFilter("all");
    setCategoryFilter("");
    setFromDate("");
    setToDate("");
    setSortBy("expense_date");
    setSortOrder("desc");
    startTransition(() => {
      router.push(`/${slug}/expenses`);
    });
  };

  const hasActiveFilters =
    Boolean(currentSearch) ||
    currentLifecycle !== "all" ||
    currentPayment !== "all" ||
    Boolean(currentCategoryId) ||
    Boolean(currentFromDate) ||
    Boolean(currentToDate);

  const reloadCategories = useCallback(async () => {
    if (!canViewCategories) return;
    const res = await getExpenseCategoriesAction(slug, true);
    if (res.success) {
      setCategories(res.data);
    }
  }, [canViewCategories, slug]);

  const loadExpenseDetail = useCallback(
    async (expenseId: string, openModal = true): Promise<ExpenseDetail | null> => {
      if (openModal) {
        setDetailModalOpen(true);
        setDetailLoading(true);
        setDetailError(null);
      }
      const res = await getExpenseDetailAction(slug, expenseId);
      if (openModal) {
        setDetailLoading(false);
      }
      if (!res.success) {
        if (openModal) {
          setDetailError(res.error.message);
          setDetailData(null);
        } else {
          setActionError(res.error.message);
        }
        return null;
      }
      if (openModal) {
        setDetailData(res.data);
      }
      return res.data;
    },
    [slug]
  );

  // Support deep link ?expenseId=... once on initial mount
  useEffect(() => {
    if (initialExpenseId) {
      void loadExpenseDetail(initialExpenseId, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialExpenseId]);

  const refreshWorkspace = useCallback(
    async (
      keepDetailId?: string,
      options: { refreshSummary?: boolean } = { refreshSummary: true }
    ) => {
      router.refresh();
      if (options.refreshSummary !== false) {
        setSummaryRefreshTrigger((count) => count + 1);
      }
      if (keepDetailId && detailModalOpen) {
        await loadExpenseDetail(keepDetailId, true);
      }
    },
    [detailModalOpen, loadExpenseDetail, router]
  );

  const handleOpenEditExpense = async (expenseId: string) => {
    setActionError(null);
    if (detailData?.expense.id === expenseId) {
      setFormModalState({
        isOpen: true,
        mode: "edit",
        expense: detailData.expense,
      });
      return;
    }

    setLoadingRowId(expenseId);
    const loaded = await loadExpenseDetail(expenseId, false);
    setLoadingRowId(null);
    if (loaded) {
      setFormModalState({
        isOpen: true,
        mode: "edit",
        expense: loaded.expense,
      });
    }
  };

  const handleOpenCorrectExpense = async (expenseId: string) => {
    setActionError(null);
    if (detailData?.expense.id === expenseId) {
      setCorrectTarget(detailData.expense);
      return;
    }

    setLoadingRowId(expenseId);
    const loaded = await loadExpenseDetail(expenseId, false);
    setLoadingRowId(null);
    if (loaded) {
      setCorrectTarget(loaded.expense);
    }
  };

  const { items, totalCount, page, pageSize, totalPages } = initialData;
  const startRow = totalCount === 0 ? 0 : (page - 1) * pageSize + 1;
  const endRow = Math.min(page * pageSize, totalCount);

  const currentSortValue = `${sortBy}:${sortOrder}`;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
            Expenses
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Record operating expenses, manage categories, settle unpaid items, and attach receipts.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canViewCategories && (
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsCategoriesOpen(true)}
              className="gap-1.5"
            >
              <FolderKanban className="h-4 w-4" />
              <span>Manage Categories</span>
            </Button>
          )}
          {canCreate && (
            <Button
              type="button"
              onClick={() => {
                setActionError(null);
                setFormModalState({
                  isOpen: true,
                  mode: "create",
                  expense: null,
                });
              }}
              className="gap-1.5"
            >
              <Plus className="h-4 w-4" />
              <span>Record Expense</span>
            </Button>
          )}
        </div>
      </div>

      {/* Top Error / Success Banners */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Failed to load expenses</p>
              <p className="text-xs mt-0.5">{errorMessage}</p>
            </div>
          </div>
          {hasActiveFilters && (
            <Button type="button" variant="outline" size="sm" onClick={handleResetFilters}>
              Clear Filters
            </Button>
          )}
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="Dismiss error message"
            className="rounded p-1 hover:bg-red-100 dark:hover:bg-red-900/40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {successBanner && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{successBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessBanner(null)}
            aria-label="Dismiss success message"
            className="rounded p-1 hover:bg-emerald-100 dark:hover:bg-emerald-900/40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Phase 8 Operational Summary Dashboard (T063, financial_summaries:read only) */}
      {canViewFinancialSummary === true && (() => {
        const defaultRange = resolveDefaultSummaryDateRange(orgTimezone);
        return (
          <FinancialSummaryDashboard
            slug={slug}
            workspace="expenses"
            initialSummary={initialSummary}
            initialFromDate={initialSummaryFrom ?? initialSummary?.fromDate ?? defaultRange.fromDate}
            initialToDate={initialSummaryTo ?? initialSummary?.toDate ?? defaultRange.toDate}
            orgTimezone={orgTimezone}
            initialError={summaryError}
            refreshTrigger={summaryRefreshTrigger}
          />
        );
      })()}

      {/* Search & Multi-Facet Filter Bar */}
      <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Lifecycle tabs */}
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="tablist"
            aria-label="Expense lifecycle filter"
          >
            {LIFECYCLE_TABS.map((tab) => {
              const active = lifecycleFilter === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={isPending}
                  onClick={() => {
                    setLifecycleFilter(tab.value);
                    applyFilters({ lifecycleStatus: tab.value, page: 1 });
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? "bg-blue-600 text-white shadow-sm"
                      : "bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* Settlement filter */}
          <div className="flex items-center gap-2">
            <label htmlFor="expense-payment-filter" className="text-xs font-medium text-gray-500">
              Settlement:
            </label>
            <select
              id="expense-payment-filter"
              value={paymentFilter}
              disabled={isPending}
              onChange={(e) => {
                const next = e.target.value as "all" | ExpensePaymentStatus;
                setPaymentFilter(next);
                applyFilters({ paymentStatus: next, page: 1 });
              }}
              className="h-8 rounded-lg border border-gray-200 bg-white px-2.5 text-xs text-gray-800 focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
            >
              {PAYMENT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Search + Category + Dates + Sort */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
          {/* Search box */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              applyFilters({ search: searchTerm, page: 1 });
            }}
            className="lg:col-span-4 flex items-center gap-2"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
              <Input
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search expense #, title, or payee..."
                aria-label="Search expenses"
                className="pl-9 h-9 text-sm"
              />
            </div>
            <Button type="submit" variant="secondary" size="sm" disabled={isPending}>
              Search
            </Button>
          </form>

          {/* Category dropdown */}
          <div className="lg:col-span-2">
            <label
              htmlFor="expense-category-filter"
              className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1"
            >
              Category
            </label>
            <select
              id="expense-category-filter"
              value={categoryFilter}
              disabled={isPending}
              onChange={(e) => {
                const next = e.target.value;
                setCategoryFilter(next);
                applyFilters({ categoryId: next, page: 1 });
              }}
              className="w-full h-9 rounded-md border border-gray-200 bg-white px-2.5 text-xs text-gray-900 focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
            >
              <option value="">All Categories</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.status === "archived" ? `${cat.name} (Archived)` : cat.name}
                </option>
              ))}
            </select>
          </div>

          {/* Date range */}
          <div className="lg:col-span-2">
            <label
              htmlFor="expense-from-date"
              className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1"
            >
              From Date
            </label>
            <Input
              id="expense-from-date"
              type="date"
              value={fromDate}
              disabled={isPending}
              onChange={(e) => {
                const next = e.target.value;
                setFromDate(next);
                applyFilters({ fromDate: next, page: 1 });
              }}
              className="h-9 text-xs"
            />
          </div>

          <div className="lg:col-span-2">
            <label
              htmlFor="expense-to-date"
              className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1"
            >
              To Date
            </label>
            <Input
              id="expense-to-date"
              type="date"
              value={toDate}
              disabled={isPending}
              onChange={(e) => {
                const next = e.target.value;
                setToDate(next);
                applyFilters({ toDate: next, page: 1 });
              }}
              className="h-9 text-xs"
            />
          </div>

          {/* Sort */}
          <div className="lg:col-span-2">
            <label
              htmlFor="expense-sort"
              className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1"
            >
              Sort By
            </label>
            <select
              id="expense-sort"
              value={currentSortValue}
              disabled={isPending}
              onChange={(e) => {
                const found = SORT_OPTIONS.find((opt) => opt.value === e.target.value);
                if (!found) return;
                setSortBy(found.sortBy);
                setSortOrder(found.sortOrder);
                applyFilters({
                  sortBy: found.sortBy,
                  sortOrder: found.sortOrder,
                  page: 1,
                });
              }}
              className="w-full h-9 rounded-md border border-gray-200 bg-white px-2.5 text-xs text-gray-900 focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-2">
            {isPending && (
              <span className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Updating results…
              </span>
            )}
            {!isPending && (
              <span>
                {totalCount === 0
                  ? "0 expenses"
                  : `Showing ${startRow}–${endRow} of ${totalCount} expense${totalCount === 1 ? "" : "s"}`}
              </span>
            )}
          </div>

          {hasActiveFilters && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleResetFilters}
              disabled={isPending}
              className="h-7 gap-1 text-xs text-gray-600 dark:text-gray-300"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset Filters</span>
            </Button>
          )}
        </div>
      </div>

      {/* Empty State */}
      {items.length === 0 && !errorMessage ? (
        <div className="rounded-xl border border-dashed border-gray-300 bg-white p-12 text-center dark:border-gray-700 dark:bg-gray-900">
          <Receipt className="mx-auto h-10 w-10 text-gray-400" />
          <h2 className="mt-3 text-base font-semibold text-gray-900 dark:text-gray-100">
            {hasActiveFilters ? "No expenses match your filters" : "No expenses recorded yet"}
          </h2>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-md mx-auto">
            {hasActiveFilters
              ? "Try broadening your search, date range, category, or status filters."
              : "Record rent, payroll, utilities, supplier bills, and other business expenses with categorized reporting and receipt attachments."}
          </p>
          <div className="mt-5 flex items-center justify-center gap-3">
            {hasActiveFilters ? (
              <Button type="button" variant="outline" onClick={handleResetFilters}>
                Clear Filters
              </Button>
            ) : (
              canCreate && (
                <Button
                  type="button"
                  onClick={() => {
                    setActionError(null);
                    setFormModalState({
                      isOpen: true,
                      mode: "create",
                      expense: null,
                    });
                  }}
                  className="gap-1.5"
                >
                  <Plus className="h-4 w-4" />
                  <span>Record First Expense</span>
                </Button>
              )
            )}
          </div>
        </div>
      ) : items.length > 0 ? (
        <>
          {/* Desktop Table */}
          <div className="hidden md:block overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800">
                <thead className="bg-gray-50 dark:bg-gray-800/60">
                  <tr>
                    <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Expense #
                    </th>
                    <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Title & Payee
                    </th>
                    <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Category
                    </th>
                    <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Date
                    </th>
                    <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Total Amount
                    </th>
                    <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Status
                    </th>
                    <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {items.map((item) => {
                    const lifecycleBadge = getExpenseLifecycleBadge(item.lifecycleStatus);
                    const paymentBadge = getExpensePaymentStatusBadge(item.paymentStatus);
                    const isActive = item.lifecycleStatus === "active";
                    const isRowBusy = loadingRowId === item.id;

                    return (
                      <tr
                        key={item.id}
                        className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40 transition-colors"
                      >
                        <td className="px-4 py-3 align-top whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => void loadExpenseDetail(item.id, true)}
                            className="font-mono text-sm font-semibold text-blue-600 hover:underline dark:text-blue-400"
                          >
                            {item.expenseNumber}
                          </button>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {item.attachmentCount > 0 && (
                              <span
                                title={`${item.attachmentCount} attachment(s)`}
                                className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300"
                              >
                                <Paperclip className="h-2.5 w-2.5" />
                                {item.attachmentCount}
                              </span>
                            )}
                            {item.supersedesExpenseId && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                                Replacement
                              </span>
                            )}
                            {item.correctedByExpenseId && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                                Replaced
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3 align-top">
                          <div className="text-sm font-medium text-gray-900 dark:text-gray-100 line-clamp-1">
                            {item.title}
                          </div>
                          {item.payeeName && (
                            <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                              {item.payeeName}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3 align-top whitespace-nowrap">
                          <div className="flex items-center gap-1.5 text-xs text-gray-700 dark:text-gray-300">
                            <span>{item.categoryName}</span>
                            {item.categoryStatus === "archived" && (
                              <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500 dark:bg-gray-800 dark:text-gray-400">
                                Archived
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3 align-top whitespace-nowrap text-xs text-gray-700 dark:text-gray-300">
                          <div>{formatCalendarDate(item.expenseDate)}</div>
                          {item.paymentDate && (
                            <div className="text-[11px] text-gray-400 mt-0.5">
                              Paid {formatCalendarDate(item.paymentDate)}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3 align-top whitespace-nowrap text-right">
                          <div className="text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                            {formatExactCurrency(item.totalAmount, item.currency || currency)}
                          </div>
                          {item.taxAmount > 0 && (
                            <div className="text-[11px] tabular-nums text-gray-500 dark:text-gray-400">
                              Net {formatExactCurrency(item.netAmount, item.currency || currency)} + Tax{" "}
                              {formatExactCurrency(item.taxAmount, item.currency || currency)}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3 align-top whitespace-nowrap">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${getBadgeClassName(
                                lifecycleBadge.variant
                              )}`}
                            >
                              {lifecycleBadge.label}
                            </span>
                            <span
                              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${getBadgeClassName(
                                paymentBadge.variant
                              )}`}
                            >
                              {paymentBadge.label}
                            </span>
                          </div>
                        </td>

                        <td className="px-4 py-3 align-top whitespace-nowrap text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => void loadExpenseDetail(item.id, true)}
                              title="View expense details and attachments"
                              aria-label={`View details for ${item.expenseNumber}`}
                              className="h-7 px-2 text-xs gap-1"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              <span>Details</span>
                            </Button>

                            {isActive && canUpdate && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={isRowBusy}
                                onClick={() => void handleOpenEditExpense(item.id)}
                                title="Edit expense"
                                aria-label={`Edit ${item.expenseNumber}`}
                                className="h-7 px-2 text-xs gap-1"
                              >
                                {isRowBusy ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Edit2 className="h-3.5 w-3.5" />
                                )}
                                <span>Edit</span>
                              </Button>
                            )}

                            {isActive && item.paymentStatus === "unpaid" && canPay && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setActionError(null);
                                  setMarkPaidTarget(item);
                                }}
                                title="Mark expense as paid"
                                aria-label={`Mark ${item.expenseNumber} as paid`}
                                className="h-7 px-2 text-xs gap-1 text-emerald-700 border-emerald-200 hover:bg-emerald-50 dark:text-emerald-300 dark:border-emerald-800 dark:hover:bg-emerald-950/40"
                              >
                                <CreditCard className="h-3.5 w-3.5" />
                                <span>Mark Paid</span>
                              </Button>
                            )}

                            {isActive && item.paymentStatus === "unpaid" && canVoid && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setActionError(null);
                                  setVoidTarget(item);
                                }}
                                title="Void unpaid expense"
                                aria-label={`Void ${item.expenseNumber}`}
                                className="h-7 px-2 text-xs gap-1 text-red-600 hover:text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30"
                              >
                                <Ban className="h-3.5 w-3.5" />
                                <span>Void</span>
                              </Button>
                            )}

                            {isActive && item.paymentStatus === "paid" && canVoid && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={isRowBusy}
                                onClick={() => void handleOpenCorrectExpense(item.id)}
                                title="Correct paid expense via linked replacement"
                                aria-label={`Correct paid expense ${item.expenseNumber}`}
                                className="h-7 px-2 text-xs gap-1 text-amber-700 border-amber-200 hover:bg-amber-50 dark:text-amber-300 dark:border-amber-800 dark:hover:bg-amber-950/40"
                              >
                                <ArrowRightLeft className="h-3.5 w-3.5" />
                                <span>Correct Paid</span>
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
          </div>

          {/* Mobile Cards */}
          <div className="md:hidden space-y-3">
            {items.map((item) => {
              const lifecycleBadge = getExpenseLifecycleBadge(item.lifecycleStatus);
              const paymentBadge = getExpensePaymentStatusBadge(item.paymentStatus);
              const isActive = item.lifecycleStatus === "active";

              return (
                <div
                  key={item.id}
                  className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <button
                        type="button"
                        onClick={() => void loadExpenseDetail(item.id, true)}
                        className="font-mono text-sm font-semibold text-blue-600 dark:text-blue-400"
                      >
                        {item.expenseNumber}
                      </button>
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100 mt-0.5">
                        {item.title}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {item.categoryName}
                        {item.payeeName ? ` • ${item.payeeName}` : ""}
                      </p>
                    </div>
                    <div className="text-right">
                      <div className="text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                        {formatExactCurrency(item.totalAmount, item.currency || currency)}
                      </div>
                      <div className="text-[11px] text-gray-400">
                        {formatCalendarDate(item.expenseDate)}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${getBadgeClassName(
                        lifecycleBadge.variant
                      )}`}
                    >
                      {lifecycleBadge.label}
                    </span>
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${getBadgeClassName(
                        paymentBadge.variant
                      )}`}
                    >
                      {paymentBadge.label}
                    </span>
                    {item.attachmentCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                        <Paperclip className="h-3 w-3" />
                        {item.attachmentCount}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-100 dark:border-gray-800">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void loadExpenseDetail(item.id, true)}
                      className="h-8 text-xs gap-1"
                    >
                      <Eye className="h-3.5 w-3.5" />
                      <span>Details</span>
                    </Button>
                    {isActive && canUpdate && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleOpenEditExpense(item.id)}
                        className="h-8 text-xs gap-1"
                      >
                        <Edit2 className="h-3.5 w-3.5" />
                        <span>Edit</span>
                      </Button>
                    )}
                    {isActive && item.paymentStatus === "unpaid" && canPay && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setMarkPaidTarget(item)}
                        className="h-8 text-xs gap-1 text-emerald-700 border-emerald-200 dark:text-emerald-300 dark:border-emerald-800"
                      >
                        <CreditCard className="h-3.5 w-3.5" />
                        <span>Mark Paid</span>
                      </Button>
                    )}
                    {isActive && item.paymentStatus === "unpaid" && canVoid && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setVoidTarget(item)}
                        className="h-8 text-xs gap-1 text-red-600 border-red-200 dark:text-red-400 dark:border-red-900"
                      >
                        <Ban className="h-3.5 w-3.5" />
                        <span>Void</span>
                      </Button>
                    )}
                    {isActive && item.paymentStatus === "paid" && canVoid && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleOpenCorrectExpense(item.id)}
                        className="h-8 text-xs gap-1 text-amber-700 border-amber-200 dark:text-amber-300 dark:border-amber-800"
                      >
                        <ArrowRightLeft className="h-3.5 w-3.5" />
                        <span>Correct Paid</span>
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Pagination */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border border-gray-200 bg-white px-4 py-3 dark:border-gray-800 dark:bg-gray-900">
            <div className="flex items-center gap-3 text-xs text-gray-500 dark:text-gray-400">
              <span>
                Page {page} of {totalPages}
              </span>
              <label htmlFor="expense-page-size" className="inline-flex items-center gap-1.5">
                <span>Rows:</span>
                <select
                  id="expense-page-size"
                  value={pageSize}
                  disabled={isPending}
                  onChange={(e) => applyFilters({ pageSize: Number(e.target.value), page: 1 })}
                  className="h-7 rounded border border-gray-200 bg-white px-2 text-xs text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200"
                >
                  <option value={20}>20</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </label>
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isPending || page <= 1}
                onClick={() => applyFilters({ page: page - 1 })}
                className="h-8 gap-1 text-xs"
              >
                <ChevronLeft className="h-4 w-4" />
                <span>Previous</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isPending || page >= totalPages}
                onClick={() => applyFilters({ page: page + 1 })}
                className="h-8 gap-1 text-xs"
              >
                <span>Next</span>
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </>
      ) : null}

      {/* Expense Detail Drawer/Modal */}
      {detailModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="expense-detail-title"
        >
          <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-gray-200 bg-white shadow-xl dark:border-gray-800 dark:bg-gray-900 overflow-hidden">
            {/* Header */}
            <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4 dark:border-gray-800">
              <div className="flex items-center gap-2.5 min-w-0">
                <Receipt className="h-5 w-5 text-blue-600 shrink-0" />
                <div className="min-w-0">
                  <h2
                    id="expense-detail-title"
                    className="text-lg font-semibold text-gray-900 dark:text-gray-100 truncate"
                  >
                    {detailData ? `${detailData.expense.expenseNumber} — ${detailData.expense.title}` : "Expense Details"}
                  </h2>
                  {detailData && (
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${getBadgeClassName(
                          getExpenseLifecycleBadge(detailData.expense.lifecycleStatus).variant
                        )}`}
                      >
                        {getExpenseLifecycleBadge(detailData.expense.lifecycleStatus).label}
                      </span>
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${getBadgeClassName(
                          getExpensePaymentStatusBadge(detailData.expense.paymentStatus).variant
                        )}`}
                      >
                        {getExpensePaymentStatusBadge(detailData.expense.paymentStatus).label}
                      </span>
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDetailModalOpen(false);
                  setDetailData(null);
                  setDetailError(null);
                }}
                aria-label="Close expense detail modal"
                className="rounded-lg p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-300"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
              {detailLoading ? (
                <div className="flex items-center justify-center py-12 text-sm text-gray-500">
                  <Loader2 className="h-5 w-5 animate-spin mr-2 text-blue-600" />
                  Loading expense details…
                </div>
              ) : detailError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
                >
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{detailError}</span>
                </div>
              ) : detailData ? (
                <>
                  {/* Lifecycle notices */}
                  {detailData.expense.lifecycleStatus === "voided" && (
                    <div className="rounded-lg border border-red-200 bg-red-50 p-3.5 text-xs text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300 space-y-1">
                      <p className="font-semibold">
                        Voided on {formatTimestamp(detailData.expense.voidedAt)}
                      </p>
                      <p>
                        Reason: <span className="font-medium">{detailData.expense.voidReason || "—"}</span>
                      </p>
                    </div>
                  )}

                  {detailData.correctedByExpense && (
                    <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3.5 text-xs text-indigo-800 dark:border-indigo-900/50 dark:bg-indigo-950/30 dark:text-indigo-200 space-y-2">
                      <div>
                        <p className="font-semibold">
                          Corrected & Replaced by {detailData.correctedByExpense.expenseNumber}
                        </p>
                        {detailData.expense.correctionReason && (
                          <p className="mt-0.5">Reason: {detailData.expense.correctionReason}</p>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void loadExpenseDetail(detailData.correctedByExpense!.id, true)}
                        className="h-7 text-xs bg-white dark:bg-gray-900"
                      >
                        View Replacement Expense ({detailData.correctedByExpense.expenseNumber})
                      </Button>
                    </div>
                  )}

                  {detailData.supersedesExpense && (
                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-3.5 text-xs text-blue-800 dark:border-blue-900/50 dark:bg-blue-950/30 dark:text-blue-200 space-y-2">
                      <div>
                        <p className="font-semibold">
                          Supersedes earlier expense {detailData.supersedesExpense.expenseNumber}
                        </p>
                        {detailData.expense.correctionReason && (
                          <p className="mt-0.5">Correction reason: {detailData.expense.correctionReason}</p>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void loadExpenseDetail(detailData.supersedesExpense!.id, true)}
                        className="h-7 text-xs bg-white dark:bg-gray-900"
                      >
                        View Superseded Expense ({detailData.supersedesExpense.expenseNumber})
                      </Button>
                    </div>
                  )}

                  {/* Financial summary grid */}
                  <div className="grid grid-cols-3 gap-3 rounded-lg border border-gray-200 bg-gray-50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                    <div>
                      <p className="text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        Net Amount
                      </p>
                      <p className="mt-0.5 text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                        {formatExactCurrency(
                          detailData.expense.netAmount,
                          detailData.expense.currency
                        )}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        Tax Amount
                      </p>
                      <p className="mt-0.5 text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                        {formatExactCurrency(
                          detailData.expense.taxAmount,
                          detailData.expense.currency
                        )}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        Total Amount
                      </p>
                      <p className="mt-0.5 text-base font-bold tabular-nums text-gray-900 dark:text-gray-100">
                        {formatExactCurrency(
                          detailData.expense.totalAmount,
                          detailData.expense.currency
                        )}
                      </p>
                    </div>
                  </div>

                  {/* Metadata */}
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-xs">
                    <div>
                      <dt className="text-gray-500 dark:text-gray-400">Category</dt>
                      <dd className="mt-0.5 font-medium text-gray-900 dark:text-gray-100">
                        {detailData.expense.categoryName}
                        {detailData.expense.categoryStatus === "archived" && (
                          <span className="ml-1.5 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-800 dark:text-gray-400">
                            Archived
                          </span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-gray-500 dark:text-gray-400">Expense Date</dt>
                      <dd className="mt-0.5 font-medium text-gray-900 dark:text-gray-100">
                        {formatCalendarDate(detailData.expense.expenseDate)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-gray-500 dark:text-gray-400">Payee / Vendor</dt>
                      <dd className="mt-0.5 font-medium text-gray-900 dark:text-gray-100">
                        {detailData.expense.payeeName || "—"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-gray-500 dark:text-gray-400">Created At</dt>
                      <dd className="mt-0.5 font-medium text-gray-900 dark:text-gray-100">
                        {formatTimestamp(detailData.expense.createdAt)}
                      </dd>
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="text-gray-500 dark:text-gray-400">Description</dt>
                      <dd className="mt-0.5 text-gray-900 dark:text-gray-100 whitespace-pre-wrap">
                        {detailData.expense.description || "No description provided."}
                      </dd>
                    </div>
                  </dl>

                  {/* Settlement Card */}
                  <div className="rounded-lg border border-gray-200 p-3.5 dark:border-gray-800 space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      Settlement Details
                    </h3>
                    {detailData.expense.paymentStatus === "paid" ? (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                        <div>
                          <span className="text-gray-500 dark:text-gray-400 block">Payment Date</span>
                          <span className="font-medium text-gray-900 dark:text-gray-100">
                            {formatCalendarDate(detailData.expense.paymentDate)}
                          </span>
                        </div>
                        <div>
                          <span className="text-gray-500 dark:text-gray-400 block">Method</span>
                          <span className="font-medium text-gray-900 dark:text-gray-100">
                            {formatPaymentMethodLabel(detailData.expense.paymentMethod)}
                          </span>
                        </div>
                        <div>
                          <span className="text-gray-500 dark:text-gray-400 block">Reference #</span>
                          <span className="font-mono font-medium text-gray-900 dark:text-gray-100">
                            {detailData.expense.referenceNo || "—"}
                          </span>
                        </div>
                        <div>
                          <span className="text-gray-500 dark:text-gray-400 block">Settled At</span>
                          <span className="font-medium text-gray-900 dark:text-gray-100">
                            {formatTimestamp(detailData.expense.paidAt)}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <p className="text-xs text-amber-700 dark:text-amber-300">
                        This expense is currently unpaid. Use &ldquo;Mark Paid&rdquo; to settle it.
                      </p>
                    )}
                  </div>

                  {/* Private Receipt Attachments Panel (T056) */}
                  <ExpenseAttachmentsPanel
                    slug={slug}
                    expenseId={detailData.expense.id}
                    lifecycleStatus={detailData.expense.lifecycleStatus}
                    attachments={detailData.attachments}
                    pendingUploadIntents={detailData.pendingUploadIntents ?? []}
                    canUpload={canCreate || canUpdate}
                    canDelete={canUpdate}
                    onAttachmentsChanged={() =>
                      refreshWorkspace(detailData.expense.id, { refreshSummary: false })
                    }
                  />
                </>
              ) : null}
            </div>

            {/* Footer actions */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 bg-gray-50 px-6 py-3 dark:border-gray-800 dark:bg-gray-950/60">
              <div className="flex flex-wrap items-center gap-2">
                {detailData?.expense.lifecycleStatus === "active" && canUpdate && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setFormModalState({
                        isOpen: true,
                        mode: "edit",
                        expense: detailData.expense,
                      });
                    }}
                    className="gap-1.5"
                  >
                    <Edit2 className="h-3.5 w-3.5" />
                    <span>Edit</span>
                  </Button>
                )}

                {detailData?.expense.lifecycleStatus === "active" &&
                  detailData.expense.paymentStatus === "unpaid" &&
                  canPay && (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => setMarkPaidTarget(detailData.expense)}
                      className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white"
                    >
                      <CreditCard className="h-3.5 w-3.5" />
                      <span>Mark Paid</span>
                    </Button>
                  )}

                {detailData?.expense.lifecycleStatus === "active" &&
                  detailData.expense.paymentStatus === "unpaid" &&
                  canVoid && (
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      onClick={() => setVoidTarget(detailData.expense)}
                      className="gap-1.5"
                    >
                      <Ban className="h-3.5 w-3.5" />
                      <span>Void</span>
                    </Button>
                  )}

                {detailData?.expense.lifecycleStatus === "active" &&
                  detailData.expense.paymentStatus === "paid" &&
                  canVoid && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setCorrectTarget(detailData.expense)}
                      className="gap-1.5 text-amber-700 border-amber-300 hover:bg-amber-50 dark:text-amber-300 dark:border-amber-800 dark:hover:bg-amber-950/40"
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                      <span>Correct Paid Expense</span>
                    </Button>
                  )}
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setDetailModalOpen(false);
                  setDetailData(null);
                  setDetailError(null);
                }}
              >
                Close
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* T055: Expense Categories Modal */}
      <ExpenseCategoriesModal
        isOpen={isCategoriesOpen}
        onClose={() => setIsCategoriesOpen(false)}
        slug={slug}
        canManage={canManageCategories}
        onCategoriesChanged={() => {
          void reloadCategories();
          void refreshWorkspace();
        }}
      />

      {/* T057: Create / Edit Expense Modal */}
      <ExpenseFormModal
        isOpen={formModalState.isOpen}
        onClose={() =>
          setFormModalState((prev) => ({
            ...prev,
            isOpen: false,
          }))
        }
        slug={slug}
        mode={formModalState.mode}
        expense={formModalState.expense}
        categories={categories}
        currency={currency}
        defaultExpenseDate={defaultExpenseDate}
        onSuccess={async (expenseId) => {
          const wasEdit = formModalState.mode === "edit";
          setFormModalState({ isOpen: false, mode: "create", expense: null });
          setSuccessBanner(
            wasEdit ? "Expense updated successfully." : "Expense recorded successfully."
          );
          await refreshWorkspace(expenseId);
          if (!wasEdit && expenseId) {
            void loadExpenseDetail(expenseId, true);
          }
        }}
      />

      {/* T058: Mark Expense Paid Dialog */}
      <MarkPaidDialog
        isOpen={Boolean(markPaidTarget)}
        onClose={() => setMarkPaidTarget(null)}
        slug={slug}
        expense={markPaidTarget}
        defaultPaymentDate={defaultExpenseDate}
        onSuccess={async (result: MarkExpensePaidResult) => {
          setMarkPaidTarget(null);
          setSuccessBanner(
            `Expense ${result.expenseNumber} marked as paid.`
          );
          await refreshWorkspace(result.expenseId);
        }}
      />

      {/* T058: Void Unpaid Expense Dialog */}
      <VoidExpenseDialog
        isOpen={Boolean(voidTarget)}
        onClose={() => setVoidTarget(null)}
        slug={slug}
        expense={voidTarget}
        onSuccess={async (result: VoidExpenseResult) => {
          setVoidTarget(null);
          setSuccessBanner(`Expense ${result.expenseNumber} has been voided.`);
          await refreshWorkspace(result.expenseId);
        }}
      />

      {/* T059: Correct Paid Expense Modal */}
      <CorrectPaidExpenseModal
        isOpen={Boolean(correctTarget)}
        onClose={() => setCorrectTarget(null)}
        slug={slug}
        expense={correctTarget}
        categories={categories}
        currency={currency}
        defaultDate={defaultExpenseDate}
        onSuccess={async (result: CorrectPaidExpenseResult) => {
          setCorrectTarget(null);
          setSuccessBanner(
            `Created replacement expense ${result.replacementExpenseNumber} and marked original expense as corrected.`
          );
          await refreshWorkspace();
          await loadExpenseDetail(result.replacementExpenseId, true);
        }}
      />
    </div>
  );
}
