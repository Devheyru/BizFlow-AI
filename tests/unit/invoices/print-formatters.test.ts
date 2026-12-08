import { describe, it, expect } from "vitest";
import {
  SUPPORTED_ISO_4217_CURRENCIES,
  getAuthoritativeCurrencyExponent,
} from "@/lib/invoices/financial-calc";
import { escapePdfLiteral } from "@/lib/invoices/pdf-builder";
import {
  compareExactDecimals,
  formatExactCurrency,
  formatQuantityNumber,
  formatRatePercent,
  InvalidFinancialValueError,
  isWinAnsiRepresentable,
  normalizeExactDecimalInput,
  sumExactDecimalsToScale4String,
} from "@/lib/invoices/print-formatters";

describe("Phase 6 Exact Decimal Currency & Numeric Formatters (BigInt Symmetric Rounding)", () => {
  it("reproduces PostgreSQL symmetric half-away-from-zero rounding across USD, KWD, and JPY", () => {
    // Mandatory boundary table
    expect(formatExactCurrency("1.0050", "USD")).toBe("$1.01");
    expect(formatExactCurrency(1.005, "USD")).toBe("$1.01");

    expect(formatExactCurrency("2.6750", "USD")).toBe("$2.68");
    expect(formatExactCurrency(2.675, "USD")).toBe("$2.68");

    expect(formatExactCurrency("1.2345", "KWD")).toBe("KWD 1.235");
    expect(formatExactCurrency(1.2345, "KWD")).toBe("KWD 1.235");

    expect(formatExactCurrency("1234.5000", "JPY")).toBe("¥1,235");
    expect(formatExactCurrency(1234.5, "JPY")).toBe("¥1,235");

    // Symmetric negative rounding & -0 normalization
    expect(formatExactCurrency("-1.0050", "USD")).toBe("-$1.01");
    expect(formatExactCurrency("-0.0040", "USD")).toBe("$0.00");
    expect(formatExactCurrency(-0, "USD")).toBe("$0.00");

    // Beyond-53-bit IEEE-754 integer safety for raw PostgreSQL NUMERIC strings
    expect(formatExactCurrency("9007199254740993.0050", "USD")).toBe(
      "$9,007,199,254,740,993.01"
    );
  });

  it("accumulates multiple line discounts in exact scale-4 BigInt without IEEE-754 drift", () => {
    const exactSum = sumExactDecimalsToScale4String(["0.3350", "0.3350", "0.3350"]);
    expect(exactSum).toBe("1.0050");
    expect(formatExactCurrency(exactSum, "USD")).toBe("$1.01");

    const tinyBoundarySum = sumExactDecimalsToScale4String([0.0025, 0.0025]);
    expect(tinyBoundarySum).toBe("0.0050");
    expect(formatExactCurrency(tinyBoundarySum, "USD")).toBe("$0.01");

    expect(compareExactDecimals("1.0050", "1.0049")).toBe(1);
    expect(compareExactDecimals("0.0000", 0)).toBe(0);
    expect(formatQuantityNumber("2.5000")).toBe("2.5");
    expect(formatRatePercent("15.0000")).toBe("15");
  });

  it("throws InvalidFinancialValueError on malformed numeric or currency inputs instead of returning zero", () => {
    const malformedInputs: unknown[] = [
      "",
      "   ",
      "not-a-number",
      "12.34.56",
      "1.",
      NaN,
      Infinity,
      -Infinity,
      null,
      undefined,
      {},
      [],
    ];

    for (const bad of malformedInputs) {
      expect(() => formatExactCurrency(bad, "USD")).toThrow(
        InvalidFinancialValueError
      );
      expect(() => normalizeExactDecimalInput(bad)).toThrow(
        InvalidFinancialValueError
      );
    }

    expect(() => sumExactDecimalsToScale4String(["1.00", "corrupt"])).toThrow(
      InvalidFinancialValueError
    );
    expect(() => formatExactCurrency("10.00", "")).toThrow(
      InvalidFinancialValueError
    );
    expect(() => formatExactCurrency("10.00", "INVALID")).toThrow(
      InvalidFinancialValueError
    );
  });

  it("uses WinAnsi-safe ISO prefixes consistently for INR, KRW, VND, PHP and all 45 supported currencies with zero '?' replacement", () => {
    expect(formatExactCurrency("1.0000", "INR")).toBe("INR 1.00");
    expect(formatExactCurrency("1.0050", "INR")).toBe("INR 1.01");
    expect(formatExactCurrency("-1234567.8950", "INR")).toBe("-INR 1,234,567.90");

    expect(formatExactCurrency("1000.0000", "KRW")).toBe("KRW 1,000");
    expect(formatExactCurrency("1234.5000", "KRW")).toBe("KRW 1,235");
    expect(formatExactCurrency("-1000.0000", "KRW")).toBe("-KRW 1,000");

    expect(formatExactCurrency("1000.0000", "VND")).toBe("VND 1,000");
    expect(formatExactCurrency("-1234.5000", "VND")).toBe("-VND 1,235");

    expect(formatExactCurrency("1.0000", "PHP")).toBe("PHP 1.00");
    expect(formatExactCurrency("1234567.0050", "PHP")).toBe("PHP 1,234,567.01");

    const currencies = Array.from(SUPPORTED_ISO_4217_CURRENCIES);
    expect(currencies).toHaveLength(45);

    for (const code of currencies) {
      const exp = getAuthoritativeCurrencyExponent(code);
      const pos = formatExactCurrency("1234567.8950", code);
      const neg = formatExactCurrency("-1234.5000", code);

      expect(isWinAnsiRepresentable(pos)).toBe(true);
      expect(isWinAnsiRepresentable(neg)).toBe(true);
      expect(pos).not.toContain("?");
      expect(neg).not.toContain("?");
      expect(escapePdfLiteral(pos)).not.toContain("?");
      expect(escapePdfLiteral(neg)).not.toContain("?");

      if (exp === 0) {
        expect(pos).toContain("1,234,568");
        expect(neg).toContain("-".concat(pos.replace(/1,234,568.*$/, "")));
      } else if (exp === 2) {
        expect(pos).toContain("1,234,567.90");
      } else if (exp === 3) {
        expect(pos).toContain("1,234,567.895");
      } else if (exp === 4) {
        expect(pos).toContain("1,234,567.8950");
      }
    }
  });
});
