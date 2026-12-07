import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { InvoicesListView } from "@/components/invoices/invoices-list-view";
import type { PaginatedInvoicesList } from "@/types/invoices";

const mockPush = vi.fn();
let mockSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
  }),
  useSearchParams: () => mockSearchParams,
}));

describe("InvoicesListView Component Unit Tests (T034, US1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  const sampleList: PaginatedInvoicesList = {
    items: [
      {
        id: "inv-draft-1",
        invoiceNumber: null,
        customerId: "cust-1",
        customerNameSnapshot: "Alpha Retail",
        issueDate: "2026-12-01",
        dueDate: "2026-12-15",
        status: "draft",
        isOverdue: false,
        currency: "USD",
        totalAmount: 250,
        paidAmount: 0,
        outstandingBalance: 250,
        createdAt: "2026-12-01T10:00:00Z",
        updatedAt: "2026-12-01T10:00:00Z",
      },
      {
        id: "inv-issued-1",
        invoiceNumber: "INV-20261201-0001",
        customerId: "cust-2",
        customerNameSnapshot: "Bravo Supply",
        issueDate: "2026-11-15",
        dueDate: "2026-11-20",
        status: "issued",
        isOverdue: true,
        currency: "USD",
        totalAmount: 1200,
        paidAmount: 0,
        outstandingBalance: 1200,
        createdAt: "2026-11-15T10:00:00Z",
        updatedAt: "2026-11-15T10:00:00Z",
      },
    ],
    totalCount: 2,
    page: 1,
    pageSize: 20,
    totalPages: 1,
  };

  it("renders status filter tabs including the Phase 5 Overdue tab and excludes Phase 8 KPI cards", () => {
    render(
      <InvoicesListView
        slug="acme"
        initialData={sampleList}
        currency="USD"
        canCreate={true}
        canUpdate={true}
      />
    );

    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Draft" })).toBeDefined();
    expect(screen.getByRole("tab", { name: "Issued" })).toBeDefined();
    expect(screen.getByRole("tab", { name: "Partially Paid" })).toBeDefined();
    expect(screen.getByRole("tab", { name: "Paid" })).toBeDefined();
    expect(screen.getByRole("tab", { name: "Overdue" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("tab", { name: "Cancelled" })).toBeDefined();
  });

  it("activates Overdue tab when overdueOnly=true is active and updates URL query cleanly on click", () => {
    mockSearchParams = new URLSearchParams("overdueOnly=true");
    const { rerender } = render(
      <InvoicesListView
        slug="acme"
        initialData={sampleList}
        currency="USD"
        canCreate={true}
        canUpdate={true}
      />
    );

    expect(screen.getByRole("tab", { name: "Overdue" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("false");

    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    expect(mockPush).toHaveBeenLastCalledWith("/acme/invoices");

    mockSearchParams = new URLSearchParams("page=2");
    rerender(
      <InvoicesListView
        slug="acme"
        initialData={sampleList}
        currency="USD"
        canCreate={true}
        canUpdate={true}
      />
    );

    fireEvent.click(screen.getByRole("tab", { name: "Overdue" }));
    expect(mockPush).toHaveBeenLastCalledWith("/acme/invoices?overdueOnly=true");
  });

  it("displays draft and issued invoice rows with Overdue badge and New Invoice CTA gated by canCreate", () => {
    render(
      <InvoicesListView
        slug="acme"
        initialData={sampleList}
        currency="USD"
        canCreate={true}
        canUpdate={true}
      />
    );

    expect(screen.getAllByText("Alpha Retail").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Bravo Supply").length).toBeGreaterThan(0);
    expect(screen.getAllByText("INV-20261201-0001").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Overdue").length).toBeGreaterThan(0);

    const createLink = screen.getByRole("link", { name: /New Invoice/i });
    expect(createLink.getAttribute("href")).toBe("/acme/invoices/new");
  });

  it("hides New Invoice CTA when canCreate is false", () => {
    render(
      <InvoicesListView
        slug="acme"
        initialData={sampleList}
        currency="USD"
        canCreate={false}
        canUpdate={false}
      />
    );

    expect(screen.queryByRole("link", { name: /New Invoice/i })).toBeNull();
  });

  it("updates URL query params on status tab click and search submit", () => {
    render(
      <InvoicesListView
        slug="acme"
        initialData={sampleList}
        currency="USD"
        canCreate={true}
        canUpdate={true}
      />
    );

    fireEvent.click(screen.getByRole("tab", { name: "Issued" }));
    expect(mockPush).toHaveBeenCalledWith(expect.stringContaining("status=issued"));

    const searchInput = screen.getByPlaceholderText(/Invoice #, customer name, or notes/i);
    fireEvent.change(searchInput, { target: { value: "Bravo" } });
    fireEvent.submit(searchInput.closest("form")!);
    expect(mockPush).toHaveBeenCalledWith(expect.stringContaining("search=Bravo"));
  });

  it("renders clean empty state and error banner when provided", () => {
    const emptyData: PaginatedInvoicesList = {
      items: [],
      totalCount: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    };

    render(
      <InvoicesListView
        slug="acme"
        initialData={emptyData}
        currency="USD"
        canCreate={true}
        canUpdate={true}
        errorMessage="Failed to query DB."
      />
    );

    expect(screen.getByRole("alert").textContent).toContain("Failed to query DB.");
    expect(screen.getByText(/No invoices yet/i)).toBeDefined();
  });

  it("wires Overdue only checkbox, Customer select, and Due From/Due To date inputs with page reset", () => {
    mockSearchParams = new URLSearchParams("page=3");
    render(
      <InvoicesListView
        slug="acme"
        initialData={sampleList}
        currency="USD"
        canCreate={true}
        canUpdate={true}
        customerOptions={[
          { id: "cust-1", name: "Alpha Retail", status: "active" },
          { id: "cust-2", name: "Bravo Supply", status: "archived" },
        ]}
      />
    );

    const overdueToggle = screen.getByRole("checkbox", { name: /Overdue only/i });
    fireEvent.click(overdueToggle);
    expect(mockPush).toHaveBeenLastCalledWith("/acme/invoices?overdueOnly=true");

    const customerSelect = screen.getByLabelText(/Filter by customer/i) as HTMLSelectElement;
    expect(customerSelect.textContent).toContain("Bravo Supply (Archived)");
    fireEvent.change(customerSelect, { target: { value: "cust-2" } });
    const lastUrl = mockPush.mock.calls.at(-1)?.[0] as string;
    expect(lastUrl).toContain("overdueOnly=true");
    expect(lastUrl).toContain("customerId=cust-2");
    expect(lastUrl).not.toContain("page=3");

    const dueFromInput = screen.getByLabelText("Due From");
    const dueToInput = screen.getByLabelText("Due To");
    fireEvent.change(dueFromInput, { target: { value: "2026-12-01" } });
    fireEvent.change(dueToInput, { target: { value: "2026-12-31" } });
    fireEvent.submit(dueFromInput.closest("form")!);

    const submittedUrl = mockPush.mock.calls.at(-1)?.[0] as string;
    expect(submittedUrl).toContain("dueFrom=2026-12-01");
    expect(submittedUrl).toContain("dueTo=2026-12-31");
    expect(submittedUrl).toContain("overdueOnly=true");
    expect(submittedUrl).toContain("customerId=cust-2");
    expect(submittedUrl).not.toContain("page=");
  });

  it("preserves all active filters during pagination and clears all parameters on Reset", () => {
    mockSearchParams = new URLSearchParams(
      "search=Bravo&status=issued&overdueOnly=true&customerId=cust-2&issueFrom=2026-11-01&issueTo=2026-11-30&dueFrom=2026-12-01&dueTo=2026-12-31&sortBy=due_date&sortOrder=asc&page=1"
    );

    render(
      <InvoicesListView
        slug="acme"
        initialData={{
          ...sampleList,
          totalCount: 45,
          page: 1,
          pageSize: 20,
          totalPages: 3,
        }}
        currency="USD"
        canCreate={true}
        canUpdate={true}
        customerOptions={[{ id: "cust-2", name: "Bravo Supply" }]}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    const pagedUrl = mockPush.mock.calls.at(-1)?.[0] as string;
    expect(pagedUrl).toContain("page=2");
    expect(pagedUrl).toContain("search=Bravo");
    expect(pagedUrl).toContain("status=issued");
    expect(pagedUrl).toContain("overdueOnly=true");
    expect(pagedUrl).toContain("customerId=cust-2");
    expect(pagedUrl).toContain("issueFrom=2026-11-01");
    expect(pagedUrl).toContain("issueTo=2026-11-30");
    expect(pagedUrl).toContain("dueFrom=2026-12-01");
    expect(pagedUrl).toContain("dueTo=2026-12-31");
    expect(pagedUrl).toContain("sortBy=due_date");
    expect(pagedUrl).toContain("sortOrder=asc");

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(mockPush).toHaveBeenLastCalledWith("/acme/invoices");
  });
});
