import { getCurrencyExponent } from "@/lib/inventory/formatters";
import type { InvoiceItemInput, InvoiceStatus } from "@/types/invoices";

/**
 * Authoritative ISO 4217 currency set supported by PostgreSQL `public.get_currency_exponent`
 * (`20261106000010_products_categories_schema.sql`). Missing or unsupported codes fail explicitly.
 */
export const SUPPORTED_ISO_4217_CURRENCIES: ReadonlySet<string> = new Set([
  // 0 decimal places
  "JPY", "KRW", "VND", "CLP", "PYG", "UGX", "RWF",
  // 2 decimal places
  "USD", "EUR", "GBP", "CAD", "AUD", "NZD", "CHF", "SGD", "HKD",
  "SEK", "NOK", "DKK", "MXN", "BRL", "INR", "ZAR", "KES", "NGN",
  "GHS", "AED", "SAR", "QAR", "EGP", "COP", "PEN", "PHP", "THB",
  "IDR", "MYR",
  // 3 decimal places
  "BHD", "KWD", "OMR", "JOD", "TND", "LYD", "IQD",
  // 4 decimal places
  "CLF", "UYW",
]);

/**
 * Validates and normalizes an authoritative ISO 4217 currency code without any default fallback.
 */
export function validateAuthoritativeCurrency(currency: string): string {
  if (typeof currency !== "string" || currency.trim().length === 0) {
    throw new Error("INVALID_CURRENCY: Authoritative organization currency is required");
  }
  const normalized = currency.trim().toUpperCase();
  if (!SUPPORTED_ISO_4217_CURRENCIES.has(normalized)) {
    throw new Error(`INVALID_CURRENCY: Unsupported or invalid ISO 4217 currency code: ${currency}`);
  }
  return normalized;
}

/**
 * Resolves the authoritative decimal exponent (`0 | 2 | 3 | 4`) matching PostgreSQL
 * `public.get_currency_exponent(p_currency)` without silent `"USD"` or `2`-decimal fallbacks.
 */
export function getAuthoritativeCurrencyExponent(currency: string): number {
  const normalized = validateAuthoritativeCurrency(currency);
  return Math.min(SCALE4_DECIMALS, getCurrencyExponent(normalized));
}

function assertValidCurrencyDecimals(currencyDecimals: number): void {
  if (!Number.isInteger(currencyDecimals) || currencyDecimals < 0 || currencyDecimals > 4) {
    throw new Error(`Invalid currency decimal exponent: ${currencyDecimals}`);
  }
}

/**
 * Maximum quantity allowed by PostgreSQL `_f006_compute_invoice_totals` (`P0028 QUANTITY_EXCEEDS_MAXIMUM`).
 */
export const MAX_INVOICE_QUANTITY = 999999999.9999;

/**
 * Maximum monetary value representable in PostgreSQL `NUMERIC(14, 4)` and `'FM9999999990.0000'`.
 */
export const MAX_NUMERIC_14_4 = 9999999999.9999;

/**
 * Internal scaled integer arithmetic helpers using BigInt so currency calculations
 * match PostgreSQL NUMERIC(14,4) symmetric round-half-away-from-zero without IEEE-754 float drift.
 */
const SCALE4_DECIMALS = 4;
const SCALE4 = BigInt(10_000);
const TAX_PCT_SCALE = BigInt(1_000_000); // (effRate * 10^4) / 100 => denom 10^6
const MAX_QUANTITY_SCALE4 = BigInt("9999999999999"); // 999999999.9999 * 10^4
const MAX_MONEY_SCALE4 = BigInt("99999999999999"); // 9999999999.9999 * 10^4

function pow10(exp: number): bigint {
  return BigInt(10) ** BigInt(exp);
}

