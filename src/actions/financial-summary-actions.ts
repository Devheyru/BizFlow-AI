"use server";

import "server-only";
import { createClient } from "@/lib/supabase/server";
import { resolveTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import {
  isStrictCalendarDate,
  validateAuthoritativeCurrency,
} from "@/lib/invoices/financial-calc";
import { mapInvoiceExpenseError } from "@/lib/invoices/error-codes";
import {
  InvalidFinancialValueError,
  normalizeExactDecimalInput,
  validateAndScaleBigInt,
} from "@/lib/invoices/print-formatters";
import { summaryDateRangeSchema } from "@/lib/validations/expenses";
import { extractTrustedOrganizationFromTenantContext } from "@/lib/validations/invoices";
import type { ActionResult } from "@/types/auth";
import type {
  ExpenseCategoryStatus,
  InvoicesExpensesSummary,
  InvoicesExpensesSummaryCategoryBreakdown,
} from "@/types/expenses";

function failResult(
  code: string,
  message: string,
  details?: Record<string, string[]>
): ActionResult<never> {
  return {
    success: false,
    error: details ? { code, message, details } : { code, message },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSummaryInt(value: unknown, fieldLabel: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid summary integer for ${fieldLabel}: ${String(value)}`);
  }
  return value;
}

function parseSummaryAmount(value: unknown, fieldLabel: string): number {
  const normalized = normalizeExactDecimalInput(value, fieldLabel);
  validateAndScaleBigInt(normalized, 4, fieldLabel);
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric)) {
    throw new InvalidFinancialValueError(
      `Invalid summary amount for ${fieldLabel}: non-finite conversion.`
    );
  }
  return numeric;
}

function parseSummaryDateString(value: unknown, fieldLabel: string): string {
  if (typeof value !== "string" || !isStrictCalendarDate(value.trim())) {
    throw new Error(`Invalid summary calendar date for ${fieldLabel}: ${String(value)}`);
  }
  return value.trim();
}

function parseCategoryBreakdownRow(
  raw: unknown,
  index: number
): InvoicesExpensesSummaryCategoryBreakdown {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid summary category row at index ${index}.`);
  }

  const categoryId = raw.category_id;
  if (typeof categoryId !== "string" || categoryId.trim().length === 0) {
    throw new Error(`Invalid summary category_id at index ${index}.`);
  }

  const categoryName = raw.category_name;
  if (typeof categoryName !== "string" || categoryName.trim().length === 0) {
    throw new Error(`Invalid summary category_name at index ${index}.`);
  }

  const rawStatus = raw.category_status;
  if (rawStatus !== "active" && rawStatus !== "archived") {
    throw new Error(
      `Invalid summary category_status at index ${index}: ${String(rawStatus)}`
    );
  }
  const categoryStatus: ExpenseCategoryStatus = rawStatus;

  return {
    categoryId: categoryId.trim(),
    categoryName: categoryName.trim(),
    categoryStatus,
    expenseCount: parseSummaryInt(raw.expense_count, `by_category[${index}].expense_count`),
    totalAmount: parseSummaryAmount(raw.total_amount, `by_category[${index}].total_amount`),
    paidAmount: parseSummaryAmount(raw.paid_amount, `by_category[${index}].paid_amount`),
    unpaidAmount: parseSummaryAmount(raw.unpaid_amount, `by_category[${index}].unpaid_amount`),
  };
}

function mapSummaryRpcPayload(
  raw: unknown,
  expectedCurrency: string
): InvoicesExpensesSummary {
  if (!isPlainRecord(raw)) {
    throw new Error("Invalid financial summary RPC response payload.");
  }

  if (typeof raw.currency !== "string") {
    throw new Error("Financial summary payload is missing authoritative currency.");
  }
  const currency = validateAuthoritativeCurrency(raw.currency);
  if (currency !== expectedCurrency) {
    throw new Error(
      `Financial summary currency mismatch: expected ${expectedCurrency}, got ${currency}.`
    );
  }

  const timezone =
    typeof raw.timezone === "string" && raw.timezone.trim().length > 0
      ? raw.timezone.trim()
      : "UTC";

  const fromDate = parseSummaryDateString(raw.from_date, "from_date");
  const toDate = parseSummaryDateString(raw.to_date, "to_date");
  const asOfDate = parseSummaryDateString(raw.as_of_date, "as_of_date");

  if (!isPlainRecord(raw.period_invoices)) {
    throw new Error("Financial summary payload is missing period_invoices.");
  }
  if (!isPlainRecord(raw.current_receivables)) {
    throw new Error("Financial summary payload is missing current_receivables.");
  }
  if (!isPlainRecord(raw.period_expenses)) {
    throw new Error("Financial summary payload is missing period_expenses.");
  }
  if (!Array.isArray(raw.period_expenses.by_category)) {
    throw new Error("Financial summary payload is missing period_expenses.by_category.");
  }

  const pi = raw.period_invoices;
  const cr = raw.current_receivables;
  const pe = raw.period_expenses;

  return {
    currency,
    timezone,
    fromDate,
    toDate,
    asOfDate,
    periodInvoices: {
      issuedCount: parseSummaryInt(pi.issued_count, "period_invoices.issued_count"),
      issuedTotal: parseSummaryAmount(pi.issued_total, "period_invoices.issued_total"),
      paidCount: parseSummaryInt(pi.paid_count, "period_invoices.paid_count"),
      paidTotal: parseSummaryAmount(pi.paid_total, "period_invoices.paid_total"),
      partiallyPaidCount: parseSummaryInt(
        pi.partially_paid_count,
        "period_invoices.partially_paid_count"
      ),
      partiallyPaidTotal: parseSummaryAmount(
        pi.partially_paid_total,
        "period_invoices.partially_paid_total"
      ),
      collectedPaymentsCount: parseSummaryInt(
        pi.collected_payments_count,
        "period_invoices.collected_payments_count"
      ),
      collectedPaymentsTotal: parseSummaryAmount(
        pi.collected_payments_total,
        "period_invoices.collected_payments_total"
      ),
    },
    currentReceivables: {
      openInvoiceCount: parseSummaryInt(
        cr.open_invoice_count,
        "current_receivables.open_invoice_count"
      ),
      openBalanceTotal: parseSummaryAmount(
        cr.open_balance_total,
        "current_receivables.open_balance_total"
      ),
      overdueInvoiceCount: parseSummaryInt(
        cr.overdue_invoice_count,
        "current_receivables.overdue_invoice_count"
      ),
      overdueBalanceTotal: parseSummaryAmount(
        cr.overdue_balance_total,
        "current_receivables.overdue_balance_total"
      ),
    },
    periodExpenses: {
      activeCount: parseSummaryInt(pe.active_count, "period_expenses.active_count"),
      activeTotal: parseSummaryAmount(pe.active_total, "period_expenses.active_total"),
      paidCount: parseSummaryInt(pe.paid_count, "period_expenses.paid_count"),
      paidTotal: parseSummaryAmount(pe.paid_total, "period_expenses.paid_total"),
      unpaidCount: parseSummaryInt(pe.unpaid_count, "period_expenses.unpaid_count"),
      unpaidTotal: parseSummaryAmount(pe.unpaid_total, "period_expenses.unpaid_total"),
      byCategory: (pe.by_category as unknown[]).map((row, idx) =>
        parseCategoryBreakdownRow(row, idx)
      ),
    },
  };
}

/**
 * Operational Invoice & Expense Summary Server Action (T061, FR-034, FR-035).
 * Enforces `financial_summaries:read`, resolves server tenant context, validates
 * date boundaries, and retrieves authoritative period activity vs point-in-time
 * receivables directly from `public.get_invoices_expenses_summary`.
 */
export async function getInvoicesExpensesSummaryAction(
  slug: string,
  fromDate: string,
  toDate: string
): Promise<ActionResult<InvoicesExpensesSummary>> {
  try {
    const tenantRes = await resolveTenantContext(slug);
    if (!tenantRes.ok) {
      return failResult(
        tenantRes.error.toUpperCase(),
        "Organization not found or access denied."
      );
    }

    if (!hasPermission(tenantRes.context, "financial_summaries:read")) {
      return failResult(
        "FORBIDDEN",
        "Insufficient permissions to view financial summaries."
      );
    }

    const trustedOrg = extractTrustedOrganizationFromTenantContext(tenantRes.context);

    const parsed = summaryDateRangeSchema.safeParse({ fromDate, toDate });
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid summary date range.",
        flattened.fieldErrors as Record<string, string[]>
      );
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("get_invoices_expenses_summary", {
      p_org_id: trustedOrg.id,
      p_from_date: parsed.data.fromDate,
      p_to_date: parsed.data.toDate,
    });

    if (error) {
      const mapped = mapInvoiceExpenseError(error);
      return failResult(mapped.code, mapped.message);
    }

    const summary = mapSummaryRpcPayload(data, trustedOrg.currency);
    return {
      success: true,
      data: summary,
    };
  } catch (err) {
    if (err instanceof InvalidFinancialValueError) {
      return failResult("INVALID_SUMMARY_PAYLOAD", err.message);
    }
    if (err instanceof Error) {
      if (err.message.startsWith("INVALID_TENANT_CONTEXT")) {
        return failResult(
          "INVALID_TENANT_CONTEXT",
          "Organization context could not be verified."
        );
      }
      if (err.message.startsWith("INVALID_CURRENCY")) {
        return failResult(
          "INVALID_CURRENCY",
          "Organization currency configuration is invalid."
        );
      }
      if (
        err.message.startsWith("Invalid summary") ||
        err.message.startsWith("Financial summary")
      ) {
        return failResult("INVALID_SUMMARY_PAYLOAD", err.message);
      }
    }
    const mapped = mapInvoiceExpenseError(err);
    return failResult(mapped.code, mapped.message);
  }
}
