import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { InvoiceForm } from "@/components/invoices/invoice-form";
import * as invoiceActions from "@/actions/invoice-actions";
import { calculateInvoiceTotals } from "@/lib/invoices/financial-calc";
import type { CustomerRecord } from "@/types/customers";

const mockPush = vi.fn();
const mockRefresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    refresh: mockRefresh,
  }),
}));

vi.mock("@/actions/invoice-actions", () => ({
  createInvoiceAction: vi.fn(),
  updateInvoiceAction: vi.fn(),
  issueInvoiceAction: vi.fn(),
}));

const activeCustomer: CustomerRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  organizationId: "22222222-2222-4222-8222-222222222222",
  name: "Beta Corp",
  phone: "+15552223333",
  email: "billing@beta.com",
  notes: null,
  status: "active",
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
};

vi.mock("@/components/customers/customer-picker", () => ({
  CustomerPicker: ({
    selectedCustomer,
    onSelectCustomer,
  }: {
    selectedCustomer: CustomerRecord | null;
    onSelectCustomer: (c: CustomerRecord | null) => void;
  }) => (
    <div data-testid="mock-customer-picker">
      <span>{selectedCustomer ? selectedCustomer.name : "No customer"}</span>
      <button type="button" onClick={() => onSelectCustomer(activeCustomer)}>
        Select Beta Corp
      </button>
    </div>
  ),
}));

