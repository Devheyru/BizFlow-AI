"use server";

import "server-only";
import { createClient } from "@/lib/supabase/server";
import {
  assertResolvedTenantContext,
  resolveTenantContext,
} from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import {
  AnalyticsQueryError,
  fetchCustomerAnalyticsReport,
  fetchDashboardOverview,
  fetchExpenseAnalyticsReport,
  fetchInventoryAnalyticsReport,
  fetchPosProfitabilityReport,
  fetchRevenueReceivablesReport,
  fetchSalesAnalyticsReport,
} from "@/lib/analytics/queries";
import {
  customerReportQuerySchema,
  dashboardOverviewQuerySchema,
  expenseReportQuerySchema,
  inventoryReportQuerySchema,
  profitabilityReportQuerySchema,
  resolveAnalyticsDatePresetRange,
  revenueReportQuerySchema,
  salesReportQuerySchema,
} from "@/lib/validations/analytics";
import type { ActionResult, PermissionKey, TenantContext } from "@/types/auth";
import type {
  AnalyticsPeriodPreset,
  BusinessOverviewSummary,
  CustomerAnalyticsReport,
  ExpenseAnalyticsReport,
  InventoryAnalyticsReport,
  PosProfitabilityReport,
  RevenueReceivablesReport,
  SalesAnalyticsReport,
} from "@/types/analytics";

function actionError(
  code: string,
  message: string,
  details?: Record<string, string[]>
): ActionResult<never> {
  return {
    success: false,
    error: details ? { code, message, details } : { code, message },
  };
}

async function withAuthorizedAnalyticsContext<T>(
  slug: string,
  requiredPermissions: readonly PermissionKey[],
  fn: (ctx: {
    context: TenantContext;
    supabase: Awaited<ReturnType<typeof createClient>>;
  }) => Promise<T>
): Promise<ActionResult<T>> {
  try {
    const tenantRes = await resolveTenantContext(slug);
    if (!tenantRes.ok) {
      if (tenantRes.error === "unauthenticated" || tenantRes.error === "unverified") {
        return actionError("UNAUTHENTICATED", "Authentication required.");
      }
      if (tenantRes.error === "not_found" || tenantRes.error === "no_organizations") {
        return actionError("NOT_FOUND", "Organization not found.");
      }
      return actionError("FORBIDDEN", "Access denied.");
    }

    const { context } = tenantRes;
    assertResolvedTenantContext(context);

    for (const perm of requiredPermissions) {
      if (!hasPermission(context, perm)) {
        return actionError(
          "INSUFFICIENT_PERMISSIONS",
          `Missing required permission: ${perm}.`
        );
      }
    }

    const supabase = await createClient();
    const data = await fn({ context, supabase });
    return { success: true, data };
  } catch (err: unknown) {
    if (err instanceof AnalyticsQueryError) {
      return actionError(err.code, err.message);
    }
    return actionError(
      "ANALYTICS_ERROR",
      "Unable to load analytics data. Please try again."
    );
  }
}

export interface GetDashboardOverviewInput {
  fromDate?: string;
  toDate?: string;
  periodPreset?: AnalyticsPeriodPreset;
}

/**
 * T017 (US1): Permission-aware Business Overview Dashboard Server Action (`dashboard:read`).
 * Independently gates sub-sections inside PostgreSQL and TypeScript SEC-005 mapper.
 */
export async function getDashboardOverviewAction(
  slug: string,
  rawInput?: GetDashboardOverviewInput
): Promise<ActionResult<BusinessOverviewSummary>> {
  return withAuthorizedAnalyticsContext(slug, ["dashboard:read"], async ({ context, supabase }) => {
    const preset: AnalyticsPeriodPreset = rawInput?.periodPreset ?? "this_month";
    const fallbackRange = resolveAnalyticsDatePresetRange(
      preset,
      context.organization.timezone,
      rawInput?.fromDate,
      rawInput?.toDate
    );

    const candidate = {
      fromDate: rawInput?.fromDate ?? fallbackRange.fromDate,
      toDate: rawInput?.toDate ?? fallbackRange.toDate,
      periodPreset: preset,
    };

    const parsed = dashboardOverviewQuerySchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AnalyticsQueryError(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid dashboard date range.",
        422
      );
    }

    return fetchDashboardOverview(supabase, context, {
      fromDate: parsed.data.fromDate,
      toDate: parsed.data.toDate,
      periodPreset: parsed.data.periodPreset,
    });
  });
}

/**
 * T024 (US2): POS Sales Analytics Report Server Action (`reports:read` + `sales:read`).
 * Tender mix (`payments:read`) & refund breakdown (`refunds:read`) gated independently.
 */
export async function getSalesAnalyticsReportAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<SalesAnalyticsReport>> {
  return withAuthorizedAnalyticsContext(
    slug,
    ["reports:read", "sales:read"],
    async ({ context, supabase }) => {
      const parsed = salesReportQuerySchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AnalyticsQueryError(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Invalid sales analytics parameters.",
          422
        );
      }

      const filters: Record<string, unknown> = {};
      if (parsed.data.categoryId) filters.categoryId = parsed.data.categoryId;
      if (parsed.data.paymentMethod) filters.paymentMethod = parsed.data.paymentMethod;
      if (parsed.data.cashierId) filters.cashierId = parsed.data.cashierId;
      if (parsed.data.status) filters.status = parsed.data.status;

      return fetchSalesAnalyticsReport(supabase, context, {
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        granularity: parsed.data.granularity,
        filters,
        sortBy: parsed.data.sortBy,
        sortDir: parsed.data.sortDir,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
      });
    }
  );
}

