import { getAuthoritativeCurrencyExponent } from "@/lib/invoices/financial-calc";
import {
  formatExactCurrency,
  normalizeExactDecimalInput,
  scaledBigIntToDecimalString,
  validateAndScaleBigInt,
} from "@/lib/invoices/print-formatters";
import type {
  ExactMoneyValue,
  PeriodComparisonMetric,
  PeriodCountComparison,
} from "@/types/analytics";

/**
 * Projects a pre-rounded canonical decimal string solely into a finite JS number
 * for Recharts chart coordinate plotting or client sorting. Never used for arithmetic.
 */
export function projectDecimalForCharting(
  canonicalDecimal: string,
  fieldLabel: string
): number {
  const num = Number.parseFloat(canonicalDecimal);
  if (!Number.isFinite(num)) {
    throw new Error(`Non-finite decimal value for ${fieldLabel}.`);
  }
  return num;
}

/**
 * Parses an authoritative PostgreSQL `'FM9999999990.0000'` numeric string or
 * validated decimal into an `ExactMoneyValue` matching `get_currency_exponent`.
 */
export function parseExactMoneyValue(
  rawValue: unknown,
  currency: string,
  fieldLabel = "analytics monetary amount"
): ExactMoneyValue {
  const exponent = getAuthoritativeCurrencyExponent(currency);
  const normalized = normalizeExactDecimalInput(rawValue, fieldLabel);
  const roundedScaled = validateAndScaleBigInt(normalized, exponent, fieldLabel);
  const canonicalRounded = scaledBigIntToDecimalString(roundedScaled, exponent);
  const scale4 = validateAndScaleBigInt(canonicalRounded, 4, fieldLabel);
  const exactAmount = scaledBigIntToDecimalString(scale4, 4);

  return {
    exactAmount,
    amount: projectDecimalForCharting(canonicalRounded, fieldLabel),
    formatted: formatExactCurrency(exactAmount, currency, fieldLabel),
  };
}

/**
 * Constructs a `PeriodComparisonMetric` using exact BigInt delta arithmetic
 * matching PostgreSQL `ROUND(curr - prev, exponent)`.
 */
export function buildMoneyComparisonMetric(
  currRaw: unknown,
  prevRaw: unknown,
  currency: string,
  pctChangeRaw: unknown,
  fieldLabel = "comparison metric"
): PeriodComparisonMetric {
  const exponent = getAuthoritativeCurrencyExponent(currency);
  const current = parseExactMoneyValue(currRaw, currency, `${fieldLabel}.current`);
  const previous = parseExactMoneyValue(prevRaw, currency, `${fieldLabel}.previous`);

  const currScaled = validateAndScaleBigInt(current.exactAmount, exponent, fieldLabel);
  const prevScaled = validateAndScaleBigInt(previous.exactAmount, exponent, fieldLabel);
  const deltaScaled = currScaled - prevScaled;
  const deltaDecimal = scaledBigIntToDecimalString(deltaScaled, exponent);
  const delta = parseExactMoneyValue(deltaDecimal, currency, `${fieldLabel}.delta`);

  return {
    current,
    previous,
    delta,
    pctChange: parseOptionalPercentage(pctChangeRaw),
  };
}

export function parseOptionalPercentage(raw: unknown): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const scaled = validateAndScaleBigInt(raw, 1, "percentage change");
  const normalized = scaledBigIntToDecimalString(scaled, 1);
  return projectDecimalForCharting(normalized, "percentage change");
}

export function buildCountComparison(
  curr: number,
  prev: number,
  pctChangeRaw: unknown
): PeriodCountComparison {
  return {
    current: curr,
    previous: prev,
    delta: curr - prev,
    pctChange: parseOptionalPercentage(pctChangeRaw),
  };
}

/**
 * Formats period-over-period percentage change, returning `"—"` when prior = 0 (`pctChange === null`).
 */
export function formatPctChangeBadge(pctChange: number | null): string {
  if (pctChange === null || !Number.isFinite(pctChange)) {
    return "—";
  }
  const scaled = validateAndScaleBigInt(pctChange, 1, "pctChange");
  const absStr = scaledBigIntToDecimalString(
    scaled < BigInt(0) ? -scaled : scaled,
    1
  );
  if (scaled > BigInt(0)) {
    return `+${absStr}%`;
  }
  if (scaled < BigInt(0)) {
    return `-${absStr}%`;
  }
  return "0.0%";
}

/**
 * Formats an exact quantity decimal string with up to 4 fractional digits and no trailing zeros.
 */
export function formatAnalyticsQuantity(qtyRaw: unknown): string {
  const scaled = validateAndScaleBigInt(qtyRaw, 4, "analytics quantity");
  return scaledBigIntToDecimalString(scaled, 4, {
    trimTrailingZeros: true,
    groupDigits: true,
  });
}

/**
 * Neutralizes spreadsheet formula injection in untrusted text fields while leaving
 * validated numeric values untouched (RFC 4180 + SEC-008).
 */
export function formatSafePctDisplay(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) {
    return "—";
  }
  const scaled = validateAndScaleBigInt(pct, 1, "grossMarginPct");
  return `${scaledBigIntToDecimalString(scaled, 1)}%`;
}
