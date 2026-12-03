import { z } from "zod";
import {
  MAX_INVOICE_QUANTITY,
  MAX_NUMERIC_14_4,
  checkInvoiceDiscountBoundsForExponent,
  countSignificantDecimalPlaces,
  getAuthoritativeCurrencyExponent,
  isStrictCalendarDate,
  validateAuthoritativeCurrency,
} from "@/lib/invoices/financial-calc";
import { assertResolvedTenantContext } from "@/lib/auth/context";
import type { TenantContext } from "@/types/auth";

export { isStrictCalendarDate };
export const MAX_INVOICE_FINANCIAL_AMOUNT = MAX_NUMERIC_14_4;

export const INVOICE_STATUSES = [
  "draft",
  "issued",
  "partially_paid",
  "paid",
  "cancelled",
] as const;

export const INVOICE_PAYMENT_METHODS = [
  "cash",
  "card",
  "bank_transfer",
  "other",
] as const;

export const INVOICE_SORT_FIELDS = [
  "created_at",
  "issue_date",
  "due_date",
  "invoice_number",
  "total_amount",
  "outstanding_balance",
] as const;

/**
 * Validates that a finite numeric value has at most 4 significant fractional digits,
 * properly expanding scientific notation (e.g., `1e-5` -> 5 decimals -> rejected).
 */
export function hasAtMostFourDecimals(val: number): boolean {
  if (!Number.isFinite(val)) {
    return false;
  }
  return countSignificantDecimalPlaces(val) <= 4;
}

export const calendarDateSchema = z
  .string({ required_error: "Date is required", invalid_type_error: "Date must be a string" })
  .trim()
  .refine(isStrictCalendarDate, {
    message: "Invalid calendar date. Expected real date in YYYY-MM-DD format.",
  });

const positiveIntQueryParamSchema = (minVal: number, maxVal: number, fallback: number) =>
  z
    .union([
      z.number().finite().int(),
      z
        .string()
        .trim()
        .regex(/^\d+$/, { message: "Must be a positive whole number" })
        .transform((s) => Number(s)),
    ])
    .pipe(z.number().finite().int().min(minVal).max(maxVal))
    .default(fallback);

function finiteAmountSchema(
  label: string,
  minExclusiveZero: boolean,
  maxAmount: number = MAX_INVOICE_FINANCIAL_AMOUNT
) {
  const base = z
    .number({
      required_error: `${label} is required`,
      invalid_type_error: `${label} must be a finite number`,
    })
    .finite({ message: `${label} must be a finite number` });

  const bounded = minExclusiveZero
    ? base.positive({ message: `${label} must be strictly greater than zero` })
    : base.min(0, { message: `${label} cannot be negative` });

  return bounded
    .max(maxAmount, {
      message: `${label} cannot exceed ${maxAmount}`,
    })
    .refine(hasAtMostFourDecimals, {
      message: `${label} cannot exceed 4 decimal places`,
    });
}

export const invoiceItemInputSchema = z.object({
  sortOrder: z
    .number({ invalid_type_error: "Sort order must be an integer" })
    .finite()
    .int({ message: "Sort order must be an integer" })
    .min(0, { message: "Sort order cannot be negative" })
    .max(199, { message: "Sort order cannot exceed 199" })
    .optional(),
  productId: z
    .string()
    .uuid({ message: "Invalid product ID format" })
    .optional()
    .nullable(),
  description: z
    .string({ required_error: "Item description is required" })
    .trim()
    .min(1, { message: "Item description must be at least 1 character" })
    .max(255, { message: "Item description cannot exceed 255 characters" }),
  quantity: finiteAmountSchema("Quantity", true, MAX_INVOICE_QUANTITY),
  unitPrice: finiteAmountSchema("Unit price", false, MAX_INVOICE_FINANCIAL_AMOUNT),
  lineDiscountAmount: finiteAmountSchema(
    "Line discount amount",
    false,
    MAX_INVOICE_FINANCIAL_AMOUNT
  ).default(0),
  isTaxable: z
    .boolean({ invalid_type_error: "isTaxable must be a boolean" })
    .default(true),
});

