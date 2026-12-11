import { z } from "zod";
import {
  type TrustedOrganizationCurrencyContext,
  validatePayloadWithTrustedOrganization,
} from "@/lib/validations/invoices";
import {
  createExpenseSchemaForCurrency,
  updateExpenseSchemaForCurrency,
  correctPaidExpenseSchemaForCurrency,
  type CreateExpenseInput,
  type UpdateExpenseInput,
  type CorrectPaidExpenseInput,
} from "./expense-schemas";

export {
  EXPENSE_LIFECYCLE_STATUSES,
  EXPENSE_PAYMENT_STATUSES,
  EXPENSE_SORT_FIELDS,
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  expenseCategorySchema,
  updateExpenseCategorySchema,
  createExpenseSchema,
  updateExpenseSchema,
  markExpensePaidSchema,
  voidExpenseSchema,
  correctPaidExpenseSchema,
  createExpenseSchemaForCurrency,
  updateExpenseSchemaForCurrency,
  correctPaidExpenseSchemaForCurrency,
  expenseAttachmentMetadataSchema,
  summaryDateRangeSchema,
  expenseListQuerySchema,
  type ExpenseCategoryInput,
  type UpdateExpenseCategoryInput,
  type CreateExpenseInput,
  type UpdateExpenseInput,
  type MarkExpensePaidInput,
  type VoidExpenseInput,
  type CorrectPaidExpenseInput,
  type ExpenseAttachmentMetadataInput,
  type SummaryDateRangeInput,
  type ExpenseListQueryInput,
} from "./expense-schemas";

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
