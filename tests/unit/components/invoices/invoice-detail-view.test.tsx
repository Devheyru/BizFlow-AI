import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { InvoiceDetailView } from "@/components/invoices/invoice-detail-view";
import * as invoiceActions from "@/actions/invoice-actions";
import type { InvoiceDetail } from "@/types/invoices";

const mockPush = vi.fn();
const mockRefresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    refresh: mockRefresh,
  }),
}));

vi.mock("@/actions/invoice-actions", () => ({
  deleteDraftInvoiceAction: vi.fn(),
  issueInvoiceAction: vi.fn(),
  recordInvoicePaymentAction: vi.fn(),
  cancelInvoiceAction: vi.fn(),
  reverseInvoicePaymentAction: vi.fn(),
}));

describe("InvoiceDetailView Component Unit Tests (T037, US1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const baseOrganization = {
    id: "org-1",
    name: "Acme Corp",
    address: "100 Main St",
    phone: "+15550001111",
    email: "billing@acme.com",
    taxId: "US-99",
    currency: "USD",
    timezone: "UTC",
  };

  const draftDetail: InvoiceDetail = {
    invoice: {
      id: "11111111-1111-4111-8111-111111111111",
      organizationId: "org-1",
      invoiceNumber: null,
      customerId: "cust-1",
      customerNameSnapshot: "Alpha Retail",
      customerEmailSnapshot: "alpha@retail.com",
      customerPhoneSnapshot: "+15551112222",
      issueDate: "2026-12-01",
      dueDate: "2026-12-15",
      status: "draft",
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
      paidAmount: 0,
      outstandingBalance: 218.5,
      notes: "Thank you for your business",
      paymentInstructions: "Wire to ACME",
      issuedAt: null,
      issuedBy: null,
      paidAt: null,
      cancelledAt: null,
      cancelledBy: null,
      cancellationReason: null,
      createdBy: "user-1",
      createdAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T10:30:00Z",
    },
    organization: baseOrganization,
    items: [
      {
        id: "item-1",
        sortOrder: 0,
        productId: "prod-1",
        skuSnapshot: "SKU-1",
        unitOfMeasureSnapshot: "piece",
        description: "Pro Widget",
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
    payments: [],
  };

  it("renders draft actions when permitted and executes Issue Invoice with stable idempotencyKey", async () => {
    vi.mocked(invoiceActions.issueInvoiceAction).mockResolvedValue({
      success: true,
      data: {
        success: true,
        isReplay: false,
        invoiceId: draftDetail.invoice.id,
        invoiceNumber: "INV-20261201-0001",
        status: "issued",
        currency: "USD",
        totalAmount: 218.5,
        outstandingBalance: 218.5,
        issuedAt: "2026-12-01T11:00:00Z",
      },
    });

    render(
      <InvoiceDetailView
        slug="acme"
        detail={draftDetail}
        auditEvents={[
          {
            id: "ev-1",
            eventType: "invoice.created",
            actorName: "Owner User",
            createdAt: "2026-12-01T10:00:00Z",
            metadata: { invoice_id: draftDetail.invoice.id },
          },
        ]}
        canUpdate={true}
        canIssue={true}
        canViewCustomer={true}
      />
    );

    expect(screen.getByRole("link", { name: /Edit Draft/i }).getAttribute("href")).toBe(
      `/acme/invoices/${draftDetail.invoice.id}/edit`
    );
    expect(screen.getByRole("button", { name: /Delete Draft/i })).toBeDefined();
    expect(screen.getByText("Draft Created")).toBeDefined();
    expect(screen.getByText(/by Owner User/i)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /Issue Invoice/i }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /Confirm Issue/i }));

    await waitFor(() => {
      expect(invoiceActions.issueInvoiceAction).toHaveBeenCalledWith("acme", {
        invoiceId: draftDetail.invoice.id,
        idempotencyKey: expect.any(String),
      });
      expect(mockRefresh).toHaveBeenCalled();
    });
  });

  it("deletes a draft invoice after confirmation and navigates back to /invoices", async () => {
    vi.mocked(invoiceActions.deleteDraftInvoiceAction).mockResolvedValue({
      success: true,
      data: { success: true, invoiceId: draftDetail.invoice.id, deleted: true },
    });

    render(
      <InvoiceDetailView
        slug="acme"
        detail={draftDetail}
        auditEvents={[]}
        canUpdate={true}
        canIssue={false}
        canViewCustomer={true}
      />
    );

    expect(screen.queryByRole("button", { name: /Issue Invoice/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Delete Draft/i }));

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /Confirm Delete/i }));

    await waitFor(() => {
      expect(invoiceActions.deleteDraftInvoiceAction).toHaveBeenCalledWith(
        "acme",
        draftDetail.invoice.id
      );
      expect(mockPush).toHaveBeenCalledWith("/acme/invoices");
    });
  });

  it("hides draft actions and displays overdue + immutability state on issued invoices without P1+ controls", () => {
    const issuedDetail: InvoiceDetail = {
      ...draftDetail,
      invoice: {
        ...draftDetail.invoice,
        invoiceNumber: "INV-20261115-0001",
        status: "issued",
        isOverdue: true,
        issuedAt: "2026-11-15T12:00:00Z",
      },
    };

    render(
      <InvoiceDetailView
        slug="acme"
        detail={issuedDetail}
        auditEvents={[]}
        canUpdate={true}
        canIssue={true}
        canViewCustomer={false}
      />
    );

    expect(screen.getByText("INV-20261115-0001")).toBeDefined();
    expect(screen.getByText("Overdue")).toBeDefined();
    expect(screen.getByText(/finalized \(Issued\) and is immutable/i)).toBeDefined();

    expect(screen.queryByRole("link", { name: /Edit Draft/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete Draft/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Issue Invoice/i })).toBeNull();
    // P1+ excluded controls must not be present
    expect(screen.queryByRole("button", { name: /Record Payment/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Cancel Invoice/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Duplicate/i })).toBeNull();
    // Phase 6 T052 print & PDF controls are always exposed to invoices:read callers
    expect(screen.getByRole("button", { name: /Print Invoice/i })).toBeDefined();
    const pdfLink = screen.getByRole("link", { name: /Download PDF/i });
    expect(pdfLink.getAttribute("href")).toBe(
      `/acme/invoices/${issuedDetail.invoice.id}/pdf`
    );
  });

  it("wires Print Invoice modal and per-payment Print Receipt preserving persisted balanceAfterPayment (T052, FR-038, AC-04)", () => {
    const multiPaymentPaidDetail: InvoiceDetail = {
      ...draftDetail,
      invoice: {
        ...draftDetail.invoice,
        invoiceNumber: "INV-20261206-0009",
        status: "paid",
        totalAmount: 200,
        paidAmount: 200,
        outstandingBalance: 0,
        issuedAt: "2026-12-06T08:00:00Z",
        paidAt: "2026-12-06T12:00:00Z",
      },
      payments: [
        {
          id: "p1",
          paymentNumber: "IPAY-20261206-0001",
          paymentMethod: "card",
          amount: 75,
          balanceAfterPayment: 125,
          paymentDate: "2026-12-06",
          referenceNo: "CARD-001",
          notes: null,
          status: "recorded",
          reversedAt: null,
          reversedBy: null,
          reversalReason: null,
          createdBy: "u1",
          createdAt: "2026-12-06T09:00:00Z",
        },
        {
          id: "p2",
          paymentNumber: "IPAY-20261206-0002",
          paymentMethod: "cash",
          amount: 125,
          balanceAfterPayment: 0,
          paymentDate: "2026-12-06",
          referenceNo: null,
          notes: null,
          status: "recorded",
          reversedAt: null,
          reversedBy: null,
          reversalReason: null,
          createdBy: "u1",
          createdAt: "2026-12-06T12:00:00Z",
        },
      ],
    };

    render(
      <InvoiceDetailView
        slug="acme"
        detail={multiPaymentPaidDetail}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canViewCustomer={false}
        canViewPayments={true}
      />
    );

    // Open Print Invoice preview
    fireEvent.click(screen.getByRole("button", { name: /Print Invoice/i }));
    const invoiceDialog = screen.getByRole("dialog", {
      name: /Printable Invoice INV-20261206-0009/i,
    });
    expect(invoiceDialog).toBeDefined();
    fireEvent.click(
      within(invoiceDialog).getByRole("button", { name: "Close invoice print preview" })
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    // Open Payment 1 Print Receipt (must show $125.00 balance_after_payment even though live invoice balance is $0.00)
    fireEvent.click(
      screen.getByRole("button", { name: "Print receipt IPAY-20261206-0001" })
    );
    const receiptDialog = screen.getByRole("dialog", {
      name: "Payment Receipt IPAY-20261206-0001",
    });
    expect(within(receiptDialog).getByTestId("receipt-amount-paid").textContent).toBe(
      "$75.00"
    );
    expect(
      within(receiptDialog).getByTestId("receipt-balance-after-payment").textContent
    ).toBe("$125.00");
  });

  it("shows Record Payment on issued/partially_paid when canRecordPayment=true, submits payment via modal, and renders immutable payment history", async () => {
    vi.mocked(invoiceActions.recordInvoicePaymentAction).mockResolvedValueOnce({
      success: true,
      data: {
        success: true,
        isReplay: false,
        paymentId: "pay-2",
        paymentNumber: "IPAY-20261204-0002",
        balanceAfterPayment: 0,
        invoiceStatus: "paid",
        outstandingBalance: 0,
      },
    });

    const partialDetail: InvoiceDetail = {
      ...draftDetail,
      invoice: {
        ...draftDetail.invoice,
        invoiceNumber: "INV-20261204-0001",
        status: "partially_paid",
        totalAmount: 200,
        paidAmount: 75,
        outstandingBalance: 125,
        issuedAt: "2026-12-04T09:00:00Z",
      },
      payments: [
        {
          id: "pay-1",
          paymentNumber: "IPAY-20261204-0001",
          paymentMethod: "bank_transfer",
          amount: 75,
          balanceAfterPayment: 125,
          paymentDate: "2026-12-04",
          referenceNo: "WT-75",
          notes: null,
          status: "recorded",
          reversedAt: null,
          reversedBy: null,
          reversalReason: null,
          createdBy: "user-1",
          createdAt: "2026-12-04T09:10:00Z",
        },
        {
          id: "pay-2",
          paymentNumber: "IPAY-20261204-0002",
          paymentMethod: "cash",
          amount: 125,
          balanceAfterPayment: 0,
          paymentDate: "2026-12-04",
          referenceNo: null,
          notes: "Settled",
          status: "recorded",
          reversedAt: null,
          reversedBy: null,
          reversalReason: null,
          createdBy: "user-1",
          createdAt: "2026-12-04T09:20:00Z",
        },
      ],
    };

    render(
      <InvoiceDetailView
        slug="acme"
        detail={partialDetail}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canViewCustomer={true}
        canViewPayments={true}
        canRecordPayment={true}
        defaultPaymentDate="2026-12-04"
      />
    );

    // Historical balanceAfterPayment remains $125.00 on pay-1 and $0.00 on pay-2
    expect(screen.getAllByText("IPAY-20261204-0001").length).toBeGreaterThan(0);
    expect(screen.getAllByText("IPAY-20261204-0002").length).toBeGreaterThan(0);
    expect(screen.getAllByText("WT-75").length).toBeGreaterThan(0);
    expect(screen.getAllByText("$75.00").length).toBeGreaterThan(0);
    expect(screen.getAllByText("$125.00").length).toBeGreaterThan(0);
    expect(screen.getAllByText("$0.00").length).toBeGreaterThan(0);

    // Open modal & record payment
    fireEvent.click(screen.getByRole("button", { name: /Record Payment/i }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/Payment Method/i), {
      target: { value: "cash" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Record Payment$/i }));

    await waitFor(() => {
      expect(invoiceActions.recordInvoicePaymentAction).toHaveBeenCalled();
      expect(
        screen.getByText(/Payment IPAY-20261204-0002 recorded successfully/i)
      ).toBeDefined();
      expect(mockRefresh).toHaveBeenCalled();
    });
  });

  it("hides Record Payment on paid/cancelled invoices and renders empty, loading, error, and permission-restricted payment history states cleanly", () => {
    const paidDetail: InvoiceDetail = {
      ...draftDetail,
      invoice: {
        ...draftDetail.invoice,
        invoiceNumber: "INV-20261204-0002",
        status: "paid",
        totalAmount: 200,
        paidAmount: 200,
        outstandingBalance: 0,
      },
      payments: [],
    };

    const { rerender } = render(
      <InvoiceDetailView
        slug="acme"
        detail={paidDetail}
        auditEvents={[]}
        canUpdate={true}
        canIssue={true}
        canViewCustomer={false}
        canViewPayments={true}
        canRecordPayment={true}
      />
    );
    expect(screen.queryByRole("button", { name: /Record Payment/i })).toBeNull();
    expect(screen.getByText(/No payments have been recorded for this invoice yet/i)).toBeDefined();

    rerender(
      <InvoiceDetailView
        slug="acme"
        detail={{
          ...paidDetail,
          invoice: { ...paidDetail.invoice, status: "cancelled" },
        }}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canViewCustomer={false}
        canViewPayments={true}
        canRecordPayment={true}
        paymentsLoading={true}
      />
    );
    expect(screen.queryByRole("button", { name: /Record Payment/i })).toBeNull();
    expect(screen.getByText(/Loading payment records/i)).toBeDefined();

    rerender(
      <InvoiceDetailView
        slug="acme"
        detail={paidDetail}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canViewCustomer={false}
        canViewPayments={true}
        canRecordPayment={false}
        paymentsError="Payment query timeout"
      />
    );
    expect(screen.getByRole("alert").textContent).toContain("Payment query timeout");

    // Unauthorized: cannot see payments even if passed
    rerender(
      <InvoiceDetailView
        slug="acme"
        detail={{
          ...paidDetail,
          payments: [
            {
              id: "secret-pay",
              paymentNumber: "IPAY-SECRET-9999",
              paymentMethod: "cash",
              amount: 200,
              balanceAfterPayment: 0,
              paymentDate: "2026-12-04",
              referenceNo: null,
              notes: null,
              status: "recorded",
              reversedAt: null,
              reversedBy: null,
              reversalReason: null,
              createdBy: "u1",
              createdAt: "2026-12-04T09:00:00Z",
            },
          ],
        }}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canViewCustomer={false}
        canViewPayments={false}
        canRecordPayment={false}
      />
    );
    expect(screen.queryByText("IPAY-SECRET-9999")).toBeNull();
    expect(screen.getByText(/invoice_payments:read/i)).toBeDefined();
  });

  it("renders Cancel Invoice for issued invoices when canCancel=true, blocks active payments, and cancels unpaid issued invoices", async () => {
    const unpaidIssuedDetail: InvoiceDetail = {
      ...draftDetail,
      invoice: {
        ...draftDetail.invoice,
        status: "issued",
        invoiceNumber: "INV-20261204-0001",
        issuedAt: "2026-12-04T08:00:00Z",
        paidAmount: 0,
        outstandingBalance: 218.5,
      },
    };

    const { rerender } = render(
      <InvoiceDetailView
        slug="acme"
        detail={unpaidIssuedDetail}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canCancel={false}
        canViewCustomer={false}
      />
    );
    expect(screen.queryByRole("button", { name: /Cancel Invoice/i })).toBeNull();

    // Partially paid with canCancel=true -> opens dialog showing active-payment block notice
    rerender(
      <InvoiceDetailView
        slug="acme"
        detail={{
          ...unpaidIssuedDetail,
          invoice: {
            ...unpaidIssuedDetail.invoice,
            status: "partially_paid",
            paidAmount: 100,
            outstandingBalance: 118.5,
          },
        }}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canCancel={true}
        canViewCustomer={false}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /Cancel Invoice/i }));
    const blockedDialog = screen.getByRole("dialog");
    expect(blockedDialog.textContent).toContain("Cannot Cancel Invoice with Active Payments");
    expect(
      within(blockedDialog).getByRole("button", { name: /Confirm Cancellation/i })
    ).toHaveProperty("disabled", true);
    fireEvent.click(within(blockedDialog).getByRole("button", { name: /^Close$/i }));

    // Unpaid issued with canCancel=true -> confirms cancellation and refreshes
    rerender(
      <InvoiceDetailView
        slug="acme"
        detail={unpaidIssuedDetail}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canCancel={true}
        canViewCustomer={false}
      />
    );

    vi.mocked(invoiceActions.cancelInvoiceAction).mockResolvedValueOnce({
      success: true,
      data: {
        success: true,
        isReplay: false,
        invoiceId: unpaidIssuedDetail.invoice.id,
        invoiceNumber: "INV-20261204-0001",
        status: "cancelled",
        cancelledAt: "2026-12-04T15:00:00Z",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /Cancel Invoice/i }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/Cancellation Reason/i), {
      target: { value: "Customer cancelled quote" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Confirm Cancellation/i }));

    await waitFor(() => {
      expect(invoiceActions.cancelInvoiceAction).toHaveBeenCalledWith(
        "acme",
        expect.objectContaining({
          invoiceId: unpaidIssuedDetail.invoice.id,
          reason: "Customer cancelled quote",
        })
      );
      expect(mockRefresh).toHaveBeenCalled();
    });
    expect(screen.getByText(/cancelled successfully/i)).toBeDefined();
  });

  it("renders per-payment Reverse trigger when canReversePayment=true, preserves reversed metadata, and displays cancelled banner", async () => {
    const partialDetailWithPayments: InvoiceDetail = {
      ...draftDetail,
      invoice: {
        ...draftDetail.invoice,
        status: "partially_paid",
        invoiceNumber: "INV-20261204-0002",
        issuedAt: "2026-12-04T08:00:00Z",
        totalAmount: 200,
        paidAmount: 75,
        outstandingBalance: 125,
      },
      payments: [
        {
          id: "77777777-7777-4777-8777-777777777771",
          paymentNumber: "IPAY-20261204-0001",
          paymentMethod: "card",
          amount: 75,
          balanceAfterPayment: 125,
          paymentDate: "2026-12-04",
          referenceNo: "CARD-1",
          notes: null,
          status: "recorded",
          reversedAt: null,
          reversedBy: null,
          reversalReason: null,
          createdBy: "u1",
          createdAt: "2026-12-04T09:00:00Z",
        },
        {
          id: "77777777-7777-4777-8777-777777777770",
          paymentNumber: "IPAY-20261204-0000",
          paymentMethod: "cash",
          amount: 50,
          balanceAfterPayment: 150,
          paymentDate: "2026-12-04",
          referenceNo: null,
          notes: null,
          status: "reversed",
          reversedAt: "2026-12-04T09:05:00Z",
          reversedBy: "u1",
          reversalReason: "Entered wrong customer",
          createdBy: "u1",
          createdAt: "2026-12-04T08:30:00Z",
        },
      ],
    };

    const { rerender } = render(
      <InvoiceDetailView
        slug="acme"
        detail={partialDetailWithPayments}
        auditEvents={[]}
        canUpdate={false}
        canIssue={false}
        canViewCustomer={false}
        canViewPayments={true}
        canReversePayment={true}
      />
    );

    // Reversed row preserves historical amount & balanceAfterPayment + shows reversalReason without a Reverse button
    expect(screen.getAllByText(/Entered wrong customer/i).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Reverse payment IPAY-20261204-0000" })).toBeNull();

    // Recorded row exposes Reverse trigger
    vi.mocked(invoiceActions.reverseInvoicePaymentAction).mockResolvedValueOnce({
      success: true,
      data: {
        success: true,
        isReplay: false,
        paymentId: "77777777-7777-4777-8777-777777777771",
        paymentNumber: "IPAY-20261204-0001",
        status: "reversed",
        invoiceId: partialDetailWithPayments.invoice.id,
        invoiceStatus: "issued",
        outstandingBalance: 200,
        reversedAt: "2026-12-04T15:30:00Z",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Reverse payment IPAY-20261204-0001" }));
    const revDialog = screen.getByRole("dialog");
    expect(revDialog.textContent).toContain("Internal Billing-Ledger Correction Only");

    fireEvent.change(within(revDialog).getByLabelText(/Reversal Reason/i), {
      target: { value: "Chargeback disputed" },
    });
    fireEvent.click(within(revDialog).getByRole("button", { name: /Confirm Reversal/i }));

    await waitFor(() => {
      expect(invoiceActions.reverseInvoicePaymentAction).toHaveBeenCalledWith(
        "acme",
        expect.objectContaining({
          paymentId: "77777777-7777-4777-8777-777777777771",
          reason: "Chargeback disputed",
        })
      );
      expect(mockRefresh).toHaveBeenCalled();
    });
    expect(screen.getByText(/internal billing-ledger correction only/i)).toBeDefined();

    // Cancelled invoice renders cancellation banner & hides Cancel Invoice / Record Payment / Reverse
    rerender(
      <InvoiceDetailView
        slug="acme"
        detail={{
          ...partialDetailWithPayments,
          invoice: {
            ...partialDetailWithPayments.invoice,
            status: "cancelled",
            cancelledAt: "2026-12-04T16:00:00Z",
            cancellationReason: "Voided per agreement",
          },
        }}
        auditEvents={[]}
        canUpdate={true}
        canIssue={true}
        canCancel={true}
        canViewCustomer={false}
        canViewPayments={true}
        canRecordPayment={true}
        canReversePayment={true}
      />
    );

    expect(screen.getByText(/Voided per agreement/i)).toBeDefined();
    expect(screen.queryByRole("button", { name: /Cancel Invoice/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Record Payment/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Reverse payment/i })).toBeNull();
  });
});
