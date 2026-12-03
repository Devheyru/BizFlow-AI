import type { ActionError } from "@/types/auth";

export interface InvoiceExpenseErrorDefinition {
  code: string;
  message: string;
  status: number;
}

/**
 * Authoritative Feature 006 Error Code Catalog
 * Sources:
 * - specs/006-invoices-expenses/spec.md (§11.2)
 * - specs/006-invoices-expenses/contracts/server-actions.md (§1)
 */
export const KNOWN_INVOICE_EXPENSE_ERRORS: Record<string, InvoiceExpenseErrorDefinition> = {
  // Shared System & Authentication Codes
  "08001": {
    code: "UNAUTHENTICATED",
    message: "Authentication required.",
    status: 401,
  },
  "42501": {
    code: "INSUFFICIENT_PERMISSIONS",
    message: "Insufficient permissions to perform this operation.",
    status: 403,
  },
  P0001: {
    code: "ORGANIZATION_INACTIVE",
    message: "Organization is currently inactive.",
    status: 403,
  },
  P0002: {
    code: "MEMBERSHIP_INACTIVE",
    message: "Caller is not an active member of this organization.",
    status: 403,
  },
  P0003: {
    code: "PRODUCT_NOT_FOUND",
    message: "Referenced product was not found in this organization.",
    status: 404,
  },
  P0007: {
    code: "INVALID_FINANCIAL_AMOUNT",
    message: "Invalid financial amount submitted.",
    status: 422,
  },
  P0012: {
    code: "NON_POSITIVE_QUANTITY",
    message: "Quantity must be strictly greater than zero.",
    status: 422,
  },
  P0016: {
    code: "DECIMAL_PRECISION_EXCEEDED",
    message: "Amount exceeds the allowed decimal precision for this currency or schema.",
    status: 422,
  },
  P0024: {
    code: "IDEMPOTENCY_CONFLICT",
    message: "Idempotency key has already been used with different request parameters.",
    status: 409,
  },
  P0028: {
    code: "QUANTITY_EXCEEDS_MAXIMUM",
    message: "Quantity exceeds allowed maximum of 999,999,999.9999.",
    status: 422,
  },
  P0040: {
    code: "CUSTOMER_NOT_FOUND",
    message: "Customer was not found in this organization.",
    status: 404,
  },
  P0041: {
    code: "CUSTOMER_ARCHIVED",
    message: "Archived customer cannot be attached to a new or issued invoice.",
    status: 422,
  },
  P0047: {
    code: "DISCOUNT_EXCEEDS_MAXIMUM",
    message: "Discount exceeds allowed line or invoice subtotal.",
    status: 422,
  },
  P0055: {
    code: "IDEMPOTENCY_KEY_REQUIRED",
    message: "A UUID idempotency key is required.",
    status: 422,
  },
  P0057: {
    code: "PAYMENT_REFERENCE_REQUIRED",
    message: "Payment reference number is required for non-cash payment methods.",
    status: 422,
  },

  // Feature 006 Domain Error Codes (P0070–P0089)
  P0070: {
    code: "INVOICE_NOT_FOUND",
    message: "Invoice was not found in this organization.",
    status: 404,
  },
  P0071: {
    code: "INVALID_DATE_RANGE",
    message: "Invalid date range specified.",
    status: 422,
  },
  P0072: {
    code: "INVOICE_IMMUTABLE_AFTER_ISSUANCE",
    message: "Issued or settled invoices cannot be modified or deleted.",
    status: 422,
  },
  P0073: {
    code: "INVOICE_EMPTY_ITEMS",
    message: "Invoice must contain at least one line item before issuance.",
    status: 422,
  },
  P0074: {
    code: "INVOICE_NOT_PAYABLE",
    message: "Payments can only be recorded against issued or partially paid invoices.",
    status: 422,
  },
  P0075: {
    code: "INVOICE_PAYMENT_EXCEEDS_BALANCE",
    message: "Payment amount exceeds remaining invoice outstanding balance.",
    status: 422,
  },
  P0076: {
    code: "INVOICE_HAS_ACTIVE_PAYMENTS",
    message: "Invoices with active recorded payments cannot be cancelled. Reverse active payments first.",
    status: 422,
  },
  P0077: {
    code: "INVOICE_PAYMENT_NOT_FOUND",
    message: "Invoice payment record was not found in this organization.",
    status: 404,
  },
  P0078: {
    code: "INVOICE_PAYMENT_ALREADY_REVERSED",
    message: "This invoice payment has already been reversed.",
    status: 422,
  },
  P0079: {
    code: "EXPENSE_CATEGORY_NOT_FOUND",
    message: "Expense category was not found in this organization.",
    status: 404,
  },
  P0080: {
    code: "EXPENSE_CATEGORY_ARCHIVED",
    message: "Archived expense categories cannot be assigned to new or updated expenses.",
    status: 422,
  },
  P0081: {
    code: "EXPENSE_NOT_FOUND",
    message: "Expense record was not found in this organization.",
    status: 404,
  },
  P0082: {
    code: "EXPENSE_ALREADY_PAID",
    message: "Expense has already been marked as paid.",
    status: 422,
  },
  P0083: {
    code: "EXPENSE_VOIDED",
    message: "Voided expenses are locked and cannot be modified, paid, or attached.",
    status: 422,
  },
  P0084: {
    code: "PAID_EXPENSE_AMOUNT_LOCKED",
    message: "Financial amounts and expense date cannot be altered after an expense is paid. Use paid expense correction instead.",
    status: 422,
  },
  P0085: {
    code: "INVALID_ATTACHMENT",
    message: "Invalid expense attachment file, type, size, or storage path.",
    status: 422,
  },
  P0086: {
    code: "PRODUCT_UNAVAILABLE_FOR_INVOICE",
    message: "One or more catalog products on this invoice are inactive or archived.",
    status: 422,
  },
  P0087: {
    code: "PAID_EXPENSE_VOID_BLOCKED",
    message: "Paid expenses cannot be voided directly. Use paid expense correction instead.",
    status: 422,
  },
  P0088: {
    code: "EXPENSE_NOT_ACTIVE",
    message: "This historical expense has already been corrected and cannot be modified or attached.",
    status: 422,
  },
  P0089: {
    code: "EXPENSE_NOT_PAID",
    message: "Only paid active expenses can undergo paid expense correction.",
    status: 422,
  },

  // Standard PostgreSQL Error Codes
  "22012": {
    code: "DIVISION_BY_ZERO",
    message: "Division by zero occurred during financial calculation.",
    status: 422,
  },
  "23503": {
    code: "FOREIGN_KEY_VIOLATION",
    message: "Referenced record does not exist or has active financial dependencies.",
    status: 409,
  },
  "23505": {
    code: "DUPLICATE_RECORD",
    message: "A record with this unique identifier already exists.",
    status: 409,
  },
  "23514": {
    code: "CONSTRAINT_VIOLATION",
    message: "Submitted request violates required data validation rules.",
    status: 422,
  },
};

