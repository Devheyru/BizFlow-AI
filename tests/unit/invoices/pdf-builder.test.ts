import { describe, it, expect } from "vitest";
import { SUPPORTED_ISO_4217_CURRENCIES } from "@/lib/invoices/financial-calc";
import { buildInvoicePdfBuffer, escapePdfLiteral } from "@/lib/invoices/pdf-builder";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { InvoiceDetail } from "@/types/invoices";

function makeBaseDetail(overrides?: Partial<InvoiceDetail>): InvoiceDetail {
  const base: InvoiceDetail = {
    invoice: {
      id: "11111111-1111-4111-8111-111111111111",
      organizationId: "org-1",
      invoiceNumber: "INV-20261206-0001",
      customerId: "cust-1",
      customerNameSnapshot: "Alpha Retail LLC",
      customerEmailSnapshot: "ap@alpharetail.com",
      customerPhoneSnapshot: "+1-555-234-5678",
      issueDate: "2026-12-01",
      dueDate: "2026-12-15",
      status: "partially_paid",
      isOverdue: false,
      currency: "USD",
      taxName: "VAT",
      taxRate: 15,
      isTaxInclusive: false,
      isTaxExempt: false,
      subtotal: 200,
      invoiceDiscountAmount: 10,
      taxableAmount: 190,
      taxAmount: 28.5,
      totalAmount: 218.5,
      paidAmount: 100,
      outstandingBalance: 118.5,
      notes: "Thank you for your prompt settlement.",
      paymentInstructions: "ACH Routing 021000021 / Account 99887766",
      issuedAt: "2026-12-01T10:00:00Z",
      issuedBy: "user-1",
      paidAt: null,
      cancelledAt: null,
      cancelledBy: null,
      cancellationReason: null,
      createdBy: "user-1",
      createdAt: "2026-12-01T09:00:00Z",
      updatedAt: "2026-12-02T12:00:00Z",
    },
    organization: {
      id: "org-1",
      name: "Acme Wholesale Supply",
      address: "450 Market St, Suite 300\nSan Francisco, CA 94105",
      phone: "+1-415-555-0199",
      email: "billing@acmewholesale.com",
      taxId: "US-EIN-94-1234567",
      currency: "USD",
      timezone: "America/Los_Angeles",
    },
    items: [
      {
        id: "item-1",
        sortOrder: 0,
        productId: "prod-1",
        skuSnapshot: "WIDGET-PRO",
        unitOfMeasureSnapshot: "piece",
        description: "Industrial Widget Pro",
        quantity: 2,
        unitPrice: 100,
        lineDiscountAmount: 0,
        allocatedInvoiceDisc: 10,
        isTaxable: true,
        taxableAmount: 190,
        allocatedTaxAmount: 28.5,
        totalPrice: 218.5,
      },
    ],
    payments: [
      {
        id: "pay-1",
        paymentNumber: "IPAY-20261202-0001",
        paymentMethod: "bank_transfer",
        amount: 100,
        balanceAfterPayment: 118.5,
        paymentDate: "2026-12-02",
        referenceNo: "WIRE-8821",
        notes: "Initial installment",
        status: "recorded",
        reversedAt: null,
        reversedBy: null,
        reversalReason: null,
        createdBy: "user-1",
        createdAt: "2026-12-02T12:00:00Z",
      },
    ],
  };

  return {
    ...base,
    ...overrides,
  };
}

function assertValidXrefAndTrailer(pdfBuffer: Buffer): void {
  const raw = pdfBuffer.toString("latin1");
  expect(raw.startsWith("%PDF-1.4\n")).toBe(true);
  expect(raw.endsWith("%%EOF\n")).toBe(true);

  const startXrefMatch = raw.match(/startxref\n(\d+)\n%%EOF\n$/);
  expect(startXrefMatch).not.toBeNull();
  const xrefOffset = Number(startXrefMatch![1]);
  expect(raw.slice(xrefOffset, xrefOffset + 4)).toBe("xref");

  const xrefBlock = raw.slice(xrefOffset);
  const entryRegex = /^(\d{10}) 00000 n $/gm;
  const offsets: number[] = [];
  let match: RegExpExecArray | null = null;
  while ((match = entryRegex.exec(xrefBlock)) !== null) {
    offsets.push(Number(match[1]));
  }
  expect(offsets.length).toBeGreaterThanOrEqual(7);
  offsets.forEach((offset, index) => {
    const objId = index + 1;
    expect(raw.slice(offset, offset + `${objId} 0 obj`.length)).toBe(
      `${objId} 0 obj`
    );
  });
}

