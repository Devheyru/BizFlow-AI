import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { resolveTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { mapInvoiceExpenseError } from "@/lib/invoices/error-codes";
import {
  buildInvoicePdfBuffer,
  type InvoicePdfExactDecimals,
} from "@/lib/invoices/pdf-builder";
import {
  InvalidFinancialValueError,
  normalizeExactDecimalInput,
} from "@/lib/invoices/print-formatters";
import type { InvoiceDetail } from "@/types/invoices";

const UUID_SCHEMA = z.string().uuid();

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

interface RawDetailRpcResponse {
  invoice?: Record<string, unknown>;
  organization?: Record<string, unknown>;
  items?: Array<Record<string, unknown>>;
  payments?: Array<Record<string, unknown>>;
}

interface ParsedDecimalPair {
  num: number;
  exact: string;
}

function parseStrictDecimalField(value: unknown, fieldName: string): ParsedDecimalPair {
  const exact = normalizeExactDecimalInput(value, fieldName);
  const num = Number(exact);
  if (!Number.isFinite(num)) {
    throw new InvalidFinancialValueError(
      `Invalid ${fieldName}: decimal value exceeds finite range.`
    );
  }
  return { num, exact };
}

function parseStrictIntField(value: unknown, fieldName: string): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new InvalidFinancialValueError(
        `Invalid ${fieldName}: expected integer, got ${value}.`
      );
    }
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  throw new InvalidFinancialValueError(`Invalid integer ${fieldName}.`);
}

function toStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function mapRawDetailWithExactDecimals(
  raw: RawDetailRpcResponse
): { detail: InvoiceDetail; exactDecimals: InvoicePdfExactDecimals } | null {
  const inv = raw.invoice;
  const org = raw.organization;
  if (!inv || !org) return null;

  const items = Array.isArray(raw.items) ? raw.items : [];
  const payments = Array.isArray(raw.payments) ? raw.payments : [];

  const taxRate = parseStrictDecimalField(inv.tax_rate, "invoice.tax_rate");
  const subtotal = parseStrictDecimalField(inv.subtotal, "invoice.subtotal");
  const invoiceDiscount = parseStrictDecimalField(
    inv.invoice_discount_amount,
    "invoice.invoice_discount_amount"
  );
  const taxableAmount = parseStrictDecimalField(
    inv.taxable_amount,
    "invoice.taxable_amount"
  );
  const taxAmount = parseStrictDecimalField(inv.tax_amount, "invoice.tax_amount");
  const totalAmount = parseStrictDecimalField(inv.total_amount, "invoice.total_amount");
  const paidAmount = parseStrictDecimalField(inv.paid_amount, "invoice.paid_amount");
  const outstandingBalance = parseStrictDecimalField(
    inv.outstanding_balance,
    "invoice.outstanding_balance"
  );

  const itemsById: NonNullable<InvoicePdfExactDecimals["itemsById"]> = {};
  const mappedItems = items.map((item, idx) => {
    const id = String(item.id ?? "");
    const quantity = parseStrictDecimalField(
      item.quantity,
      `items[${idx}].quantity`
    );
    const unitPrice = parseStrictDecimalField(
      item.unit_price,
      `items[${idx}].unit_price`
    );
    const lineDiscount = parseStrictDecimalField(
      item.line_discount_amount,
      `items[${idx}].line_discount_amount`
    );
    const allocatedInvoiceDisc = parseStrictDecimalField(
      item.allocated_invoice_disc,
      `items[${idx}].allocated_invoice_disc`
    );
    const itemTaxable = parseStrictDecimalField(
      item.taxable_amount,
      `items[${idx}].taxable_amount`
    );
    const allocatedTax = parseStrictDecimalField(
      item.allocated_tax_amount,
      `items[${idx}].allocated_tax_amount`
    );
    const totalPrice = parseStrictDecimalField(
      item.total_price,
      `items[${idx}].total_price`
    );

    itemsById[id] = {
      quantity: quantity.exact,
      unitPrice: unitPrice.exact,
      lineDiscountAmount: lineDiscount.exact,
      allocatedTaxAmount: allocatedTax.exact,
      totalPrice: totalPrice.exact,
    };

    return {
      id,
      sortOrder: parseStrictIntField(item.sort_order, `items[${idx}].sort_order`),
      productId: toStringOrNull(item.product_id),
      skuSnapshot: toStringOrNull(item.sku_snapshot),
      unitOfMeasureSnapshot: toStringOrNull(item.unit_of_measure_snapshot),
      description: String(item.description ?? ""),
      quantity: quantity.num,
      unitPrice: unitPrice.num,
      lineDiscountAmount: lineDiscount.num,
      allocatedInvoiceDisc: allocatedInvoiceDisc.num,
      isTaxable: Boolean(item.is_taxable),
      taxableAmount: itemTaxable.num,
      allocatedTaxAmount: allocatedTax.num,
      totalPrice: totalPrice.num,
    };
  });

  const paymentsById: NonNullable<InvoicePdfExactDecimals["paymentsById"]> = {};
  const mappedPayments = payments.map((payment, idx) => {
    const id = String(payment.id ?? "");
    const amount = parseStrictDecimalField(
      payment.amount,
      `payments[${idx}].amount`
    );
    const balanceAfter = parseStrictDecimalField(
      payment.balance_after_payment,
      `payments[${idx}].balance_after_payment`
    );

    paymentsById[id] = {
      amount: amount.exact,
      balanceAfterPayment: balanceAfter.exact,
    };

    return {
      id,
      paymentNumber: String(payment.payment_number ?? ""),
      paymentMethod: String(
        payment.payment_method
      ) as InvoiceDetail["payments"][number]["paymentMethod"],
      amount: amount.num,
      balanceAfterPayment: balanceAfter.num,
      paymentDate: String(payment.payment_date ?? ""),
      referenceNo: toStringOrNull(payment.reference_no),
      notes: toStringOrNull(payment.notes),
      status: String(
        payment.status
      ) as InvoiceDetail["payments"][number]["status"],
      reversedAt: toStringOrNull(payment.reversed_at),
      reversedBy: toStringOrNull(payment.reversed_by),
      reversalReason: toStringOrNull(payment.reversal_reason),
      createdBy: String(payment.created_by ?? ""),
      createdAt: String(payment.created_at ?? ""),
    };
  });

  return {
    detail: {
      invoice: {
        id: String(inv.id),
        organizationId: String(inv.organization_id),
        invoiceNumber: toStringOrNull(inv.invoice_number),
        customerId: String(inv.customer_id),
        customerNameSnapshot: String(inv.customer_name_snapshot ?? ""),
        customerEmailSnapshot: toStringOrNull(inv.customer_email_snapshot),
        customerPhoneSnapshot: toStringOrNull(inv.customer_phone_snapshot),
        issueDate: String(inv.issue_date ?? ""),
        dueDate: String(inv.due_date ?? ""),
        status: String(inv.status) as InvoiceDetail["invoice"]["status"],
        isOverdue: Boolean(inv.is_overdue),
        currency: String(inv.currency ?? org.currency ?? "USD"),
        taxName: String(inv.tax_name ?? "Tax"),
        taxRate: taxRate.num,
        isTaxInclusive: Boolean(inv.is_tax_inclusive),
        isTaxExempt: Boolean(inv.is_tax_exempt),
        subtotal: subtotal.num,
        invoiceDiscountAmount: invoiceDiscount.num,
        taxableAmount: taxableAmount.num,
        taxAmount: taxAmount.num,
        totalAmount: totalAmount.num,
        paidAmount: paidAmount.num,
        outstandingBalance: outstandingBalance.num,
        notes: toStringOrNull(inv.notes),
        paymentInstructions: toStringOrNull(inv.payment_instructions),
        issuedAt: toStringOrNull(inv.issued_at),
        issuedBy: toStringOrNull(inv.issued_by),
        paidAt: toStringOrNull(inv.paid_at),
        cancelledAt: toStringOrNull(inv.cancelled_at),
        cancelledBy: toStringOrNull(inv.cancelled_by),
        cancellationReason: toStringOrNull(inv.cancellation_reason),
        createdBy: String(inv.created_by ?? ""),
        createdAt: String(inv.created_at ?? ""),
        updatedAt: String(inv.updated_at ?? ""),
      },
      organization: {
        id: String(org.id),
        name: String(org.name ?? ""),
        address: toStringOrNull(org.address),
        phone: toStringOrNull(org.phone),
        email: toStringOrNull(org.email),
        taxId: toStringOrNull(org.tax_id),
        currency: String(org.currency ?? "USD"),
        timezone: String(org.timezone ?? "UTC"),
      },
      items: mappedItems,
      payments: mappedPayments,
    },
    exactDecimals: {
      taxRate: taxRate.exact,
      subtotal: subtotal.exact,
      invoiceDiscountAmount: invoiceDiscount.exact,
      taxableAmount: taxableAmount.exact,
      taxAmount: taxAmount.exact,
      totalAmount: totalAmount.exact,
      paidAmount: paidAmount.exact,
      outstandingBalance: outstandingBalance.exact,
      itemsById,
      paymentsById,
    },
  };
}

