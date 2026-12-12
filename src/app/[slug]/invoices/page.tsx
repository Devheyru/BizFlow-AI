import React from "react";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { getInvoicesAction } from "@/actions/invoice-actions";
import { getInvoicesExpensesSummaryAction } from "@/actions/financial-summary-actions";
import { resolveInitialSummaryDateRange } from "@/lib/expenses/summary-helpers";
import {
  InvoicesListView,
  type InvoiceCustomerFilterOption,
} from "@/components/invoices/invoices-list-view";
import type { ActionResult } from "@/types/auth";
import type { InvoicesExpensesSummary } from "@/types/expenses";

interface InvoicesPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function pickString(val: string | string[] | undefined): string | undefined {
  return typeof val === "string" ? val : Array.isArray(val) ? val[0] : undefined;
}

function parseOverdueOnlyParam(raw: string | undefined): unknown {
  if (raw === undefined) return false;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "false") return false;
  if (trimmed === "true") return true;
  // Pass unrecognised values through untouched so invoiceListQuerySchema fails safely.
  return trimmed;
}

function pickOptionalTrimmed(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export default async function InvoicesPage({ params, searchParams }: InvoicesPageProps) {
  const { slug } = await params;
  const resolvedSearchParams = await searchParams;

  const context = await getTenantContext(slug);
  if (!hasPermission(context, "invoices:read")) {
    notFound();
  }

  const canCreate = hasPermission(context, "invoices:create");
  const canUpdate = hasPermission(context, "invoices:update");
  const canReadCustomers = hasPermission(context, "customers:read");
  const canViewFinancialSummary = hasPermission(context, "financial_summaries:read");
  const currency = context.organization.currency;
  const orgTimezone = context.organization.timezone || "UTC";

  const pageParam = pickOptionalTrimmed(pickString(resolvedSearchParams.page));
  const pageSizeParam = pickOptionalTrimmed(pickString(resolvedSearchParams.pageSize));

  const summaryRange = canViewFinancialSummary
    ? resolveInitialSummaryDateRange(
        pickOptionalTrimmed(pickString(resolvedSearchParams.summaryFrom)),
        pickOptionalTrimmed(pickString(resolvedSearchParams.summaryTo)),
        orgTimezone
      )
    : null;

  const query = {
    search: pickString(resolvedSearchParams.search),
    status: pickString(resolvedSearchParams.status) ?? "all",
    overdueOnly: parseOverdueOnlyParam(pickString(resolvedSearchParams.overdueOnly)),
    customerId: pickOptionalTrimmed(pickString(resolvedSearchParams.customerId)),
    issueFrom: pickOptionalTrimmed(pickString(resolvedSearchParams.issueFrom)),
    issueTo: pickOptionalTrimmed(pickString(resolvedSearchParams.issueTo)),
    dueFrom: pickOptionalTrimmed(pickString(resolvedSearchParams.dueFrom)),
    dueTo: pickOptionalTrimmed(pickString(resolvedSearchParams.dueTo)),
    sortBy: pickString(resolvedSearchParams.sortBy) ?? "created_at",
    sortOrder: pickString(resolvedSearchParams.sortOrder) ?? "desc",
    page: pageParam !== undefined ? Number(pageParam) : 1,
    pageSize: pageSizeParam !== undefined ? Number(pageSizeParam) : 20,
  };

  let customerOptions: InvoiceCustomerFilterOption[] = [];
  const customerOptionsPromise = canReadCustomers
    ? (async () => {
        try {
          const supabase = await createClient();
          const { data: customerRows, error: customerErr } = await supabase
            .from("customers")
            .select("id, name, status")
            .eq("organization_id", context.organization.id)
            .order("name", { ascending: true });
          if (!customerErr && customerRows) {
            return customerRows.map(
              (c): InvoiceCustomerFilterOption => ({
                id: c.id,
                name: c.name,
                status: c.status === "archived" ? "archived" : "active",
              })
            );
          }
        } catch {
          return [];
        }
        return [];
      })()
    : Promise.resolve<InvoiceCustomerFilterOption[]>([]);

  const summaryPromise: Promise<ActionResult<InvoicesExpensesSummary> | null> =
    canViewFinancialSummary && summaryRange
      ? getInvoicesExpensesSummaryAction(slug, summaryRange.fromDate, summaryRange.toDate)
      : Promise.resolve(null);

  const [result, loadedCustomers, summaryResult] = await Promise.all([
    getInvoicesAction(slug, query),
    customerOptionsPromise,
    summaryPromise,
  ]);
  customerOptions = loadedCustomers;

  const initialData = result.success
    ? result.data
    : {
        items: [],
        totalCount: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      };

  const initialSummary =
    canViewFinancialSummary && summaryResult?.success ? summaryResult.data : null;
  const summaryError =
    canViewFinancialSummary && summaryResult && !summaryResult.success
      ? summaryResult.error.message
      : null;

  return (
    <div className="container mx-auto py-6 px-4 max-w-7xl">
      <InvoicesListView
        slug={slug}
        initialData={initialData}
        currency={currency}
        canCreate={canCreate}
        canUpdate={canUpdate}
        canViewFinancialSummary={canViewFinancialSummary}
        initialSummary={initialSummary}
        initialSummaryFrom={summaryRange?.fromDate}
        initialSummaryTo={summaryRange?.toDate}
        orgTimezone={canViewFinancialSummary ? orgTimezone : undefined}
        summaryError={summaryError}
        customerOptions={customerOptions}
        errorMessage={result.success ? null : result.error.message}
      />
    </div>
  );
}
