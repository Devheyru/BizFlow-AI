import { describe, it, expect } from "vitest";
import {
  calculateInvoiceTotals,
  checkInvoiceDiscountBoundsForCurrency,
  computeIsOverdue,
  getAuthoritativeCurrencyExponent,
  getOrgLocalDateString,
  isStrictCalendarDate,
  roundToCurrency,
} from "@/lib/invoices/financial-calc";

describe("Feature 006 Financial Calculation Engine & Overdue Derivation (T028)", () => {
  describe("roundToCurrency", () => {
    it("implements symmetric round-half-away-from-zero matching PostgreSQL NUMERIC", () => {
      expect(roundToCurrency(1.005, 2)).toBe(1.01);
      expect(roundToCurrency(-1.005, 2)).toBe(-1.01);
      expect(roundToCurrency(10.255, 2)).toBe(10.26);
      expect(roundToCurrency(2.5, 0)).toBe(3);
      expect(roundToCurrency(1.2345, 3)).toBe(1.235);
    });

    it("rejects non-finite numeric values rather than silently returning zero (F006-P2-02)", () => {
      expect(() => roundToCurrency(Number.NaN, 2)).toThrow(/non-finite/i);
      expect(() => roundToCurrency(Number.POSITIVE_INFINITY, 2)).toThrow(/non-finite/i);
      expect(() => roundToCurrency(Number.NEGATIVE_INFINITY, 2)).toThrow(/non-finite/i);
    });
  });

  describe("Invalid Financial Input Rejection (F006-P2-02)", () => {
    it("rejects negative line discounts and negative invoice discounts instead of clamping to zero", () => {
      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10, lineDiscountAmount: -1 }],
          currency: "USD",
        })
      ).toThrow(/negative/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
          invoiceDiscountAmount: -0.01,
          currency: "USD",
        })
      ).toThrow(/negative/i);
    });

    it("rejects line discounts and invoice discounts exceeding currency-rounded gross/subtotal", () => {
      // Line discount exceeds USD rounded gross (10.01 > 10.00)
      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10, lineDiscountAmount: 10.01 }],
          currency: "USD",
        })
      ).toThrow(/line gross/i);

      // Line discount exceeds JPY rounded gross (101 > 100)
      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 100.4, lineDiscountAmount: 101 }],
          currency: "JPY",
        })
      ).toThrow(/line gross/i);

      // Valid JPY rounded gross: 100.6 rounds to 101, so 101 discount succeeds cleanly
      const validJpy = calculateInvoiceTotals({
        items: [{ description: "Item", quantity: 1, unitPrice: 100.6, lineDiscountAmount: 101 }],
        currency: "JPY",
      });
      expect(validJpy.totalAmount).toBe(0);

      // Invoice discount exceeds currency-rounded subtotal (100.01 > 100.00 in USD)
      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 100 }],
          invoiceDiscountAmount: 100.01,
          currency: "USD",
        })
      ).toThrow(/subtotal/i);

      // Non-zero invoice discount on empty items exceeds zero subtotal (matches SQL P0047)
      expect(() =>
        calculateInvoiceTotals({
          items: [],
          invoiceDiscountAmount: 10,
          taxRate: 15,
          currency: "USD",
        })
      ).toThrow(/subtotal/i);
    });

    it("rejects missing or invalid currency context instead of defaulting to USD (F006-P2-05)", () => {
      for (const badCurrency of ["", "   ", "ZZZ", "INVALID", "US", undefined as unknown as string]) {
        expect(() => getAuthoritativeCurrencyExponent(badCurrency)).toThrow(/INVALID_CURRENCY/);
        expect(() =>
          calculateInvoiceTotals({
            items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
            currency: badCurrency,
          })
        ).toThrow(/INVALID_CURRENCY/);
        expect(() =>
          checkInvoiceDiscountBoundsForCurrency(
            [{ quantity: 1, unitPrice: 10, lineDiscountAmount: 0 }],
            0,
            badCurrency
          )
        ).toThrow(/INVALID_CURRENCY/);
      }
    });

    it("rejects non-finite inputs, out-of-range tax rates, and excessive precision", () => {
      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: Number.NaN }],
          currency: "USD",
        })
      ).toThrow(/finite/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10, lineDiscountAmount: Number.POSITIVE_INFINITY }],
          currency: "USD",
        })
      ).toThrow(/finite/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
          invoiceDiscountAmount: Number.NaN,
          currency: "USD",
        })
      ).toThrow(/finite/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
          taxRate: Number.POSITIVE_INFINITY,
          currency: "USD",
        })
      ).toThrow(/finite/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
          taxRate: -5,
          currency: "USD",
        })
      ).toThrow(/between 0 and 100/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
          taxRate: 101,
          currency: "USD",
        })
      ).toThrow(/between 0 and 100/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Item", quantity: 1, unitPrice: 10.12345 }],
          currency: "USD",
        })
      ).toThrow(/4 decimal places/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "Overflow Line", quantity: 1000, unitPrice: 99999999 }],
          currency: "USD",
        })
      ).toThrow(/exceeds maximum/i);

      expect(() =>
        calculateInvoiceTotals({
          items: [
            { description: "Half A", quantity: 1, unitPrice: 6000000000 },
            { description: "Half B", quantity: 1, unitPrice: 6000000000 },
          ],
          currency: "USD",
        })
      ).toThrow(/NUMERIC\(14,4\)/i);

      // Direct checkInvoiceDiscountBoundsForCurrency guardrails (cannot return false for invalid inputs)
      expect(() =>
        checkInvoiceDiscountBoundsForCurrency(
          [{ quantity: 1, unitPrice: 100, lineDiscountAmount: 0 }],
          -5,
          "USD"
        )
      ).toThrow(/negative/i);
      expect(() =>
        checkInvoiceDiscountBoundsForCurrency(
          [{ quantity: 1, unitPrice: 100, lineDiscountAmount: 0 }],
          Number.NaN,
          "USD"
        )
      ).toThrow(/finite/i);
      expect(() =>
        checkInvoiceDiscountBoundsForCurrency(
          [{ quantity: 1, unitPrice: 100, lineDiscountAmount: 0 }],
          1.12345,
          "USD"
        )
      ).toThrow(/4 decimal places/i);
      expect(() =>
        checkInvoiceDiscountBoundsForCurrency(
          [{ quantity: 1, unitPrice: 100, lineDiscountAmount: 0 }],
          10000000000,
          "USD"
        )
      ).toThrow(/exceeds maximum/i);

      // Invalid description & invalid sortOrder rejected consistently with SQL
      expect(() =>
        calculateInvoiceTotals({
          items: [{ description: "   ", quantity: 1, unitPrice: 10 }],
          currency: "USD",
        })
      ).toThrow(/description/i);
      expect(() =>
        calculateInvoiceTotals({
          items: [{ sortOrder: 1.5, description: "Bad Sort", quantity: 1, unitPrice: 10 }],
          currency: "USD",
        })
      ).toThrow(/sortOrder/i);
    });
  });

  describe("D4 Mixed-Taxability & Tax Exemption Parity", () => {
    it("keeps non-taxable lines in subtotal/total while contributing 0 to taxableAmount and taxAmount (exclusive)", () => {
      const res = calculateInvoiceTotals({
        items: [
          { description: "Taxable Service", quantity: 2, unitPrice: 50, isTaxable: true },
          { description: "Non-taxable Pass-through", quantity: 1, unitPrice: 40, isTaxable: false },
        ],
        invoiceDiscountAmount: 0,
        taxRate: 15,
        isTaxInclusive: false,
        isTaxExempt: false,
        currency: "USD",
      });

      expect(res.subtotal).toBe(140);
      expect(res.taxableAmount).toBe(100);
      expect(res.taxAmount).toBe(15);
      expect(res.totalAmount).toBe(155);
      expect(res.items[0]!.taxableAmount).toBe(100);
      expect(res.items[0]!.allocatedTaxAmount).toBe(15);
      expect(res.items[0]!.totalPrice).toBe(115);
      expect(res.items[1]!.taxableAmount).toBe(0);
      expect(res.items[1]!.allocatedTaxAmount).toBe(0);
      expect(res.items[1]!.totalPrice).toBe(40);
    });

    it("distinguishes non-taxable lines (taxable=0) from taxable lines at 0% effective rate (taxable=discountedNet)", () => {
      const zeroRate = calculateInvoiceTotals({
        items: [
          { description: "Taxable Item", quantity: 1, unitPrice: 100, isTaxable: true },
          { description: "Exempt Item", quantity: 1, unitPrice: 50, isTaxable: false },
        ],
        taxRate: 0,
        isTaxInclusive: false,
        isTaxExempt: false,
        currency: "USD",
      });

      expect(zeroRate.subtotal).toBe(150);
      expect(zeroRate.taxableAmount).toBe(100);
      expect(zeroRate.taxAmount).toBe(0);
      expect(zeroRate.totalAmount).toBe(150);
      expect(zeroRate.items[0]!.taxableAmount).toBe(100);
      expect(zeroRate.items[1]!.taxableAmount).toBe(0);

      const exemptInvoice = calculateInvoiceTotals({
        items: [
          { description: "Taxable Item", quantity: 1, unitPrice: 100, isTaxable: true },
          { description: "Exempt Item", quantity: 1, unitPrice: 50, isTaxable: false },
        ],
        taxRate: 15,
        isTaxInclusive: true,
        isTaxExempt: true,
        currency: "USD",
      });

      expect(exemptInvoice.subtotal).toBe(150);
      expect(exemptInvoice.taxableAmount).toBe(100);
      expect(exemptInvoice.taxAmount).toBe(0);
      expect(exemptInvoice.totalAmount).toBe(150);
    });

    it("computes tax-inclusive extraction line-by-line reconciling header sums to minor unit", () => {
      const res = calculateInvoiceTotals({
        items: [
          { description: "Line 1", quantity: 1, unitPrice: 115, isTaxable: true },
          { description: "Line 2", quantity: 1, unitPrice: 57.5, isTaxable: true },
          { description: "Non-taxable Fee", quantity: 1, unitPrice: 20, isTaxable: false },
        ],
        taxRate: 15,
        isTaxInclusive: true,
        isTaxExempt: false,
        currency: "USD",
      });

      expect(res.items[0]!.taxableAmount).toBe(100);
      expect(res.items[0]!.allocatedTaxAmount).toBe(15);
      expect(res.items[0]!.totalPrice).toBe(115);

      expect(res.items[1]!.taxableAmount).toBe(50);
      expect(res.items[1]!.allocatedTaxAmount).toBe(7.5);
      expect(res.items[1]!.totalPrice).toBe(57.5);

      expect(res.items[2]!.taxableAmount).toBe(0);
      expect(res.items[2]!.allocatedTaxAmount).toBe(0);
      expect(res.items[2]!.totalPrice).toBe(20);

      expect(res.subtotal).toBe(192.5);
      expect(res.taxableAmount).toBe(150);
      expect(res.taxAmount).toBe(22.5);
      expect(res.totalAmount).toBe(192.5);
    });
  });

  describe("F-08 Residual Allocation Guard, Zero-Subtotal Guard & Currency Exponents", () => {
    it("absorbs rounding residual on last positive-net line rather than trailing zero-price line", () => {
      const res = calculateInvoiceTotals({
        items: [
          { sortOrder: 0, description: "Item A", quantity: 1, unitPrice: 33.33, isTaxable: true },
          { sortOrder: 1, description: "Item B", quantity: 1, unitPrice: 33.33, isTaxable: true },
          { sortOrder: 2, description: "Item C", quantity: 1, unitPrice: 33.34, isTaxable: true },
          { sortOrder: 3, description: "Free Bonus Item", quantity: 1, unitPrice: 0, isTaxable: true },
        ],
        invoiceDiscountAmount: 10,
        taxRate: 0,
        currency: "USD",
      });

      expect(res.items[0]!.allocatedInvoiceDisc).toBe(3.33);
      expect(res.items[1]!.allocatedInvoiceDisc).toBe(3.33);
      expect(res.items[2]!.allocatedInvoiceDisc).toBe(3.34);
      expect(res.items[3]!.allocatedInvoiceDisc).toBe(0);
      expect(res.items[3]!.totalPrice).toBe(0);
      expect(res.totalAmount).toBe(90);
    });

    it("handles 100% discounted and zero-gross lines cleanly without division by zero", () => {
      const zeroAll = calculateInvoiceTotals({
        items: [
          { description: "Complimentary", quantity: 2, unitPrice: 0 },
          { description: "100% Line Discount", quantity: 1, unitPrice: 50, lineDiscountAmount: 50 },
        ],
        invoiceDiscountAmount: 0,
        taxRate: 15,
        currency: "USD",
      });

      expect(zeroAll.subtotal).toBe(0);
      expect(zeroAll.invoiceDiscountAmount).toBe(0);
      expect(zeroAll.taxableAmount).toBe(0);
      expect(zeroAll.taxAmount).toBe(0);
      expect(zeroAll.totalAmount).toBe(0);
    });

    it("respects 0-decimal JPY, 2-decimal USD, 3-decimal KWD, and 4-decimal CLF currency exponents", () => {
      const currencyCases: Array<{
        currency: string;
        unitPrice: number;
        qty: number;
        invDisc: number;
        taxRate: number;
        expectedSubtotal: number;
        expectedInvDisc: number;
        expectedTax: number;
        expectedTotal: number;
      }> = [
        {
          currency: "JPY",
          unitPrice: 333,
          qty: 3,
          invDisc: 0.4,
          taxRate: 10,
          expectedSubtotal: 999,
          expectedInvDisc: 0,
          expectedTax: 100,
          expectedTotal: 1099,
        },
        {
          currency: "USD",
          unitPrice: 10.004,
          qty: 1,
          invDisc: 0,
          taxRate: 15,
          expectedSubtotal: 10,
          expectedInvDisc: 0,
          expectedTax: 1.5,
          expectedTotal: 11.5,
        },
        {
          currency: "KWD",
          unitPrice: 1.111,
          qty: 3,
          invDisc: 0.333,
          taxRate: 5,
          expectedSubtotal: 3.333,
          expectedInvDisc: 0.333,
          expectedTax: 0.15,
          expectedTotal: 3.15,
        },
        {
          currency: "CLF",
          unitPrice: 1.2345,
          qty: 1,
          invDisc: 0.0004,
          taxRate: 19,
          expectedSubtotal: 1.2345,
          expectedInvDisc: 0.0004,
          expectedTax: 0.2345,
          expectedTotal: 1.4686,
        },
      ];

      for (const c of currencyCases) {
        const res = calculateInvoiceTotals({
          items: [{ description: "Item", quantity: c.qty, unitPrice: c.unitPrice, isTaxable: true }],
          invoiceDiscountAmount: c.invDisc,
          taxRate: c.taxRate,
          isTaxInclusive: false,
          currency: c.currency,
        });

        expect(res.subtotal).toBe(c.expectedSubtotal);
        expect(res.invoiceDiscountAmount).toBe(c.expectedInvDisc);
        expect(res.taxAmount).toBe(c.expectedTax);
        expect(res.totalAmount).toBe(c.expectedTotal);
      }
    });

    it("sorts items deterministically by sortOrder ASC", () => {
      const res = calculateInvoiceTotals({
        items: [
          { sortOrder: 1, description: "Second", quantity: 1, unitPrice: 20 },
          { sortOrder: 0, description: "First", quantity: 1, unitPrice: 10 },
        ],
        currency: "USD",
      });

      expect(res.items.map((l) => l.description)).toEqual(["First", "Second"]);
    });

    it("returns zeroed summary for empty item lists with zero invoice discount", () => {
      const empty = calculateInvoiceTotals({
        items: [],
        invoiceDiscountAmount: 0,
        taxRate: 15,
        currency: "USD",
      });
      expect(empty.totalAmount).toBe(0);
      expect(empty.items).toEqual([]);
    });
  });

  describe("computeIsOverdue & Timezone Boundaries", () => {
    it("evaluates org local date accurately across midnight UTC boundaries", () => {
      const instant = new Date("2026-11-30T23:30:00Z");

      expect(getOrgLocalDateString("America/New_York", instant)).toBe("2026-11-30");
      expect(getOrgLocalDateString("Asia/Tokyo", instant)).toBe("2026-12-01");

      expect(computeIsOverdue("issued", "2026-11-30", "America/New_York", instant)).toBe(false);
      expect(computeIsOverdue("partially_paid", "2026-11-30", "America/New_York", instant)).toBe(false);
      expect(computeIsOverdue("issued", "2026-12-01", "Asia/Tokyo", instant)).toBe(false);
      expect(computeIsOverdue("issued", "2026-11-30", "Asia/Tokyo", instant)).toBe(true);
      expect(computeIsOverdue("partially_paid", "2026-11-30", "Asia/Tokyo", instant)).toBe(true);
    });

    it("returns false for draft, paid, and cancelled invoices even if dueDate is in the past", () => {
      const instant = new Date("2026-12-15T12:00:00Z");
      expect(computeIsOverdue("draft", "2026-01-01", "UTC", instant)).toBe(false);
      expect(computeIsOverdue("paid", "2026-01-01", "UTC", instant)).toBe(false);
      expect(computeIsOverdue("cancelled", "2026-01-01", "UTC", instant)).toBe(false);
    });

    it("falls back safely to UTC on blank/invalid timezone and rejects malformed dates", () => {
      const instant = new Date("2026-12-01T12:00:00Z");
      expect(computeIsOverdue("issued", "2026-11-30", "Invalid/Timezone", instant)).toBe(true);
      expect(computeIsOverdue("issued", "2026-12-01", "", instant)).toBe(false);
      expect(computeIsOverdue("issued", "not-a-date", "UTC", instant)).toBe(false);
    });
  });

  describe("isStrictCalendarDate (Proleptic Gregorian & PostgreSQL DATE Parity)", () => {
    it("handles years 0001–0099 accurately without JS Date.UTC 1900+offset bugs and rejects year 0000 and impossible dates", () => {
      expect(isStrictCalendarDate("0001-01-01")).toBe(true);
      expect(isStrictCalendarDate("0004-02-29")).toBe(true);
      expect(isStrictCalendarDate("0099-12-31")).toBe(true);
      expect(isStrictCalendarDate("0100-01-01")).toBe(true);
      expect(isStrictCalendarDate("0400-02-29")).toBe(true);
      expect(isStrictCalendarDate("2024-02-29")).toBe(true);
      expect(isStrictCalendarDate("9999-12-31")).toBe(true);

      expect(isStrictCalendarDate("0000-01-01")).toBe(false);
      expect(isStrictCalendarDate("0001-02-29")).toBe(false);
      expect(isStrictCalendarDate("0100-02-29")).toBe(false);
      expect(isStrictCalendarDate("2026-02-29")).toBe(false);
      expect(isStrictCalendarDate("2026-04-31")).toBe(false);
      expect(isStrictCalendarDate("2026-13-01")).toBe(false);
      expect(isStrictCalendarDate("2026-00-10")).toBe(false);
      expect(isStrictCalendarDate("2026-11-30T10:00:00Z")).toBe(false);
    });
  });
});