function normalizeFiniteDecimalString(value: number | string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid non-finite numeric value: ${value}`);
    }
  }

  const raw = typeof value === "number" ? value.toString() : value.trim();
  if (!raw) {
    throw new Error("Empty numeric value");
  }

  const normalized = expandScientificNotation(raw);
  if (!/^([+-])?(\d+)(?:\.(\d+))?$/.test(normalized)) {
    throw new Error(`Malformed numeric value: ${value}`);
  }
  return normalized;
}

/**
 * Returns the exact count of significant fractional digits after stripping trailing zeroes
 * (equivalent to checking the minimum `d` for which PostgreSQL `trunc(x::numeric, d) = x::numeric`).
 */
export function countSignificantDecimalPlaces(value: number | string): number {
  const normalized = normalizeFiniteDecimalString(value);
  const dotIdx = normalized.indexOf(".");
  if (dotIdx === -1) {
    return 0;
  }
  const trimmedFrac = normalized.slice(dotIdx + 1).replace(/0+$/, "");
  return trimmedFrac.length;
}

/**
 * Parses a finite number (or decimal string) into an exact scaled BigInt integer
 * multiplied by `10^scale`, rounding half-away-from-zero if more fractional digits exist.
 */
export function toScaledBigInt(value: number | string, scale: number): bigint {
  const normalized = normalizeFiniteDecimalString(value);
  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(normalized)!;

  const sign = match[1] === "-" ? -BigInt(1) : BigInt(1);
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";

  if (scale === 0) {
    const base = BigInt(intPart);
    const firstNextDigit = fracPart.length > 0 ? Number(fracPart[0]) : 0;
    const rounded = firstNextDigit >= 5 ? base + BigInt(1) : base;
    return rounded === BigInt(0) ? BigInt(0) : sign * rounded;
  }

  const paddedFrac = fracPart.padEnd(scale + 1, "0");
  const keepFrac = paddedFrac.slice(0, scale);
  const nextDigit = Number(paddedFrac[scale]);
  let scaled = BigInt(intPart) * pow10(scale) + BigInt(keepFrac || "0");
  if (nextDigit >= 5) {
    scaled += BigInt(1);
  }
  return scaled === BigInt(0) ? BigInt(0) : sign * scaled;
}

function expandScientificNotation(input: string): string {
  const lower = input.toLowerCase();
  if (!lower.includes("e")) {
    return input;
  }
  const match = /^([+-])?(\d+)(?:\.(\d*))?e([+-]?\d+)$/.exec(lower);
  if (!match) {
    return input;
  }
  const sign = match[1] === "-" ? "-" : "";
  const intDigits = match[2]!;
  const fracDigits = match[3] ?? "";
  const exp = parseInt(match[4]!, 10);
  const allDigits = intDigits + fracDigits;
  const decimalPos = intDigits.length + exp;

  if (decimalPos <= 0) {
    return `${sign}0.${"0".repeat(Math.abs(decimalPos))}${allDigits}`;
  }
  if (decimalPos >= allDigits.length) {
    return `${sign}${allDigits}${"0".repeat(decimalPos - allDigits.length)}`;
  }
  return `${sign}${allDigits.slice(0, decimalPos)}.${allDigits.slice(decimalPos)}`;
}

/**
 * Symmetric round-half-away-from-zero division: `(numerator / denominator) * 10^outDecimals`
 * returning an integer scaled by `10^SCALE4_DECIMALS`.
 */
function divRoundHalfAwayToScale4(
  numerator: bigint,
  denominator: bigint,
  currencyDecimals: number
): bigint {
  if (denominator === BigInt(0)) {
    throw new Error("Division by zero");
  }
  if (numerator === BigInt(0)) {
    return BigInt(0);
  }

  const negative = (numerator < BigInt(0)) !== (denominator < BigInt(0));
  const absNum = numerator < BigInt(0) ? -numerator : numerator;
  const absDen = denominator < BigInt(0) ? -denominator : denominator;

  const targetFactor = pow10(currencyDecimals);
  const scaledNum = absNum * targetFactor;
  const quotient = scaledNum / absDen;
  const remainder = scaledNum % absDen;
  const roundedAtCurrency = remainder * BigInt(2) >= absDen ? quotient + BigInt(1) : quotient;

  const extraScale = pow10(SCALE4_DECIMALS - currencyDecimals);
  const asScale4 = roundedAtCurrency * extraScale;
  if (asScale4 === BigInt(0)) {
    return BigInt(0);
  }
  return negative ? -asScale4 : asScale4;
}

/**
 * Rounds an existing SCALE4 BigInt value to `currencyDecimals` (half-away-from-zero),
 * returning a SCALE4 BigInt.
 */
function roundScale4ToCurrency(valueScale4: bigint, currencyDecimals: number): bigint {
  if (currencyDecimals >= SCALE4_DECIMALS) {
    return valueScale4;
  }
  const divisor = pow10(SCALE4_DECIMALS - currencyDecimals);
  const negative = valueScale4 < BigInt(0);
  const absVal = negative ? -valueScale4 : valueScale4;
  const quotient = absVal / divisor;
  const remainder = absVal % divisor;
  const rounded = remainder * BigInt(2) >= divisor ? quotient + BigInt(1) : quotient;
  const res = rounded * divisor;
  return negative && res !== BigInt(0) ? -res : res;
}

const STRICT_DATE_REGEX = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DAYS_IN_MONTH_COMMON = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isProlepticGregorianLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Validates strict YYYY-MM-DD Proleptic Gregorian calendar dates (`0001-01-01`..`9999-12-31`),
 * including years `0001`–`0099`, century rules, and leap years (matching PostgreSQL `DATE` parsing
 * without JavaScript's `Date.UTC` 0–99 => 1900+year coercion).
 */
export function isStrictCalendarDate(value: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (!STRICT_DATE_REGEX.test(trimmed)) {
    return false;
  }
  const parts = trimmed.split("-").map(Number);
  const year = parts[0]!;
  const month = parts[1]!;
  const day = parts[2]!;

  // PostgreSQL DATE does not permit year 0000
  if (year < 1 || year > 9999) {
    return false;
  }

  const maxDay =
    month === 2 && isProlepticGregorianLeapYear(year)
      ? 29
      : DAYS_IN_MONTH_COMMON[month - 1]!;
  return day >= 1 && day <= maxDay;
}

/**
 * Formats an exact SCALE4 BigInt integer to PostgreSQL `to_char(..., 'FM9999999990.0000')` text
 * without floating-point `.toFixed(4)` rounding drift.
 */
export function formatScale4Decimal(valueScale4: bigint): string {
  if (valueScale4 === BigInt(0)) {
    return "0.0000";
  }
  const negative = valueScale4 < BigInt(0);
  const absStr = (negative ? -valueScale4 : valueScale4).toString().padStart(5, "0");
  const intPart = absStr.slice(0, -4);
  const fracPart = absStr.slice(-4);
  return `${negative ? "-" : ""}${intPart}.${fracPart}`;
}

/**
 * Converts a SCALE4 BigInt integer back to a finite JS number rounded cleanly to 4 decimal places.
 */
function fromScale4(valueScale4: bigint): number {
  if (valueScale4 === BigInt(0)) {
    return 0;
  }
  return Number(formatScale4Decimal(valueScale4));
}

/**
 * Validates a finite numeric input (at most 4 fractional digits, >= 0, <= MAX_NUMERIC_14_4)
 * and converts it to SCALE4 BigInt without IEEE-754 float coercion.
 */
function validateAndScaleNonNegativeMoney(value: number, fieldLabel: string): bigint {
  if (!Number.isFinite(value)) {
    throw new Error(`${fieldLabel} must be a finite number (received ${value})`);
  }
  if (countSignificantDecimalPlaces(value) > 4) {
    throw new Error(`${fieldLabel} cannot exceed 4 decimal places`);
  }
  const scaled = toScaledBigInt(value, 4);
  if (scaled < BigInt(0)) {
    throw new Error(`${fieldLabel} cannot be negative`);
  }
  if (scaled > MAX_MONEY_SCALE4) {
    throw new Error(`${fieldLabel} exceeds maximum of ${MAX_NUMERIC_14_4}`);
  }
  return scaled;
}

/**
 * Decimal-safe round-half-away-from-zero matching PostgreSQL `round(numeric, integer)`.
 * Rejects non-finite inputs rather than silently coercing them to zero.
 */
export function roundToCurrency(value: number, decimals: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid non-finite numeric value: ${value}`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 4) {
    throw new Error(`Invalid currency decimal exponent: ${decimals}`);
  }
  if (value === 0) {
    return 0;
  }
  return fromScale4(toScaledBigInt(value, decimals) * pow10(SCALE4_DECIMALS - decimals));
}

