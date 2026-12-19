import { describe, it, expect } from "vitest";
import {
  buildCanonicalCancelInvoicePayload,
  buildCanonicalCorrectPaidExpensePayload,
  buildCanonicalCreateExpensePayload,
  buildCanonicalCreateInvoicePayload,
  buildCanonicalIssueInvoicePayload,
  buildCanonicalMarkExpensePaidPayload,
  buildCanonicalRecordInvoicePaymentPayload,
  buildCanonicalReverseInvoicePaymentPayload,
  buildCanonicalVoidExpensePayload,
  computeCreateExpenseHashSync,
  computeCreateInvoiceHash,
  computeCreateInvoiceHashSync,
  computeRecordInvoicePaymentHashSync,
  serializePgJsonb,
  sha256HexSync,
} from "@/lib/invoices/canonical-hash";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const CUST_ID = "22222222-2222-4222-8222-222222222222";
const INV_ID = "33333333-3333-4333-8333-333333333333";
const PAY_ID = "44444444-4444-4444-8444-444444444444";
const CAT_ID = "55555555-5555-4555-8555-555555555555";
const EXP_ID = "66666666-6666-4666-8666-666666666666";

describe("Feature 006 Canonical JSONB Serialization & Hashing (T027)", () => {
  it("orders object keys strictly by UTF-8 byte length ASC then lexicographical ASC like PostgreSQL jsonb::text", () => {
    expect(
      serializePgJsonb({
        customer_id: CUST_ID,
        op: "issue_invoice",
        org_id: ORG_ID,
        a: 1,
        bb: 2,
        ba: 3,
      })
    ).toBe(
      `{"a": 1, "ba": 3, "bb": 2, "op": "issue_invoice", "org_id": "${ORG_ID}", "customer_id": "${CUST_ID}"}`
    );
  });

  it("produces identical create_invoice hash regardless of whitespace, casing on UUIDs, missing vs empty optionals, or item array order", async () => {
    const hashA = computeCreateInvoiceHashSync({
      orgId: ORG_ID.toUpperCase(),
      customerId: `  ${CUST_ID.toUpperCase()} `,
      issueDate: "2026-11-30",
      dueDate: "2026-12-14",
      items: [
        {
          sortOrder: 1,
          description: "  Line Two ",
          quantity: 2,
          unitPrice: 25.5,
          lineDiscountAmount: 0,
          isTaxable: false,
        },
        {
          sortOrder: 0,
          description: "Line One",
          quantity: 1,
          unitPrice: 100,
          productId: "",
        },
      ],
      invoiceDiscountAmount: 0,
      isTaxExempt: false,
      notes: "   ",
      paymentInstructions: null,
    });

    const hashB = await computeCreateInvoiceHash({
      orgId: ORG_ID,
      customerId: CUST_ID,
      issueDate: "2026-11-30",
      dueDate: "2026-12-14",
      items: [
        {
          sortOrder: 0,
          description: "Line One",
          quantity: 1.0,
          unitPrice: 100.0,
          lineDiscountAmount: 0,
          isTaxable: true,
          productId: null,
        },
        {
          sortOrder: 1,
          description: "Line Two",
          quantity: 2,
          unitPrice: 25.5,
          lineDiscountAmount: -0,
          isTaxable: false,
        },
      ],
      invoiceDiscountAmount: undefined,
      isTaxExempt: undefined,
      notes: undefined,
      paymentInstructions: "",
    });

    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });

  it("detects subtle payload differences cleanly in create_invoice and record_invoice_payment hashes", () => {
    const baseInvoice = computeCreateInvoiceHashSync({
      orgId: ORG_ID,
      customerId: CUST_ID,
      issueDate: "2026-11-30",
      dueDate: "2026-12-14",
      items: [{ description: "Consulting", quantity: 1, unitPrice: 100, isTaxable: true }],
      isTaxExempt: false,
    });

    const exemptChanged = computeCreateInvoiceHashSync({
      orgId: ORG_ID,
      customerId: CUST_ID,
      issueDate: "2026-11-30",
      dueDate: "2026-12-14",
      items: [{ description: "Consulting", quantity: 1, unitPrice: 100, isTaxable: true }],
      isTaxExempt: true,
    });

    expect(baseInvoice).not.toBe(exemptChanged);

    const payHash1 = computeRecordInvoicePaymentHashSync({
      orgId: ORG_ID,
      invoiceId: INV_ID,
      paymentMethod: "card",
      amount: 50,
      paymentDate: "2026-11-30",
      referenceNo: "TX-100",
      notes: "   ",
      currency: "USD",
    });

    const payHash2 = computeRecordInvoicePaymentHashSync({
      orgId: ORG_ID,
      invoiceId: INV_ID,
      paymentMethod: "card",
      amount: 50.0,
      paymentDate: "2026-11-30",
      referenceNo: "  TX-100  ",
      notes: null,
      currency: "USD",
    });

    const payHash3 = computeRecordInvoicePaymentHashSync({
      orgId: ORG_ID,
      invoiceId: INV_ID,
      paymentMethod: "card",
      amount: 50.01,
      paymentDate: "2026-11-30",
      referenceNo: "TX-100",
      notes: null,
      currency: "USD",
    });

    expect(payHash1).toBe(payHash2);
    expect(payHash1).not.toBe(payHash3);

    // Invoice payment precision matrix across JPY, USD, KWD, CLF + missing/invalid currency
    const paymentPrecisionCases: Array<{
      currency: string;
      amount: number;
      valid: boolean;
      expectedAmount?: string;
    }> = [
      { currency: "JPY", amount: 50.5, valid: false },
      { currency: "JPY", amount: 50, valid: true, expectedAmount: '"amount": "50.0000"' },
      { currency: "USD", amount: 50.125, valid: false },
      { currency: "USD", amount: 50.12, valid: true, expectedAmount: '"amount": "50.1200"' },
      { currency: "KWD", amount: 50.1234, valid: false },
      { currency: "KWD", amount: 50.123, valid: true, expectedAmount: '"amount": "50.1230"' },
      { currency: "CLF", amount: 50.12345, valid: false },
      { currency: "CLF", amount: 50.1234, valid: true, expectedAmount: '"amount": "50.1234"' },
    ];

    for (const c of paymentPrecisionCases) {
      if (!c.valid) {
        expect(() =>
          buildCanonicalRecordInvoicePaymentPayload({
            orgId: ORG_ID,
            invoiceId: INV_ID,
            paymentMethod: "cash",
            amount: c.amount,
            paymentDate: "2026-11-30",
            currency: c.currency,
          })
        ).toThrow(/DECIMAL_PRECISION_EXCEEDED/);
      } else {
        expect(
          buildCanonicalRecordInvoicePaymentPayload({
            orgId: ORG_ID,
            invoiceId: INV_ID,
            paymentMethod: "cash",
            amount: c.amount,
            paymentDate: "2026-11-30",
            currency: c.currency,
          })
        ).toContain(c.expectedAmount!);
      }
    }

    for (const badCurrency of ["", "   ", "ZZZ", "US", undefined as unknown as string]) {
      expect(() =>
        buildCanonicalRecordInvoicePaymentPayload({
          orgId: ORG_ID,
          invoiceId: INV_ID,
          paymentMethod: "cash",
          amount: 50,
          paymentDate: "2026-11-30",
          currency: badCurrency,
        })
      ).toThrow(/INVALID_CURRENCY/);
    }
  });

  it("enforces SQL validation order & requires authoritative currency across USD, JPY, KWD, and CLF (F006-P2-01, F006-P2-05)", () => {
    expect(
      sha256HexSync(buildCanonicalIssueInvoicePayload({ orgId: ORG_ID, invoiceId: INV_ID }))
    ).toBe(
      sha256HexSync(buildCanonicalIssueInvoicePayload({ orgId: ORG_ID.toUpperCase(), invoiceId: INV_ID }))
    );

    expect(
      buildCanonicalCancelInvoicePayload({ orgId: ORG_ID, invoiceId: INV_ID, reason: "  Duplicate  " })
    ).toBe(
      buildCanonicalCancelInvoicePayload({ orgId: ORG_ID, invoiceId: INV_ID, reason: "Duplicate" })
    );

    expect(
      buildCanonicalReverseInvoicePaymentPayload({ orgId: ORG_ID, paymentId: PAY_ID, reason: "  Bounced check " })
    ).toBe(
      buildCanonicalReverseInvoicePaymentPayload({ orgId: ORG_ID, paymentId: PAY_ID, reason: "Bounced check" })
    );

    // Unpaid create_expense zeroes settlement fields regardless of stray inputs
    const unpaid1 = computeCreateExpenseHashSync({
      orgId: ORG_ID,
      title: "  Office Rent ",
      categoryId: CAT_ID,
      netAmount: 100,
      taxAmount: 15,
      expenseDate: "2026-11-30",
      paymentStatus: "unpaid",
      paymentDate: "2026-11-30",
      paymentMethod: "cash",
      currency: "USD",
    });
    const unpaid2 = computeCreateExpenseHashSync({
      orgId: ORG_ID,
      title: "Office Rent",
      categoryId: CAT_ID,
      netAmount: 100,
      taxAmount: 15,
      expenseDate: "2026-11-30",
      paymentStatus: "unpaid",
      currency: "USD",
    });
    expect(unpaid1).toBe(unpaid2);

    // Table-driven expense currency precision verification matching F006-P2-05 contract table
    const expensePrecisionCases: Array<{
      currency: string;
      netAmount: number;
      taxAmount: number;
      valid: boolean;
      expectedNet?: string;
      expectedTax?: string;
    }> = [
      { currency: "JPY", netAmount: 1500.4, taxAmount: 0, valid: false },
      { currency: "JPY", netAmount: 1500, taxAmount: 0, valid: true, expectedNet: '"net_amount": "1500.0000"', expectedTax: '"tax_amount": "0.0000"' },
      { currency: "USD", netAmount: 10.005, taxAmount: 0, valid: false },
      { currency: "USD", netAmount: 10, taxAmount: 1.005, valid: false },
      { currency: "USD", netAmount: 10.0, taxAmount: 0, valid: true, expectedNet: '"net_amount": "10.0000"', expectedTax: '"tax_amount": "0.0000"' },
      { currency: "KWD", netAmount: 10.123, taxAmount: 0.5, valid: true, expectedNet: '"net_amount": "10.1230"', expectedTax: '"tax_amount": "0.5000"' },
      { currency: "KWD", netAmount: 10.1234, taxAmount: 0, valid: false },
      { currency: "CLF", netAmount: 10.1234, taxAmount: 0.0001, valid: true, expectedNet: '"net_amount": "10.1234"', expectedTax: '"tax_amount": "0.0001"' },
      { currency: "CLF", netAmount: 10.12345, taxAmount: 0, valid: false },
    ];

    for (const c of expensePrecisionCases) {
      if (!c.valid) {
        expect(() =>
          buildCanonicalCreateExpensePayload({
            orgId: ORG_ID,
            title: "Precision Item",
            categoryId: CAT_ID,
            netAmount: c.netAmount,
            taxAmount: c.taxAmount,
            expenseDate: "2026-11-30",
            paymentStatus: "paid",
            paymentDate: "2026-11-30",
            paymentMethod: "bank_transfer",
            referenceNo: "BT-1",
            currency: c.currency,
          })
        ).toThrow(/DECIMAL_PRECISION_EXCEEDED/);

        expect(() =>
          buildCanonicalCorrectPaidExpensePayload({
            orgId: ORG_ID,
            expenseId: EXP_ID,
            reason: "Precision fix",
            title: "Precision Item",
            categoryId: CAT_ID,
            netAmount: c.netAmount,
            taxAmount: c.taxAmount,
            expenseDate: "2026-11-29",
            paymentDate: "2026-11-30",
            paymentMethod: "card",
            referenceNo: "CH-1",
            currency: c.currency,
          })
        ).toThrow(/DECIMAL_PRECISION_EXCEEDED/);
      } else {
        const created = buildCanonicalCreateExpensePayload({
          orgId: ORG_ID,
          title: "Precision Item",
          categoryId: CAT_ID,
          netAmount: c.netAmount,
          taxAmount: c.taxAmount,
          expenseDate: "2026-11-30",
          paymentStatus: "paid",
          paymentDate: "2026-11-30",
          paymentMethod: "bank_transfer",
          referenceNo: "BT-1",
          currency: c.currency,
        });
        expect(created).toContain(c.expectedNet!);
        expect(created).toContain(c.expectedTax!);

        const corrected = buildCanonicalCorrectPaidExpensePayload({
          orgId: ORG_ID,
          expenseId: EXP_ID,
          reason: "Precision fix",
          title: "Precision Item",
          categoryId: CAT_ID,
          netAmount: c.netAmount,
          taxAmount: c.taxAmount,
          expenseDate: "2026-11-29",
          paymentDate: "2026-11-30",
          paymentMethod: "card",
          referenceNo: "CH-1",
          currency: c.currency,
        });
        expect(corrected).toContain(c.expectedNet!);
        expect(corrected).toContain(c.expectedTax!);
      }
    }

    // Missing or unsupported currency must fail explicitly across expense canonical builders
    for (const badCurrency of ["", "   ", "ZZZ", "INVALID", undefined as unknown as string]) {
      expect(() =>
        buildCanonicalCreateExpensePayload({
          orgId: ORG_ID,
          title: "Item",
          categoryId: CAT_ID,
          netAmount: 10,
          taxAmount: 0,
          expenseDate: "2026-11-30",
          paymentStatus: "unpaid",
          currency: badCurrency,
        })
      ).toThrow(/INVALID_CURRENCY/);

      expect(() =>
        buildCanonicalCorrectPaidExpensePayload({
          orgId: ORG_ID,
          expenseId: EXP_ID,
          reason: "Audit fix",
          title: "Item",
          categoryId: CAT_ID,
          netAmount: 10,
          taxAmount: 0,
          expenseDate: "2026-11-29",
          paymentDate: "2026-11-30",
          paymentMethod: "cash",
          currency: badCurrency,
        })
      ).toThrow(/INVALID_CURRENCY/);
    }

    // Invalid title, non-positive netAmount, negative taxAmount, paid missing non-cash ref
    expect(() =>
      buildCanonicalCreateExpensePayload({
        orgId: ORG_ID,
        title: "   ",
        categoryId: CAT_ID,
        netAmount: 10,
        expenseDate: "2026-11-30",
        paymentStatus: "unpaid",
        currency: "USD",
      })
    ).toThrow(/INVALID_EXPENSE_TITLE/);

    expect(() =>
      buildCanonicalCreateExpensePayload({
        orgId: ORG_ID,
        title: "Item",
        categoryId: CAT_ID,
        netAmount: 0,
        expenseDate: "2026-11-30",
        paymentStatus: "unpaid",
        currency: "USD",
      })
    ).toThrow(/INVALID_FINANCIAL_AMOUNT/);

    expect(() =>
      buildCanonicalCreateExpensePayload({
        orgId: ORG_ID,
        title: "Item",
        categoryId: CAT_ID,
        netAmount: 10,
        taxAmount: Number.NaN,
        expenseDate: "2026-11-30",
        paymentStatus: "unpaid",
        currency: "USD",
      })
    ).toThrow(/INVALID_FINANCIAL_AMOUNT/);

    expect(() =>
      buildCanonicalCreateExpensePayload({
        orgId: ORG_ID,
        title: "Item",
        categoryId: CAT_ID,
        netAmount: 10,
        expenseDate: "2026-11-30",
        paymentStatus: "paid",
        paymentDate: "2026-11-30",
        paymentMethod: "card",
        referenceNo: "  ",
        currency: "USD",
      })
    ).toThrow(/PAYMENT_REFERENCE_REQUIRED/);

    expect(
      buildCanonicalMarkExpensePaidPayload({
        orgId: ORG_ID,
        expenseId: EXP_ID,
        paymentDate: "2026-11-30",
        paymentMethod: "cash",
        referenceNo: "   ",
      })
    ).toBe(
      buildCanonicalMarkExpensePaidPayload({
        orgId: ORG_ID,
        expenseId: EXP_ID,
        paymentDate: "2026-11-30",
        paymentMethod: "cash",
        referenceNo: null,
      })
    );

    expect(
      buildCanonicalVoidExpensePayload({ orgId: ORG_ID, expenseId: EXP_ID, reason: " Wrong entry " })
    ).toContain('"reason": "Wrong entry"');

    // Enforces NUMERIC(14,4) expense sum overflow, non-cash payment ref & positive payment bounds
    expect(() =>
      buildCanonicalCreateExpensePayload({
        orgId: ORG_ID,
        title: "Overflow Total",
        categoryId: CAT_ID,
        netAmount: 9999999999,
        taxAmount: 1,
        expenseDate: "2026-11-30",
        paymentStatus: "unpaid",
        currency: "USD",
      })
    ).toThrow(/INVALID_FINANCIAL_AMOUNT/);

    expect(() =>
      buildCanonicalRecordInvoicePaymentPayload({
        orgId: ORG_ID,
        invoiceId: INV_ID,
        paymentMethod: "cash",
        amount: 0,
        paymentDate: "2026-11-30",
        currency: "USD",
      })
    ).toThrow(/INVALID_FINANCIAL_AMOUNT/);

    expect(() =>
      buildCanonicalRecordInvoicePaymentPayload({
        orgId: ORG_ID,
        invoiceId: INV_ID,
        paymentMethod: "card",
        amount: 50,
        paymentDate: "2026-11-30",
        referenceNo: "  ",
        currency: "USD",
      })
    ).toThrow(/PAYMENT_REFERENCE_REQUIRED/);

    expect(() =>
      buildCanonicalMarkExpensePaidPayload({
        orgId: ORG_ID,
        expenseId: EXP_ID,
        paymentDate: "2026-11-30",
        paymentMethod: "bank_transfer",
        referenceNo: null,
      })
    ).toThrow(/PAYMENT_REFERENCE_REQUIRED/);

    // Rejects malformed UUIDs, impossible calendar dates, non-integer sortOrder, and preserves max BigInt scale4 formatting
    expect(() =>
      buildCanonicalIssueInvoicePayload({ orgId: "not-a-uuid", invoiceId: INV_ID })
    ).toThrow(/INVALID_UUID/);

    expect(() =>
      buildCanonicalCreateInvoicePayload({
        orgId: ORG_ID,
        customerId: CUST_ID,
        issueDate: "2026-02-30",
        dueDate: "2026-03-10",
        items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
      })
    ).toThrow(/INVALID_CALENDAR_DATE/);

    expect(() =>
      buildCanonicalCreateExpensePayload({
        orgId: ORG_ID,
        title: "Bad Date Expense",
        categoryId: CAT_ID,
        netAmount: 10,
        expenseDate: "2026-04-31",
        paymentStatus: "unpaid",
        currency: "USD",
      })
    ).toThrow(/INVALID_CALENDAR_DATE/);

    expect(() =>
      buildCanonicalCreateInvoicePayload({
        orgId: ORG_ID,
        customerId: CUST_ID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        items: [{ sortOrder: 1.5, description: "Item", quantity: 1, unitPrice: 10 }],
      })
    ).toThrow(/INVALID_SORT_ORDER/);

    expect(
      buildCanonicalRecordInvoicePaymentPayload({
        orgId: ORG_ID,
        invoiceId: INV_ID,
        paymentMethod: "cash",
        amount: 9999999999.9999,
        paymentDate: "2026-11-30",
        currency: "CLF",
      })
    ).toContain('"amount": "9999999999.9999"');

    // Reference normalization trims outer whitespace without folding case or stripping separators
    const refTrimA = computeRecordInvoicePaymentHashSync({
      orgId: ORG_ID,
      invoiceId: INV_ID,
      paymentMethod: "card",
      amount: 25,
      paymentDate: "2026-11-30",
      referenceNo: "  TX-100  ",
      currency: "USD",
    });
    const refTrimB = computeRecordInvoicePaymentHashSync({
      orgId: ORG_ID,
      invoiceId: INV_ID,
      paymentMethod: "card",
      amount: 25,
      paymentDate: "2026-11-30",
      referenceNo: "TX-100",
      currency: "USD",
    });
    const refLower = computeRecordInvoicePaymentHashSync({
      orgId: ORG_ID,
      invoiceId: INV_ID,
      paymentMethod: "card",
      amount: 25,
      paymentDate: "2026-11-30",
      referenceNo: "tx-100",
      currency: "USD",
    });
    const refNoDash = computeRecordInvoicePaymentHashSync({
      orgId: ORG_ID,
      invoiceId: INV_ID,
      paymentMethod: "card",
      amount: 25,
      paymentDate: "2026-11-30",
      referenceNo: "TX100",
      currency: "USD",
    });
    expect(refTrimA).toBe(refTrimB);
    expect(refTrimA).not.toBe(refLower);
    expect(refTrimA).not.toBe(refNoDash);
  });
});