describe("InvoiceForm Component Unit Tests (T035, US1)", () => {
  const products = [
    {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Widget Pro",
      sku: "WGT-001",
      sellingPrice: 125.5,
      unitOfMeasure: "piece",
    },
    {
      id: "44444444-4444-4444-8444-444444444444",
      name: "Service Pack",
      sku: "SRV-001",
      sellingPrice: 50,
      unitOfMeasure: "hour",
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("prefills product line without inventory mutation, supports adding/reordering lines, and maintains Phase 2 BigInt calculation parity", () => {
    render(
      <InvoiceForm
        mode="create"
        slug="acme"
        currency="USD"
        defaultIssueDate="2026-12-01"
        taxSettings={{ taxName: "VAT", defaultTaxRate: 15, isTaxInclusive: false }}
        products={products}
        canCreateCustomer={true}
        canIssue={true}
        initialCustomer={activeCustomer}
      />
    );

    const productSelect = screen.getByLabelText(/Catalog Product Prefill/i) as HTMLSelectElement;
    fireEvent.change(productSelect, { target: { value: products[0]!.id } });

    const descInput = screen.getByPlaceholderText(/Product or service description/i) as HTMLInputElement;
    const priceInput = screen.getByLabelText(/Unit Price/i) as HTMLInputElement;
    expect(descInput.value).toBe("Widget Pro");
    expect(priceInput.value).toBe("125.5");

    // Add second custom line item
    fireEvent.click(screen.getByRole("button", { name: /^Add Line$/i }));
    const descInputs = screen.getAllByPlaceholderText(/Product or service description/i) as HTMLInputElement[];
    expect(descInputs.length).toBe(2);
    fireEvent.change(descInputs[1]!, { target: { value: "Custom Setup Fee" } });

    // Reorder: move first item down -> Custom Setup Fee becomes row 0
    fireEvent.click(screen.getByRole("button", { name: "Move line 1 down" }));
    const reorderedDescs = screen.getAllByPlaceholderText(/Product or service description/i) as HTMLInputElement[];
    expect(reorderedDescs[0]!.value).toBe("Custom Setup Fee");
    expect(reorderedDescs[1]!.value).toBe("Widget Pro");

    // Check expected BigInt preview for Widget Pro (qty 1, 125.50, tax 15%)
    const expected = calculateInvoiceTotals({
      items: [
        {
          sortOrder: 0,
          description: "Custom Setup Fee",
          quantity: 1,
          unitPrice: 0,
          lineDiscountAmount: 0,
          isTaxable: true,
        },
        {
          sortOrder: 1,
          description: "Widget Pro",
          quantity: 1,
          unitPrice: 125.5,
          lineDiscountAmount: 0,
          isTaxable: true,
        },
      ],
      invoiceDiscountAmount: 0,
      taxRate: 15,
      isTaxInclusive: false,
      isTaxExempt: false,
      currency: "USD",
    });

    expect(expected.totalAmount).toBe(144.33);
    expect(screen.getAllByText("$144.33").length).toBeGreaterThan(0);
  });

  it("saves a draft and switches to updateInvoiceAction (no duplicate draft) if Save & Issue fails at issue step", async () => {
    const createdInvoiceId = "55555555-5555-4555-8555-555555555555";
    vi.mocked(invoiceActions.createInvoiceAction).mockResolvedValue({
      success: true,
      data: {
        success: true,
        isReplay: false,
        invoiceId: createdInvoiceId,
        invoiceNumber: null,
        status: "draft",
        currency: "USD",
        subtotal: 100,
        taxAmount: 0,
        totalAmount: 100,
        outstandingBalance: 100,
      },
    });
    vi.mocked(invoiceActions.issueInvoiceAction).mockResolvedValueOnce({
      success: false,
      error: { code: "CONFLICT", message: "Product archived before issuing." },
    });

    render(
      <InvoiceForm
        mode="create"
        slug="acme"
        currency="USD"
        defaultIssueDate="2026-12-01"
        taxSettings={{ taxName: "VAT", defaultTaxRate: 0, isTaxInclusive: false }}
        products={products}
        canCreateCustomer={true}
        canIssue={true}
      />
    );

    // Must select customer first
    fireEvent.click(screen.getByRole("button", { name: "Select Beta Corp" }));

    const descInput = screen.getByPlaceholderText(/Product or service description/i);
    const priceInput = screen.getByLabelText(/Unit Price/i);
    fireEvent.change(descInput, { target: { value: "Consulting" } });
    fireEvent.change(priceInput, { target: { value: "100" } });

    fireEvent.click(screen.getByRole("button", { name: /Save & Issue/i }));

    await waitFor(() => {
      expect(invoiceActions.createInvoiceAction).toHaveBeenCalledTimes(1);
      expect(invoiceActions.issueInvoiceAction).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("alert").textContent).toContain("Product archived before issuing.");
    });

    // Retry Save as Draft now updates persistedDraftId instead of creating a second draft
    vi.mocked(invoiceActions.updateInvoiceAction).mockResolvedValueOnce({
      success: true,
      data: {
        success: true,
        invoiceId: createdInvoiceId,
        status: "draft",
        currency: "USD",
        subtotal: 100,
        taxAmount: 0,
        totalAmount: 100,
        outstandingBalance: 100,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /Save as Draft/i }));

    await waitFor(() => {
      expect(invoiceActions.createInvoiceAction).toHaveBeenCalledTimes(1);
      expect(invoiceActions.updateInvoiceAction).toHaveBeenCalledWith(
        "acme",
        expect.objectContaining({ invoiceId: createdInvoiceId })
      );
      expect(mockPush).toHaveBeenCalledWith(`/acme/invoices/${createdInvoiceId}`);
    });
  });

  it("blocks Save Draft when customer is missing and hides Save & Issue when canIssue is false", async () => {
    render(
      <InvoiceForm
        mode="create"
        slug="acme"
        currency="USD"
        defaultIssueDate="2026-12-10"
        taxSettings={{ taxName: "VAT", defaultTaxRate: 15, isTaxInclusive: false }}
        products={products}
        canCreateCustomer={false}
        canIssue={false}
      />
    );

    expect(screen.queryByRole("button", { name: /Save & Issue/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Save as Draft/i }));

    expect(screen.getByRole("alert").textContent).toContain("Please select an active customer");
    expect(invoiceActions.createInvoiceAction).not.toHaveBeenCalled();
  });
});