/**
 * Computes currency-rounded `(lineGross, lineDiscount, lineNet)` in `SCALE4` units
 * using exact PostgreSQL `_f006_compute_invoice_totals` Pass 1 rules.
 */
export function evaluateCurrencyLinePreAmounts(
  item: Pick<InvoiceItemInput, "quantity" | "unitPrice" | "lineDiscountAmount">,
  currencyDecimals: number
): {
  qtyScale4: bigint;
  priceScale4: bigint;
  lineGrossScale4: bigint;
  lineDiscScale4: bigint;
  lineNetScale4: bigint;
  exceedsLineGross: boolean;
} {
  assertValidCurrencyDecimals(currencyDecimals);

  if (!Number.isFinite(item.quantity)) {
    throw new Error(`Item quantity must be a finite number (received ${item.quantity})`);
  }
  if (countSignificantDecimalPlaces(item.quantity) > 4) {
    throw new Error("Item quantity cannot exceed 4 decimal places");
  }
  const qtyScale4 = toScaledBigInt(item.quantity, 4);
  if (qtyScale4 <= BigInt(0)) {
    throw new Error("Item quantity must be strictly greater than zero");
  }
  if (qtyScale4 > MAX_QUANTITY_SCALE4) {
    throw new Error(`Item quantity exceeds maximum of ${MAX_INVOICE_QUANTITY}`);
  }

  if (!Number.isFinite(item.unitPrice)) {
    throw new Error(`Item unit price must be a finite number (received ${item.unitPrice})`);
  }
  if (countSignificantDecimalPlaces(item.unitPrice) > 4) {
    throw new Error("Item unit price cannot exceed 4 decimal places");
  }
  const priceScale4 = toScaledBigInt(item.unitPrice, 4);
  if (priceScale4 < BigInt(0)) {
    throw new Error("Item unit price cannot be negative");
  }
  if (priceScale4 > MAX_MONEY_SCALE4) {
    throw new Error(`Item unit price exceeds maximum of ${MAX_NUMERIC_14_4}`);
  }

  const rawDisc = item.lineDiscountAmount ?? 0;
  const rawDiscScale4 = validateAndScaleNonNegativeMoney(rawDisc, "Line discount amount");

  const lineGrossScale4 = divRoundHalfAwayToScale4(
    qtyScale4 * priceScale4,
    SCALE4 * SCALE4,
    currencyDecimals
  );
  if (lineGrossScale4 > MAX_MONEY_SCALE4) {
    throw new Error(`Line gross amount exceeds maximum of ${MAX_NUMERIC_14_4}`);
  }
  const lineDiscScale4 = roundScale4ToCurrency(rawDiscScale4, currencyDecimals);
  const exceedsLineGross = lineDiscScale4 > lineGrossScale4;
  const lineNetScale4 = exceedsLineGross ? BigInt(0) : lineGrossScale4 - lineDiscScale4;

  return {
    qtyScale4,
    priceScale4,
    lineGrossScale4,
    lineDiscScale4,
    lineNetScale4,
    exceedsLineGross,
  };
}

