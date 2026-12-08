import { getCurrencyExponent } from "@/lib/inventory/formatters";
import { toScaledBigInt } from "@/lib/invoices/financial-calc";
import type { InvoicePaymentMethod } from "@/types/invoices";

export type DecimalInput = number | string;

export class InvalidFinancialValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidFinancialValueError";
  }
}

const ISO_CURRENCY_REGEX = /^[A-Za-z]{3}$/;
const currencyPrefixCache = new Map<string, string>();

/**
 * Authoritative WinAnsi (PDF 1.4 Type 1 Standard Encoding) mapping for non-ASCII characters
 * shared cleanly with `pdf-builder.ts` so browser print and PDF currency output never diverge.
 */
export const UNICODE_WINANSI_OCTAL: Readonly<Record<number, string>> = Object.freeze({
  0x20ac: "\\200", // €
  0x2018: "\\221", // ‘
  0x2019: "\\222", // ’
  0x201c: "\\223", // “
  0x201d: "\\224", // ”
  0x2022: "\\225", // •
  0x2013: "\\226", // –
  0x2014: "\\227", // —
  0x00a0: " ", // non-breaking space
  0x00a3: "\\243", // £
  0x00a5: "\\245", // ¥
});

/**
 * Currency codes whose Intl symbols (`₹`, `₩`, `₫`, `₱`) cannot be encoded in PDF
 * WinAnsiEncoding. Both browser print and PDF consistently use explicit ISO prefixes
 * so rendered documents never suffer `?` replacement or cross-view mismatch.
 */
const WINANSI_SAFE_ISO_PREFIX_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  INR: "INR ",
  KRW: "KRW ",
  VND: "VND ",
  PHP: "PHP ",
});

export function isWinAnsiCharCode(code: number): boolean {
  if (code >= 0x20 && code <= 0x7e) return true;
  if (code in UNICODE_WINANSI_OCTAL) return true;
  return code >= 0xa1 && code <= 0xff && code !== 0xad;
}

export function isWinAnsiRepresentable(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (!isWinAnsiCharCode(text.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

function pow10(exp: number): bigint {
  return BigInt(10) ** BigInt(exp);
}

/**
 * Validates that `value` is a finite decimal number or clean decimal string
 * (rejecting `null`, `undefined`, objects, `NaN`, `Infinity`, empty strings, and
 * malformed syntax) and converts it to a scaled `BigInt` using symmetric
 * half-away-from-zero decimal rounding matching PostgreSQL `ROUND(numeric, scale)`.
 */
export function validateAndScaleBigInt(
  value: unknown,
  scale: number,
  fieldLabel = "financial amount"
): bigint {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new InvalidFinancialValueError(
      `Invalid ${fieldLabel}: expected number or decimal string, received ${
        value === null ? "null" : typeof value
      }.`
    );
  }
  if (typeof value === "string" && value.trim().length === 0) {
    throw new InvalidFinancialValueError(`Invalid ${fieldLabel}: empty string.`);
  }
  try {
    return toScaledBigInt(value, scale);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new InvalidFinancialValueError(`Invalid ${fieldLabel}: ${detail}`);
  }
}

/**
 * Normalizes a finite decimal number or numeric string into its exact untruncated
 * decimal string representation, throwing `InvalidFinancialValueError` on malformed input.
 */
export function normalizeExactDecimalInput(
  value: unknown,
  fieldLabel = "financial amount"
): string {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new InvalidFinancialValueError(
      `Invalid ${fieldLabel}: expected number or decimal string, received ${
        value === null ? "null" : typeof value
      }.`
    );
  }
  // Ensure numeric syntax & finiteness strictly via toScaledBigInt scale=4 check
  // while preserving original precision when string has standard decimal digits.
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new InvalidFinancialValueError(
        `Invalid ${fieldLabel}: non-finite number ${value}.`
      );
    }
    const str = Object.is(value, -0) ? "0" : value.toString();
    // Validate cleanly with toScaledBigInt
    validateAndScaleBigInt(str, 4, fieldLabel);
    return str;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new InvalidFinancialValueError(`Invalid ${fieldLabel}: empty string.`);
  }
  validateAndScaleBigInt(trimmed, 4, fieldLabel);
  return trimmed.replace(/^\+/, "");
}

