"use client";

import React, { useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Search,
  Plus,
  FileText,
  Eye,
  Edit2,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  Loader2,
  Filter,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FinancialSummaryDashboard } from "@/components/financials/financial-summary-dashboard";
import { resolveDefaultSummaryDateRange } from "@/lib/expenses/summary-helpers";
import { formatCurrency } from "@/lib/inventory/formatters";
import {
  OVERDUE_BADGE_CLASS,
  formatCalendarDate,
  getInvoiceStatusBadge,
} from "@/lib/invoices/formatters";
import type { InvoicesExpensesSummary } from "@/types/expenses";
import type { InvoiceStatus, PaginatedInvoicesList } from "@/types/invoices";

export interface InvoiceCustomerFilterOption {
  id: string;
  name: string;
  status?: "active" | "archived";
}

export interface InvoicesListViewProps {
  slug: string;
  initialData: PaginatedInvoicesList;
  currency: string;
  canCreate: boolean;
  canUpdate: boolean;
  canViewFinancialSummary?: boolean;
  initialSummary?: InvoicesExpensesSummary | null;
  initialSummaryFrom?: string;
  initialSummaryTo?: string;
  orgTimezone?: string;
  summaryError?: string | null;
  customerOptions?: InvoiceCustomerFilterOption[];
  errorMessage?: string | null;
}

const STATUS_FILTERS: Array<{ value: "all" | InvoiceStatus | "overdue"; label: string }> = [
  { value: "all", label: "All" },
  { value: "draft", label: "Draft" },
  { value: "issued", label: "Issued" },
  { value: "partially_paid", label: "Partially Paid" },
  { value: "paid", label: "Paid" },
  { value: "overdue", label: "Overdue" },
  { value: "cancelled", label: "Cancelled" },
];