/**
 * Checks line-level and invoice-level discount bounds against PostgreSQL currency-rounded totals
 * for a given currency exponent (`0`, `2`, `3`, or `4`), returning field errors cleanly without duplicating math.
 */
export function checkInvoiceDiscountBoundsForExponent(
  items: ReadonlyArray<Pick<InvoiceItemInput, "quantity" | "unitPrice" | "lineDiscountAmount">>,
  invoiceDiscountAmount: number,
  currencyDecimals: number
): {
  invalidLineIndices: number[];
  invoiceDiscountExceedsSubtotal: boolean;
} {
  assertValidCurrencyDecimals(currencyDecimals);
  let subtotalScale4 = BigInt(0);
  const invalidLineIndices: number[] = [];

  for (let i = 0; i < items.length; i++) {
    const lineEval = evaluateCurrencyLinePreAmounts(items[i]!, currencyDecimals);
    if (lineEval.exceedsLineGross) {
      invalidLineIndices.push(i);
    }
    subtotalScale4 += lineEval.lineNetScale4;
  }
  if (subtotalScale4 > MAX_MONEY_SCALE4) {
    throw new Error(`Invoice subtotal exceeds maximum of ${MAX_NUMERIC_14_4}`);
  }

  const rawInvDiscScale4 = validateAndScaleNonNegativeMoney(
    invoiceDiscountAmount,
    "Invoice discount amount"
  );
  const invDiscScale4 = roundScale4ToCurrency(rawInvDiscScale4, currencyDecimals);

  return {
    invalidLineIndices,
    invoiceDiscountExceedsSubtotal: invDiscScale4 > subtotalScale4,
  };
}

/**
 * Checks line-level and invoice-level discount bounds strictly using an authoritative
 * organization ISO 4217 currency code (never defaults missing or invalid currency).
 */