function groupThousands(intDigits: string): string {
  return intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Formats an exact scaled `BigInt` (`value * 10^scale`) as a canonical decimal string
 * without IEEE-754 floating-point conversions.
 */
export function scaledBigIntToDecimalString(
  scaled: bigint,
  scale: number,
  options?: { trimTrailingZeros?: boolean; groupDigits?: boolean }
): string {
  if (scaled === BigInt(0)) {
    if (scale === 0 || options?.trimTrailingZeros) return "0";
    return `0.${"0".repeat(scale)}`;
  }

  const isNegative = scaled < BigInt(0);
  const absVal = isNegative ? -scaled : scaled;
  const divisor = pow10(scale);
  const intPart = absVal / divisor;
  const fracPart = absVal % divisor;
  const intStr = options?.groupDigits
    ? groupThousands(intPart.toString())
    : intPart.toString();

  if (scale === 0) {
    return `${isNegative ? "-" : ""}${intStr}`;
  }

  let fracStr = fracPart.toString().padStart(scale, "0");
  if (options?.trimTrailingZeros) {
    fracStr = fracStr.replace(/0+$/, "");
    if (!fracStr) {
      return `${isNegative ? "-" : ""}${intStr}`;
    }
  }

  return `${isNegative ? "-" : ""}${intStr}.${fracStr}`;
}

function getCurrencyPrefix(currencyCode: string): string {
  const cached = currencyPrefixCache.get(currencyCode);
  if (cached !== undefined) {
    return cached;
  }

  const override = WINANSI_SAFE_ISO_PREFIX_OVERRIDES[currencyCode];
  if (override !== undefined) {
    currencyPrefixCache.set(currencyCode, override);
    return override;
  }

  try {
    const parts = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currencyCode,
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).formatToParts(0);

    let prefix = "";
    for (const part of parts) {
      if (part.type === "currency" || part.type === "literal") {
        prefix += part.value.replace(/\u00a0/g, " ");
      }
    }
    const candidate = prefix || `${currencyCode} `;
    const resolved = isWinAnsiRepresentable(candidate)
      ? candidate
      : `${currencyCode} `;
    currencyPrefixCache.set(currencyCode, resolved);
    return resolved;
  } catch {
    throw new InvalidFinancialValueError(
      `Unsupported or malformed ISO currency code: "${currencyCode}".`
    );
  }
}

/**
 * Exact decimal-string / BigInt currency formatter matching PostgreSQL
 * `ROUND(value::numeric, currency_exponent)` symmetric half-away-from-zero semantics.
 *
 * Never uses `Number.toFixed()`, `parseFloat()`, or `Intl.NumberFormat` rounding,
 * and throws `InvalidFinancialValueError` on malformed inputs instead of returning `$0.00`.
 */
export function formatExactCurrency(
  amount: unknown,
  currency: string,
  fieldLabel = "monetary amount"
): string {
  if (typeof currency !== "string" || !ISO_CURRENCY_REGEX.test(currency.trim())) {
    throw new InvalidFinancialValueError(
      `Invalid currency code: ${String(currency)}`
    );
  }
  const upperCurrency = currency.trim().toUpperCase();
  const exponent = getCurrencyExponent(upperCurrency);
  const roundedScaled = validateAndScaleBigInt(amount, exponent, fieldLabel);

  const isNegative = roundedScaled < BigInt(0);
  const absScaled = isNegative ? -roundedScaled : roundedScaled;
  const formattedAbsNumber = scaledBigIntToDecimalString(absScaled, exponent, {
    groupDigits: true,
  });
  const prefix = getCurrencyPrefix(upperCurrency);

  return `${isNegative ? "-" : ""}${prefix}${formattedAbsNumber}`;
}

/**
 * Sums an array of decimal amounts at exact 4-decimal scale (`BigInt`) without
 * IEEE-754 floating-point accumulation drift.
 */
export function sumExactDecimalsToScale4String(
  values: readonly unknown[],
  fieldLabel = "line amount"
): string {
  let sumScale4 = BigInt(0);
  for (const val of values) {
    sumScale4 += validateAndScaleBigInt(val, 4, fieldLabel);
  }
  return scaledBigIntToDecimalString(sumScale4, 4);
}

/**
 * Compares two decimal inputs at exact 4-decimal `BigInt` precision.
 */
export function compareExactDecimals(
  a: unknown,
  b: unknown,
  fieldLabel = "decimal comparison"
): -1 | 0 | 1 {
  const scaledA = validateAndScaleBigInt(a, 4, fieldLabel);
  const scaledB = validateAndScaleBigInt(b, 4, fieldLabel);
  if (scaledA < scaledB) return -1;
  if (scaledA > scaledB) return 1;
  return 0;
}

/**
 * Human-readable payment method label shared across invoice PDF and print views.
 */
export function formatPaymentMethodLabel(method: InvoicePaymentMethod): string {
  switch (method) {
    case "cash":
      return "Cash";
    case "card":
      return "Card";
    case "bank_transfer":
      return "Bank Transfer";
    case "other":
      return "Other";
  }
}

/**
 * Formats an invoice item quantity using exact scale-4 BigInt rounding and
 * trimmed trailing fractional zeros (no `Number.toFixed()`).
 */
export function formatQuantityNumber(qty: unknown): string {
  const scaled = validateAndScaleBigInt(qty, 4, "item quantity");
  return scaledBigIntToDecimalString(scaled, 4, { trimTrailingZeros: true });
}

/**
 * Formats a tax percentage using exact scale-4 BigInt rounding and
 * trimmed trailing fractional zeros (no `Number.toFixed()`).
 */
export function formatRatePercent(rate: unknown): string {
  const scaled = validateAndScaleBigInt(rate, 4, "tax rate");
  return scaledBigIntToDecimalString(scaled, 4, { trimTrailingZeros: true });
}
