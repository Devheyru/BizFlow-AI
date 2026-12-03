import { z } from "zod";
import {
  ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES,
  MAX_EXPENSE_ATTACHMENT_BYTES,
} from "@/lib/expenses/formatters";
import {
  MAX_NUMERIC_14_4,
  getAuthoritativeCurrencyExponent,
  toScaledBigInt,
  validateAuthoritativeCurrency,
} from "@/lib/invoices/financial-calc";
import {
  INVOICE_PAYMENT_METHODS,
  MAX_INVOICE_FINANCIAL_AMOUNT,
  type TrustedOrganizationCurrencyContext,
  assertAmountCurrencyPrecision,
  calendarDateSchema,
  hasAtMostFourDecimals,
  validatePayloadWithTrustedOrganization,
} from "@/lib/validations/invoices";

const MAX_EXPENSE_MONEY_SCALE4 = BigInt("99999999999999");

function checkExpenseTotalBound(
  data: { netAmount: number; taxAmount: number },
  ctx: z.RefinementCtx
): void {
  if (!Number.isFinite(data.netAmount) || !Number.isFinite(data.taxAmount)) {
    return;
  }
  const totalScale4 = toScaledBigInt(data.netAmount, 4) + toScaledBigInt(data.taxAmount, 4);
  if (totalScale4 > MAX_EXPENSE_MONEY_SCALE4) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Total expense amount (net + tax) cannot exceed ${MAX_NUMERIC_14_4}`,
      path: ["netAmount"],
    });
  }
}

export const EXPENSE_LIFECYCLE_STATUSES = ["active", "voided", "corrected"] as const;
export const EXPENSE_PAYMENT_STATUSES = ["unpaid", "paid"] as const;
export const EXPENSE_SORT_FIELDS = [
  "expense_date",
  "created_at",
  "expense_number",
  "total_amount",
] as const;

export const ALLOWED_ATTACHMENT_MIME_TYPES = ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES;
export const MAX_ATTACHMENT_BYTES = MAX_EXPENSE_ATTACHMENT_BYTES;

function finiteExpenseAmountSchema(label: string, minExclusiveZero: boolean) {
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
    .max(MAX_INVOICE_FINANCIAL_AMOUNT, {
      message: `${label} cannot exceed ${MAX_INVOICE_FINANCIAL_AMOUNT}`,
    })
    .refine(hasAtMostFourDecimals, {
      message: `${label} cannot exceed 4 decimal places`,
    });
}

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

// ============================================================================
// 1. Expense Categories
// ============================================================================
export const expenseCategorySchema = z.object({
  name: z
    .string({ required_error: "Category name is required" })
    .trim()
    .min(1, { message: "Category name must be at least 1 character" })
    .max(100, { message: "Category name cannot exceed 100 characters" }),
  description: z
    .string()
    .trim()
    .max(500, { message: "Category description cannot exceed 500 characters" })
    .optional()
    .nullable(),
});

export type ExpenseCategoryInput = z.infer<typeof expenseCategorySchema>;

export const updateExpenseCategorySchema = expenseCategorySchema.extend({
  categoryId: z
    .string({ required_error: "Category ID is required" })
    .uuid({ message: "Invalid category ID format" }),
});

export type UpdateExpenseCategoryInput = z.infer<typeof updateExpenseCategorySchema>;

// ============================================================================
// 2. Expense Create, Update, Pay, Void, and Correct Paid Expense
// ============================================================================
const settlementFieldsObjectSchema = {
  paymentDate: calendarDateSchema.optional().nullable(),
  paymentMethod: z
    .enum(INVOICE_PAYMENT_METHODS, {
      errorMap: () => ({ message: "Unsupported payment method" }),
    })
    .optional()
    .nullable(),
  referenceNo: z
    .string()
    .trim()
    .max(120, { message: "Reference number cannot exceed 120 characters" })
    .optional()
    .nullable(),
};

export const createExpenseSchema = z
  .object({
    title: z
      .string({ required_error: "Expense title is required" })
      .trim()
      .min(1, { message: "Expense title must be at least 1 character" })
      .max(255, { message: "Expense title cannot exceed 255 characters" }),
    categoryId: z
      .string({ required_error: "Category ID is required" })
      .uuid({ message: "Invalid category ID format" }),
    netAmount: finiteExpenseAmountSchema("Net amount", true),
    taxAmount: finiteExpenseAmountSchema("Tax amount", false).default(0),
    expenseDate: calendarDateSchema,
    payeeName: z
      .string()
      .trim()
      .max(255, { message: "Payee name cannot exceed 255 characters" })
      .optional()
      .nullable(),
    description: z
      .string()
      .trim()
      .max(1000, { message: "Description cannot exceed 1000 characters" })
      .optional()
      .nullable(),
    paymentStatus: z.enum(EXPENSE_PAYMENT_STATUSES, {
      errorMap: () => ({ message: "Payment status must be either unpaid or paid" }),
    }),
    ...settlementFieldsObjectSchema,
    idempotencyKey: z
      .string({ required_error: "Idempotency key is required" })
      .uuid({ message: "Idempotency key must be a valid UUID" }),
  })
  .superRefine((data, ctx) => {
    checkExpenseTotalBound(data, ctx);
    const hasRef = typeof data.referenceNo === "string" && data.referenceNo.trim().length > 0;

    if (data.paymentStatus === "unpaid") {
      if (data.paymentDate != null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Payment date must not be set for an unpaid expense",
          path: ["paymentDate"],
        });
      }
      if (data.paymentMethod != null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Payment method must not be set for an unpaid expense",
          path: ["paymentMethod"],
        });
      }
      if (hasRef) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Reference number must not be set for an unpaid expense",
          path: ["referenceNo"],
        });
      }
      return;
    }

    // paymentStatus === "paid"
    if (!data.paymentDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Payment date is required when recording a paid expense",
        path: ["paymentDate"],
      });
    }
    if (!data.paymentMethod) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Payment method is required when recording a paid expense",
        path: ["paymentMethod"],
      });
    }
    if (data.paymentMethod && data.paymentMethod !== "cash" && !hasRef) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Reference number is required for non-cash payment methods",
        path: ["referenceNo"],
      });
    }
  });

export type CreateExpenseInput = z.infer<typeof createExpenseSchema>;

export const updateExpenseSchema = z.object({
  expenseId: z
    .string({ required_error: "Expense ID is required" })
    .uuid({ message: "Invalid expense ID format" }),
  title: z
    .string({ required_error: "Expense title is required" })
    .trim()
    .min(1, { message: "Expense title must be at least 1 character" })
    .max(255, { message: "Expense title cannot exceed 255 characters" }),
  categoryId: z
    .string({ required_error: "Category ID is required" })
    .uuid({ message: "Invalid category ID format" }),
  netAmount: finiteExpenseAmountSchema("Net amount", true),
  taxAmount: finiteExpenseAmountSchema("Tax amount", false).default(0),
  expenseDate: calendarDateSchema,
  payeeName: z
    .string()
    .trim()
    .max(255, { message: "Payee name cannot exceed 255 characters" })
    .optional()
    .nullable(),
  description: z
    .string()
    .trim()
    .max(1000, { message: "Description cannot exceed 1000 characters" })
    .optional()
    .nullable(),
}).superRefine((data, ctx) => {
  checkExpenseTotalBound(data, ctx);
});

export type UpdateExpenseInput = z.infer<typeof updateExpenseSchema>;

export const markExpensePaidSchema = z
  .object({
    expenseId: z
      .string({ required_error: "Expense ID is required" })
      .uuid({ message: "Invalid expense ID format" }),
    paymentDate: calendarDateSchema,
    paymentMethod: z.enum(INVOICE_PAYMENT_METHODS, {
      errorMap: () => ({ message: "Unsupported payment method" }),
    }),
    referenceNo: z
      .string()
      .trim()
      .max(120, { message: "Reference number cannot exceed 120 characters" })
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
          message: "Reference number is required for non-cash payment methods",
          path: ["referenceNo"],
        });
      }
    }
  });

export type MarkExpensePaidInput = z.infer<typeof markExpensePaidSchema>;

export const voidExpenseSchema = z.object({
  expenseId: z
    .string({ required_error: "Expense ID is required" })
    .uuid({ message: "Invalid expense ID format" }),
  reason: z
    .string({ required_error: "Void reason is required" })
    .trim()
    .min(3, { message: "Void reason must be at least 3 characters" })
    .max(255, { message: "Void reason cannot exceed 255 characters" }),
  idempotencyKey: z
    .string({ required_error: "Idempotency key is required" })
    .uuid({ message: "Idempotency key must be a valid UUID" }),
});

export type VoidExpenseInput = z.infer<typeof voidExpenseSchema>;

export const correctPaidExpenseSchema = z
  .object({
    expenseId: z
      .string({ required_error: "Expense ID is required" })
      .uuid({ message: "Invalid expense ID format" }),
    reason: z
      .string({ required_error: "Correction reason is required" })
      .trim()
      .min(3, { message: "Correction reason must be at least 3 characters" })
      .max(255, { message: "Correction reason cannot exceed 255 characters" }),
    title: z
      .string({ required_error: "Expense title is required" })
      .trim()
      .min(1, { message: "Expense title must be at least 1 character" })
      .max(255, { message: "Expense title cannot exceed 255 characters" }),
    categoryId: z
      .string({ required_error: "Category ID is required" })
      .uuid({ message: "Invalid category ID format" }),
    netAmount: finiteExpenseAmountSchema("Net amount", true),
    taxAmount: finiteExpenseAmountSchema("Tax amount", false).default(0),
    expenseDate: calendarDateSchema,
    payeeName: z
      .string()
      .trim()
      .max(255, { message: "Payee name cannot exceed 255 characters" })
      .optional()
      .nullable(),
    description: z
      .string()
      .trim()
      .max(1000, { message: "Description cannot exceed 1000 characters" })
      .optional()
      .nullable(),
    paymentDate: calendarDateSchema,
    paymentMethod: z.enum(INVOICE_PAYMENT_METHODS, {
      errorMap: () => ({ message: "Unsupported payment method" }),
    }),
    referenceNo: z
      .string()
      .trim()
      .max(120, { message: "Reference number cannot exceed 120 characters" })
      .optional()
      .nullable(),
    idempotencyKey: z
      .string({ required_error: "Idempotency key is required" })
      .uuid({ message: "Idempotency key must be a valid UUID" }),
  })
  .superRefine((data, ctx) => {
    checkExpenseTotalBound(data, ctx);
    if (data.paymentMethod !== "cash") {
      if (typeof data.referenceNo !== "string" || data.referenceNo.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Reference number is required for non-cash payment methods",
          path: ["referenceNo"],
        });
      }
    }
  });

function validateExpenseAmountsForCurrency(
  data: { netAmount: number; taxAmount: number },
  organizationCurrency: string,
  ctx: z.RefinementCtx
): void {
  const decimals = getAuthoritativeCurrencyExponent(organizationCurrency);
  assertAmountCurrencyPrecision(
    data.netAmount,
    decimals,
    organizationCurrency,
    "Net amount",
    ["netAmount"],
    ctx
  );
  assertAmountCurrencyPrecision(
    data.taxAmount,
    decimals,
    organizationCurrency,
    "Tax amount",
    ["taxAmount"],
    ctx
  );
}

/**
 * Binds `createExpenseSchema` amount precision strictly to the trusted organization currency
 * (`public.create_expense` `P0016`), failing immediately if currency is missing or unsupported.
 */
export function createExpenseSchemaForCurrency(organizationCurrency: string) {
  const normalizedCurrency = validateAuthoritativeCurrency(organizationCurrency);
  return createExpenseSchema.superRefine((data, ctx) =>
    validateExpenseAmountsForCurrency(data, normalizedCurrency, ctx)
  );
}

/**
 * Binds `updateExpenseSchema` amount precision strictly to the trusted organization currency
 * (`public.update_expense` `P0016`), failing immediately if currency is missing or unsupported.
 */
export function updateExpenseSchemaForCurrency(organizationCurrency: string) {
  const normalizedCurrency = validateAuthoritativeCurrency(organizationCurrency);
  return updateExpenseSchema.superRefine((data, ctx) =>
    validateExpenseAmountsForCurrency(data, normalizedCurrency, ctx)
  );
}

/**
 * Binds `correctPaidExpenseSchema` amount precision strictly to the trusted organization currency
 * (`public.correct_paid_expense` `P0016`), failing immediately if currency is missing or unsupported.
 */
export function correctPaidExpenseSchemaForCurrency(organizationCurrency: string) {
  const normalizedCurrency = validateAuthoritativeCurrency(organizationCurrency);
  return correctPaidExpenseSchema.superRefine((data, ctx) =>
    validateExpenseAmountsForCurrency(data, normalizedCurrency, ctx)
  );
}

/**
 * Validates expense creation payload against trusted tenant organization context (`id` + `currency`),
 * ignoring any client-supplied `currency` or `organizationId`.
 */
export function validateCreateExpenseWithOrganization(
  rawInput: unknown,
  organization: TrustedOrganizationCurrencyContext
):
  | { success: true; data: CreateExpenseInput; organizationId: string; currency: string }
  | { success: false; error: z.ZodError<CreateExpenseInput> } {
  return validatePayloadWithTrustedOrganization(
    rawInput,
    organization,
    createExpenseSchemaForCurrency
  );
}

/**
 * Validates expense update payload against trusted tenant organization context (`id` + `currency`),
 * ignoring any client-supplied `currency` or `organizationId`.
 */
export function validateUpdateExpenseWithOrganization(
  rawInput: unknown,
  organization: TrustedOrganizationCurrencyContext
):
  | { success: true; data: UpdateExpenseInput; organizationId: string; currency: string }
  | { success: false; error: z.ZodError<UpdateExpenseInput> } {
  return validatePayloadWithTrustedOrganization(
    rawInput,
    organization,
    updateExpenseSchemaForCurrency
  );
}

/**
 * Validates paid-expense correction payload against trusted tenant organization context (`id` + `currency`),
 * ignoring any client-supplied `currency` or `organizationId`.
 */
export function validateCorrectPaidExpenseWithOrganization(
  rawInput: unknown,
  organization: TrustedOrganizationCurrencyContext
):
  | { success: true; data: CorrectPaidExpenseInput; organizationId: string; currency: string }
  | { success: false; error: z.ZodError<CorrectPaidExpenseInput> } {
  return validatePayloadWithTrustedOrganization(
    rawInput,
    organization,
    correctPaidExpenseSchemaForCurrency
  );
}

export type CorrectPaidExpenseInput = z.infer<typeof correctPaidExpenseSchema>;

// ============================================================================
// 3. Expense Attachments Validation
// ============================================================================
export const expenseAttachmentMetadataSchema = z.object({
  fileName: z
    .string({ required_error: "File name is required" })
    .trim()
    .min(1, { message: "File name cannot be empty" })
    .max(255, { message: "File name cannot exceed 255 characters" }),
  mimeType: z
    .string({ required_error: "File MIME type is required" })
    .trim()
    .refine((m) => ALLOWED_ATTACHMENT_MIME_TYPES.has(m), {
      message: "Unsupported attachment file type. Allowed: PDF, JPEG, PNG, WebP.",
    }),
  fileSize: z
    .number({
      required_error: "File size is required",
      invalid_type_error: "File size must be a number",
    })
    .finite()
    .int({ message: "File size must be a whole number of bytes" })
    .min(1, { message: "Attachment file cannot be empty" })
    .max(MAX_ATTACHMENT_BYTES, {
      message: `Attachment file size cannot exceed ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`,
    }),
});

export type ExpenseAttachmentMetadataInput = z.infer<typeof expenseAttachmentMetadataSchema>;

// ============================================================================
// 4. Summary Date Range & Expense List Query
// ============================================================================
export const summaryDateRangeSchema = z
  .object({
    fromDate: calendarDateSchema,
    toDate: calendarDateSchema,
  })
  .superRefine((data, ctx) => {
    if (data.toDate < data.fromDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "End date must be on or after start date",
        path: ["toDate"],
      });
    }
  });

export type SummaryDateRangeInput = z.infer<typeof summaryDateRangeSchema>;

export const expenseListQuerySchema = z
  .object({
    search: z.string().trim().max(120).optional(),
    categoryId: z
      .string()
      .uuid({ message: "Invalid category ID format" })
      .optional()
      .nullable(),
    lifecycleStatus: z
      .enum(["all", ...EXPENSE_LIFECYCLE_STATUSES], {
        errorMap: () => ({ message: "Invalid expense lifecycle status filter" }),
      })
      .default("all"),
    paymentStatus: z
      .enum(["all", ...EXPENSE_PAYMENT_STATUSES], {
        errorMap: () => ({ message: "Invalid expense payment status filter" }),
      })
      .default("all"),
    fromDate: calendarDateSchema.optional().nullable(),
    toDate: calendarDateSchema.optional().nullable(),
    sortBy: z.enum(EXPENSE_SORT_FIELDS).default("expense_date"),
    sortOrder: z.enum(["asc", "desc"]).default("desc"),
    page: positiveIntQueryParamSchema(1, 100000, 1),
    pageSize: positiveIntQueryParamSchema(1, 100, 20),
  })
  .superRefine((data, ctx) => {
    if (data.fromDate && data.toDate && data.toDate < data.fromDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "toDate must be on or after fromDate",
        path: ["toDate"],
      });
    }
  });

export type ExpenseListQueryInput = z.infer<typeof expenseListQuerySchema>;