const baseInvoicePayloadSchema = z.object({
  customerId: z
    .string({ required_error: "Customer ID is required" })
    .uuid({ message: "Invalid customer ID format" }),
  issueDate: calendarDateSchema,
  dueDate: calendarDateSchema,
  items: z
    .array(invoiceItemInputSchema, {
      required_error: "Invoice line items are required",
      invalid_type_error: "Invoice items must be an array",
    })
    .min(1, { message: "Invoice must contain at least 1 line item" })
    .max(200, { message: "Invoice cannot exceed 200 line items" }),
  invoiceDiscountAmount: finiteAmountSchema(
    "Invoice discount amount",
    false,
    MAX_INVOICE_FINANCIAL_AMOUNT
  ).default(0),
  isTaxExempt: z.boolean({ invalid_type_error: "isTaxExempt must be a boolean" }).default(false),
  notes: z
    .string()
    .trim()
    .max(1000, { message: "Notes cannot exceed 1000 characters" })
    .optional()
    .nullable(),
  paymentInstructions: z
    .string()
    .trim()
    .max(1000, { message: "Payment instructions cannot exceed 1000 characters" })
    .optional()
    .nullable(),
});

function isValidLineItemPrecondition(item: z.infer<typeof invoiceItemInputSchema>): boolean {
  const disc = item.lineDiscountAmount ?? 0;
  return (
    Number.isFinite(item.quantity) &&
    item.quantity > 0 &&
    item.quantity <= MAX_INVOICE_QUANTITY &&
    hasAtMostFourDecimals(item.quantity) &&
    Number.isFinite(item.unitPrice) &&
    item.unitPrice >= 0 &&
    item.unitPrice <= MAX_INVOICE_FINANCIAL_AMOUNT &&
    hasAtMostFourDecimals(item.unitPrice) &&
    Number.isFinite(disc) &&
    disc >= 0 &&
    disc <= MAX_INVOICE_FINANCIAL_AMOUNT &&
    hasAtMostFourDecimals(disc)
  );
}

function validateInvoiceDateBounds(
  data: z.infer<typeof baseInvoicePayloadSchema>,
  ctx: z.RefinementCtx
): void {
  if (data.dueDate < data.issueDate) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Due date must be on or after issue date",
      path: ["dueDate"],
    });
  }
}

function validateInvoiceDiscountBoundsForCurrency(
  data: z.infer<typeof baseInvoicePayloadSchema>,
  organizationCurrency: string,
  ctx: z.RefinementCtx
): void {
  const currencyDecimals = getAuthoritativeCurrencyExponent(organizationCurrency);

  if (
    data.items.length === 0 ||
    !Number.isFinite(data.invoiceDiscountAmount) ||
    data.invoiceDiscountAmount < 0 ||
    data.invoiceDiscountAmount > MAX_INVOICE_FINANCIAL_AMOUNT ||
    !hasAtMostFourDecimals(data.invoiceDiscountAmount) ||
    !data.items.every(isValidLineItemPrecondition)
  ) {
    return;
  }

  const bounds = checkInvoiceDiscountBoundsForExponent(
    data.items,
    data.invoiceDiscountAmount,
    currencyDecimals
  );

  for (const idx of bounds.invalidLineIndices) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Line discount amount cannot exceed line gross amount",
      path: ["items", idx, "lineDiscountAmount"],
    });
  }

  if (bounds.invoiceDiscountExceedsSubtotal) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Invoice discount amount cannot exceed net subtotal",
      path: ["invoiceDiscountAmount"],
    });
  }
}

export const createInvoiceSchema = baseInvoicePayloadSchema
  .extend({
    idempotencyKey: z
      .string({ required_error: "Idempotency key is required" })
      .uuid({ message: "Idempotency key must be a valid UUID" }),
  })
  .superRefine(validateInvoiceDateBounds);

export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;