const CONSTRAINT_23514_MESSAGES: Readonly<Record<string, InvoiceExpenseErrorDefinition>> = {
  INVALID_ITEMS_PAYLOAD: {
    code: "INVALID_ITEMS_PAYLOAD",
    message: "Invoice items payload must be a valid array.",
    status: 422,
  },
  INVALID_LINE_DESCRIPTION: {
    code: "INVALID_LINE_DESCRIPTION",
    message: "Each line item description must be between 1 and 255 characters.",
    status: 422,
  },
  INVALID_CANCELLATION_REASON: {
    code: "INVALID_CANCELLATION_REASON",
    message: "Cancellation reason must be between 3 and 255 characters.",
    status: 422,
  },
  INVALID_PAYMENT_METHOD: {
    code: "INVALID_PAYMENT_METHOD",
    message: "Unsupported payment method selected.",
    status: 422,
  },
  INVALID_PAYMENT_DATE: {
    code: "INVALID_PAYMENT_DATE",
    message: "A valid payment date is required.",
    status: 422,
  },
  INVALID_REVERSAL_REASON: {
    code: "INVALID_REVERSAL_REASON",
    message: "Reversal reason must be between 3 and 255 characters.",
    status: 422,
  },
  INVALID_CATEGORY_NAME: {
    code: "INVALID_CATEGORY_NAME",
    message: "Expense category name must be between 1 and 100 characters.",
    status: 422,
  },
  INVALID_EXPENSE_TITLE: {
    code: "INVALID_EXPENSE_TITLE",
    message: "Expense title must be between 1 and 255 characters.",
    status: 422,
  },
  INVALID_EXPENSE_DATE: {
    code: "INVALID_EXPENSE_DATE",
    message: "A valid expense date is required.",
    status: 422,
  },
  INVALID_PAYMENT_STATUS: {
    code: "INVALID_PAYMENT_STATUS",
    message: "Payment status must be either unpaid or paid.",
    status: 422,
  },
  INVALID_SETTLEMENT_FIELDS: {
    code: "INVALID_SETTLEMENT_FIELDS",
    message: "Valid payment date and payment method are required when expense is paid.",
    status: 422,
  },
  INVALID_VOID_REASON: {
    code: "INVALID_VOID_REASON",
    message: "Void reason must be between 3 and 255 characters.",
    status: 422,
  },
  INVALID_CORRECTION_REASON: {
    code: "INVALID_CORRECTION_REASON",
    message: "Correction reason must be between 3 and 255 characters.",
    status: 422,
  },
};