export function InvoicesListView({
  slug,
  initialData,
  currency,
  canCreate,
  canUpdate,
  canViewFinancialSummary = false,
  initialSummary = null,
  initialSummaryFrom,
  initialSummaryTo,
  orgTimezone = "UTC",
  summaryError = null,
  customerOptions = [],
  errorMessage = null,
}: InvoicesListViewProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();

  const currentSearch = searchParams.get("search") || "";
  const currentStatus = (searchParams.get("status") || "all") as "all" | InvoiceStatus;
  const currentOverdueOnly = searchParams.get("overdueOnly") === "true";
  const currentCustomerId = searchParams.get("customerId") || "";
  const currentIssueFrom = searchParams.get("issueFrom") || "";
  const currentIssueTo = searchParams.get("issueTo") || "";
  const currentDueFrom = searchParams.get("dueFrom") || "";
  const currentDueTo = searchParams.get("dueTo") || "";
  const currentSortBy = searchParams.get("sortBy") || "created_at";
  const currentSortOrder = searchParams.get("sortOrder") || "desc";

  const [searchTerm, setSearchTerm] = useState(currentSearch);
  const [statusFilter, setStatusFilter] = useState<"all" | InvoiceStatus>(currentStatus);
  const [overdueOnly, setOverdueOnly] = useState(currentOverdueOnly);
  const [customerId, setCustomerId] = useState(currentCustomerId);
  const [issueFrom, setIssueFrom] = useState(currentIssueFrom);
  const [issueTo, setIssueTo] = useState(currentIssueTo);
  const [dueFrom, setDueFrom] = useState(currentDueFrom);
  const [dueTo, setDueTo] = useState(currentDueTo);
  const [sortBy, setSortBy] = useState(currentSortBy);
  const [sortOrder, setSortOrder] = useState(currentSortOrder);

  // Keep controlled filter inputs synchronized when URL search params change externally
  // (e.g., browser Back/Forward navigation or resetting filters).
  useEffect(() => {
    setSearchTerm(currentSearch);
    setStatusFilter(currentStatus);
    setOverdueOnly(currentOverdueOnly);
    setCustomerId(currentCustomerId);
    setIssueFrom(currentIssueFrom);
    setIssueTo(currentIssueTo);
    setDueFrom(currentDueFrom);
    setDueTo(currentDueTo);
    setSortBy(currentSortBy);
    setSortOrder(currentSortOrder);
  }, [
    currentSearch,
    currentStatus,
    currentOverdueOnly,
    currentCustomerId,
    currentIssueFrom,
    currentIssueTo,
    currentDueFrom,
    currentDueTo,
    currentSortBy,
    currentSortOrder,
  ]);

  const mergedCustomerOptions = useMemo(() => {
    const byId = new Map<string, InvoiceCustomerFilterOption>();
    for (const opt of customerOptions) {
      if (opt.id && !byId.has(opt.id)) {
        byId.set(opt.id, opt);
      }
    }
    for (const inv of initialData.items) {
      if (inv.customerId && !byId.has(inv.customerId)) {
        byId.set(inv.customerId, {
          id: inv.customerId,
          name: inv.customerNameSnapshot,
        });
      }
    }
    if (customerId && !byId.has(customerId)) {
      byId.set(customerId, {
        id: customerId,
        name: "Selected Customer",
      });
    }
    return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [customerOptions, initialData.items, customerId]);

  const applyFilters = (
    updates?: Partial<{
      search: string;
      status: "all" | InvoiceStatus;
      overdueOnly: boolean;
      customerId: string;
      issueFrom: string;
      issueTo: string;
      dueFrom: string;
      dueTo: string;
      sortBy: string;
      sortOrder: string;
      page: number;
    }>
  ) => {
    const params = new URLSearchParams(searchParams.toString());

    const nextSearch = updates?.search !== undefined ? updates.search : searchTerm;
    const nextStatus = updates?.status !== undefined ? updates.status : statusFilter;
    const nextOverdueOnly =
      updates?.overdueOnly !== undefined ? updates.overdueOnly : overdueOnly;
    const nextCustomerId =
      updates?.customerId !== undefined ? updates.customerId : customerId;
    const nextIssueFrom = updates?.issueFrom !== undefined ? updates.issueFrom : issueFrom;
    const nextIssueTo = updates?.issueTo !== undefined ? updates.issueTo : issueTo;
    const nextDueFrom = updates?.dueFrom !== undefined ? updates.dueFrom : dueFrom;
    const nextDueTo = updates?.dueTo !== undefined ? updates.dueTo : dueTo;
    const nextSortBy = updates?.sortBy !== undefined ? updates.sortBy : sortBy;
    const nextSortOrder = updates?.sortOrder !== undefined ? updates.sortOrder : sortOrder;
    const nextPage = updates?.page !== undefined ? updates.page : 1;

    if (nextSearch.trim()) params.set("search", nextSearch.trim());
    else params.delete("search");

    if (nextStatus && nextStatus !== "all") params.set("status", nextStatus);
    else params.delete("status");

    if (nextOverdueOnly) params.set("overdueOnly", "true");
    else params.delete("overdueOnly");

    if (nextCustomerId) params.set("customerId", nextCustomerId);
    else params.delete("customerId");

    if (nextIssueFrom) params.set("issueFrom", nextIssueFrom);
    else params.delete("issueFrom");

    if (nextIssueTo) params.set("issueTo", nextIssueTo);
    else params.delete("issueTo");

    if (nextDueFrom) params.set("dueFrom", nextDueFrom);
    else params.delete("dueFrom");

    if (nextDueTo) params.set("dueTo", nextDueTo);
    else params.delete("dueTo");

    if (nextSortBy && nextSortBy !== "created_at") params.set("sortBy", nextSortBy);
    else params.delete("sortBy");

    if (nextSortOrder && nextSortOrder !== "desc") params.set("sortOrder", nextSortOrder);
    else params.delete("sortOrder");

    if (nextPage > 1) params.set("page", String(nextPage));
    else params.delete("page");

    startTransition(() => {
      const qs = params.toString();
      router.push(qs ? `/${slug}/invoices?${qs}` : `/${slug}/invoices`);
    });
  };

  const handleReset = () => {
    setSearchTerm("");
    setStatusFilter("all");
    setOverdueOnly(false);
    setCustomerId("");
    setIssueFrom("");
    setIssueTo("");
    setDueFrom("");
    setDueTo("");
    setSortBy("created_at");
    setSortOrder("desc");
    startTransition(() => {
      router.push(`/${slug}/invoices`);
    });
  };

  const hasActiveFilters =
    Boolean(currentSearch) ||
    currentStatus !== "all" ||
    currentOverdueOnly ||
    Boolean(currentCustomerId) ||
    Boolean(currentIssueFrom) ||
    Boolean(currentIssueTo) ||
    Boolean(currentDueFrom) ||
    Boolean(currentDueTo);

  const { items, totalCount, page, pageSize, totalPages } = initialData;
  const startRow = totalCount === 0 ? 0 : (page - 1) * pageSize + 1;
  const endRow = Math.min(page * pageSize, totalCount);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
            Invoices
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Create draft invoices, review billing details, and issue numbered customer invoices.
          </p>
        </div>

        {canCreate && (
          <Link href={`/${slug}/invoices/new`}>
            <Button className="gap-1.5">
              <Plus className="h-4 w-4" />
              <span>New Invoice</span>
            </Button>
          </Link>
        )}
      </div>

      {/* Error State */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Failed to load invoices</p>
            <p className="text-xs mt-0.5">{errorMessage}</p>
          </div>
        </div>
      )}

      {/* Phase 8 Operational Summary Dashboard (T063, financial_summaries:read only) */}
      {canViewFinancialSummary === true && (() => {
        const defaultRange = resolveDefaultSummaryDateRange(orgTimezone);
        return (
          <FinancialSummaryDashboard
            slug={slug}
            workspace="invoices"
            initialSummary={initialSummary}
            initialFromDate={initialSummaryFrom ?? initialSummary?.fromDate ?? defaultRange.fromDate}
            initialToDate={initialSummaryTo ?? initialSummary?.toDate ?? defaultRange.toDate}
            orgTimezone={orgTimezone}
            initialError={summaryError}
          />
        );
      })()}

      {/* Search, Status Tabs & FR-010 Filters */}
      <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-800 dark:bg-gray-900 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Invoice status filter">
            {STATUS_FILTERS.map((tab) => {
              const active =
                tab.value === "overdue"
                  ? statusFilter === "all" && overdueOnly
                  : tab.value === "all"
                    ? statusFilter === "all" && !overdueOnly
                    : statusFilter === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={isPending}
                  onClick={() => {
                    if (tab.value === "overdue") {
                      setStatusFilter("all");
                      setOverdueOnly(true);
                      applyFilters({ status: "all", overdueOnly: true, page: 1 });
                      return;
                    }
                    setStatusFilter(tab.value);
                    setOverdueOnly(false);
                    applyFilters({ status: tab.value, overdueOnly: false, page: 1 });
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? tab.value === "overdue"
                        ? "bg-red-600 text-white shadow-sm"
                        : "bg-blue-600 text-white shadow-sm"
                      : "bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <label
            htmlFor="invoice-overdue-only"
            className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
              overdueOnly
                ? "border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300"
                : "border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            }`}
          >
            <input
              id="invoice-overdue-only"
              type="checkbox"
              checked={overdueOnly}
              disabled={isPending}
              onChange={(e) => {
                const nextOverdue = e.target.checked;
                setOverdueOnly(nextOverdue);
                applyFilters({ overdueOnly: nextOverdue, page: 1 });
              }}
              className="h-3.5 w-3.5 rounded border-gray-300 text-red-600 focus:ring-red-500"
            />
            <span>Overdue only</span>
          </label>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            applyFilters({ page: 1 });
          }}
          className="space-y-3"
        >
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-5">
              <label
                htmlFor="invoice-search"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Search
              </label>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
                <Input
                  id="invoice-search"
                  type="search"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Invoice #, customer name, or notes..."
                  className="pl-9"
                />
              </div>
            </div>

            <div className="md:col-span-4">
              <label
                htmlFor="invoice-customer-filter"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Customer
              </label>
              <select
                id="invoice-customer-filter"
                aria-label="Filter by customer"
                value={customerId}
                disabled={isPending}
                onChange={(e) => {
                  const nextCustomerId = e.target.value;
                  setCustomerId(nextCustomerId);
                  applyFilters({ customerId: nextCustomerId, page: 1 });
                }}
                className="w-full h-10 rounded-md border border-gray-300 bg-white px-2.5 py-2 text-xs text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
              >
                <option value="">All customers</option>
                {mergedCustomerOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.status === "archived" ? " (Archived)" : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-3">
              <label
                htmlFor="invoice-sort-select"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Sort By
              </label>
              <select
                id="invoice-sort-select"
                aria-label="Sort invoices"
                value={`${sortBy}:${sortOrder}`}
                disabled={isPending}
                onChange={(e) => {
                  const [nextBy, nextOrder] = e.target.value.split(":");
                  const validBy = nextBy || "created_at";
                  const validOrder = nextOrder || "desc";
                  setSortBy(validBy);
                  setSortOrder(validOrder);
                  applyFilters({ sortBy: validBy, sortOrder: validOrder, page: 1 });
                }}
                className="w-full h-10 rounded-md border border-gray-300 bg-white px-2.5 py-2 text-xs text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
              >
                <option value="created_at:desc">Newest Created</option>
                <option value="issue_date:desc">Issue Date (Newest)</option>
                <option value="due_date:asc">Due Date (Soonest)</option>
                <option value="total_amount:desc">Total (High to Low)</option>
                <option value="outstanding_balance:desc">Balance (High to Low)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
            <div className="lg:col-span-2">
              <label
                htmlFor="invoice-issue-from"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Issue From
              </label>
              <Input
                id="invoice-issue-from"
                type="date"
                value={issueFrom}
                onChange={(e) => setIssueFrom(e.target.value)}
              />
            </div>

            <div className="lg:col-span-2">
              <label
                htmlFor="invoice-issue-to"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Issue To
              </label>
              <Input
                id="invoice-issue-to"
                type="date"
                value={issueTo}
                onChange={(e) => setIssueTo(e.target.value)}
              />
            </div>

            <div className="lg:col-span-2">
              <label
                htmlFor="invoice-due-from"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Due From
              </label>
              <Input
                id="invoice-due-from"
                type="date"
                value={dueFrom}
                onChange={(e) => setDueFrom(e.target.value)}
              />
            </div>

            <div className="lg:col-span-2">
              <label
                htmlFor="invoice-due-to"
                className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1"
              >
                Due To
              </label>
              <Input
                id="invoice-due-to"
                type="date"
                value={dueTo}
                onChange={(e) => setDueTo(e.target.value)}
              />
            </div>

            <div className="sm:col-span-2 lg:col-span-4 flex items-center justify-end gap-2">
              <Button type="submit" variant="secondary" size="sm" disabled={isPending} className="gap-1">
                {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Filter className="h-3.5 w-3.5" />}
                <span>Apply</span>
              </Button>

              {hasActiveFilters && (
                <Button type="button" variant="ghost" size="sm" onClick={handleReset} disabled={isPending}>
                  Reset
                </Button>
              )}
            </div>
          </div>
        </form>
      </div>

      {/* Results Container */}
      <div className="rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900 overflow-hidden">
        {isPending && (
          <div className="flex items-center gap-2 px-6 py-2 bg-blue-50 dark:bg-blue-950/30 border-b border-blue-100 dark:border-blue-900 text-xs text-blue-700 dark:text-blue-300">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Updating invoice list...</span>
          </div>
        )}

        {items.length === 0 ? (
          <div className="py-16 px-4 text-center">
            <FileText className="mx-auto h-10 w-10 text-gray-300 dark:text-gray-600 mb-3" />
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              {hasActiveFilters ? "No matching invoices found" : "No invoices yet"}
            </h3>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 max-w-sm mx-auto">
              {hasActiveFilters
                ? "Try adjusting your search query, status tab, or issue date filters."
                : "Create your first draft invoice to bill a customer and track payment balances."}
            </p>
            <div className="mt-4 flex items-center justify-center gap-2">
              {hasActiveFilters && (
                <Button variant="outline" size="sm" onClick={handleReset}>
                  Clear Filters
                </Button>
              )}
              {canCreate && (
                <Link href={`/${slug}/invoices/new`}>
                  <Button size="sm" className="gap-1.5">
                    <Plus className="h-3.5 w-3.5" />
                    <span>Create Draft Invoice</span>
                  </Button>
                </Link>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-gray-50 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:bg-gray-800/60 dark:text-gray-400 border-b border-gray-200 dark:border-gray-800">
                  <tr>
                    <th scope="col" className="px-6 py-3">Invoice #</th>
                    <th scope="col" className="px-6 py-3">Customer</th>
                    <th scope="col" className="px-6 py-3">Issue Date</th>
                    <th scope="col" className="px-6 py-3">Due Date</th>
                    <th scope="col" className="px-6 py-3">Status</th>
                    <th scope="col" className="px-6 py-3 text-right">Total</th>
                    <th scope="col" className="px-6 py-3 text-right">Balance Due</th>
                    <th scope="col" className="px-6 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 dark:divide-gray-800">
                  {items.map((item) => {
                    const badge = getInvoiceStatusBadge(item.status);
                    const rowCurrency = item.currency || currency;
                    return (
                      <tr
                        key={item.id}
                        className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40 transition-colors"
                      >
                        <td className="px-6 py-3.5 font-mono text-xs font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">
                          <Link
                            href={`/${slug}/invoices/${item.id}`}
                            className="hover:text-blue-600 dark:hover:text-blue-400"
                          >
                            {item.invoiceNumber || "Draft (Unnumbered)"}
                          </Link>
                        </td>
                        <td className="px-6 py-3.5 text-xs font-medium text-gray-800 dark:text-gray-200">
                          {item.customerNameSnapshot}
                        </td>
                        <td className="px-6 py-3.5 text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
                          {formatCalendarDate(item.issueDate)}
                        </td>
                        <td
                          className={`px-6 py-3.5 text-xs whitespace-nowrap ${
                            item.isOverdue
                              ? "font-medium text-red-600 dark:text-red-400"
                              : "text-gray-500 dark:text-gray-400"
                          }`}
                        >
                          {formatCalendarDate(item.dueDate)}
                        </td>
                        <td className="px-6 py-3.5 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <span
                              className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                            {item.isOverdue && (
                              <span
                                className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${OVERDUE_BADGE_CLASS}`}
                              >
                                Overdue
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-6 py-3.5 text-right text-xs font-medium text-gray-900 dark:text-gray-100 whitespace-nowrap">
                          {formatCurrency(item.totalAmount, rowCurrency)}
                        </td>
                        <td className="px-6 py-3.5 text-right text-xs font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">
                          {item.status === "draft" || item.status === "cancelled"
                            ? "—"
                            : formatCurrency(item.outstandingBalance, rowCurrency)}
                        </td>
                        <td className="px-6 py-3.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {canUpdate && item.status === "draft" && (
                              <Link href={`/${slug}/invoices/${item.id}/edit`}>
                                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs gap-1">
                                  <Edit2 className="h-3.5 w-3.5" />
                                  <span>Edit</span>
                                </Button>
                              </Link>
                            )}
                            <Link href={`/${slug}/invoices/${item.id}`}>
                              <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs gap-1">
                                <Eye className="h-3.5 w-3.5" />
                                <span>View</span>
                              </Button>
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="md:hidden divide-y divide-gray-200 dark:divide-gray-800">
              {items.map((item) => {
                const badge = getInvoiceStatusBadge(item.status);
                const rowCurrency = item.currency || currency;
                return (
                  <div key={item.id} className="p-4 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <Link
                          href={`/${slug}/invoices/${item.id}`}
                          className="font-mono text-xs font-semibold text-gray-900 dark:text-gray-100 hover:underline"
                        >
                          {item.invoiceNumber || "Draft (Unnumbered)"}
                        </Link>
                        <p className="text-sm font-medium text-gray-800 dark:text-gray-200 mt-0.5">
                          {item.customerNameSnapshot}
                        </p>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                        {item.isOverdue && (
                          <span
                            className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${OVERDUE_BADGE_CLASS}`}
                          >
                            Overdue
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
                      <span
                        className={
                          item.isOverdue
                            ? "font-medium text-red-600 dark:text-red-400"
                            : undefined
                        }
                      >
                        Due {formatCalendarDate(item.dueDate)}
                      </span>
                      <span className="font-semibold text-gray-900 dark:text-gray-100">
                        {formatCurrency(item.totalAmount, rowCurrency)}
                      </span>
                    </div>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      {canUpdate && item.status === "draft" && (
                        <Link href={`/${slug}/invoices/${item.id}/edit`}>
                          <Button variant="ghost" size="sm" className="h-7 text-xs">
                            Edit Draft
                          </Button>
                        </Link>
                      )}
                      <Link href={`/${slug}/invoices/${item.id}`}>
                        <Button variant="outline" size="sm" className="h-7 text-xs">
                          View Invoice
                        </Button>
                      </Link>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Pagination Footer */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-3.5 border-t border-gray-200 dark:border-gray-800 text-xs text-gray-500 dark:text-gray-400">
              <span>
                Showing {startRow} to {endRow} of {totalCount} invoice{totalCount === 1 ? "" : "s"}
              </span>
              {totalPages > 1 && (
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1 || isPending}
                    onClick={() => applyFilters({ page: page - 1 })}
                    className="h-8 px-2.5 text-xs gap-1"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    <span>Previous</span>
                  </Button>
                  <span className="font-medium text-gray-700 dark:text-gray-300">
                    Page {page} of {totalPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page >= totalPages || isPending}
                    onClick={() => applyFilters({ page: page + 1 })}
                    className="h-8 px-2.5 text-xs gap-1"
                  >
                    <span>Next</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