export const updateInvoiceSchema = baseInvoicePayloadSchema
  .extend({
    invoiceId: z
      .string({ required_error: "Invoice ID is required" })
      .uuid({ message: "Invalid invoice ID format" }),
  })
  .superRefine(validateInvoiceDateBounds);

export type UpdateInvoiceInput = z.infer<typeof updateInvoiceSchema>;

/**
 * Binds currency-dependent invoice discount validation strictly to the trusted organization currency.
 * Fails immediately if `organizationCurrency` is missing or unsupported.
 */
export function createInvoiceSchemaForCurrency(organizationCurrency: string) {
  const normalizedCurrency = validateAuthoritativeCurrency(organizationCurrency);
  return createInvoiceSchema.superRefine((data, ctx) =>
    validateInvoiceDiscountBoundsForCurrency(data, normalizedCurrency, ctx)
  );
}

/**
 * Binds currency-dependent invoice update discount validation strictly to the trusted organization currency.
 * Fails immediately if `organizationCurrency` is missing or unsupported.
 */
export function updateInvoiceSchemaForCurrency(organizationCurrency: string) {
  const normalizedCurrency = validateAuthoritativeCurrency(organizationCurrency);
  return updateInvoiceSchema.superRefine((data, ctx) =>
    validateInvoiceDiscountBoundsForCurrency(data, normalizedCurrency, ctx)
  );
}

const UUID_STRING_SCHEMA = z.string().uuid();
const TRUSTED_TENANT_CURRENCY_BRAND: unique symbol = Symbol(
  "bizflow.trusted_tenant_currency"
);
const verifiedTrustedOrganizations = new WeakSet<TrustedOrganizationCurrencyContext>();

/**
 * Branded tenant-currency context produced exclusively by `extractTrustedOrganizationFromTenantContext`
 * from a provenance-verified `TenantContext` returned by `resolveTenantContext()`.
 * Prevents callers from passing arbitrary `{ id, currency }` literals or forged contexts.
 */
export interface TrustedOrganizationCurrencyContext {
  readonly id: string;
  readonly currency: string;
  readonly is_active: true;
  readonly userId: string;
  readonly membershipId: string;
  readonly [TRUSTED_TENANT_CURRENCY_BRAND]: "verified_server_tenant_context";
}

function normalizeValidatedUuid(value: unknown, errorMessage: string): string {
  if (typeof value !== "string" || !UUID_STRING_SCHEMA.safeParse(value.trim()).success) {
    throw new Error(errorMessage);
  }
  return value.trim().toLowerCase();
}

/**
 * Validates trusted branded server-side organization context at runtime.
 * Fails closed on missing brand/provenance, missing/false `is_active`, malformed IDs, or unsupported currency.
 */
export function assertValidTrustedOrganizationContext(
  organization: TrustedOrganizationCurrencyContext
): { organizationId: string; currency: string } {
  if (
    !organization ||
    typeof organization !== "object" ||
    !verifiedTrustedOrganizations.has(organization) ||
    !Object.hasOwn(organization, TRUSTED_TENANT_CURRENCY_BRAND) ||
    organization[TRUSTED_TENANT_CURRENCY_BRAND] !== "verified_server_tenant_context"
  ) {
    throw new Error(
      "INVALID_TENANT_CONTEXT: Unverified tenant context; extract from resolveTenantContext()"
    );
  }
  if (organization.is_active !== true) {
    throw new Error("INVALID_TENANT_CONTEXT: Authoritative organization must be explicitly active");
  }
  const organizationId = normalizeValidatedUuid(
    organization.id,
    "INVALID_TENANT_CONTEXT: Authoritative organization ID is required"
  );
  normalizeValidatedUuid(
    organization.userId,
    "INVALID_TENANT_CONTEXT: Authenticated user ID is required"
  );
  if (typeof organization.membershipId !== "string" || organization.membershipId.trim().length === 0) {
    throw new Error("INVALID_TENANT_CONTEXT: Active membership ID is required");
  }
  const currency = validateAuthoritativeCurrency(organization.currency);
  return { organizationId, currency };
}

