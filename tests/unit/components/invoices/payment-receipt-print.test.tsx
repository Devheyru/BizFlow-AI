import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { PaymentReceiptPrint } from "@/components/invoices/payment-receipt-print";
import { escapePdfLiteral } from "@/lib/invoices/pdf-builder";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { PaymentReceipt } from "@/types/invoices";

describe("PaymentReceiptPrint Component Unit Tests (T050, FR-038, AC-04)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const baseOrganization = {
    id: "org-1",
    name: "Acme Wholesale Co",
    address: "100 Main St",
    phone: "+1-555-000-1111",
    email: "billing@acme.com",
    taxId: "US-TAX-99",
    currency: "USD",
    timezone: "UTC",
  };

  const baseInvoiceSnapshot = {
    id: "11111111-1111-4111-8111-111111111111",
    invoiceNumber: "INV-20261206-0001",
    issueDate: "2026-12-01",
    dueDate: "2026-12-15",
    totalAmount: 200,
    currency: "USD",
    customerNameSnapshot: "Alpha Retail",
    customerEmailSnapshot: "alpha@retail.com",
    customerPhoneSnapshot: "+1-555-111-2222",
  };

  it("displays IPAY number, method, reference, amount paid, and persisted balance_after_payment snapshot unchanged by later payments", () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const onClose = vi.fn();

    // Payment 1 settled $75 out of $200 => balanceAfterPayment = $125.00
    // Note: even after Payment 2 brings live invoice balance to $0.00, Payment 1 receipt still reads $125.00.
    const receipt1: PaymentReceipt = {
      payment: {
        id: "pay-1",
        paymentNumber: "IPAY-20261202-0001",
        paymentMethod: "card",
        amount: 75,
        balanceAfterPayment: 125,
        paymentDate: "2026-12-02",
        referenceNo: "CARD-4421",
        notes: "Deposit payment",
        status: "recorded",
        reversedAt: null,
        reversedBy: null,
        reversalReason: null,
        createdBy: "u1",
        createdAt: "2026-12-02T10:00:00Z",
      },
      invoice: baseInvoiceSnapshot,
      organization: baseOrganization,
    };

    const { rerender } = render(
      <PaymentReceiptPrint receipt={receipt1} onClose={onClose} />
    );

    expect(screen.getByText("IPAY-20261202-0001")).toBeDefined();
    expect(screen.getByText("Card")).toBeDefined();
    expect(screen.getByText("CARD-4421")).toBeDefined();
    expect(screen.getByText("INV-20261206-0001")).toBeDefined();
    expect(screen.getByText("Alpha Retail")).toBeDefined();
    expect(screen.getByTestId("receipt-amount-paid").textContent).toBe("$75.00");
    expect(screen.getByTestId("receipt-balance-after-payment").textContent).toBe("$125.00");
    expect(screen.getByText("Deposit payment")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /^Print Receipt$/i }));
    expect(printSpy).toHaveBeenCalledTimes(1);

    // Payment 2 settles remaining $125 => balanceAfterPayment = $0.00
    const receipt2: PaymentReceipt = {
      payment: {
        id: "pay-2",
        paymentNumber: "IPAY-20261203-0002",
        paymentMethod: "cash",
        amount: 125,
        balanceAfterPayment: 0,
        paymentDate: "2026-12-03",
        referenceNo: null,
        notes: null,
        status: "recorded",
        reversedAt: null,
        reversedBy: null,
        reversalReason: null,
        createdBy: "u1",
        createdAt: "2026-12-03T11:00:00Z",
      },
      invoice: baseInvoiceSnapshot,
      organization: baseOrganization,
    };

    rerender(<PaymentReceiptPrint receipt={receipt2} onClose={onClose} />);
    expect(screen.getByTestId("receipt-amount-paid").textContent).toBe("$125.00");
    expect(screen.getByTestId("receipt-balance-after-payment").textContent).toBe("$0.00");

    fireEvent.click(screen.getByRole("button", { name: "Close payment receipt" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("prominently marks reversed payments as voided receipts with reversal reason", () => {
    const reversedReceipt: PaymentReceipt = {
      payment: {
        id: "pay-rev",
        paymentNumber: "IPAY-20261204-0003",
        paymentMethod: "bank_transfer",
        amount: 50,
        balanceAfterPayment: 150,
        paymentDate: "2026-12-04",
        referenceNo: "ACH-ERR",
        notes: null,
        status: "reversed",
        reversedAt: "2026-12-04T12:00:00Z",
        reversedBy: "u1",
        reversalReason: "Bank transfer returned",
        createdBy: "u1",
        createdAt: "2026-12-04T11:00:00Z",
      },
      invoice: baseInvoiceSnapshot,
      organization: baseOrganization,
    };

    render(<PaymentReceiptPrint receipt={reversedReceipt} />);
    expect(screen.getByText(/PAYMENT REVERSED \(VOID RECEIPT\)/i)).toBeDefined();
    expect(screen.getByText(/Bank transfer returned/i)).toBeDefined();
    expect(screen.getByTestId("receipt-balance-after-payment").textContent).toBe("$150.00");
  });

  it("formats boundary payment amounts identically to PDF using symmetric decimal rounding (USD, KWD, JPY)", () => {
    const boundaryUsdReceipt: PaymentReceipt = {
      payment: {
        id: "pay-b1",
        paymentNumber: "IPAY-20261206-0010",
        paymentMethod: "card",
        amount: 1.005,
        balanceAfterPayment: 2.675,
        paymentDate: "2026-12-06",
        referenceNo: "BND-1",
        notes: null,
        status: "recorded",
        reversedAt: null,
        reversedBy: null,
        reversalReason: null,
        createdBy: "u1",
        createdAt: "2026-12-06T10:00:00Z",
      },
      invoice: { ...baseInvoiceSnapshot, currency: "USD", totalAmount: 3.68 },
      organization: baseOrganization,
    };

    const { rerender } = render(<PaymentReceiptPrint receipt={boundaryUsdReceipt} />);
    expect(screen.getByTestId("receipt-amount-paid").textContent).toBe("$1.01");
    expect(screen.getByTestId("receipt-balance-after-payment").textContent).toBe(
      "$2.68"
    );

    rerender(
      <PaymentReceiptPrint
        receipt={{
          ...boundaryUsdReceipt,
          payment: {
            ...boundaryUsdReceipt.payment,
            amount: 1.2345,
            balanceAfterPayment: 1.2345,
          },
          invoice: { ...baseInvoiceSnapshot, currency: "KWD", totalAmount: 2.469 },
        }}
      />
    );
    expect(screen.getByTestId("receipt-amount-paid").textContent).toBe("KWD 1.235");
    expect(screen.getByTestId("receipt-balance-after-payment").textContent).toBe(
      "KWD 1.235"
    );

    rerender(
      <PaymentReceiptPrint
        receipt={{
          ...boundaryUsdReceipt,
          payment: {
            ...boundaryUsdReceipt.payment,
            amount: 1234.5,
            balanceAfterPayment: 1234.5,
          },
          invoice: { ...baseInvoiceSnapshot, currency: "JPY", totalAmount: 2469 },
        }}
      />
    );
    expect(screen.getByTestId("receipt-amount-paid").textContent).toBe("¥1,235");
    expect(screen.getByTestId("receipt-balance-after-payment").textContent).toBe(
      "¥1,235"
    );
  });

  it("renders INR, KRW, VND, and PHP identically in receipt print and WinAnsi PDF encoding", () => {
    const cases = [
      { currency: "INR", amount: 1.0, bal: 1234567.895, expAmt: "INR 1.00", expBal: "INR 1,234,567.90" },
      { currency: "KRW", amount: 1000, bal: 1234.5, expAmt: "KRW 1,000", expBal: "KRW 1,235" },
      { currency: "VND", amount: 1000, bal: 1234.5, expAmt: "VND 1,000", expBal: "VND 1,235" },
      { currency: "PHP", amount: 1.0, bal: 1234567.895, expAmt: "PHP 1.00", expBal: "PHP 1,234,567.90" },
    ];

    const { rerender } = render(
      <PaymentReceiptPrint
        receipt={{
          payment: {
            id: "pay-w1",
            paymentNumber: "IPAY-20261206-0020",
            paymentMethod: "cash",
            amount: 1,
            balanceAfterPayment: 1,
            paymentDate: "2026-12-06",
            referenceNo: null,
            notes: null,
            status: "recorded",
            reversedAt: null,
            reversedBy: null,
            reversalReason: null,
            createdBy: "u1",
            createdAt: "2026-12-06T10:00:00Z",
          },
          invoice: baseInvoiceSnapshot,
          organization: baseOrganization,
        }}
      />
    );

    for (const tc of cases) {
      rerender(
        <PaymentReceiptPrint
          receipt={{
            payment: {
              id: `pay-${tc.currency}`,
              paymentNumber: `IPAY-${tc.currency}-0001`,
              paymentMethod: "cash",
              amount: tc.amount,
              balanceAfterPayment: tc.bal,
              paymentDate: "2026-12-06",
              referenceNo: null,
              notes: null,
              status: "recorded",
              reversedAt: null,
              reversedBy: null,
              reversalReason: null,
              createdBy: "u1",
              createdAt: "2026-12-06T10:00:00Z",
            },
            invoice: { ...baseInvoiceSnapshot, currency: tc.currency, totalAmount: tc.bal },
            organization: { ...baseOrganization, currency: tc.currency },
          }}
        />
      );

      expect(screen.getByTestId("receipt-amount-paid").textContent).toBe(tc.expAmt);
      expect(screen.getByTestId("receipt-balance-after-payment").textContent).toBe(
        tc.expBal
      );
      expect(escapePdfLiteral(formatExactCurrency(tc.amount, tc.currency))).toBe(
        tc.expAmt
      );
      expect(escapePdfLiteral(formatExactCurrency(tc.bal, tc.currency))).toBe(
        tc.expBal
      );
    }
  });
});
