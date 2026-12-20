"use server";

import "server-only";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { resolveTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { mapInvoiceExpenseError } from "@/lib/invoices/error-codes";
import {
  computeIsOverdue,
  formatScale4Decimal,
  getOrgLocalDateString,
  toScaledBigInt,
} from "@/lib/invoices/financial-calc";
import {
  cancelInvoiceSchema,
  extractTrustedOrganizationFromTenantContext,
  invoiceListQuerySchema,
  issueInvoiceSchema,
  reverseInvoicePaymentSchema,
  validateCreateInvoiceWithOrganization,
  validateRecordInvoicePaymentWithOrganization,
  validateUpdateInvoiceWithOrganization,
  type CreateInvoiceInput,
} from "@/lib/validations/invoices";
import type { ActionResult, PermissionKey, TenantContext } from "@/types/auth";
import type {
  CancelInvoiceResult,
  CreateInvoiceResult,
  CustomerInvoice,
  CustomerInvoicesResult,
  DeleteDraftInvoiceResult,
  InvoiceDetail,
  InvoiceItemRecord,
  InvoiceListItem,
  InvoicePaymentMethod,
  InvoicePaymentRecord,
  InvoicePaymentStatus,
  InvoiceStatus,
  IssueInvoiceResult,
  PaginatedInvoicesList,
  RecordInvoicePaymentResult,
  ReverseInvoicePaymentResult,
  UpdateInvoiceResult,
} from "@/types/invoices";
import type { Json } from "@/types/database";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toNumeric(value: string | number | null | undefined): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function failResult(code: string, message: string, details?: Record<string, string[]>): ActionResult<never> {
  return {
    success: false,
    error: details ? { code, message, details } : { code, message },
  };
}

async function authorizeInvoiceAction(
  slug: string,
  requiredPermissions: PermissionKey[],
  forbiddenMessage: string
): Promise<{ ok: true; context: TenantContext } | { ok: false; failure: ActionResult<never> }> {
  const tenantRes = await resolveTenantContext(slug);
  if (!tenantRes.ok) {
    return {
      ok: false,
      failure: failResult(tenantRes.error.toUpperCase(), "Organization not found or access denied."),
    };
  }

  for (const perm of requiredPermissions) {
    if (!hasPermission(tenantRes.context, perm)) {
      return {
        ok: false,
        failure: failResult("FORBIDDEN", forbiddenMessage),
      };
    }
  }

  return { ok: true, context: tenantRes.context };
}

function validateUuidParam(value: unknown, fieldName: string): string | null {
  if (typeof value !== "string" || !UUID_REGEX.test(value.trim())) {
    return `Invalid ${fieldName} format.`;
  }
  return null;
}

function mapItemsToRpcPayload(items: CreateInvoiceInput["items"]): Json {
  return items.map((item, idx) => ({
    sort_order: item.sortOrder ?? idx,
    product_id: item.productId ?? null,
    description: item.description,
    quantity: item.quantity,
    unit_price: item.unitPrice,
    line_discount_amount: item.lineDiscountAmount ?? 0,
    is_taxable: item.isTaxable ?? true,
  }));
}

function mapActionError(err: unknown): { code: string; message: string } {
  if (err instanceof Error) {
    if (err.message.startsWith("INVALID_TENANT_CONTEXT")) {
      return {
        code: "INVALID_TENANT_CONTEXT",
        message: "Organization context could not be verified.",
      };
    }
    if (err.message.startsWith("INVALID_CURRENCY")) {
      return {
        code: "INVALID_CURRENCY",
        message: "Organization currency configuration is invalid.",
      };
    }
  }
  return mapInvoiceExpenseError(err);
}

function revalidateInvoiceRoutes(slug: string, invoiceId?: string, customerId?: string): void {
  revalidatePath(`/${slug}/invoices`);
  revalidatePath(`/${slug}/dashboard`);
  revalidatePath(`/${slug}/reports`);
  if (invoiceId) {
    revalidatePath(`/${slug}/invoices/${invoiceId}`);
    revalidatePath(`/${slug}/invoices/${invoiceId}/edit`);
  }
  if (customerId) {
    revalidatePath(`/${slug}/customers/${customerId}`);
  } else {
    revalidatePath(`/${slug}/customers/[customerId]`, "page");
  }
}

interface RawGetInvoiceDetailRpc {
  invoice: {
    id: string;
    organization_id: string;
    invoice_number: string | null;
    customer_id: string;
    customer_name_snapshot: string;
    customer_email_snapshot: string | null;
    customer_phone_snapshot: string | null;
    issue_date: string;
    due_date: string;
    status: InvoiceStatus;
    is_overdue: boolean;
    currency: string;
    tax_name: string;
    tax_rate: string | number;
    is_tax_inclusive: boolean;
    is_tax_exempt: boolean;
    subtotal: string | number;
    invoice_discount_amount: string | number;
    taxable_amount: string | number;
    tax_amount: string | number;
    total_amount: string | number;
    paid_amount: string | number;
    outstanding_balance: string | number;
    notes: string | null;
    payment_instructions: string | null;
    issued_at: string | null;
    issued_by: string | null;
    paid_at: string | null;
    cancelled_at: string | null;
    cancelled_by: string | null;
    cancellation_reason: string | null;
    created_by: string;
    created_at: string;
    updated_at: string;
  };
  organization: {
    id: string;
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    tax_id: string | null;
    currency: string;
    timezone: string;
  };
  items: Array<{
    id: string;
    sort_order: number;
    product_id: string | null;
    sku_snapshot: string | null;
    unit_of_measure_snapshot: string | null;
    description: string;
    quantity: string | number;
    unit_price: string | number;
    line_discount_amount: string | number;
    allocated_invoice_disc: string | number;
    is_taxable: boolean;
    taxable_amount: string | number;
    allocated_tax_amount: string | number;
    total_price: string | number;
  }>;
  payments: Array<{
    id: string;
    payment_number: string;
    payment_method: InvoicePaymentMethod;
    amount: string | number;
    balance_after_payment: string | number;
    payment_date: string;
    reference_no: string | null;
    notes: string | null;
    status: InvoicePaymentStatus;
    reversed_at: string | null;
    reversed_by: string | null;
    reversal_reason: string | null;
    created_by: string;
    created_at: string;
  }>;
}

function mapInvoiceDetailResponse(raw: RawGetInvoiceDetailRpc): InvoiceDetail {
  const { invoice, organization, items, payments } = raw;

  const mappedItems: InvoiceItemRecord[] = (items || []).map((item) => ({
    id: item.id,
    sortOrder: item.sort_order,
    productId: item.product_id,
    skuSnapshot: item.sku_snapshot,
    unitOfMeasureSnapshot: item.unit_of_measure_snapshot,
    description: item.description,
    quantity: toNumeric(item.quantity),
    unitPrice: toNumeric(item.unit_price),
    lineDiscountAmount: toNumeric(item.line_discount_amount),
    allocatedInvoiceDisc: toNumeric(item.allocated_invoice_disc),
    isTaxable: Boolean(item.is_taxable),
    taxableAmount: toNumeric(item.taxable_amount),
    allocatedTaxAmount: toNumeric(item.allocated_tax_amount),
    totalPrice: toNumeric(item.total_price),
  }));

  const mappedPayments: InvoicePaymentRecord[] = (payments || []).map((payment) => ({
    id: payment.id,
    paymentNumber: payment.payment_number,
    paymentMethod: payment.payment_method,
    amount: toNumeric(payment.amount),
    balanceAfterPayment: toNumeric(payment.balance_after_payment),
    paymentDate: payment.payment_date,
    referenceNo: payment.reference_no,
    notes: payment.notes,
    status: payment.status,
    reversedAt: payment.reversed_at,
    reversedBy: payment.reversed_by,
    reversalReason: payment.reversal_reason,
    createdBy: payment.created_by,
    createdAt: payment.created_at,
  }));

  return {
    invoice: {
      id: invoice.id,
      organizationId: invoice.organization_id,
      invoiceNumber: invoice.invoice_number,
      customerId: invoice.customer_id,
      customerNameSnapshot: invoice.customer_name_snapshot,
      customerEmailSnapshot: invoice.customer_email_snapshot,
      customerPhoneSnapshot: invoice.customer_phone_snapshot,
      issueDate: invoice.issue_date,
      dueDate: invoice.due_date,
      status: invoice.status,
      isOverdue: Boolean(invoice.is_overdue),
      currency: invoice.currency,
      taxName: invoice.tax_name,
      taxRate: toNumeric(invoice.tax_rate),
      isTaxInclusive: Boolean(invoice.is_tax_inclusive),
      isTaxExempt: Boolean(invoice.is_tax_exempt),
      subtotal: toNumeric(invoice.subtotal),
      invoiceDiscountAmount: toNumeric(invoice.invoice_discount_amount),
      taxableAmount: toNumeric(invoice.taxable_amount),
      taxAmount: toNumeric(invoice.tax_amount),
      totalAmount: toNumeric(invoice.total_amount),
      paidAmount: toNumeric(invoice.paid_amount),
      outstandingBalance: toNumeric(invoice.outstanding_balance),
      notes: invoice.notes,
      paymentInstructions: invoice.payment_instructions,
      issuedAt: invoice.issued_at,
      issuedBy: invoice.issued_by,
      paidAt: invoice.paid_at,
      cancelledAt: invoice.cancelled_at,
      cancelledBy: invoice.cancelled_by,
      cancellationReason: invoice.cancellation_reason,
      createdBy: invoice.created_by,
      createdAt: invoice.created_at,
      updatedAt: invoice.updated_at,
    },
    organization: {
      id: organization.id,
      name: organization.name,
      address: organization.address,
      phone: organization.phone,
      email: organization.email,
      taxId: organization.tax_id,
      currency: organization.currency,
      timezone: organization.timezone,
    },
    items: mappedItems,
    payments: mappedPayments,
  };
}

// ============================================================================
// 1. Get Invoices List (T033, FR-010, FR-015)
// ============================================================================
export async function getInvoicesAction(
  slug: string,
  rawQuery: unknown = {}
): Promise<ActionResult<PaginatedInvoicesList>> {
  try {
    const auth = await authorizeInvoiceAction(
      slug,
      ["invoices:read"],
      "Insufficient permissions to view invoices."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const parsed = invoiceListQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid invoice query parameters.",
        flattened.fieldErrors
      );
    }
    const query = parsed.data;
    const orgTimezone = context.organization.timezone || "UTC";
    const orgToday = getOrgLocalDateString(orgTimezone);

    const supabase = await createClient();
    let dbQuery = supabase
      .from("invoices")
      .select(
        "id, invoice_number, customer_id, customer_name_snapshot, issue_date, due_date, status, currency, total_amount, paid_amount, outstanding_balance, created_at, updated_at",
        { count: "exact" }
      )
      .eq("organization_id", context.organization.id);

    if (query.search && query.search.trim().length > 0) {
      const sanitized = query.search.trim().replace(/[,()\\%]/g, " ").trim();
      if (sanitized.length > 0) {
        dbQuery = dbQuery.or(
          `invoice_number.ilike.%${sanitized}%,customer_name_snapshot.ilike.%${sanitized}%,notes.ilike.%${sanitized}%`
        );
      }
    }

    if (query.status && query.status !== "all") {
      dbQuery = dbQuery.eq("status", query.status);
    }

    if (query.overdueOnly) {
      dbQuery = dbQuery.in("status", ["issued", "partially_paid"]).lt("due_date", orgToday);
    }

    if (query.customerId) {
      dbQuery = dbQuery.eq("customer_id", query.customerId);
    }

    if (query.issueFrom) {
      dbQuery = dbQuery.gte("issue_date", query.issueFrom);
    }
    if (query.issueTo) {
      dbQuery = dbQuery.lte("issue_date", query.issueTo);
    }
    if (query.dueFrom) {
      dbQuery = dbQuery.gte("due_date", query.dueFrom);
    }
    if (query.dueTo) {
      dbQuery = dbQuery.lte("due_date", query.dueTo);
    }

    dbQuery = dbQuery
      .order(query.sortBy, { ascending: query.sortOrder === "asc" })
      .order("id", { ascending: true });

    const from = (query.page - 1) * query.pageSize;
    const to = from + query.pageSize - 1;
    dbQuery = dbQuery.range(from, to);

    const { data: rows, count, error } = await dbQuery;
    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const totalCount = count ?? 0;
    const totalPages = Math.max(1, Math.ceil(totalCount / query.pageSize));

    const items: InvoiceListItem[] = (rows || []).map((row) => {
      const status = row.status as InvoiceStatus;
      return {
        id: row.id,
        invoiceNumber: row.invoice_number,
        customerId: row.customer_id,
        customerNameSnapshot: row.customer_name_snapshot,
        issueDate: row.issue_date,
        dueDate: row.due_date,
        status,
        isOverdue: computeIsOverdue(status, row.due_date, orgTimezone),
        currency: row.currency,
        totalAmount: toNumeric(row.total_amount),
        paidAmount: toNumeric(row.paid_amount),
        outstandingBalance: toNumeric(row.outstanding_balance),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });

    return {
      success: true,
      data: {
        items,
        totalCount,
        page: query.page,
        pageSize: query.pageSize,
        totalPages,
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 2. Get Invoice Detail (T033, FR-011)
// ============================================================================
export async function getInvoiceDetailAction(
  slug: string,
  invoiceId: string
): Promise<ActionResult<InvoiceDetail>> {
  try {
    const uuidErr = validateUuidParam(invoiceId, "invoice ID");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { invoiceId: [uuidErr] });
    }

    const auth = await authorizeInvoiceAction(
      slug,
      ["invoices:read"],
      "Insufficient permissions to view invoice details."
    );
    if (!auth.ok) return auth.failure;

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("get_invoice_detail", {
      p_org_id: auth.context.organization.id,
      p_invoice_id: invoiceId.trim(),
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    if (!data || typeof data !== "object") {
      return failResult("INVOICE_NOT_FOUND", "Invoice was not found in this organization.");
    }

    const detail = mapInvoiceDetailResponse(data as unknown as RawGetInvoiceDetailRpc);
    const canViewPayments = hasPermission(auth.context, "invoice_payments:read");

    return {
      success: true,
      data: canViewPayments ? detail : { ...detail, payments: [] },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 3. Get Customer Invoices (T033, FR-012)
// ============================================================================
export async function getCustomerInvoicesAction(
  slug: string,
  customerId: string
): Promise<ActionResult<CustomerInvoicesResult>> {
  try {
    const uuidErr = validateUuidParam(customerId, "customer ID");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { customerId: [uuidErr] });
    }

    const auth = await authorizeInvoiceAction(
      slug,
      ["customers:read", "invoices:read"],
      "Insufficient permissions to view customer invoices."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const cleanCustomerId = customerId.trim();
    const supabase = await createClient();

    // Verify customer belongs to the resolved organization without leaking cross-tenant data
    const { data: customerRow, error: custError } = await supabase
      .from("customers")
      .select("id")
      .eq("organization_id", context.organization.id)
      .eq("id", cleanCustomerId)
      .maybeSingle();

    if (custError) {
      return { success: false, error: mapInvoiceExpenseError(custError) };
    }
    if (!customerRow) {
      return failResult("CUSTOMER_NOT_FOUND", "Customer was not found in this organization.");
    }

    const { data: rows, error } = await supabase
      .from("invoices")
      .select(
        "id, invoice_number, customer_id, issue_date, due_date, status, currency, total_amount, paid_amount, outstanding_balance, issued_at, paid_at, created_at"
      )
      .eq("organization_id", context.organization.id)
      .eq("customer_id", cleanCustomerId)
      .order("issue_date", { ascending: false })
      .order("created_at", { ascending: false });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const orgTimezone = context.organization.timezone || "UTC";
    let billedCount = 0;
    let overdueCount = 0;
    let draftCount = 0;
    let cancelledCount = 0;
    let billedScale4 = BigInt(0);
    let paidScale4 = BigInt(0);
    let outstandingScale4 = BigInt(0);
    let overdueScale4 = BigInt(0);

    const invoices: CustomerInvoice[] = (rows || []).map((row) => {
      const status = row.status as InvoiceStatus;
      const isOverdue = computeIsOverdue(status, row.due_date, orgTimezone);
      const totalAmount = toNumeric(row.total_amount);
      const paidAmount = toNumeric(row.paid_amount);
      const outstandingBalance = toNumeric(row.outstanding_balance);

      if (status === "draft") {
        draftCount += 1;
      } else if (status === "cancelled") {
        cancelledCount += 1;
      } else {
        // Strictly include only billed statuses ('issued' | 'partially_paid' | 'paid')
        billedCount += 1;
        billedScale4 += toScaledBigInt(totalAmount, 4);
        paidScale4 += toScaledBigInt(paidAmount, 4);
        outstandingScale4 += toScaledBigInt(outstandingBalance, 4);

        if (isOverdue) {
          overdueCount += 1;
          overdueScale4 += toScaledBigInt(outstandingBalance, 4);
        }
      }

      return {
        id: row.id,
        invoiceNumber: row.invoice_number,
        customerId: row.customer_id,
        issueDate: row.issue_date,
        dueDate: row.due_date,
        status,
        isOverdue,
        currency: row.currency,
        totalAmount,
        paidAmount,
        outstandingBalance,
        issuedAt: row.issued_at,
        paidAt: row.paid_at,
        createdAt: row.created_at,
      };
    });

    return {
      success: true,
      data: {
        customerId: cleanCustomerId,
        currency: context.organization.currency,
        summary: {
          billedCount,
          billedTotal: Number(formatScale4Decimal(billedScale4)),
          paidTotal: Number(formatScale4Decimal(paidScale4)),
          outstandingBalanceTotal: Number(formatScale4Decimal(outstandingScale4)),
          overdueCount,
          overdueBalanceTotal: Number(formatScale4Decimal(overdueScale4)),
          draftCount,
          cancelledCount,
        },
        invoices,
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 4. Create Draft Invoice (T033, FR-001..FR-004, FR-009)
// ============================================================================
export async function createInvoiceAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<CreateInvoiceResult>> {
  try {
    const auth = await authorizeInvoiceAction(
      slug,
      ["invoices:create"],
      "Insufficient permissions to create draft invoices."
    );
    if (!auth.ok) return auth.failure;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(auth.context);
    const parsed = validateCreateInvoiceWithOrganization(rawInput, trustedOrg);
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid invoice payload.",
        flattened.fieldErrors
      );
    }

    const input = parsed.data;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("create_invoice", {
      p_org_id: trustedOrg.id,
      p_customer_id: input.customerId,
      p_issue_date: input.issueDate,
      p_due_date: input.dueDate,
      p_items: mapItemsToRpcPayload(input.items),
      p_invoice_discount_amount: input.invoiceDiscountAmount,
      p_is_tax_exempt: input.isTaxExempt,
      p_notes: input.notes ?? null,
      p_payment_instructions: input.paymentInstructions ?? null,
      p_idempotency_key: input.idempotencyKey,
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const rpc = data as Record<string, unknown> | null;
    if (!rpc || rpc.success !== true) {
      return failResult("INTERNAL_ERROR", "Failed to create draft invoice.");
    }

    const invoiceId = String(rpc.invoice_id);
    revalidateInvoiceRoutes(slug, invoiceId, input.customerId);

    return {
      success: true,
      data: {
        success: true,
        isReplay: Boolean(rpc.is_replay),
        invoiceId,
        invoiceNumber: rpc.invoice_number ? String(rpc.invoice_number) : null,
        status: String(rpc.status) as InvoiceStatus,
        currency: String(rpc.currency),
        subtotal: toNumeric(rpc.subtotal as string | number),
        taxAmount: toNumeric(rpc.tax_amount as string | number),
        totalAmount: toNumeric(rpc.total_amount as string | number),
        outstandingBalance: toNumeric(rpc.outstanding_balance as string | number),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 5. Update Draft Invoice (T033, FR-005, FR-008)
// ============================================================================
export async function updateInvoiceAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<UpdateInvoiceResult>> {
  try {
    const auth = await authorizeInvoiceAction(
      slug,
      ["invoices:update"],
      "Insufficient permissions to update draft invoices."
    );
    if (!auth.ok) return auth.failure;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(auth.context);
    const parsed = validateUpdateInvoiceWithOrganization(rawInput, trustedOrg);
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid invoice update payload.",
        flattened.fieldErrors
      );
    }

    const input = parsed.data;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("update_invoice", {
      p_org_id: trustedOrg.id,
      p_invoice_id: input.invoiceId,
      p_customer_id: input.customerId,
      p_issue_date: input.issueDate,
      p_due_date: input.dueDate,
      p_items: mapItemsToRpcPayload(input.items),
      p_invoice_discount_amount: input.invoiceDiscountAmount,
      p_is_tax_exempt: input.isTaxExempt,
      p_notes: input.notes ?? null,
      p_payment_instructions: input.paymentInstructions ?? null,
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const rpc = data as Record<string, unknown> | null;
    if (!rpc || rpc.success !== true) {
      return failResult("INTERNAL_ERROR", "Failed to update draft invoice.");
    }

    const invoiceId = String(rpc.invoice_id);
    revalidateInvoiceRoutes(slug, invoiceId, input.customerId);

    return {
      success: true,
      data: {
        success: true,
        invoiceId,
        status: String(rpc.status) as InvoiceStatus,
        currency: String(rpc.currency),
        subtotal: toNumeric(rpc.subtotal as string | number),
        taxAmount: toNumeric(rpc.tax_amount as string | number),
        totalAmount: toNumeric(rpc.total_amount as string | number),
        outstandingBalance: toNumeric(rpc.outstanding_balance as string | number),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 6. Delete Draft Invoice (T033, FR-005)
// ============================================================================
export async function deleteDraftInvoiceAction(
  slug: string,
  invoiceId: string
): Promise<ActionResult<DeleteDraftInvoiceResult>> {
  try {
    const uuidErr = validateUuidParam(invoiceId, "invoice ID");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { invoiceId: [uuidErr] });
    }

    const auth = await authorizeInvoiceAction(
      slug,
      ["invoices:update"],
      "Insufficient permissions to delete draft invoices."
    );
    if (!auth.ok) return auth.failure;

    const cleanInvoiceId = invoiceId.trim();
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("delete_draft_invoice", {
      p_org_id: auth.context.organization.id,
      p_invoice_id: cleanInvoiceId,
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const rpc = data as Record<string, unknown> | null;
    if (!rpc || rpc.success !== true) {
      return failResult("INTERNAL_ERROR", "Failed to delete draft invoice.");
    }

    revalidateInvoiceRoutes(slug, cleanInvoiceId);

    return {
      success: true,
      data: {
        success: true,
        invoiceId: String(rpc.invoice_id),
        deleted: Boolean(rpc.deleted),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 7. Issue Invoice (T033, FR-006..FR-008)
// ============================================================================
export async function issueInvoiceAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<IssueInvoiceResult>> {
  try {
    const auth = await authorizeInvoiceAction(
      slug,
      ["invoices:issue"],
      "Insufficient permissions to issue invoices."
    );
    if (!auth.ok) return auth.failure;

    const parsed = issueInvoiceSchema.safeParse(rawInput);
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid invoice issuance payload.",
        flattened.fieldErrors
      );
    }

    const input = parsed.data;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("issue_invoice", {
      p_org_id: auth.context.organization.id,
      p_invoice_id: input.invoiceId,
      p_idempotency_key: input.idempotencyKey,
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const rpc = data as Record<string, unknown> | null;
    if (!rpc || rpc.success !== true) {
      return failResult("INTERNAL_ERROR", "Failed to issue invoice.");
    }

    const invoiceId = String(rpc.invoice_id);
    revalidateInvoiceRoutes(slug, invoiceId);

    return {
      success: true,
      data: {
        success: true,
        isReplay: Boolean(rpc.is_replay),
        invoiceId,
        invoiceNumber: String(rpc.invoice_number),
        status: String(rpc.status) as InvoiceStatus,
        currency: String(rpc.currency),
        totalAmount: toNumeric(rpc.total_amount as string | number),
        outstandingBalance: toNumeric(rpc.outstanding_balance as string | number),
        issuedAt: String(rpc.issued_at),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 8. Record Invoice Payment (T041, FR-016..FR-021)
// ============================================================================
export async function recordInvoicePaymentAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<RecordInvoicePaymentResult>> {
  try {
    const auth = await authorizeInvoiceAction(
      slug,
      ["invoice_payments:create"],
      "Insufficient permissions to record invoice payments."
    );
    if (!auth.ok) return auth.failure;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(auth.context);
    const parsed = validateRecordInvoicePaymentWithOrganization(rawInput, trustedOrg);
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid invoice payment payload.",
        flattened.fieldErrors
      );
    }

    const input = parsed.data;
    const cleanRef =
      input.referenceNo && input.referenceNo.trim().length > 0
        ? input.referenceNo.trim()
        : null;
    const cleanNotes =
      input.notes && input.notes.trim().length > 0 ? input.notes.trim() : null;

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("record_invoice_payment", {
      p_org_id: trustedOrg.id,
      p_invoice_id: input.invoiceId,
      p_payment_method: input.paymentMethod,
      p_amount: input.amount,
      p_payment_date: input.paymentDate,
      p_reference_no: cleanRef,
      p_notes: cleanNotes,
      p_idempotency_key: input.idempotencyKey,
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const rpc = data as Record<string, unknown> | null;
    if (!rpc || rpc.success !== true) {
      return failResult("INTERNAL_ERROR", "Failed to record invoice payment.");
    }

    revalidateInvoiceRoutes(slug, input.invoiceId);

    return {
      success: true,
      data: {
        success: true,
        isReplay: Boolean(rpc.is_replay),
        paymentId: String(rpc.payment_id),
        paymentNumber: String(rpc.payment_number),
        balanceAfterPayment: toNumeric(rpc.balance_after_payment as string | number),
        invoiceStatus: String(rpc.invoice_status) as InvoiceStatus,
        outstandingBalance: toNumeric(rpc.outstanding_balance as string | number),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 9. Cancel Issued Invoice (T044, FR-013)
// ============================================================================
export async function cancelInvoiceAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<CancelInvoiceResult>> {
  try {
    const auth = await authorizeInvoiceAction(
      slug,
      ["invoices:cancel"],
      "Insufficient permissions to cancel invoices."
    );
    if (!auth.ok) return auth.failure;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(auth.context);
    const parsed = cancelInvoiceSchema.safeParse(rawInput);
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid invoice cancellation payload.",
        flattened.fieldErrors
      );
    }

    const input = parsed.data;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("cancel_invoice", {
      p_org_id: trustedOrg.id,
      p_invoice_id: input.invoiceId,
      p_reason: input.reason,
      p_idempotency_key: input.idempotencyKey,
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const rpc = data as Record<string, unknown> | null;
    if (!rpc || rpc.success !== true) {
      return failResult("INTERNAL_ERROR", "Failed to cancel invoice.");
    }

    const cancelledInvoiceId = String(rpc.invoice_id || input.invoiceId);
    revalidateInvoiceRoutes(slug, cancelledInvoiceId);

    return {
      success: true,
      data: {
        success: true,
        isReplay: Boolean(rpc.is_replay),
        invoiceId: cancelledInvoiceId,
        invoiceNumber:
          rpc.invoice_number == null ? null : String(rpc.invoice_number),
        status: String(rpc.status) as InvoiceStatus,
        cancelledAt: String(rpc.cancelled_at),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}

// ============================================================================
// 10. Reverse Invoice Payment (T044, FR-022)
// ============================================================================
export async function reverseInvoicePaymentAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<ReverseInvoicePaymentResult>> {
  try {
    const auth = await authorizeInvoiceAction(
      slug,
      ["invoice_payments:reverse"],
      "Insufficient permissions to reverse invoice payments."
    );
    if (!auth.ok) return auth.failure;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(auth.context);
    const parsed = reverseInvoicePaymentSchema.safeParse(rawInput);
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      return failResult(
        "VALIDATION_ERROR",
        flattened.formErrors[0] ||
          Object.values(flattened.fieldErrors)[0]?.[0] ||
          "Invalid payment reversal payload.",
        flattened.fieldErrors
      );
    }

    const input = parsed.data;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("reverse_invoice_payment", {
      p_org_id: trustedOrg.id,
      p_payment_id: input.paymentId,
      p_reason: input.reason,
      p_idempotency_key: input.idempotencyKey,
    });

    if (error) {
      return { success: false, error: mapInvoiceExpenseError(error) };
    }

    const rpc = data as Record<string, unknown> | null;
    if (!rpc || rpc.success !== true) {
      return failResult("INTERNAL_ERROR", "Failed to reverse invoice payment.");
    }

    const invoiceId = String(rpc.invoice_id);
    revalidateInvoiceRoutes(slug, invoiceId);

    return {
      success: true,
      data: {
        success: true,
        isReplay: Boolean(rpc.is_replay),
        paymentId: String(rpc.payment_id),
        paymentNumber: String(rpc.payment_number),
        status: String(rpc.status) as InvoicePaymentStatus,
        invoiceId,
        invoiceStatus: String(rpc.invoice_status) as InvoiceStatus,
        outstandingBalance: toNumeric(rpc.outstanding_balance as string | number),
        reversedAt: String(rpc.reversed_at),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: mapActionError(err) };
  }
}
