import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { InvoicePaymentModal } from "@/components/invoices/invoice-payment-modal";
import * as invoiceActions from "@/actions/invoice-actions";

vi.mock("@/actions/invoice-actions", () => ({
  recordInvoicePaymentAction: vi.fn(),
}));

describe("InvoicePaymentModal Component Unit Tests (T042, US2)", () => {
  const onClose = vi.fn();
  const onSuccess = vi.fn();

  const defaultProps = {
    isOpen: true,
    onClose,
    slug: "acme",
    invoiceId: "11111111-1111-4111-8111-111111111111",
    invoiceNumber: "INV-20261204-0001",
    currency: "USD",
    totalAmount: 200,
    paidAmount: 50,
    outstandingBalance: 150,
    defaultPaymentDate: "2026-12-04",
    onSuccess,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("displays authoritative invoice total, paid amount, remaining balance, and all 4 methods", () => {
    render(<InvoicePaymentModal {...defaultProps} />);

    expect(screen.getByText("INV-20261204-0001")).toBeDefined();
    expect(screen.getByText("$200.00")).toBeDefined();
    expect(screen.getByText("$50.00")).toBeDefined();
    expect(screen.getAllByText("$150.00").length).toBeGreaterThanOrEqual(2);

    const methodSelect = screen.getByLabelText(/Payment Method/i) as HTMLSelectElement;
    const optionValues = Array.from(methodSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(["bank_transfer", "cash", "card", "other"]);
  });

  it("requires non-empty reference for non-cash methods, allows blank reference for cash, and rejects zero or excessive precision", async () => {
    render(<InvoicePaymentModal {...defaultProps} currency="JPY" totalAmount={200} paidAmount={0} outstandingBalance={200} />);

    // Bank transfer without reference -> blocked client-side before action
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));
    expect(screen.getByRole("alert").textContent).toContain("reference number is required");
    expect(invoiceActions.recordInvoicePaymentAction).not.toHaveBeenCalled();

    // JPY fractional decimal -> rejected cleanly
    fireEvent.change(screen.getByLabelText(/Payment Method/i), { target: { value: "cash" } });
    fireEvent.change(screen.getByLabelText(/Amount/i), { target: { value: "100.5" } });
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));
    expect(screen.getByRole("alert").textContent).toContain("0 decimal places for JPY");

    // Zero amount -> rejected
    fireEvent.change(screen.getByLabelText(/Amount/i), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));
    expect(screen.getByRole("alert").textContent).toContain("strictly greater than zero");

    // Cash with blank reference & valid amount -> succeeds
    vi.mocked(invoiceActions.recordInvoicePaymentAction).mockResolvedValueOnce({
      success: true,
      data: {
        success: true,
        isReplay: false,
        paymentId: "pay-1",
        paymentNumber: "IPAY-20261204-0001",
        balanceAfterPayment: 100,
        invoiceStatus: "partially_paid",
        outstandingBalance: 100,
      },
    });

    fireEvent.change(screen.getByLabelText(/Amount/i), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));

    await waitFor(() => {
      expect(invoiceActions.recordInvoicePaymentAction).toHaveBeenCalledWith(
        "acme",
        expect.objectContaining({
          paymentMethod: "cash",
          amount: 100,
          referenceNo: null,
        })
      );
      expect(onSuccess).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  it("blocks overpayment exceeding outstanding balance before calling the Server Action", () => {
    render(<InvoicePaymentModal {...defaultProps} />);

    fireEvent.change(screen.getByLabelText(/Reference Number/i), { target: { value: "WT-10" } });
    fireEvent.change(screen.getByLabelText(/Amount/i), { target: { value: "150.01" } });
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));

    expect(screen.getByRole("alert").textContent).toContain("exceeds the remaining balance");
    expect(invoiceActions.recordInvoicePaymentAction).not.toHaveBeenCalled();
  });

  it("reuses exact idempotencyKey on identical retry, rotates key on material change, prevents double submit, and keeps modal open on failure", async () => {
    vi.mocked(invoiceActions.recordInvoicePaymentAction)
      .mockRejectedValueOnce(new Error("Network dropped"))
      .mockResolvedValueOnce({
        success: false,
        error: { code: "PAYMENT_REFERENCE_EXISTS", message: "Duplicate reference number." },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          isReplay: false,
          paymentId: "pay-2",
          paymentNumber: "IPAY-20261204-0002",
          balanceAfterPayment: 75,
          invoiceStatus: "partially_paid",
          outstandingBalance: 75,
        },
      });

    render(<InvoicePaymentModal {...defaultProps} />);

    fireEvent.change(screen.getByLabelText(/Amount/i), { target: { value: "75" } });
    fireEvent.change(screen.getByLabelText(/Reference Number/i), { target: { value: "WT-DUP" } });

    // Attempt 1: network error -> stays open
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("network or unexpected error");
    });
    expect(onClose).not.toHaveBeenCalled();

    // Attempt 2: identical retry -> exact same idempotencyKey -> returns server domain error
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Duplicate reference number.");
    });
    expect(onClose).not.toHaveBeenCalled();

    const firstKey = (vi.mocked(invoiceActions.recordInvoicePaymentAction).mock.calls[0]?.[1] as {
      idempotencyKey: string;
    }).idempotencyKey;
    const retryKey = (vi.mocked(invoiceActions.recordInvoicePaymentAction).mock.calls[1]?.[1] as {
      idempotencyKey: string;
    }).idempotencyKey;
    expect(retryKey).toBe(firstKey);

    // Attempt 3: material change (reference changed) -> MUST rotate to a fresh idempotencyKey
    fireEvent.change(screen.getByLabelText(/Reference Number/i), { target: { value: "WT-UNIQUE" } });
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));

    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });

    const newKey = (vi.mocked(invoiceActions.recordInvoicePaymentAction).mock.calls[2]?.[1] as {
      idempotencyKey: string;
    }).idempotencyKey;
    expect(newKey).not.toBe(firstKey);
  });

  it("disables submit button while request is in flight to block double submission", async () => {
    let resolvePromise!: (val: Awaited<ReturnType<typeof invoiceActions.recordInvoicePaymentAction>>) => void;
    const pendingPromise = new Promise<
      Awaited<ReturnType<typeof invoiceActions.recordInvoicePaymentAction>>
    >((resolve) => {
      resolvePromise = resolve;
    });
    vi.mocked(invoiceActions.recordInvoicePaymentAction).mockReturnValueOnce(pendingPromise);

    render(<InvoicePaymentModal {...defaultProps} />);

    fireEvent.change(screen.getByLabelText(/Reference Number/i), { target: { value: "WT-LOCK" } });
    fireEvent.click(screen.getByRole("button", { name: /^Record Payment$/i }));

    const pendingBtn = screen.getByRole("button", { name: /Recording Payment/i }) as HTMLButtonElement;
    expect(pendingBtn.disabled).toBe(true);
    fireEvent.submit(pendingBtn.closest("form")!);
    expect(invoiceActions.recordInvoicePaymentAction).toHaveBeenCalledTimes(1);

    resolvePromise({
      success: true,
      data: {
        success: true,
        isReplay: false,
        paymentId: "pay-lock",
        paymentNumber: "IPAY-20261204-0003",
        balanceAfterPayment: 0,
        invoiceStatus: "paid",
        outstandingBalance: 0,
      },
    });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
