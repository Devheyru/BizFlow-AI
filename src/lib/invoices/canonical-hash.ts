import { createHash } from "crypto";
import {
  MAX_INVOICE_QUANTITY,
  MAX_NUMERIC_14_4,
  countSignificantDecimalPlaces,
  formatScale4Decimal,
  getAuthoritativeCurrencyExponent,
  isStrictCalendarDate,
  toScaledBigInt,
  validateAuthoritativeCurrency,
} from "@/lib/invoices/financial-calc";
import { normalizeReferenceNo } from "@/lib/sales/canonical-hash";
import type { InvoiceItemInput } from "@/types/invoices";

export { formatCanonicalAmount } from "@/lib/sales/canonical-hash";
export { normalizeReferenceNo };

type JsonPrimitive = string | number | boolean | null;
type CanonicalJsonValue = JsonPrimitive | CanonicalJsonValue[] | { [key: string]: CanonicalJsonValue };

const VALID_PAYMENT_METHODS = new Set(["cash", "card", "bank_transfer", "other"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MONEY_SCALE4 = BigInt("99999999999999");

/**
 * Validates that a numeric value is finite and does not exceed `maxDecimals` fractional places
 * (`trunc(value, maxDecimals) = value`) before formatting to exact 4-decimal canonical string
 * using scaled BigInt arithmetic (no floating-point `.toFixed()` drift).
 */
function formatValidatedCanonicalAmount(
  amount: number | string,
  maxDecimals: number,
  fieldLabel: string,
  bounds?: { minExclusiveZero?: boolean; minZero?: boolean; max?: number }
): string {
  const num = typeof amount === "string" ? Number(amount.trim()) : amount;
  if (typeof amount === "string" && amount.trim().length === 0) {
    throw new Error(`${fieldLabel} cannot be empty`);
  }
  if (!Number.isFinite(num)) {
    throw new Error(`${fieldLabel} must be a finite number`);
  }
  if (bounds?.minExclusiveZero && num <= 0) {
    throw new Error(`INVALID_FINANCIAL_AMOUNT: ${fieldLabel} must be strictly greater than zero`);
  }
  if (bounds?.minZero && num < 0) {
    throw new Error(`INVALID_FINANCIAL_AMOUNT: ${fieldLabel} cannot be negative`);
  }
  if (bounds?.max !== undefined && num > bounds.max) {
    throw new Error(`INVALID_FINANCIAL_AMOUNT: ${fieldLabel} exceeds maximum of ${bounds.max}`);
  }
  if (countSignificantDecimalPlaces(amount) > maxDecimals) {
    throw new Error(
      `DECIMAL_PRECISION_EXCEEDED: ${fieldLabel} exceeds allowed ${maxDecimals} decimal places`
    );
  }
  return formatScale4Decimal(toScaledBigInt(amount, 4));
}

function validateReason(reason: string): string {
  const clean = reason.trim();
  if (clean.length < 3 || clean.length > 255) {
    throw new Error("INVALID_REASON: reason must be between 3 and 255 characters");
  }
  return clean;
}

/**
 * Serializes a JSON-compatible value into PostgreSQL `jsonb::text` canonical form:
 * - Object keys ordered strictly by UTF-8 byte length ASC, then lexicographical codepoint ASC
 * - Key-value separator `": "`, element separator `", "`
 * - Array element ordering preserved as given
 */
export function serializePgJsonb(value: CanonicalJsonValue): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => serializePgJsonb(entry)).join(", ")}]`;
  }

  const keys = Object.keys(value).sort((a, b) => {
    const lenDiff = Buffer.byteLength(a, "utf8") - Buffer.byteLength(b, "utf8");
    if (lenDiff !== 0) return lenDiff;
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });

  const pairs = keys.map((key) => `${JSON.stringify(key)}: ${serializePgJsonb(value[key]!)}`);
  return `{${pairs.join(", ")}}`;
}

/**
 * Computes lowercase SHA-256 hex digest matching PostgreSQL `encode(sha256(convert_to(..., 'UTF8')), 'hex')`.
 */
export function sha256HexSync(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Computes lowercase SHA-256 hex digest asynchronously via Web Crypto API with Node fallback.
 */
export async function sha256Hex(payload: string): Promise<string> {
  if (typeof globalThis !== "undefined" && globalThis.crypto?.subtle) {
    const data = new TextEncoder().encode(payload);
    const digestBuffer = await globalThis.crypto.subtle.digest("SHA-256", data);
    const bytes = Array.from(new Uint8Array(digestBuffer));
    return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256HexSync(payload);
}

function normalizeUuid(id: string): string {
  const clean = typeof id === "string" ? id.trim().toLowerCase() : "";
  if (!UUID_REGEX.test(clean)) {
    throw new Error(`INVALID_UUID: malformed UUID identifier: ${id}`);
  }
  return clean;
}

function normalizeOptionalUuid(id?: string | null): string | null {
  if (id == null) return null;
  const trimmed = id.trim();
  if (trimmed.length === 0) return null;
  const clean = trimmed.toLowerCase();
  if (!UUID_REGEX.test(clean)) {
    throw new Error(`INVALID_UUID: malformed UUID identifier: ${id}`);
  }
  return clean;
}

function validateStrictCanonicalDate(value: string, fieldLabel: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!isStrictCalendarDate(trimmed)) {
    throw new Error(`INVALID_CALENDAR_DATE: ${fieldLabel} must be a valid YYYY-MM-DD calendar date`);
  }
  return trimmed;
}

/**
 * Normalizes and sorts invoice items identically to `public.create_invoice`:
 * ordered by `(sortOrder ASC, trim(description) ASC)`.
 */
export function normalizeCreateInvoiceItems(
  items: InvoiceItemInput[]
): Array<{ [key: string]: CanonicalJsonValue }> {
  const normalized = items.map((item, idx) => {
    const cleanDescription = item.description.trim();
    if (cleanDescription.length < 1 || cleanDescription.length > 255) {
      throw new Error("INVALID_LINE_DESCRIPTION: description must be between 1 and 255 characters");
    }
    if (
      item.sortOrder !== undefined &&
      (!Number.isInteger(item.sortOrder) || item.sortOrder < 0 || item.sortOrder > 199)
    ) {
      throw new Error("INVALID_SORT_ORDER: sortOrder must be an integer between 0 and 199");
    }
    return {
      sort_order: item.sortOrder ?? idx,
      product_id: normalizeOptionalUuid(item.productId),
      description: cleanDescription,
      quantity: formatValidatedCanonicalAmount(item.quantity, 4, "quantity", {
        minExclusiveZero: true,
        max: MAX_INVOICE_QUANTITY,
      }),
      unit_price: formatValidatedCanonicalAmount(item.unitPrice, 4, "unitPrice", {
        minZero: true,
        max: MAX_NUMERIC_14_4,
      }),
      line_discount_amount: formatValidatedCanonicalAmount(
        item.lineDiscountAmount ?? 0,
        4,
        "lineDiscountAmount",
        { minZero: true, max: MAX_NUMERIC_14_4 }
      ),
      is_taxable: item.isTaxable ?? true,
    };
  });

  normalized.sort((a, b) => {
    if (a.sort_order !== b.sort_order) {
      return a.sort_order - b.sort_order;
    }
    if (a.description < b.description) return -1;
    if (a.description > b.description) return 1;
    return 0;
  });

  return normalized;
}

export function buildCanonicalCreateInvoicePayload(input: {
  orgId: string;
  customerId: string;
  issueDate: string;
  dueDate: string;
  items: InvoiceItemInput[];
  invoiceDiscountAmount?: number;
  isTaxExempt?: boolean;
  notes?: string | null;
  paymentInstructions?: string | null;
}): string {
  const cleanIssueDate = validateStrictCanonicalDate(input.issueDate, "issueDate");
  const cleanDueDate = validateStrictCanonicalDate(input.dueDate, "dueDate");
  return serializePgJsonb({
    op: "create_invoice",
    org_id: normalizeUuid(input.orgId),
    customer_id: normalizeUuid(input.customerId),
    issue_date: cleanIssueDate,
    due_date: cleanDueDate,
    items: normalizeCreateInvoiceItems(input.items),
    invoice_discount_amount: formatValidatedCanonicalAmount(
      input.invoiceDiscountAmount ?? 0,
      4,
      "invoiceDiscountAmount",
      { minZero: true, max: MAX_NUMERIC_14_4 }
    ),
    is_tax_exempt: input.isTaxExempt ?? false,
    notes: normalizeReferenceNo(input.notes),
    payment_instructions: normalizeReferenceNo(input.paymentInstructions),
  });
}

export function buildCanonicalIssueInvoicePayload(input: {
  orgId: string;
  invoiceId: string;
}): string {
  return serializePgJsonb({
    op: "issue_invoice",
    org_id: normalizeUuid(input.orgId),
    invoice_id: normalizeUuid(input.invoiceId),
  });
}

export function buildCanonicalCancelInvoicePayload(input: {
  orgId: string;
  invoiceId: string;
  reason: string;
}): string {
  return serializePgJsonb({
    op: "cancel_invoice",
    org_id: normalizeUuid(input.orgId),
    invoice_id: normalizeUuid(input.invoiceId),
    reason: validateReason(input.reason),
  });
}

export function buildCanonicalRecordInvoicePaymentPayload(input: {
  orgId: string;
  invoiceId: string;
  paymentMethod: string;
  amount: number | string;
  paymentDate: string;
  referenceNo?: string | null;
  notes?: string | null;
  currency: string;
}): string {
  const decimals = getAuthoritativeCurrencyExponent(input.currency);
  const parsedAmount = typeof input.amount === "string" ? Number(input.amount.trim()) : input.amount;
  if (
    (typeof input.amount === "string" && input.amount.trim().length === 0) ||
    !Number.isFinite(parsedAmount) ||
    parsedAmount <= 0 ||
    parsedAmount > MAX_NUMERIC_14_4
  ) {
    throw new Error("INVALID_FINANCIAL_AMOUNT: payment amount must be finite, > 0, and <= NUMERIC(14,4)");
  }

  const cleanMethod = input.paymentMethod.trim();
  if (!VALID_PAYMENT_METHODS.has(cleanMethod)) {
    throw new Error("INVALID_PAYMENT_METHOD: unsupported paymentMethod");
  }

  const cleanPayDate = validateStrictCanonicalDate(input.paymentDate, "paymentDate");

  const formattedAmount = formatValidatedCanonicalAmount(input.amount, decimals, "payment amount", {
    minExclusiveZero: true,
    max: MAX_NUMERIC_14_4,
  });

  const cleanRef = normalizeReferenceNo(input.referenceNo);
  if (cleanMethod !== "cash" && cleanRef === null) {
    throw new Error("PAYMENT_REFERENCE_REQUIRED: non-cash invoice payment requires referenceNo");
  }

  return serializePgJsonb({
    op: "record_invoice_payment",
    org_id: normalizeUuid(input.orgId),
    invoice_id: normalizeUuid(input.invoiceId),
    payment_method: cleanMethod,
    amount: formattedAmount,
    payment_date: cleanPayDate,
    reference_no: cleanRef,
    notes: normalizeReferenceNo(input.notes),
  });
}

export function buildCanonicalReverseInvoicePaymentPayload(input: {
  orgId: string;
  paymentId: string;
  reason: string;
}): string {
  return serializePgJsonb({
    op: "reverse_invoice_payment",
    org_id: normalizeUuid(input.orgId),
    payment_id: normalizeUuid(input.paymentId),
    reason: validateReason(input.reason),
  });
}

function validateExpenseAmountsAndFormat(
  netAmount: number,
  taxAmount: number,
  currency: string
): { formattedNet: string; formattedTax: string } {
  const decimals = getAuthoritativeCurrencyExponent(currency);

  if (!Number.isFinite(netAmount) || netAmount <= 0 || netAmount > MAX_NUMERIC_14_4) {
    throw new Error("INVALID_FINANCIAL_AMOUNT: netAmount must be finite, > 0, and <= NUMERIC(14,4)");
  }
  if (!Number.isFinite(taxAmount) || taxAmount < 0 || taxAmount > MAX_NUMERIC_14_4) {
    throw new Error("INVALID_FINANCIAL_AMOUNT: taxAmount must be finite, >= 0, and <= NUMERIC(14,4)");
  }

  const formattedNet = formatValidatedCanonicalAmount(netAmount, decimals, "netAmount");
  const formattedTax = formatValidatedCanonicalAmount(taxAmount, decimals, "taxAmount");
  if (toScaledBigInt(netAmount, 4) + toScaledBigInt(taxAmount, 4) > MAX_MONEY_SCALE4) {
    throw new Error(
      `INVALID_FINANCIAL_AMOUNT: total expense amount (net + tax) exceeds ${MAX_NUMERIC_14_4}`
    );
  }
  return { formattedNet, formattedTax };
}

/**
 * Matches `public.create_expense` validation order (`L2583–2644`) before computing canonical JSONB text:
 * - Requires authoritative organization currency (never defaults to USD)
 * - Trims & validates title length (1..255)
 * - Validates netAmount > 0 and taxAmount >= 0
 * - Rejects precision exceeding currency exponent `getAuthoritativeCurrencyExponent(currency)` (`DECIMAL_PRECISION_EXCEEDED`)
 * - Validates expenseDate, paymentStatus, and settlement fields when `'paid'`
 * - Preserves 4-decimal canonical formatting without rounding invalid inputs
 */
export function buildCanonicalCreateExpensePayload(input: {
  orgId: string;
  title: string;
  categoryId: string;
  netAmount: number;
  taxAmount?: number;
  expenseDate: string;
  payeeName?: string | null;
  description?: string | null;
  paymentStatus: "unpaid" | "paid";
  paymentDate?: string | null;
  paymentMethod?: string | null;
  referenceNo?: string | null;
  currency: string;
}): string {
  const validatedCurrency = validateAuthoritativeCurrency(input.currency);

  const cleanTitle = input.title.trim();
  if (cleanTitle.length < 1 || cleanTitle.length > 255) {
    throw new Error("INVALID_EXPENSE_TITLE: title must be between 1 and 255 characters");
  }

  const cleanPayee = normalizeReferenceNo(input.payeeName);
  const cleanDesc = normalizeReferenceNo(input.description);
  const cleanRef = normalizeReferenceNo(input.referenceNo);

  const { formattedNet, formattedTax } = validateExpenseAmountsAndFormat(
    input.netAmount,
    input.taxAmount ?? 0,
    validatedCurrency
  );

  const cleanExpenseDate = validateStrictCanonicalDate(input.expenseDate, "expenseDate");

  if (input.paymentStatus !== "unpaid" && input.paymentStatus !== "paid") {
    throw new Error("INVALID_PAYMENT_STATUS: paymentStatus must be 'unpaid' or 'paid'");
  }

  const isPaid = input.paymentStatus === "paid";
  let canonicalPayDate: string | null = null;
  let canonicalPayMethod: string | null = null;
  let canonicalRef: string | null = null;

  if (isPaid) {
    const rawPayDate = input.paymentDate ?? "";
    const cleanPayMethod = input.paymentMethod?.trim() ?? "";
    if (!rawPayDate.trim() || !VALID_PAYMENT_METHODS.has(cleanPayMethod)) {
      throw new Error("INVALID_SETTLEMENT_FIELDS: valid paymentDate and paymentMethod are required");
    }
    const cleanPayDate = validateStrictCanonicalDate(rawPayDate, "paymentDate");
    if (cleanPayMethod !== "cash" && cleanRef === null) {
      throw new Error("PAYMENT_REFERENCE_REQUIRED: non-cash expense payment requires referenceNo");
    }
    canonicalPayDate = cleanPayDate;
    canonicalPayMethod = cleanPayMethod;
    canonicalRef = cleanRef;
  }

  return serializePgJsonb({
    op: "create_expense",
    org_id: normalizeUuid(input.orgId),
    title: cleanTitle,
    category_id: normalizeUuid(input.categoryId),
    net_amount: formattedNet,
    tax_amount: formattedTax,
    expense_date: cleanExpenseDate,
    payee_name: cleanPayee,
    description: cleanDesc,
    payment_status: input.paymentStatus,
    payment_date: canonicalPayDate,
    payment_method: canonicalPayMethod,
    reference_no: canonicalRef,
  });
}

export function buildCanonicalMarkExpensePaidPayload(input: {
  orgId: string;
  expenseId: string;
  paymentDate: string;
  paymentMethod: string;
  referenceNo?: string | null;
}): string {
  const rawPayDate = input.paymentDate?.trim() ?? "";
  const cleanMethod = input.paymentMethod.trim();
  if (!rawPayDate || !VALID_PAYMENT_METHODS.has(cleanMethod)) {
    throw new Error("INVALID_SETTLEMENT_FIELDS: valid paymentDate and paymentMethod are required");
  }
  const cleanPayDate = validateStrictCanonicalDate(rawPayDate, "paymentDate");
  const cleanRef = normalizeReferenceNo(input.referenceNo);
  if (cleanMethod !== "cash" && cleanRef === null) {
    throw new Error("PAYMENT_REFERENCE_REQUIRED: non-cash expense payment requires referenceNo");
  }
  return serializePgJsonb({
    op: "mark_expense_paid",
    org_id: normalizeUuid(input.orgId),
    expense_id: normalizeUuid(input.expenseId),
    payment_date: cleanPayDate,
    payment_method: cleanMethod,
    reference_no: cleanRef,
  });
}

export function buildCanonicalVoidExpensePayload(input: {
  orgId: string;
  expenseId: string;
  reason: string;
}): string {
  return serializePgJsonb({
    op: "void_expense",
    org_id: normalizeUuid(input.orgId),
    expense_id: normalizeUuid(input.expenseId),
    reason: validateReason(input.reason),
  });
}

/**
 * Matches `public.correct_paid_expense` validation order (`L3249–3307`) before computing canonical JSONB text.
 */
export function buildCanonicalCorrectPaidExpensePayload(input: {
  orgId: string;
  expenseId: string;
  reason: string;
  title: string;
  categoryId: string;
  netAmount: number;
  taxAmount?: number;
  expenseDate: string;
  payeeName?: string | null;
  description?: string | null;
  paymentDate: string;
  paymentMethod: string;
  referenceNo?: string | null;
  currency: string;
}): string {
  const validatedCurrency = validateAuthoritativeCurrency(input.currency);

  const cleanReason = input.reason.trim();
  if (cleanReason.length < 3 || cleanReason.length > 255) {
    throw new Error("INVALID_CORRECTION_REASON: reason must be between 3 and 255 characters");
  }

  const cleanTitle = input.title.trim();
  if (cleanTitle.length < 1 || cleanTitle.length > 255) {
    throw new Error("INVALID_EXPENSE_TITLE: title must be between 1 and 255 characters");
  }

  const cleanPayee = normalizeReferenceNo(input.payeeName);
  const cleanDesc = normalizeReferenceNo(input.description);
  const cleanRef = normalizeReferenceNo(input.referenceNo);

  const { formattedNet, formattedTax } = validateExpenseAmountsAndFormat(
    input.netAmount,
    input.taxAmount ?? 0,
    validatedCurrency
  );

  const rawExpenseDate = input.expenseDate?.trim() ?? "";
  const rawPayDate = input.paymentDate?.trim() ?? "";
  const cleanPayMethod = input.paymentMethod.trim();
  if (!rawExpenseDate || !rawPayDate || !VALID_PAYMENT_METHODS.has(cleanPayMethod)) {
    throw new Error("INVALID_SETTLEMENT_FIELDS: valid dates and paymentMethod are required");
  }
  const cleanExpenseDate = validateStrictCanonicalDate(rawExpenseDate, "expenseDate");
  const cleanPayDate = validateStrictCanonicalDate(rawPayDate, "paymentDate");
  if (cleanPayMethod !== "cash" && cleanRef === null) {
    throw new Error("PAYMENT_REFERENCE_REQUIRED: non-cash expense payment requires referenceNo");
  }

  return serializePgJsonb({
    op: "correct_paid_expense",
    org_id: normalizeUuid(input.orgId),
    expense_id: normalizeUuid(input.expenseId),
    reason: cleanReason,
    title: cleanTitle,
    category_id: normalizeUuid(input.categoryId),
    net_amount: formattedNet,
    tax_amount: formattedTax,
    expense_date: cleanExpenseDate,
    payee_name: cleanPayee,
    description: cleanDesc,
    payment_date: cleanPayDate,
    payment_method: cleanPayMethod,
    reference_no: cleanRef,
  });
}

export function computeCreateInvoiceHashSync(
  input: Parameters<typeof buildCanonicalCreateInvoicePayload>[0]
): string {
  return sha256HexSync(buildCanonicalCreateInvoicePayload(input));
}

export async function computeCreateInvoiceHash(
  input: Parameters<typeof buildCanonicalCreateInvoicePayload>[0]
): Promise<string> {
  return sha256Hex(buildCanonicalCreateInvoicePayload(input));
}

export function computeRecordInvoicePaymentHashSync(
  input: Parameters<typeof buildCanonicalRecordInvoicePaymentPayload>[0]
): string {
  return sha256HexSync(buildCanonicalRecordInvoicePaymentPayload(input));
}

export function computeCreateExpenseHashSync(
  input: Parameters<typeof buildCanonicalCreateExpensePayload>[0]
): string {
  return sha256HexSync(buildCanonicalCreateExpensePayload(input));
}