export function checkInvoiceDiscountBoundsForCurrency(
  items: ReadonlyArray<Pick<InvoiceItemInput, "quantity" | "unitPrice" | "lineDiscountAmount">>,
  invoiceDiscountAmount: number,
  organizationCurrency: string
): {
  invalidLineIndices: number[];
  invoiceDiscountExceedsSubtotal: boolean;
} {
  const decimals = getAuthoritativeCurrencyExponent(organizationCurrency);
  return checkInvoiceDiscountBoundsForExponent(items, invoiceDiscountAmount, decimals);
}

export interface ComputedInvoiceLine {
  sortOrder: number;
  productId: string | null;
  description: string;
  quantity: number;
  unitPrice: number;
  lineGross: number;
  lineDiscountAmount: number;
  lineNet: number;
  allocatedInvoiceDisc: number;
  isTaxable: boolean;
  taxableAmount: number;
  allocatedTaxAmount: number;
  totalPrice: number;
}

export interface InvoiceFinancialCalculationResult {
  /** Sum of line_net (matching public._f006_compute_invoice_totals 'subtotal') */
  subtotal: number;
  /** Sum of (quantity * unitPrice) rounded per line before line discounts */
  grossSubtotal: number;
  /** Sum of rounded line-level discounts */
  totalLineDiscounts: number;
  /** Invoice-level discount applied (rounded to currency exponent) */
  invoiceDiscountAmount: number;
  /** Sum of taxable_amount across taxable lines */
  taxableAmount: number;
  /** Sum of allocated_tax_amount across lines */
  taxAmount: number;
  /** Sum of total_price across all lines */
  totalAmount: number;
  /** Detailed line breakdown matching public.invoice_items columns */
  items: ComputedInvoiceLine[];
}

/**
 * Pure TypeScript calculation engine matching `public._f006_compute_invoice_totals` identically:
 * - Strictly rejects missing/unsupported currency context (never falls back to USD or 2 decimals)
 * - Strictly rejects negative, non-finite, over-precision, or over-limit financial inputs (matches SQL P0007/P0012/P0016/P0028/P0047)
 * - Uses authoritative org ISO-4217 currency exponent via `getAuthoritativeCurrencyExponent(currency)`
 * - Sorts items deterministically by `(sortOrder ASC, originalIndex ASC)`
 * - Allocates invoice discount proportionally across lines, absorbing rounding residual on
 *   `k = max(idx where line_net > 0)` (zero-subtotal division guard + no negative lines, F-08)
 * - Distinguishes `is_taxable = false` (taxableAmount = 0, tax = 0, included in subtotal/total)
 *   from `is_taxable = true` with zero effective rate (taxableAmount = lineDiscounted, tax = 0) (D4)
 * - Supports both tax-inclusive extraction and tax-exclusive addition line-by-line
 */