export interface MappedInvoiceExpenseError extends ActionError {
  status: number;
}

/**
 * Maps PostgreSQL SQLSTATE or database error payloads into client-safe domain ActionError objects.
 * Never exposes raw SQL statements, table/constraint internals, or stack traces to callers.
 */
export function mapInvoiceExpenseError(error: unknown): MappedInvoiceExpenseError {
  if (!error || typeof error !== "object") {
    return {
      code: "INTERNAL_ERROR",
      message: "An unexpected database error occurred.",
      status: 500,
    };
  }

  const err = error as {
    code?: unknown;
    message?: unknown;
  };

  const code = typeof err.code === "string" ? err.code.trim() : "";
  const rawMessage = typeof err.message === "string" ? err.message : "";

  if (code && KNOWN_INVOICE_EXPENSE_ERRORS[code]) {
    if (code === "23505") {
      if (
        rawMessage.includes("uq_expense_categories_org_name_active") ||
        rawMessage.includes("EXPENSE_CATEGORY_ALREADY_EXISTS")
      ) {
        return {
          code: "EXPENSE_CATEGORY_ALREADY_EXISTS",
          message: "An active expense category with this name already exists.",
          status: 409,
        };
      }

      if (
        rawMessage.includes("uq_invoice_payments_method_ref_active") ||
        rawMessage.includes("uq_expenses_org_method_ref_active") ||
        rawMessage.includes("PAYMENT_REFERENCE_EXISTS")
      ) {
        return {
          code: "PAYMENT_REFERENCE_EXISTS",
          message: "An active record with this payment method and reference number already exists.",
          status: 409,
        };
      }

      if (rawMessage.includes("uq_invoices_org_number")) {
        return {
          code: "INVOICE_NUMBER_EXISTS",
          message: "An invoice with this invoice number already exists.",
          status: 409,
        };
      }
    }

    if (code === "23514") {
      for (const [marker, specific] of Object.entries(CONSTRAINT_23514_MESSAGES)) {
        if (rawMessage.includes(marker)) {
          return { ...specific };
        }
      }
    }

    const def = KNOWN_INVOICE_EXPENSE_ERRORS[code]!;
    return {
      code: def.code,
      message: def.message,
      status: def.status,
    };
  }

  for (const [, def] of Object.entries(KNOWN_INVOICE_EXPENSE_ERRORS)) {
    if (rawMessage.includes(def.code)) {
      return {
        code: def.code,
        message: def.message,
        status: def.status,
      };
    }
  }

  for (const [marker, specific] of Object.entries(CONSTRAINT_23514_MESSAGES)) {
    if (rawMessage.includes(marker)) {
      return { ...specific };
    }
  }

  return {
    code: "DATABASE_OPERATION_FAILED",
    message: "The requested invoice or expense operation could not be completed.",
    status: 500,
  };
}
