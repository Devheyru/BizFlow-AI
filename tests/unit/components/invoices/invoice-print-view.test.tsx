import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { InvoicePrintView } from "@/components/invoices/invoice-print-view";
import { buildInvoicePdfBuffer, escapePdfLiteral } from "@/lib/invoices/pdf-builder";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { InvoiceDetail } from "@/types/invoices";

describe("InvoicePrintView Component Unit Tests (T049, FR-036, FR-037)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const detail: InvoiceDetail = {
    invoice: {
      id: "11111111-1111-4111-8111-111111111111",
      organizationId: "org-1",
      invoiceNumber: "INV-20261206-0001",
      customerId: "cust-1",
      customerNameSnapshot: "Alpha Retail",
      customerEmailSnapshot: "alpha@retail.com",
      customerPhoneSnapshot: "+1-555-111-2222",
      issueDate: "2026-12-01",
      dueDate: "2026-12-15",
      status: "issued",
      isOverdue: true,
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
      paidAmount: 50,
      outstandingBalance: 168.5,
      notes: "Thank you for your business",
      paymentInstructions: "Wire to ACME Corp",
      issuedAt: "2026-12-01T10:00:00Z",
      issuedBy: "u1",
      paidAt: null,
      cancelledAt: null,
      cancelledBy: null,
      cancellationReason: null,
      createdBy: "u1",
      createdAt: "2026-12-01T09:00:00Z",
      updatedAt: "2026-12-01T10:00:00Z",
    },
    organization: {
      id: "org-1",
      name: "Acme Wholesale Co",
      address: "100 Main St, Austin TX",
      phone: "+1-555-000-1111",
      email: "billing@acme.com",
      taxId: "US-TAX-99",
      currency: "USD",
      timezone: "UTC",
    },
    items: [
      {
        id: "item-1",
        sortOrder: 0,
        productId: "prod-1",
        skuSnapshot: "SKU-WIDGET",
        unitOfMeasureSnapshot: "piece",
        description: "Precision Widget",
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
        paymentMethod: "card",
        amount: 50,
        balanceAfterPayment: 168.5,
        paymentDate: "2026-12-02",
        referenceNo: "AUTH-991",
        notes: null,
        status: "recorded",
        reversedAt: null,
        reversedBy: null,
        reversalReason: null,
        createdBy: "u1",
        createdAt: "2026-12-02T10:00:00Z",
      },
    ],
  };

  it("renders organization metadata, customer snapshot, lines, tax, balances, and calls window.print()", () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const onClose = vi.fn();

    render(
      <InvoicePrintView
        detail={detail}
        canViewPayments={true}
        onClose={onClose}
      />
    );

    expect(screen.getByText("Acme Wholesale Co")).toBeDefined();
    expect(screen.getByText(/US-TAX-99/)).toBeDefined();
    expect(screen.getByText("Alpha Retail")).toBeDefined();
    expect(screen.getByText("alpha@retail.com")).toBeDefined();
    expect(screen.getByText("+1-555-111-2222")).toBeDefined();
    expect(screen.getByText("Precision Widget")).toBeDefined();
    expect(screen.getByText(/VAT \(15%\)/)).toBeDefined();
    expect(screen.getByText("$190.00")).toBeDefined();
    expect(screen.getAllByText("$168.50").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("IPAY-20261202-0001")).toBeDefined();
    expect(screen.getByText("Thank you for your business")).toBeDefined();
    expect(screen.getByText("Wire to ACME Corp")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /^Print$/i }));
    expect(printSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Close invoice print preview" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides payment history when canViewPayments=false and shows draft/cancelled banners accurately", () => {
    const { rerender } = render(
      <InvoicePrintView
        detail={{
          ...detail,
          invoice: {
            ...detail.invoice,
            status: "draft",
            invoiceNumber: null,
          },
        }}
        canViewPayments={false}
      />
    );

    expect(screen.getByText(/DRAFT PREVIEW/i)).toBeDefined();
    expect(screen.queryByText("IPAY-20261202-0001")).toBeNull();

    rerender(
      <InvoicePrintView
        detail={{
          ...detail,
          invoice: {
            ...detail.invoice,
            status: "cancelled",
            cancellationReason: "Customer withdrew PO",
          },
        }}
        canViewPayments={false}
      />
    );

    expect(screen.getByText(/CANCELLED INVOICE/i)).toBeDefined();
    expect(screen.getByText("Customer withdrew PO")).toBeDefined();
  });

  it("matches PDF symmetric rounding across USD (1.0050, 2.6750), KWD (1.2345), JPY (1234.5000) and cumulative line discounts", () => {
    const boundaryUsdDetail: InvoiceDetail = {
      ...detail,
      invoice: {
        ...detail.invoice,
        currency: "USD",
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
          id: "b-1",
          sortOrder: 0,
          productId: null,
          skuSnapshot: null,
          unitOfMeasureSnapshot: "piece",
          description: "Boundary Line 1",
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
          id: "b-2",
          sortOrder: 1,
          productId: null,
          skuSnapshot: null,
          unitOfMeasureSnapshot: "piece",
          description: "Boundary Line 2",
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
          id: "b-3",
          sortOrder: 2,
          productId: null,
          skuSnapshot: null,
          unitOfMeasureSnapshot: "piece",
          description: "Boundary Line 3",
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
          ...detail.payments[0]!,
          amount: 1.005,
          balanceAfterPayment: 2.675,
        },
      ],
    };

    const { rerender } = render(
      <InvoicePrintView detail={boundaryUsdDetail} canViewPayments={true} />
    );

    expect(screen.getAllByText("$1.01").length).toBeGreaterThanOrEqual(4);
    expect(screen.getAllByText("-$1.01").length).toBe(2); // Line Discounts (incl.) + Invoice Discount
    expect(screen.getAllByText("$2.68").length).toBeGreaterThanOrEqual(4);
    expect(screen.getAllByText("$1.68").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("$1.00")).toBeNull();
    expect(screen.queryByText("$2.67")).toBeNull();

    // KWD 1.2345 -> KWD 1.235
    rerender(
      <InvoicePrintView
        detail={{
          ...detail,
          invoice: {
            ...detail.invoice,
            currency: "KWD",
            subtotal: 1.2345,
            invoiceDiscountAmount: 0,
            taxableAmount: 1.2345,
            taxAmount: 0,
            totalAmount: 1.2345,
            paidAmount: 0,
            outstandingBalance: 1.2345,
          },
          items: [{ ...detail.items[0]!, unitPrice: 1.2345, totalPrice: 1.2345 }],
          payments: [],
        }}
        canViewPayments={false}
      />
    );
    expect(screen.getAllByText("KWD 1.235").length).toBeGreaterThanOrEqual(4);

    // JPY 1234.5000 -> ¥1,235
    rerender(
      <InvoicePrintView
        detail={{
          ...detail,
          invoice: {
            ...detail.invoice,
            currency: "JPY",
            subtotal: 1234.5,
            invoiceDiscountAmount: 0,
            taxableAmount: 1234.5,
            taxAmount: 0,
            totalAmount: 1234.5,
            paidAmount: 0,
            outstandingBalance: 1234.5,
          },
          items: [{ ...detail.items[0]!, unitPrice: 1234.5, totalPrice: 1234.5 }],
          payments: [],
        }}
        canViewPayments={false}
      />
    );
    expect(screen.getAllByText("¥1,235").length).toBeGreaterThanOrEqual(4);
  });

  it("renders INR, KRW, VND, and PHP identically to PDF with zero '?' or unicode symbol drift", () => {
    const cases = [
      { currency: "INR", val: 1.0, expected: "INR 1.00", large: 1234567.895, largeExpected: "INR 1,234,567.90" },
      { currency: "KRW", val: 1000, expected: "KRW 1,000", large: 1234567.5, largeExpected: "KRW 1,234,568" },
      { currency: "VND", val: 1000, expected: "VND 1,000", large: 1234567.5, largeExpected: "VND 1,234,568" },
      { currency: "PHP", val: 1.0, expected: "PHP 1.00", large: 1234567.895, largeExpected: "PHP 1,234,567.90" },
    ];

    const { rerender } = render(
      <InvoicePrintView detail={detail} canViewPayments={false} />
    );

    for (const tc of cases) {
      const caseDetail: InvoiceDetail = {
        ...detail,
        invoice: {
          ...detail.invoice,
          currency: tc.currency,
          subtotal: tc.large,
          invoiceDiscountAmount: tc.val,
          taxableAmount: tc.val,
          taxAmount: 0,
          totalAmount: tc.val,
          paidAmount: 0,
          outstandingBalance: tc.val,
        },
        items: [
          {
            ...detail.items[0]!,
            unitPrice: tc.val,
            lineDiscountAmount: 0,
            allocatedTaxAmount: 0,
            totalPrice: tc.val,
          },
        ],
        payments: [],
      };

      rerender(<InvoicePrintView detail={caseDetail} canViewPayments={false} />);

      const printArea = document.getElementById("invoice-print-area")!;
      expect(printArea.textContent).toContain(tc.expected);
      expect(printArea.textContent).toContain(`-${tc.expected}`);
      expect(printArea.textContent).toContain(tc.largeExpected);
      expect(printArea.textContent).not.toContain("?");

      const pdfRaw = buildInvoicePdfBuffer(caseDetail).toString("latin1");
      expect(pdfRaw).not.toContain("?");
      expect(pdfRaw).toContain(`(${escapePdfLiteral(tc.expected)})`);
      expect(pdfRaw).toContain(`(${escapePdfLiteral(tc.largeExpected)})`);
      expect(formatExactCurrency(tc.val, tc.currency)).toBe(tc.expected);
    }
  });
});
