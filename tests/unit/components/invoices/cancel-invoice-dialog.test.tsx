import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { CancelInvoiceDialog } from "@/components/invoices/cancel-invoice-dialog";
import * as invoiceActions from "@/actions/invoice-actions";

vi.mock("@/actions/invoice-actions", () => ({
  cancelInvoiceAction: vi.fn(),
}));

describe("CancelInvoiceDialog Component Unit Tests (T045, US3)", () => {
  const onClose = vi.fn();
  const onSuccess = vi.fn();

  const defaultProps = {
    isOpen: true,
    onClose,
    slug: "acme",
    invoiceId: "11111111-1111-4111-8111-111111111111",
    invoiceNumber: "INV-20261204-0001",
    hasActivePayments: false,
    paidAmount: 0,
    currency: "USD",
    onSuccess,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("displays clear block notice, disables reason/submit, and blocks action when active payments exist", () => {
    render(
      <CancelInvoiceDialog
        {...defaultProps}
        hasActivePayments={true}
        paidAmount={75}
      />
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Cannot Cancel Invoice with Active Payments");
    expect(alert.textContent).toContain("$75.00");
    expect(alert.textContent).toContain("Reverse all active payments");

    const reasonInput = screen.getByLabelText(/Cancellation Reason/i) as HTMLTextAreaElement;
    const submitBtn = screen.getByRole("button", { name: /Confirm Cancellation/i }) as HTMLButtonElement;
    expect(reasonInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(invoiceActions.cancelInvoiceAction).not.toHaveBeenCalled();
  });

  it("validates reason length (3..255 chars), preserves idempotency key on retry, rotates on reason edit, and confirms", async () => {
    render(<CancelInvoiceDialog {...defaultProps} />);

    // Empty / < 3 chars rejected client-side
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancellation/i }));
    expect(screen.getByRole("alert").textContent).toContain("at least 3 characters");
    expect(invoiceActions.cancelInvoiceAction).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Cancellation Reason/i), {
      target: { value: "No" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancellation/i }));
    expect(screen.getByRole("alert").textContent).toContain("at least 3 characters");
    expect(invoiceActions.cancelInvoiceAction).not.toHaveBeenCalled();

    // First attempt fails -> keeps same idempotencyKey on identical retry
    vi.mocked(invoiceActions.cancelInvoiceAction)
      .mockResolvedValueOnce({
        success: false,
        error: { code: "INTERNAL_ERROR", message: "Temporary DB timeout." },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          isReplay: true,
          invoiceId: defaultProps.invoiceId,
          invoiceNumber: defaultProps.invoiceNumber,
          status: "cancelled",
          cancelledAt: "2026-12-04T12:00:00Z",
        },
      });

    fireEvent.change(screen.getByLabelText(/Cancellation Reason/i), {
      target: { value: "  Customer withdrew order  " },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancellation/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Temporary DB timeout.");
    });

    const firstKey = vi.mocked(invoiceActions.cancelInvoiceAction).mock.calls[0]?.[1] as {
      idempotencyKey: string;
    };
    expect(onSuccess).not.toHaveBeenCalled();

    // Identical retry -> exact same idempotencyKey
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancellation/i }));
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ status: "cancelled", isReplay: true })
      );
      expect(onClose).toHaveBeenCalled();
    });

    const secondKey = vi.mocked(invoiceActions.cancelInvoiceAction).mock.calls[1]?.[1] as {
      idempotencyKey: string;
      reason: string;
    };
    expect(secondKey.idempotencyKey).toBe(firstKey.idempotencyKey);
    expect(secondKey.reason).toBe("Customer withdrew order");
  });

  it("rotates idempotencyKey when cancellation reason changes after a failed call", async () => {
    render(<CancelInvoiceDialog {...defaultProps} />);

    vi.mocked(invoiceActions.cancelInvoiceAction)
      .mockResolvedValueOnce({
        success: false,
        error: { code: "INVOICE_HAS_ACTIVE_PAYMENTS", message: "Active payments exist." },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          isReplay: false,
          invoiceId: defaultProps.invoiceId,
          invoiceNumber: defaultProps.invoiceNumber,
          status: "cancelled",
          cancelledAt: "2026-12-04T12:00:00Z",
        },
      });

    fireEvent.change(screen.getByLabelText(/Cancellation Reason/i), {
      target: { value: "Initial reason" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancellation/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Active payments exist.");
    });

    fireEvent.change(screen.getByLabelText(/Cancellation Reason/i), {
      target: { value: "Updated cancellation reason" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancellation/i }));

    await waitFor(() => {
      expect(invoiceActions.cancelInvoiceAction).toHaveBeenCalledTimes(2);
    });

    const firstKey = (
      vi.mocked(invoiceActions.cancelInvoiceAction).mock.calls[0]![1] as { idempotencyKey: string }
    ).idempotencyKey;
    const secondKey = (
      vi.mocked(invoiceActions.cancelInvoiceAction).mock.calls[1]![1] as { idempotencyKey: string }
    ).idempotencyKey;
    expect(secondKey).not.toBe(firstKey);
  });
});