/**
 * T028 (US3): Revenue & Receivables Report Server Action (`reports:read` + `financial_summaries:read`).
 * Never grants Manager access via `invoice_payments:read`.
 */
export async function getRevenueReceivablesReportAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<RevenueReceivablesReport>> {
  return withAuthorizedAnalyticsContext(
    slug,
    ["reports:read", "financial_summaries:read"],
    async ({ context, supabase }) => {
      const parsed = revenueReportQuerySchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AnalyticsQueryError(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Invalid revenue analytics parameters.",
          422
        );
      }
      return fetchRevenueReceivablesReport(supabase, context, parsed.data);
    }
  );
}

/**
 * T028 (US3): Active Expense Analytics Report Server Action (`reports:read` + `financial_summaries:read`).
 */
export async function getExpenseAnalyticsReportAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<ExpenseAnalyticsReport>> {
  return withAuthorizedAnalyticsContext(
    slug,
    ["reports:read", "financial_summaries:read"],
    async ({ context, supabase }) => {
      const parsed = expenseReportQuerySchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AnalyticsQueryError(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Invalid expense analytics parameters.",
          422
        );
      }
      const filters: Record<string, unknown> = {};
      if (parsed.data.categoryId) filters.categoryId = parsed.data.categoryId;
      if (parsed.data.paymentStatus) filters.paymentStatus = parsed.data.paymentStatus;

      return fetchExpenseAnalyticsReport(supabase, context, {
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        granularity: parsed.data.granularity,
        filters,
        sortBy: parsed.data.sortBy,
        sortDir: parsed.data.sortDir,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
      });
    }
  );
}

/**
 * T033 (US4): POS Profitability Report Server Action.
 * Enforces full 5-permission gate: `reports:read` + `analytics:profitability` +
 * `inventory:read_valuation` + `products:read_cost` + `sales:read`.
 */
export async function getPosProfitabilityReportAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<PosProfitabilityReport>> {
  return withAuthorizedAnalyticsContext(
    slug,
    [
      "reports:read",
      "analytics:profitability",
      "inventory:read_valuation",
      "products:read_cost",
      "sales:read",
    ],
    async ({ context, supabase }) => {
      const parsed = profitabilityReportQuerySchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AnalyticsQueryError(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Invalid profitability analytics parameters.",
          422
        );
      }
      const filters: Record<string, unknown> = {};
      if (parsed.data.categoryId) filters.categoryId = parsed.data.categoryId;

      return fetchPosProfitabilityReport(supabase, context, {
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        granularity: parsed.data.granularity,
        filters,
        sortBy: parsed.data.sortBy,
        sortDir: parsed.data.sortDir,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
      });
    }
  );
}

/**
 * T037 (US5): Inventory & Stock Movement Analytics Report Server Action (`reports:read` + `inventory:read`).
 * Movement history (`inventory:history`) & valuation (`inventory:read_valuation` + `products:read_cost`) gated independently.
 */
export async function getInventoryAnalyticsReportAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<InventoryAnalyticsReport>> {
  return withAuthorizedAnalyticsContext(
    slug,
    ["reports:read", "inventory:read"],
    async ({ context, supabase }) => {
      const parsed = inventoryReportQuerySchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AnalyticsQueryError(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Invalid inventory analytics parameters.",
          422
        );
      }
      const filters: Record<string, unknown> = {};
      if (parsed.data.stockStatus) filters.stockStatus = parsed.data.stockStatus;
      if (parsed.data.categoryId) filters.categoryId = parsed.data.categoryId;

      return fetchInventoryAnalyticsReport(supabase, context, {
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        granularity: parsed.data.granularity,
        includeArchived: parsed.data.includeArchived,
        filters,
        sortBy: parsed.data.sortBy,
        sortDir: parsed.data.sortDir,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
      });
    }
  );
}

/**
 * T037 (US5): Customer & Purchase Frequency Analytics Report Server Action (`reports:read` + `customers:read` + `sales:read`).
 * Optional `invoicedBilledTotal` strictly gated by `financial_summaries:read`.
 */
export async function getCustomerAnalyticsReportAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<CustomerAnalyticsReport>> {
  return withAuthorizedAnalyticsContext(
    slug,
    ["reports:read", "customers:read", "sales:read"],
    async ({ context, supabase }) => {
      const parsed = customerReportQuerySchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new AnalyticsQueryError(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Invalid customer analytics parameters.",
          422
        );
      }

      return fetchCustomerAnalyticsReport(supabase, context, {
        fromDate: parsed.data.fromDate,
        toDate: parsed.data.toDate,
        sortBy: parsed.data.sortBy,
        sortDir: parsed.data.sortDir,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
      });
    }
  );
}
