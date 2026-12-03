import { describe, it, expect } from "vitest";
import {
  KNOWN_INVOICE_EXPENSE_ERRORS,
  mapInvoiceExpenseError,
} from "@/lib/invoices/error-codes";

describe("Feature 006 SQLSTATE Error Mapper (T026)", () => {
  it("maps every P0070–P0089 Feature 006 error code with correct HTTP status and code", () => {
    const expected: Array<[string, string, number]> = [
      ["P0070", "INVOICE_NOT_FOUND", 404],
      ["P0071", "INVALID_DATE_RANGE", 422],
      ["P0072", "INVOICE_IMMUTABLE_AFTER_ISSUANCE", 422],
      ["P0073", "INVOICE_EMPTY_ITEMS", 422],
      ["P0074", "INVOICE_NOT_PAYABLE", 422],
      ["P0075", "INVOICE_PAYMENT_EXCEEDS_BALANCE", 422],
      ["P0076", "INVOICE_HAS_ACTIVE_PAYMENTS", 422],
      ["P0077", "INVOICE_PAYMENT_NOT_FOUND", 404],
      ["P0078", "INVOICE_PAYMENT_ALREADY_REVERSED", 422],
      ["P0079", "EXPENSE_CATEGORY_NOT_FOUND", 404],
      ["P0080", "EXPENSE_CATEGORY_ARCHIVED", 422],
      ["P0081", "EXPENSE_NOT_FOUND", 404],
      ["P0082", "EXPENSE_ALREADY_PAID", 422],
      ["P0083", "EXPENSE_VOIDED", 422],
      ["P0084", "PAID_EXPENSE_AMOUNT_LOCKED", 422],
      ["P0085", "INVALID_ATTACHMENT", 422],
      ["P0086", "PRODUCT_UNAVAILABLE_FOR_INVOICE", 422],
      ["P0087", "PAID_EXPENSE_VOID_BLOCKED", 422],
      ["P0088", "EXPENSE_NOT_ACTIVE", 422],
      ["P0089", "EXPENSE_NOT_PAID", 422],
    ];

    for (const [sqlstate, code, status] of expected) {
      expect(KNOWN_INVOICE_EXPENSE_ERRORS[sqlstate]).toBeDefined();
      const mapped = mapInvoiceExpenseError({ code: sqlstate, message: code });
      expect(mapped.code).toBe(code);
      expect(mapped.status).toBe(status);
      expect(mapped.message.length).toBeGreaterThan(5);
    }
  });

  it("maps all reused Feature 001–005 and PostgreSQL SQLSTATE codes cleanly", () => {
    expect(mapInvoiceExpenseError({ code: "08001" })).toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
    expect(mapInvoiceExpenseError({ code: "42501" })).toMatchObject({ code: "INSUFFICIENT_PERMISSIONS", status: 403 });
    expect(mapInvoiceExpenseError({ code: "P0001" })).toMatchObject({ code: "ORGANIZATION_INACTIVE", status: 403 });
    expect(mapInvoiceExpenseError({ code: "P0002" })).toMatchObject({ code: "MEMBERSHIP_INACTIVE", status: 403 });
    expect(mapInvoiceExpenseError({ code: "P0003" })).toMatchObject({ code: "PRODUCT_NOT_FOUND", status: 404 });
    expect(mapInvoiceExpenseError({ code: "P0007" })).toMatchObject({ code: "INVALID_FINANCIAL_AMOUNT", status: 422 });
    expect(mapInvoiceExpenseError({ code: "P0012" })).toMatchObject({ code: "NON_POSITIVE_QUANTITY", status: 422 });
    expect(mapInvoiceExpenseError({ code: "P0016" })).toMatchObject({ code: "DECIMAL_PRECISION_EXCEEDED", status: 422 });
    expect(mapInvoiceExpenseError({ code: "P0024" })).toMatchObject({ code: "IDEMPOTENCY_CONFLICT", status: 409 });
    expect(mapInvoiceExpenseError({ code: "P0028" })).toMatchObject({ code: "QUANTITY_EXCEEDS_MAXIMUM", status: 422 });
    expect(mapInvoiceExpenseError({ code: "P0040" })).toMatchObject({ code: "CUSTOMER_NOT_FOUND", status: 404 });
    expect(mapInvoiceExpenseError({ code: "P0041" })).toMatchObject({ code: "CUSTOMER_ARCHIVED", status: 422 });
    expect(mapInvoiceExpenseError({ code: "P0047" })).toMatchObject({ code: "DISCOUNT_EXCEEDS_MAXIMUM", status: 422 });
    expect(mapInvoiceExpenseError({ code: "P0055" })).toMatchObject({ code: "IDEMPOTENCY_KEY_REQUIRED", status: 422 });
    expect(mapInvoiceExpenseError({ code: "P0057" })).toMatchObject({ code: "PAYMENT_REFERENCE_REQUIRED", status: 422 });
    expect(mapInvoiceExpenseError({ code: "22012" })).toMatchObject({ code: "DIVISION_BY_ZERO", status: 422 });
    expect(mapInvoiceExpenseError({ code: "23503" })).toMatchObject({ code: "FOREIGN_KEY_VIOLATION", status: 409 });
    expect(mapInvoiceExpenseError({ code: "23505" })).toMatchObject({ code: "DUPLICATE_RECORD", status: 409 });
    expect(mapInvoiceExpenseError({ code: "23514" })).toMatchObject({ code: "CONSTRAINT_VIOLATION", status: 422 });
  });

  it("disambiguates specialized 23505 unique constraints and 23514 domain check exceptions", () => {
    expect(
      mapInvoiceExpenseError({
        code: "23505",
        message: 'duplicate key value violates unique constraint "uq_expense_categories_org_name_active"',
      })
    ).toMatchObject({ code: "EXPENSE_CATEGORY_ALREADY_EXISTS", status: 409 });

    expect(
      mapInvoiceExpenseError({
        code: "23505",
        message: 'duplicate key value violates unique constraint "uq_invoice_payments_method_ref_active"',
      })
    ).toMatchObject({ code: "PAYMENT_REFERENCE_EXISTS", status: 409 });

    expect(
      mapInvoiceExpenseError({
        code: "23505",
        message: "PAYMENT_REFERENCE_EXISTS",
      })
    ).toMatchObject({ code: "PAYMENT_REFERENCE_EXISTS", status: 409 });

    expect(
      mapInvoiceExpenseError({
        code: "23514",
        message: "INVALID_ITEMS_PAYLOAD",
      })
    ).toMatchObject({ code: "INVALID_ITEMS_PAYLOAD", status: 422 });

    expect(
      mapInvoiceExpenseError({
        code: "23514",
        message: "INVALID_CORRECTION_REASON",
      })
    ).toMatchObject({ code: "INVALID_CORRECTION_REASON", status: 422 });
  });

  it("handles message-only fallback and safely redacts unknown/malformed errors", () => {
    expect(
      mapInvoiceExpenseError({ message: "PAID_EXPENSE_VOID_BLOCKED" })
    ).toMatchObject({ code: "PAID_EXPENSE_VOID_BLOCKED", status: 422 });

    const rawSqlLeak = mapInvoiceExpenseError({
      code: "XX000",
      message: "SELECT * FROM public.invoices WHERE secret_column = 42 failed on line 99",
    });
    expect(rawSqlLeak).toEqual({
      code: "DATABASE_OPERATION_FAILED",
      message: "The requested invoice or expense operation could not be completed.",
      status: 500,
    });
    expect(rawSqlLeak.message).not.toContain("SELECT");
    expect(rawSqlLeak.message).not.toContain("invoices");

    expect(mapInvoiceExpenseError(null)).toMatchObject({ code: "INTERNAL_ERROR", status: 500 });
    expect(mapInvoiceExpenseError("raw error string")).toMatchObject({
      code: "INTERNAL_ERROR",
      status: 500,
    });
  });
});