export function calculateInvoiceTotals(params: {
  items: InvoiceItemInput[];
  invoiceDiscountAmount?: number;
  taxRate?: number;
  isTaxInclusive?: boolean;
  isTaxExempt?: boolean;
  currency: string;
}): InvoiceFinancialCalculationResult {
  const {
    items,
    invoiceDiscountAmount = 0,
    taxRate = 0,
    isTaxInclusive = false,
    isTaxExempt = false,
    currency,
  } = params;

  const decimals = getAuthoritativeCurrencyExponent(currency);

  if (!Number.isFinite(invoiceDiscountAmount)) {
    throw new Error(
      `Invoice discount amount must be a finite number (received ${invoiceDiscountAmount})`
    );
  }
  if (countSignificantDecimalPlaces(invoiceDiscountAmount) > 4) {
    throw new Error("Invoice discount amount cannot exceed 4 decimal places");
  }
  const rawInvDiscScale4 = toScaledBigInt(invoiceDiscountAmount, 4);
  if (rawInvDiscScale4 < BigInt(0)) {
    throw new Error("Invoice discount amount cannot be negative");
  }
  if (rawInvDiscScale4 > MAX_MONEY_SCALE4) {
    throw new Error(`Invoice discount amount exceeds maximum of ${MAX_NUMERIC_14_4}`);
  }
  const effectiveInvDiscScale4 = roundScale4ToCurrency(rawInvDiscScale4, decimals);

  if (!Number.isFinite(taxRate)) {
    throw new Error(`Tax rate must be a finite number (received ${taxRate})`);
  }
  if (taxRate < 0 || taxRate > 100) {
    throw new Error(`Tax rate must be between 0 and 100 (received ${taxRate})`);
  }
  if (countSignificantDecimalPlaces(taxRate) > 4) {
    throw new Error("Tax rate cannot exceed 4 decimal places");
  }
  const effRateScale4 = isTaxExempt ? BigInt(0) : toScaledBigInt(taxRate, 4);

  if (!items || items.length === 0) {
    if (effectiveInvDiscScale4 > BigInt(0)) {
      throw new Error("Invoice discount amount cannot exceed invoice subtotal");
    }
    return {
      subtotal: 0,
      grossSubtotal: 0,
      totalLineDiscounts: 0,
      invoiceDiscountAmount: 0,
      taxableAmount: 0,
      taxAmount: 0,
      totalAmount: 0,
      items: [],
    };
  }

  // Deterministic ordering by sortOrder ASC, breaking ties by input index
  const indexed = items.map((item, idx) => {
    if (
      item.sortOrder !== undefined &&
      (!Number.isInteger(item.sortOrder) || item.sortOrder < 0)
    ) {
      throw new Error(`Item sortOrder must be a non-negative integer (received ${item.sortOrder})`);
    }
    return {
      item,
      sortKey: item.sortOrder ?? idx,
      origIdx: idx,
    };
  });
  indexed.sort((a, b) => (a.sortKey !== b.sortKey ? a.sortKey - b.sortKey : a.origIdx - b.origIdx));

  let subtotalScale4 = BigInt(0);
  let grossSubtotalScale4 = BigInt(0);
  let totalLineDiscountsScale4 = BigInt(0);
  let lastPosIdx = -1;

  const preLines = indexed.map(({ item }, seqIdx) => {
    const cleanDescription = typeof item.description === "string" ? item.description.trim() : "";
    if (cleanDescription.length < 1 || cleanDescription.length > 255) {
      throw new Error("Item description must be between 1 and 255 characters");
    }

    const lineEval = evaluateCurrencyLinePreAmounts(item, decimals);
    if (lineEval.exceedsLineGross) {
      throw new Error("Line discount amount cannot exceed currency-rounded line gross");
    }

    grossSubtotalScale4 += lineEval.lineGrossScale4;
    totalLineDiscountsScale4 += lineEval.lineDiscScale4;
    subtotalScale4 += lineEval.lineNetScale4;

    if (lineEval.lineNetScale4 > BigInt(0)) {
      lastPosIdx = seqIdx;
    }

    return {
      seqIdx,
      sortOrder: seqIdx,
      productId: item.productId?.trim() || null,
      description: cleanDescription,
      quantity: fromScale4(lineEval.qtyScale4),
      unitPrice: fromScale4(lineEval.priceScale4),
      lineGrossScale4: lineEval.lineGrossScale4,
      lineDiscScale4: lineEval.lineDiscScale4,
      lineNetScale4: lineEval.lineNetScale4,
      isTaxable: item.isTaxable ?? true,
    };
  });

  if (effectiveInvDiscScale4 > subtotalScale4) {
    throw new Error("Invoice discount amount cannot exceed currency-rounded subtotal");
  }

  let runningDiscScale4 = BigInt(0);
  let totalTaxableScale4 = BigInt(0);
  let totalTaxScale4 = BigInt(0);
  let totalAmountScale4 = BigInt(0);

  const computedItems: ComputedInvoiceLine[] = preLines.map((line) => {
    let allocDiscScale4 = BigInt(0);

    if (
      subtotalScale4 > BigInt(0) &&
      effectiveInvDiscScale4 > BigInt(0) &&
      line.lineNetScale4 > BigInt(0)
    ) {
      if (line.seqIdx === lastPosIdx) {
        let residual = effectiveInvDiscScale4 - runningDiscScale4;
        if (residual < BigInt(0)) residual = BigInt(0);
        if (residual > line.lineNetScale4) residual = line.lineNetScale4;
        allocDiscScale4 = roundScale4ToCurrency(residual, decimals);
      } else {
        const prop = divRoundHalfAwayToScale4(
          line.lineNetScale4 * effectiveInvDiscScale4,
          subtotalScale4 * SCALE4,
          decimals
        );
        allocDiscScale4 = prop > line.lineNetScale4 ? line.lineNetScale4 : prop;
        runningDiscScale4 += allocDiscScale4;
      }
    }

    let lineDiscountedScale4 = line.lineNetScale4 - allocDiscScale4;
    if (lineDiscountedScale4 < BigInt(0)) {
      lineDiscountedScale4 = BigInt(0);
    }

    let taxableScale4 = BigInt(0);
    let taxScale4 = BigInt(0);
    let lineTotalScale4 = lineDiscountedScale4;

    if (!line.isTaxable) {
      taxableScale4 = BigInt(0);
      taxScale4 = BigInt(0);
      lineTotalScale4 = lineDiscountedScale4;
    } else if (effRateScale4 === BigInt(0) || lineDiscountedScale4 === BigInt(0)) {
      taxableScale4 = lineDiscountedScale4;
      taxScale4 = BigInt(0);
      lineTotalScale4 = lineDiscountedScale4;
    } else if (isTaxInclusive) {
      const denom = TAX_PCT_SCALE + effRateScale4;
      taxableScale4 = divRoundHalfAwayToScale4(
        lineDiscountedScale4 * TAX_PCT_SCALE,
        denom * SCALE4,
        decimals
      );
      taxScale4 = lineDiscountedScale4 - taxableScale4;
      lineTotalScale4 = lineDiscountedScale4;
    } else {
      taxableScale4 = lineDiscountedScale4;
      taxScale4 = divRoundHalfAwayToScale4(
        lineDiscountedScale4 * effRateScale4,
        TAX_PCT_SCALE * SCALE4,
        decimals
      );
      lineTotalScale4 = taxableScale4 + taxScale4;
    }

    totalTaxableScale4 += taxableScale4;
    totalTaxScale4 += taxScale4;
    totalAmountScale4 += lineTotalScale4;

    if (
      subtotalScale4 > MAX_MONEY_SCALE4 ||
      totalTaxableScale4 > MAX_MONEY_SCALE4 ||
      totalTaxScale4 > MAX_MONEY_SCALE4 ||
      totalAmountScale4 > MAX_MONEY_SCALE4
    ) {
      throw new Error(`Computed invoice totals exceed NUMERIC(14,4) maximum of ${MAX_NUMERIC_14_4}`);
    }

    return {
      sortOrder: line.sortOrder,
      productId: line.productId,
      description: line.description,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      lineGross: fromScale4(line.lineGrossScale4),
      lineDiscountAmount: fromScale4(line.lineDiscScale4),
      lineNet: fromScale4(line.lineNetScale4),
      allocatedInvoiceDisc: fromScale4(allocDiscScale4),
      isTaxable: line.isTaxable,
      taxableAmount: fromScale4(taxableScale4),
      allocatedTaxAmount: fromScale4(taxScale4),
      totalPrice: fromScale4(lineTotalScale4),
    };
  });

  return {
    subtotal: fromScale4(subtotalScale4),
    grossSubtotal: fromScale4(grossSubtotalScale4),
    totalLineDiscounts: fromScale4(totalLineDiscountsScale4),
    invoiceDiscountAmount: fromScale4(effectiveInvDiscScale4),
    taxableAmount: fromScale4(totalTaxableScale4),
    taxAmount: fromScale4(totalTaxScale4),
    totalAmount: fromScale4(totalAmountScale4),
    items: computedItems,
  };
}