export function sanitizePdfFilename(
  invoiceNumber: string | null | undefined,
  invoiceId: string
): string {
  const rawBase =
    invoiceNumber && invoiceNumber.trim() !== ""
      ? invoiceNumber.trim()
      : `draft-${invoiceId.slice(0, 8)}`;
  const safeBase = rawBase.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${safeBase || `invoice-${invoiceId.slice(0, 8)}`}.pdf`;
}

export interface InvoicePdfRouteDependencies {
  resolveTenantContext?: typeof resolveTenantContext;
  hasPermission?: typeof hasPermission;
  createClient?: typeof createClient;
}

/**
 * Fail-closed Authenticated PDF Route Handler (`T051`, `FR-036`, `FR-037`, `SEC-005`, `SEC-010`, `AC-14`).
 *
 * - Authenticates user & resolves active tenant via `resolveTenantContext(slug)`.
 * - Verifies `invoices:read` permission via `hasPermission(context, "invoices:read")`.
 * - Fetches `rpc("get_invoice_detail", ...)` via user-scoped RLS/SECURITY DEFINER client.
 * - Rejects unauthenticated (`401`), unauthorized (`403`), cross-tenant/missing (`404`) with JSON & zero PDF bytes.
 * - Strictly validates all persisted monetary fields without falling back to zero on malformed data.
 * - Preserves PostgreSQL NUMERIC strings directly into `buildInvoicePdfBuffer()` without IEEE-754 drift.
 * - Blocks unflagged draft export unless `?preview=draft` is explicitly provided (`422` JSON, zero PDF bytes).
 */
export async function handleInvoicePdfGet(
  request: NextRequest,
  params: { slug: string; invoiceId: string },
  deps?: InvoicePdfRouteDependencies
): Promise<NextResponse> {
  const resolveContextFn = deps?.resolveTenantContext ?? resolveTenantContext;
  const hasPermissionFn = deps?.hasPermission ?? hasPermission;
  const createClientFn = deps?.createClient ?? createClient;

  const resolution = await resolveContextFn(params.slug);
  if (!resolution.ok) {
    const status =
      resolution.error === "unauthenticated"
        ? 401
        : resolution.error === "unverified" || resolution.error === "forbidden"
        ? 403
        : 404;

    return NextResponse.json(
      { error: "Unauthorized or organization not found." },
      { status, headers: NO_STORE_HEADERS }
    );
  }

  const context = resolution.context;
  if (!hasPermissionFn(context, "invoices:read")) {
    return NextResponse.json(
      { error: "Insufficient permissions to view or export invoices." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const parsedId = UUID_SCHEMA.safeParse(params.invoiceId?.trim());
  if (!parsedId.success) {
    return NextResponse.json(
      { error: "Invoice was not found in this organization." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  const invoiceId = parsedId.data.toLowerCase();

  const supabase = await createClientFn();
  const { data, error } = await supabase.rpc("get_invoice_detail", {
    p_org_id: context.organization.id,
    p_invoice_id: invoiceId,
  });

  if (error) {
    const mapped = mapInvoiceExpenseError(error);
    return NextResponse.json(
      { error: mapped.message, code: mapped.code },
      { status: mapped.status, headers: NO_STORE_HEADERS }
    );
  }

  let mapped: { detail: InvoiceDetail; exactDecimals: InvoicePdfExactDecimals } | null =
    null;
  try {
    mapped = mapRawDetailWithExactDecimals((data ?? {}) as RawDetailRpcResponse);
  } catch (err) {
    const message =
      err instanceof InvalidFinancialValueError
        ? err.message
        : "Persisted invoice financial data is malformed.";
    return NextResponse.json(
      { error: message, code: "INVALID_FINANCIAL_DATA" },
      { status: 422, headers: NO_STORE_HEADERS }
    );
  }

  if (!mapped) {
    return NextResponse.json(
      { error: "Invoice was not found in this organization." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  const { detail, exactDecimals } = mapped;
  const previewParam = new URL(request.url).searchParams.get("preview");
  if (detail.invoice.status === "draft" && previewParam !== "draft") {
    return NextResponse.json(
      {
        error: "Draft invoices require ?preview=draft to download a PDF preview.",
        code: "DRAFT_PDF_PREVIEW_REQUIRED",
      },
      { status: 422, headers: NO_STORE_HEADERS }
    );
  }

  const canViewPayments = hasPermissionFn(context, "invoice_payments:read");
  let pdfBuffer: Buffer;
  try {
    pdfBuffer = buildInvoicePdfBuffer(
      canViewPayments ? detail : { ...detail, payments: [] },
      {
        includeDraftWatermark: detail.invoice.status === "draft",
        includePaymentHistory: canViewPayments,
        exactDecimals: canViewPayments
          ? exactDecimals
          : { ...exactDecimals, paymentsById: {} },
      }
    );
  } catch (err) {
    const message =
      err instanceof InvalidFinancialValueError
        ? err.message
        : "Failed to format invoice financial data.";
    return NextResponse.json(
      { error: message, code: "INVALID_FINANCIAL_DATA" },
      { status: 422, headers: NO_STORE_HEADERS }
    );
  }

  const safeFilename = sanitizePdfFilename(
    detail.invoice.invoiceNumber,
    detail.invoice.id
  );

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${safeFilename}"`,
      "Content-Length": String(pdfBuffer.length),
      ...NO_STORE_HEADERS,
    },
  });
}