/**
 * Extracts a branded `TrustedOrganizationCurrencyContext` strictly from a resolver-produced
 * `TenantContext` (`resolveTenantContext()` / `getTenantContext()`), enforcing:
 * 1. Unforgeable runtime resolver provenance (`assertResolvedTenantContext(context)`)
 * 2. Verified authenticated user identity (`user.id` UUID)
 * 3. Explicitly active organization (`organization.is_active === true`)
 * 4. Present & active membership (`membership.status === "active"`)
 * 5. Cross-entity ownership consistency (`membership.organization_id === organization.id` and `membership.user_id === user.id`)
 * 6. Authoritative ISO 4217 currency from `organization.currency`
 */
export function extractTrustedOrganizationFromTenantContext(
  context: TenantContext
): TrustedOrganizationCurrencyContext {
  const verifiedContext = assertResolvedTenantContext(context);

  const contextUserId = normalizeValidatedUuid(
    verifiedContext.user?.id,
    "INVALID_TENANT_CONTEXT: Authenticated user ID is required"
  );

  if (!verifiedContext.organization || verifiedContext.organization.is_active !== true) {
    throw new Error("INVALID_TENANT_CONTEXT: Authoritative organization must be explicitly active");
  }
  const orgId = normalizeValidatedUuid(
    verifiedContext.organization.id,
    "INVALID_TENANT_CONTEXT: Authoritative organization ID is required"
  );

  if (!verifiedContext.membership || verifiedContext.membership.status !== "active") {
    throw new Error("INVALID_TENANT_CONTEXT: Active organization membership is required");
  }
  if (
    typeof verifiedContext.membership.id !== "string" ||
    verifiedContext.membership.id.trim().length === 0
  ) {
    throw new Error("INVALID_TENANT_CONTEXT: Active membership ID is required");
  }

  const memOrgId = normalizeValidatedUuid(
    verifiedContext.membership.organization_id,
    "INVALID_TENANT_CONTEXT: Membership organization_id is required"
  );
  if (memOrgId !== orgId) {
    throw new Error("INVALID_TENANT_CONTEXT: Membership does not belong to target organization");
  }

  const memUserId = normalizeValidatedUuid(
    verifiedContext.membership.user_id,
    "INVALID_TENANT_CONTEXT: Membership user_id is required"
  );
  if (memUserId !== contextUserId) {
    throw new Error("INVALID_TENANT_CONTEXT: Membership does not belong to authenticated user");
  }

  const authoritativeCurrency = validateAuthoritativeCurrency(verifiedContext.organization.currency);

  const trustedOrg: TrustedOrganizationCurrencyContext = {
    id: orgId,
    currency: authoritativeCurrency,
    is_active: true as const,
    userId: contextUserId,
    membershipId: verifiedContext.membership.id.trim(),
    [TRUSTED_TENANT_CURRENCY_BRAND]: "verified_server_tenant_context" as const,
  };
  Object.defineProperty(trustedOrg, TRUSTED_TENANT_CURRENCY_BRAND, {
    value: "verified_server_tenant_context" as const,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.freeze(trustedOrg);
  verifiedTrustedOrganizations.add(trustedOrg);
  return trustedOrg;
}

/**
 * Shared helper validating that a finite monetary amount does not exceed `currencyDecimals`
 * (`trunc(amount, currencyDecimals) = amount`, matching PostgreSQL `P0016`).
 */
export function assertAmountCurrencyPrecision(
  amount: number,
  currencyDecimals: number,
  organizationCurrency: string,
  fieldLabel: string,
  path: Array<string | number>,
  ctx: z.RefinementCtx
): void {
  if (!Number.isFinite(amount)) {
    return;
  }
  if (countSignificantDecimalPlaces(amount) > currencyDecimals) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${fieldLabel} cannot exceed ${currencyDecimals} decimal places for ${organizationCurrency}`,
      path,
    });
  }
}

/**
 * Generic trusted-organization schema validation bridge that binds currency-aware validation
 * strictly to `organization.currency` and ignores any client-supplied `currency` or `organizationId`.
 */
export function validatePayloadWithTrustedOrganization<TSchema extends z.ZodTypeAny>(
  rawInput: unknown,
  organization: TrustedOrganizationCurrencyContext,
  schemaForCurrency: (currency: string) => TSchema
):
  | { success: true; data: z.infer<TSchema>; organizationId: string; currency: string }
  | { success: false; error: z.ZodError<z.infer<TSchema>> } {
  const { organizationId, currency } = assertValidTrustedOrganizationContext(organization);
  const parsed = schemaForCurrency(currency).safeParse(rawInput);
  if (!parsed.success) {
    return { success: false, error: parsed.error };
  }
  return { success: true, data: parsed.data, organizationId, currency };
}

/**
 * Validates raw invoice creation payload against trusted tenant organization context (`id` + `currency`),
 * ignoring any client-supplied currency and binding validation to the exact tenant context used for persistence.
 */
export function validateCreateInvoiceWithOrganization(
  rawInput: unknown,
  organization: TrustedOrganizationCurrencyContext
):
  | { success: true; data: CreateInvoiceInput; organizationId: string; currency: string }
  | { success: false; error: z.ZodError<CreateInvoiceInput> } {
  return validatePayloadWithTrustedOrganization(
    rawInput,
    organization,
    createInvoiceSchemaForCurrency
  );
}

/**
 * Validates raw invoice update payload against trusted tenant organization context (`id` + `currency`),
 * ignoring any client-supplied currency and binding validation to the exact tenant context used for persistence.
 */
export function validateUpdateInvoiceWithOrganization(
  rawInput: unknown,
  organization: TrustedOrganizationCurrencyContext
):
  | { success: true; data: UpdateInvoiceInput; organizationId: string; currency: string }
  | { success: false; error: z.ZodError<UpdateInvoiceInput> } {
  return validatePayloadWithTrustedOrganization(
    rawInput,
    organization,
    updateInvoiceSchemaForCurrency
  );
}

export const issueInvoiceSchema = z.object({
  invoiceId: z
    .string({ required_error: "Invoice ID is required" })
    .uuid({ message: "Invalid invoice ID format" }),
  idempotencyKey: z
    .string({ required_error: "Idempotency key is required" })
    .uuid({ message: "Idempotency key must be a valid UUID" }),
});

export type IssueInvoiceInput = z.infer<typeof issueInvoiceSchema>;

export const cancelInvoiceSchema = z.object({
  invoiceId: z
    .string({ required_error: "Invoice ID is required" })
    .uuid({ message: "Invalid invoice ID format" }),
  reason: z
    .string({ required_error: "Cancellation reason is required" })
    .trim()
    .min(3, { message: "Cancellation reason must be at least 3 characters" })
    .max(255, { message: "Cancellation reason cannot exceed 255 characters" }),
  idempotencyKey: z
    .string({ required_error: "Idempotency key is required" })
    .uuid({ message: "Idempotency key must be a valid UUID" }),
});

export type CancelInvoiceInput = z.infer<typeof cancelInvoiceSchema>;

export const recordInvoicePaymentSchema = z
  .object({
    invoiceId: z
      .string({ required_error: "Invoice ID is required" })
      .uuid({ message: "Invalid invoice ID format" }),
    paymentMethod: z.enum(INVOICE_PAYMENT_METHODS, {
      errorMap: () => ({ message: "Unsupported payment method" }),
    }),
    amount: finiteAmountSchema("Payment amount", true, MAX_INVOICE_FINANCIAL_AMOUNT),
    paymentDate: calendarDateSchema,
    referenceNo: z
      .string()
      .trim()
      .max(120, { message: "Reference number cannot exceed 120 characters" })
      .optional()
      .nullable(),
    notes: z
      .string()
      .trim()
      .max(500, { message: "Payment notes cannot exceed 500 characters" })
      .optional()
      .nullable(),
    idempotencyKey: z
      .string({ required_error: "Idempotency key is required" })
      .uuid({ message: "Idempotency key must be a valid UUID" }),
  })
  .superRefine((data, ctx) => {
    if (data.paymentMethod !== "cash") {
      if (typeof data.referenceNo !== "string" || data.referenceNo.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Payment reference number is required for non-cash payment methods",
          path: ["referenceNo"],
        });
      }
    }
  });

export type RecordInvoicePaymentInput = z.infer<typeof recordInvoicePaymentSchema>;

/**
 * Binds invoice payment precision strictly to the trusted organization currency (`public.record_invoice_payment` `P0016`),
 * failing immediately if `organizationCurrency` is missing or unsupported.
 */
export function recordInvoicePaymentSchemaForCurrency(organizationCurrency: string) {
  const normalizedCurrency = validateAuthoritativeCurrency(organizationCurrency);
  const decimals = getAuthoritativeCurrencyExponent(normalizedCurrency);
  return recordInvoicePaymentSchema.superRefine((data, ctx) => {
    assertAmountCurrencyPrecision(
      data.amount,
      decimals,
      normalizedCurrency,
      "Payment amount",
      ["amount"],
      ctx
    );
  });
}

/**
 * Validates invoice payment payload strictly against trusted tenant organization context (`id` + `currency`),
 * ignoring any client-supplied `currency` or `organizationId`.
 */
export function validateRecordInvoicePaymentWithOrganization(
  rawInput: unknown,
  organization: TrustedOrganizationCurrencyContext
):
  | { success: true; data: RecordInvoicePaymentInput; organizationId: string; currency: string }
  | { success: false; error: z.ZodError<RecordInvoicePaymentInput> } {
  return validatePayloadWithTrustedOrganization(
    rawInput,
    organization,
    recordInvoicePaymentSchemaForCurrency
  );
}

export const reverseInvoicePaymentSchema = z.object({
  paymentId: z
    .string({ required_error: "Payment ID is required" })
    .uuid({ message: "Invalid payment ID format" }),
  reason: z
    .string({ required_error: "Reversal reason is required" })
    .trim()
    .min(3, { message: "Reversal reason must be at least 3 characters" })
    .max(255, { message: "Reversal reason cannot exceed 255 characters" }),
  idempotencyKey: z
    .string({ required_error: "Idempotency key is required" })
    .uuid({ message: "Idempotency key must be a valid UUID" }),
});

export type ReverseInvoicePaymentInput = z.infer<typeof reverseInvoicePaymentSchema>;

export const invoiceListQuerySchema = z
  .object({
    search: z.string().trim().max(120).optional(),
    status: z
      .enum(["all", ...INVOICE_STATUSES], {
        errorMap: () => ({ message: "Invalid invoice status filter" }),
      })
      .default("all"),
    overdueOnly: z.boolean().default(false),
    customerId: z
      .string()
      .uuid({ message: "Invalid customer ID format" })
      .optional()
      .nullable(),
    issueFrom: calendarDateSchema.optional().nullable(),
    issueTo: calendarDateSchema.optional().nullable(),
    dueFrom: calendarDateSchema.optional().nullable(),
    dueTo: calendarDateSchema.optional().nullable(),
    sortBy: z.enum(INVOICE_SORT_FIELDS).default("created_at"),
    sortOrder: z.enum(["asc", "desc"]).default("desc"),
    page: positiveIntQueryParamSchema(1, 100000, 1),
    pageSize: positiveIntQueryParamSchema(1, 100, 20),
  })
  .superRefine((data, ctx) => {
    if (data.issueFrom && data.issueTo && data.issueTo < data.issueFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "issueTo date must be on or after issueFrom date",
        path: ["issueTo"],
      });
    }
    if (data.dueFrom && data.dueTo && data.dueTo < data.dueFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "dueTo date must be on or after dueFrom date",
        path: ["dueTo"],
      });
    }
  });

export type InvoiceListQueryInput = z.infer<typeof invoiceListQuerySchema>;
