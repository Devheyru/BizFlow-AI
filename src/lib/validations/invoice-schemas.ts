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

export const positiveIntQueryParamSchema = (minVal: number, maxVal: number, fallback: number) =>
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

export function finiteAmountSchema(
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

export const baseInvoicePayloadSchema = z.object({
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
 * Binds currency-dependent invoice update discount validation strictly to the trusted organization currency.
 * Fails immediately if `organizationCurrency` is missing or unsupported.
 */
export function updateInvoiceSchemaForCurrency(organizationCurrency: string) {
  const normalizedCurrency = validateAuthoritativeCurrency(organizationCurrency);
  return updateInvoiceSchema.superRefine((data, ctx) =>
    validateInvoiceDiscountBoundsForCurrency(data, normalizedCurrency, ctx)
  );
}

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