/**
 * Formats a JS Date into `YYYY-MM-DD` evaluated strictly in the organization's IANA timezone,
 * falling back safely to UTC when timezone is empty/invalid (matches SQL `(now() AT TIME ZONE tz)::DATE`).
 */
export function getOrgLocalDateString(orgTimezone?: string | null, now: Date = new Date()): string {
  const candidateTz = orgTimezone?.trim() || "UTC";

  const formatInTz = (tz: string): string => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);

    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;
    const day = parts.find((p) => p.type === "day")?.value;
    if (!year || !month || !day) {
      throw new Error(`Unable to format date parts for timezone ${tz}`);
    }
    return `${year}-${month}-${day}`;
  };

  try {
    return formatInTz(candidateTz);
  } catch {
    return formatInTz("UTC");
  }
}

/**
 * Derives invoice overdue state cleanly without storing a mutable `overdue` status:
 * `status IN ('issued', 'partially_paid') AND due_date < org_today` (`FR-015`, D2 Option A).
 */
export function computeIsOverdue(
  status: InvoiceStatus,
  dueDate: string,
  orgTimezone?: string | null,
  now: Date = new Date()
): boolean {
  if (status !== "issued" && status !== "partially_paid") {
    return false;
  }

  const trimmedDueDate = dueDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDueDate)) {
    return false;
  }

  const orgToday = getOrgLocalDateString(orgTimezone, now);
  return trimmedDueDate < orgToday;
}
