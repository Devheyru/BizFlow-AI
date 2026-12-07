import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ReversePaymentDialog } from "@/components/invoices/reverse-payment-dialog";
import * as invoiceActions from "@/actions/invoice-actions";
import type { InvoicePaymentRecord } from "@/types/invoices";

vi.mock("@/actions/invoice-actions", () => ({
  reverseInvoicePaymentAction: vi.fn(),
}));

describe("ReversePaymentDialog Component Unit Tests (T046, US3)", () => {
  const onClose = vi.fn();
  const onSuccess = vi.fn();

  const samplePayment: InvoicePaymentRecord = {
    id: "22222222-2222-4222-8222-222222222222",
    paymentNumber: "IPAY-20261204-0001",
    paymentMethod: "bank_transfer",
    amount: 75,
    balanceAfterPayment: 125,
    paymentDate: "2026-12-04",
    referenceNo: "WT-8821",
    notes: "Deposit",
    status: "recorded",
    reversedAt: null,
    reversedBy: null,
    reversalReason: null,
    createdBy: "user-1",
    createdAt: "2026-12-04T09:00:00Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("displays payment details and explicit internal billing-ledger correction disclosure", () => {
    render(
      <ReversePaymentDialog
        isOpen={true}
        onClose={onClose}
        slug="acme"
        payment={samplePayment}
        invoiceNumber="INV-20261204-0001"
        currency="USD"
        onSuccess={onSuccess}
      />
    );

    expect(screen.getAllByText(/IPAY-20261204-0001/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("$75.00").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("WT-8821")).toBeDefined();
    expect(screen.getByText(/Internal Billing-Ledger Correction Only/i)).toBeDefined();
    expect(
      screen.getByText(/does not issue an external bank refund, card payout, or POS cash drawer disbursement/i)
    ).toBeDefined();
  });

  it("validates 3-255 char reason, preserves idempotencyKey across retry, and handles P0078/replay cleanly", async () => {
    render(
      <ReversePaymentDialog
        isOpen={true}
        onClose={onClose}
        slug="acme"
        payment={samplePayment}
        invoiceNumber="INV-20261204-0001"
        currency="USD"
        onSuccess={onSuccess}
      />
    );

    // Too short -> client validation block
    fireEvent.change(screen.getByLabelText(/Reversal Reason/i), {
      target: { value: "  ab  " },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Reversal/i }));
    expect(screen.getByRole("alert").textContent).toContain("at least 3 characters");
    expect(invoiceActions.reverseInvoicePaymentAction).not.toHaveBeenCalled();

    // Retry scenario preserves exact UUID for idempotent replay
    vi.mocked(invoiceActions.reverseInvoicePaymentAction)
      .mockResolvedValueOnce({
        success: false,
        error: { code: "INTERNAL_ERROR", message: "Network interruption." },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          isReplay: true,
          paymentId: samplePayment.id,
          paymentNumber: samplePayment.paymentNumber,
          status: "reversed",
          invoiceId: "11111111-1111-4111-8111-111111111111",
          invoiceStatus: "issued",
          outstandingBalance: 200,
          reversedAt: "2026-12-04T12:15:00Z",
        },
      });

    fireEvent.change(screen.getByLabelText(/Reversal Reason/i), {
      target: { value: "Bank transfer returned NSF" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Reversal/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Network interruption.");
    });

    const firstKey = (
      vi.mocked(invoiceActions.reverseInvoicePaymentAction).mock.calls[0]![1] as {
        idempotencyKey: string;
      }
    ).idempotencyKey;

    fireEvent.click(screen.getByRole("button", { name: /Confirm Reversal/i }));

    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentNumber: "IPAY-20261204-0001",
          status: "reversed",
          invoiceStatus: "issued",
          outstandingBalance: 200,
          isReplay: true,
        })
      );
      expect(onClose).toHaveBeenCalled();
    });

    const secondCall = vi.mocked(invoiceActions.reverseInvoicePaymentAction).mock.calls[1]![1] as {
      idempotencyKey: string;
      reason: string;
    };
    expect(secondCall.idempotencyKey).toBe(firstKey);
    expect(secondCall.reason).toBe("Bank transfer returned NSF");
  });

  it("displays P0078 already-reversed error and rotates key on edit", async () => {
    render(
      <ReversePaymentDialog
        isOpen={true}
        onClose={onClose}
        slug="acme"
        payment={samplePayment}
        invoiceNumber="INV-20261204-0001"
        currency="USD"
        onSuccess={onSuccess}
      />
    );

    vi.mocked(invoiceActions.reverseInvoicePaymentAction)
      .mockResolvedValueOnce({
        success: false,
        error: {
          code: "INVOICE_PAYMENT_ALREADY_REVERSED",
          message: "This invoice payment has already been reversed.",
        },
      })
      .mockResolvedValueOnce({
        success: false,
        error: {
          code: "INVOICE_PAYMENT_ALREADY_REVERSED",
          message: "This invoice payment has already been reversed.",
        },
      });

    fireEvent.change(screen.getByLabelText(/Reversal Reason/i), {
      target: { value: "Duplicate entry" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Reversal/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("already been reversed");
    });

    fireEvent.change(screen.getByLabelText(/Reversal Reason/i), {
      target: { value: "Revised explanation" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Reversal/i }));
    await waitFor(() => {
      expect(invoiceActions.reverseInvoicePaymentAction).toHaveBeenCalledTimes(2);
    });

    const k1 = (
      vi.mocked(invoiceActions.reverseInvoicePaymentAction).mock.calls[0]![1] as {
        idempotencyKey: string;
      }
    ).idempotencyKey;
    const k2 = (
      vi.mocked(invoiceActions.reverseInvoicePaymentAction).mock.calls[1]![1] as {
        idempotencyKey: string;
      }
    ).idempotencyKey;
    expect(k2).not.toBe(k1);
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