describe("PDF 1.4 Deterministic Invoice Builder (T048, FR-036, FR-037, NFR-003, SEC-010)", () => {
  it("produces deterministic valid PDF 1.4 binary with verified xref offsets and all persisted fields", () => {
    const detail = makeBaseDetail();
    const bufA = buildInvoicePdfBuffer(detail);
    const bufB = buildInvoicePdfBuffer(detail);

    expect(Buffer.isBuffer(bufA)).toBe(true);
    expect(bufA.equals(bufB)).toBe(true);
    assertValidXrefAndTrailer(bufA);

    const text = bufA.toString("latin1");
    expect(text).toContain("Acme Wholesale Supply");
    expect(text).toContain("US-EIN-94-1234567");
    expect(text).toContain("billing@acmewholesale.com");
    expect(text).toContain("INV-20261206-0001");
    expect(text).toContain("Alpha Retail LLC");
    expect(text).toContain("ap@alpharetail.com");
    expect(text).toContain("+1-555-234-5678");
    expect(text).toContain("Industrial Widget Pro");
    expect(text).toContain("WIDGET-PRO");
    expect(text).toContain("$200.00");
    expect(text).toContain("-$10.00");
    expect(text).toContain("$190.00");
    expect(text).toContain("VAT \\(15%\\)");
    expect(text).toContain("$28.50");
    expect(text).toContain("$218.50");
    expect(text).toContain("$100.00");
    expect(text).toContain("$118.50");
    expect(text).toContain("IPAY-20261202-0001");
    expect(text).toContain("ACH Routing 021000021 / Account 99887766");
  });

  it("handles 105 line items across multiple pages well within < 2s NFR-003 SLA", () => {
    const base = makeBaseDetail();
    const manyItems = Array.from({ length: 105 }, (_, i) => ({
      id: `item-${i + 1}`,
      sortOrder: i,
      productId: `prod-${i + 1}`,
      skuSnapshot: `SKU-${String(i + 1).padStart(3, "0")}`,
      unitOfMeasureSnapshot: "unit",
      description: `Bulk Component Item #${i + 1} with wrapped specification text`,
      quantity: 1,
      unitPrice: 10,
      lineDiscountAmount: 0,
      allocatedInvoiceDisc: 0,
      isTaxable: true,
      taxableAmount: 10,
      allocatedTaxAmount: 1,
      totalPrice: 11,
    }));

    const start = performance.now();
    const pdf = buildInvoicePdfBuffer({
      ...base,
      invoice: {
        ...base.invoice,
        subtotal: 1050,
        invoiceDiscountAmount: 0,
        taxableAmount: 1050,
        taxAmount: 105,
        totalAmount: 1155,
        paidAmount: 0,
        outstandingBalance: 1155,
      },
      items: manyItems,
      payments: [],
    });
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(2000);
    assertValidXrefAndTrailer(pdf);

    const text = pdf.toString("latin1");
    const countMatch = text.match(/\/Type \/Pages \/Kids \[[^\]]+\] \/Count (\d+)/);
    expect(countMatch).not.toBeNull();
    const pageCount = Number(countMatch![1]);
    expect(pageCount).toBeGreaterThanOrEqual(4);
    expect(text).toContain(`Page 1 of ${pageCount}`);
    expect(text).toContain(`Page ${pageCount} of ${pageCount}`);
    expect(text).toContain("Bulk Component Item #105");
  });

  it("escapes PDF literal operators and sanitizes injection payloads cleanly (SEC-011)", () => {
    const malicious = `Widget ) Tj ET /JavaScript << /JS (alert\\1) >>\r\n%PDF-1.7`;
    const escaped = escapePdfLiteral(malicious);

    // Every backslash and parenthesis must be escaped; newlines stripped from literal lines
    expect(escaped).not.toContain("\n");
    expect(escaped).not.toContain("\r");
    expect(escaped).toContain("\\)");
    expect(escaped).toContain("\\(");
    expect(escaped).toContain("\\\\");

    const base = makeBaseDetail();
    const pdf = buildInvoicePdfBuffer({
      ...base,
      invoice: {
        ...base.invoice,
        customerNameSnapshot: malicious,
        notes: "Pay by (Cash) \\ Wire\nNext line ) Tj",
      },
    });
    assertValidXrefAndTrailer(pdf);

    const raw = pdf.toString("latin1");
    // Must never emit a root/dictionary /JavaScript object outside literal (...) Tj strings,
    // and the escaped literal preserves \) and \( without closing the string prematurely.
    expect(raw).not.toContain("\n/JavaScript");
    expect(raw).toContain("\\) Tj ET /JavaScript");
    expect(raw).toContain("\\(alert\\\\1\\)");
  });

  it("never leaks product_costs or unit_cost even if untrusted runtime properties exist (SEC-010)", () => {
    const detail = makeBaseDetail();
    const poisonedDetail = {
      ...detail,
      product_costs: [{ unit_cost: 777666.55 }],
      items: detail.items.map((item) => ({
        ...item,
        unitCost: 888999.12,
        unit_cost: 888999.12,
        product_costs: { unit_cost: 777666.55 },
      })),
    } as unknown as InvoiceDetail;

    const raw = buildInvoicePdfBuffer(poisonedDetail).toString("latin1");
    expect(raw).not.toContain("888999");
    expect(raw).not.toContain("777666");
    expect(raw).not.toContain("unit_cost");
    expect(raw).not.toContain("product_costs");
  });

  it("respects currency exponents (JPY 0-dec, KWD 3-dec), draft/cancelled watermarks, and payment history opt-out", () => {
    const base = makeBaseDetail();
    const jpyPdf = buildInvoicePdfBuffer(
      {
        ...base,
        invoice: {
          ...base.invoice,
          status: "draft",
          invoiceNumber: null,
          currency: "JPY",
          totalAmount: 1235,
          outstandingBalance: 1235,
          paidAmount: 0,
        },
        payments: [],
      },
      { includeDraftWatermark: true }
    );
    const jpyRaw = jpyPdf.toString("latin1");
    assertValidXrefAndTrailer(jpyPdf);
    expect(jpyRaw).toContain("(DRAFT) Tj");
    expect(jpyRaw).toContain("Currency: JPY");
    expect(jpyRaw).toContain("\\2451,235");

    const kwdPdf = buildInvoicePdfBuffer(
      {
        ...base,
        invoice: {
          ...base.invoice,
          status: "cancelled",
          cancellationReason: "Duplicate order",
          currency: "KWD",
          totalAmount: 12.345,
          outstandingBalance: 12.345,
          paidAmount: 0,
        },
      },
      { includePaymentHistory: false }
    );
    const kwdRaw = kwdPdf.toString("latin1");
    assertValidXrefAndTrailer(kwdPdf);
    expect(kwdRaw).toContain("(CANCELLED) Tj");
    expect(kwdRaw).toContain("Duplicate order");
    expect(kwdRaw).toContain("12.345");
    expect(kwdRaw).not.toContain("IPAY-20261202-0001");
  });

  it("reproduces PostgreSQL symmetric decimal rounding (1.0050, 2.6750, 1.2345, 1234.5000), exact line-discount accumulation, 4-decimal unit prices, and rejects malformed inputs", () => {
    const base = makeBaseDetail();

    // USD 1.0050 -> $1.01 & 2.6750 -> $2.68 + 4-decimal unit prices + 3 line discounts summing to 1.0050 -> -$1.01
    const usdBoundaryDetail: InvoiceDetail = {
      ...base,
      invoice: {
        ...base.invoice,
        currency: "USD",
        taxName: "VAT",
        taxRate: 10,
        subtotal: 3.68,
        invoiceDiscountAmount: 1.005,
        taxableAmount: 2.675,
        taxAmount: 1.005,
        totalAmount: 2.675,
        paidAmount: 1.005,
        outstandingBalance: 1.675,
      },
      items: [
        {
          id: "i-1",
          sortOrder: 0,
          productId: null,
          skuSnapshot: null,
          unitOfMeasureSnapshot: "piece",
          description: "4-dec Item A",
          quantity: 1,
          unitPrice: 1.005,
          lineDiscountAmount: 0.335,
          allocatedInvoiceDisc: 0,
          isTaxable: true,
          taxableAmount: 1.005,
          allocatedTaxAmount: 1.005,
          totalPrice: 2.675,
        },
        {
          id: "i-2",
          sortOrder: 1,
          productId: null,
          skuSnapshot: null,
          unitOfMeasureSnapshot: "piece",
          description: "4-dec Item B",
          quantity: 1,
          unitPrice: 2.675,
          lineDiscountAmount: 0.335,
          allocatedInvoiceDisc: 0,
          isTaxable: false,
          taxableAmount: 0,
          allocatedTaxAmount: 0,
          totalPrice: 2.34,
        },
        {
          id: "i-3",
          sortOrder: 2,
          productId: null,
          skuSnapshot: null,
          unitOfMeasureSnapshot: "piece",
          description: "4-dec Item C",
          quantity: 1,
          unitPrice: 1.005,
          lineDiscountAmount: 0.335,
          allocatedInvoiceDisc: 0,
          isTaxable: false,
          taxableAmount: 0,
          allocatedTaxAmount: 0,
          totalPrice: 0.67,
        },
      ],
      payments: [
        {
          ...base.payments[0]!,
          amount: 1.005,
          balanceAfterPayment: 2.675,
        },
      ],
    };

    const usdPdf = buildInvoicePdfBuffer(usdBoundaryDetail, {
      exactDecimals: {
        subtotal: "3.6800",
        invoiceDiscountAmount: "1.0050",
        taxableAmount: "2.6750",
        taxAmount: "1.0050",
        totalAmount: "2.6750",
        paidAmount: "1.0050",
        outstandingBalance: "1.6750",
        itemsById: {
          "i-1": { unitPrice: "1.0050", lineDiscountAmount: "0.3350", allocatedTaxAmount: "1.0050", totalPrice: "2.6750" },
          "i-2": { unitPrice: "2.6750", lineDiscountAmount: "0.3350", totalPrice: "2.3400" },
          "i-3": { unitPrice: "1.0050", lineDiscountAmount: "0.3350", totalPrice: "0.6700" },
        },
        paymentsById: {
          [base.payments[0]!.id]: { amount: "1.0050", balanceAfterPayment: "2.6750" },
        },
      },
    });
    assertValidXrefAndTrailer(usdPdf);
    const usdRaw = usdPdf.toString("latin1");
    expect(usdRaw).toContain("($1.01)");
    expect(usdRaw).toContain("(-$1.01)");
    expect(usdRaw).toContain("($2.68)");
    expect(usdRaw).toContain("($1.68)");
    expect(usdRaw).not.toContain("($1.00)");
    expect(usdRaw).not.toContain("($2.67)");

    // KWD 1.2345 -> KWD 1.235
    const kwdBoundaryRaw = buildInvoicePdfBuffer(
      {
        ...base,
        invoice: {
          ...base.invoice,
          currency: "KWD",
          totalAmount: 1.2345,
          outstandingBalance: 1.2345,
          paidAmount: 0,
        },
        payments: [],
      },
      { exactDecimals: { totalAmount: "1.2345", outstandingBalance: "1.2345" } }
    ).toString("latin1");
    expect(kwdBoundaryRaw).toContain("(KWD 1.235)");
    expect(kwdBoundaryRaw).not.toContain("1.234");

    // JPY 1234.5000 -> ¥1,235
    const jpyBoundaryRaw = buildInvoicePdfBuffer(
      {
        ...base,
        invoice: {
          ...base.invoice,
          currency: "JPY",
          totalAmount: 1234.5,
          outstandingBalance: 1234.5,
          paidAmount: 0,
        },
        payments: [],
      },
      { exactDecimals: { totalAmount: "1234.5000", outstandingBalance: "1234.5000" } }
    ).toString("latin1");
    expect(jpyBoundaryRaw).toContain("(\\2451,235)");
    expect(jpyBoundaryRaw).not.toContain("1,234");

    // Negative test: malformed numeric input throws rather than rendering $0.00
    expect(() =>
      buildInvoicePdfBuffer({
        ...base,
        invoice: {
          ...base.invoice,
          totalAmount: Number.NaN,
        },
      })
    ).toThrow();
  });

  it("renders INR, KRW, VND, PHP and all 45 supported currencies in PDF without '?' symbol replacement", () => {
    const base = makeBaseDetail();
    const cleanInvoiceBase = {
      ...base,
      invoice: {
        ...base.invoice,
        customerNameSnapshot: "Alpha Client",
        notes: "Standard settlement",
        paymentInstructions: "Bank Wire",
      },
      items: [
        {
          ...base.items[0]!,
          description: "Standard Product",
        },
      ],
      payments: [],
    };

    const targetCases: Array<{
      currency: string;
      amount: string;
      expected: string;
      negativeExpected: string;
    }> = [
      {
        currency: "INR",
        amount: "1.0000",
        expected: "INR 1.00",
        negativeExpected: "-INR 1,234,567.90",
      },
      {
        currency: "KRW",
        amount: "1000.0000",
        expected: "KRW 1,000",
        negativeExpected: "-KRW 1,235",
      },
      {
        currency: "VND",
        amount: "1000.0000",
        expected: "VND 1,000",
        negativeExpected: "-VND 1,235",
      },
      {
        currency: "PHP",
        amount: "1.0000",
        expected: "PHP 1.00",
        negativeExpected: "-PHP 1,234,567.90",
      },
    ];

    for (const tc of targetCases) {
      const pdf = buildInvoicePdfBuffer(
        {
          ...cleanInvoiceBase,
          invoice: {
            ...cleanInvoiceBase.invoice,
            currency: tc.currency,
            invoiceDiscountAmount: 1234567.895,
            totalAmount: Number(tc.amount),
            outstandingBalance: Number(tc.amount),
            paidAmount: 0,
          },
          items: [
            {
              ...cleanInvoiceBase.items[0]!,
              unitPrice: Number(tc.amount),
              totalPrice: Number(tc.amount),
            },
          ],
        },
        {
          exactDecimals: {
            invoiceDiscountAmount:
              tc.currency === "INR" || tc.currency === "PHP"
                ? "1234567.8950"
                : "1234.5000",
            totalAmount: tc.amount,
            outstandingBalance: tc.amount,
          },
        }
      );
      assertValidXrefAndTrailer(pdf);
      const raw = pdf.toString("latin1");
      expect(raw).not.toContain("?");
      expect(raw).toContain(`(${escapePdfLiteral(tc.expected)})`);
      expect(raw).toContain(`(${escapePdfLiteral(tc.negativeExpected)})`);
    }

    const currencies = Array.from(SUPPORTED_ISO_4217_CURRENCIES);
    expect(currencies).toHaveLength(45);
    for (const code of currencies) {
      const expectedTotal = formatExactCurrency("1234567.8950", code);
      const pdf = buildInvoicePdfBuffer(
        {
          ...cleanInvoiceBase,
          invoice: {
            ...cleanInvoiceBase.invoice,
            currency: code,
            totalAmount: 1234567.895,
            outstandingBalance: 1234567.895,
            paidAmount: 0,
          },
        },
        {
          exactDecimals: {
            totalAmount: "1234567.8950",
            outstandingBalance: "1234567.8950",
          },
        }
      );
      const raw = pdf.toString("latin1");
      expect(raw).not.toContain("?");
      expect(raw).toContain(`(${escapePdfLiteral(expectedTotal)})`);
    }
  });
});
