import { describe, it, expect, vi, beforeEach } from "vitest";
import { notFound, redirect } from "next/navigation";
import { getTenantContext } from "@/lib/auth/context";
import * as permissions from "@/lib/auth/permissions";
import * as invoiceActions from "@/actions/invoice-actions";
import * as customerActions from "@/actions/customer-actions";
import * as formData from "@/lib/invoices/form-data";
import { createClient } from "@/lib/supabase/server";
import InvoicesPage from "@/app/[slug]/invoices/page";
import NewInvoicePage from "@/app/[slug]/invoices/new/page";
import EditInvoicePage from "@/app/[slug]/invoices/[invoiceId]/edit/page";
import InvoiceDetailPage from "@/app/[slug]/invoices/[invoiceId]/page";
import CustomerDetailPage from "@/app/[slug]/customers/[customerId]/page";
import type { TenantContext } from "@/types/auth";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

vi.mock("@/lib/auth/context", () => ({
  getTenantContext: vi.fn(),
}));

vi.mock("@/lib/auth/permissions", () => ({
  hasPermission: vi.fn(),
}));

vi.mock("@/actions/invoice-actions", () => ({
  getInvoicesAction: vi.fn(),
  getInvoiceDetailAction: vi.fn(),
  getCustomerInvoicesAction: vi.fn(),
}));

vi.mock("@/actions/customer-actions", () => ({
  getCustomerDetailAction: vi.fn(),
  getCustomerPurchaseHistoryAction: vi.fn(),
}));

vi.mock("@/lib/invoices/form-data", () => ({
  loadInvoiceFormDependencies: vi.fn(),
  loadInvoiceCustomerRecord: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
}));

describe("Invoice & Customer Detail RSC Page Gates (T034, T036, T037, T038)", () => {
  const mockContext: TenantContext = {
    user: {
      id: "user-1",
      email: "owner@acme.com",
      app_metadata: {},
      user_metadata: {},
      aud: "authenticated",
      created_at: "2026-11-01T00:00:00Z",
    },
    organization: {
      id: "org-1",
      name: "Acme",
      slug: "acme",
      address: null,
      phone: null,
      email: null,
      tax_id: null,
      business_type: "retail",
      country: "US",
      currency: "USD",
      timezone: "UTC",
      is_active: true,
      client_mutation_id: null,
      closed_at: null,
      closed_by: null,
      created_by: "user-1",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    },
    membership: {
      id: "mem-1",
      organization_id: "org-1",
      user_id: "user-1",
      role: "owner",
      status: "active",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    },
    role: "owner",
    activeOrganizations: [],
    permissions: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getTenantContext).mockResolvedValue(mockContext);
  });

  it("denies /invoices with notFound() when invoices:read is missing", async () => {
    vi.mocked(permissions.hasPermission).mockReturnValue(false);
    await expect(
      InvoicesPage({
        params: Promise.resolve({ slug: "acme" }),
        searchParams: Promise.resolve({}),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalled();
  });

  it("denies /invoices/new with notFound() when invoices:create is missing", async () => {
    vi.mocked(permissions.hasPermission).mockReturnValue(false);
    await expect(
      NewInvoicePage({
        params: Promise.resolve({ slug: "acme" }),
        searchParams: Promise.resolve({}),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("redirects /invoices/[id]/edit to detail page if invoice is no longer draft", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation((_ctx, perm) => perm === "invoices:update");
    vi.mocked(invoiceActions.getInvoiceDetailAction).mockResolvedValue({
      success: true,
      data: {
        invoice: {
          id: "inv-1",
          organizationId: "org-1",
          invoiceNumber: "INV-20261201-0001",
          customerId: "cust-1",
          customerNameSnapshot: "Alpha",
          customerEmailSnapshot: null,
          customerPhoneSnapshot: null,
          issueDate: "2026-12-01",
          dueDate: "2026-12-15",
          status: "issued",
          isOverdue: false,
          currency: "USD",
          taxName: "VAT",
          taxRate: 15,
          isTaxInclusive: false,
          isTaxExempt: false,
          subtotal: 100,
          invoiceDiscountAmount: 0,
          taxableAmount: 100,
          taxAmount: 15,
          totalAmount: 115,
          paidAmount: 0,
          outstandingBalance: 115,
          notes: null,
          paymentInstructions: null,
          issuedAt: "2026-12-01T12:00:00Z",
          issuedBy: "user-1",
          paidAt: null,
          cancelledAt: null,
          cancelledBy: null,
          cancellationReason: null,
          createdBy: "user-1",
          createdAt: "2026-12-01T10:00:00Z",
          updatedAt: "2026-12-01T12:00:00Z",
        },
        organization: {
          id: "org-1",
          name: "Acme",
          address: null,
          phone: null,
          email: null,
          taxId: null,
          currency: "USD",
          timezone: "UTC",
        },
        items: [],
        payments: [],
      },
    });

    await expect(
      EditInvoicePage({
        params: Promise.resolve({ slug: "acme", invoiceId: "inv-1" }),
      })
    ).rejects.toThrow("NEXT_REDIRECT:/acme/invoices/inv-1");
    expect(redirect).toHaveBeenCalledWith("/acme/invoices/inv-1");
    expect(formData.loadInvoiceFormDependencies).not.toHaveBeenCalled();
  });

  it("gracefully renders /invoices/[id] even if organization_audit_events RLS rejects or returns empty", async () => {
    vi.mocked(permissions.hasPermission).mockReturnValue(true);
    vi.mocked(invoiceActions.getInvoiceDetailAction).mockResolvedValue({
      success: true,
      data: {
        invoice: {
          id: "inv-draft",
          organizationId: "org-1",
          invoiceNumber: null,
          customerId: "cust-1",
          customerNameSnapshot: "Alpha",
          customerEmailSnapshot: null,
          customerPhoneSnapshot: null,
          issueDate: "2026-12-01",
          dueDate: "2026-12-15",
          status: "draft",
          isOverdue: false,
          currency: "USD",
          taxName: "VAT",
          taxRate: 15,
          isTaxInclusive: false,
          isTaxExempt: false,
          subtotal: 100,
          invoiceDiscountAmount: 0,
          taxableAmount: 100,
          taxAmount: 15,
          totalAmount: 115,
          paidAmount: 0,
          outstandingBalance: 115,
          notes: null,
          paymentInstructions: null,
          issuedAt: null,
          issuedBy: null,
          paidAt: null,
          cancelledAt: null,
          cancelledBy: null,
          cancellationReason: null,
          createdBy: "user-1",
          createdAt: "2026-12-01T10:00:00Z",
          updatedAt: "2026-12-01T10:00:00Z",
        },
        organization: {
          id: "org-1",
          name: "Acme",
          address: null,
          phone: null,
          email: null,
          taxId: null,
          currency: "USD",
          timezone: "UTC",
        },
        items: [],
        payments: [],
      },
    });
    vi.mocked(createClient).mockRejectedValue(new Error("RLS blocked"));

    const element = await InvoiceDetailPage({
      params: Promise.resolve({ slug: "acme", invoiceId: "inv-draft" }),
    });
    expect(element).toBeDefined();
  });

  it("skips getCustomerInvoicesAction on Customer Detail page when user has customers:read but lacks invoices:read", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) => perm === "customers:read"
    );
    vi.mocked(customerActions.getCustomerDetailAction).mockResolvedValue({
      success: true,
      data: {
        id: "cust-1",
        organizationId: "org-1",
        name: "Alpha",
        phone: null,
        email: null,
        notes: null,
        status: "active",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        purchaseCount: null,
        totalSpent: null,
        lastPurchaseAt: null,
      },
    });

    await CustomerDetailPage({
      params: Promise.resolve({ slug: "acme", customerId: "cust-1" }),
    });

    expect(invoiceActions.getCustomerInvoicesAction).not.toHaveBeenCalled();
  });

  it("forwards complete FR-010 searchParams and loads tenant customers on /invoices when permitted", async () => {
    vi.mocked(permissions.hasPermission).mockReturnValue(true);
    vi.mocked(invoiceActions.getInvoicesAction).mockResolvedValue({
      success: true,
      data: {
        items: [],
        totalCount: 0,
        page: 2,
        pageSize: 20,
        totalPages: 2,
      },
    });

    const mockOrder = vi.fn().mockResolvedValue({
      data: [{ id: "11111111-1111-4111-8111-111111111111", name: "Acme Client", status: "active" }],
      error: null,
    });
    const mockEq = vi.fn(() => ({ order: mockOrder }));
    const mockSelect = vi.fn(() => ({ eq: mockEq }));
    vi.mocked(createClient).mockResolvedValue({
      from: vi.fn(() => ({ select: mockSelect })),
    } as never);

    const custUuid = "11111111-1111-4111-8111-111111111111";
    const element = await InvoicesPage({
      params: Promise.resolve({ slug: "acme" }),
      searchParams: Promise.resolve({
        search: "INV-001",
        status: "issued",
        overdueOnly: "true",
        customerId: custUuid,
        issueFrom: "2026-11-01",
        issueTo: "2026-11-30",
        dueFrom: "2026-12-01",
        dueTo: "2026-12-31",
        sortBy: "due_date",
        sortOrder: "asc",
        page: "2",
        pageSize: "20",
      }),
    });

    expect(invoiceActions.getInvoicesAction).toHaveBeenCalledWith("acme", {
      search: "INV-001",
      status: "issued",
      overdueOnly: true,
      customerId: custUuid,
      issueFrom: "2026-11-01",
      issueTo: "2026-11-30",
      dueFrom: "2026-12-01",
      dueTo: "2026-12-31",
      sortBy: "due_date",
      sortOrder: "asc",
      page: 2,
      pageSize: 20,
    });
    expect(mockEq).toHaveBeenCalledWith("organization_id", "org-1");
    expect(element.props.children.props.customerOptions).toEqual([
      { id: custUuid, name: "Acme Client", status: "active" },
    ]);
  });

  it("does not query customers table on /invoices when user lacks customers:read", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) => perm === "invoices:read"
    );
    vi.mocked(invoiceActions.getInvoicesAction).mockResolvedValue({
      success: true,
      data: { items: [], totalCount: 0, page: 1, pageSize: 20, totalPages: 1 },
    });

    const element = await InvoicesPage({
      params: Promise.resolve({ slug: "acme" }),
      searchParams: Promise.resolve({}),
    });

    expect(createClient).not.toHaveBeenCalled();
    expect(element.props.children.props.customerOptions).toEqual([]);
  });

  it("sanitizes payments out of InvoiceDetailPage serialized props when invoice_payments:read is missing", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) => perm === "invoices:read" || perm === "invoice_payments:create"
    );
    vi.mocked(invoiceActions.getInvoiceDetailAction).mockResolvedValue({
      success: true,
      data: {
        invoice: {
          id: "inv-issued",
          organizationId: "org-1",
          invoiceNumber: "INV-20261204-0001",
          customerId: "cust-1",
          customerNameSnapshot: "Alpha",
          customerEmailSnapshot: null,
          customerPhoneSnapshot: null,
          issueDate: "2026-12-01",
          dueDate: "2026-12-15",
          status: "partially_paid",
          isOverdue: false,
          currency: "USD",
          taxName: "VAT",
          taxRate: 0,
          isTaxInclusive: false,
          isTaxExempt: true,
          subtotal: 200,
          invoiceDiscountAmount: 0,
          taxableAmount: 0,
          taxAmount: 0,
          totalAmount: 200,
          paidAmount: 75,
          outstandingBalance: 125,
          notes: null,
          paymentInstructions: null,
          issuedAt: "2026-12-01T10:00:00Z",
          issuedBy: "user-1",
          paidAt: null,
          cancelledAt: null,
          cancelledBy: null,
          cancellationReason: null,
          createdBy: "user-1",
          createdAt: "2026-12-01T10:00:00Z",
          updatedAt: "2026-12-01T10:00:00Z",
        },
        organization: {
          id: "org-1",
          name: "Acme",
          address: null,
          phone: null,
          email: null,
          taxId: null,
          currency: "USD",
          timezone: "UTC",
        },
        items: [],
        payments: [
          {
            id: "pay-1",
            paymentNumber: "IPAY-20261204-0001",
            paymentMethod: "cash",
            amount: 75,
            balanceAfterPayment: 125,
            paymentDate: "2026-12-04",
            referenceNo: null,
            notes: null,
            status: "recorded",
            reversedAt: null,
            reversedBy: null,
            reversalReason: null,
            createdBy: "user-1",
            createdAt: "2026-12-04T10:00:00Z",
          },
        ],
      },
    });
    vi.mocked(createClient).mockRejectedValue(new Error("Audit skipped"));

    const element = await InvoiceDetailPage({
      params: Promise.resolve({ slug: "acme", invoiceId: "inv-issued" }),
    });

    expect(element.props.children.props.canViewPayments).toBe(false);
    expect(element.props.children.props.canRecordPayment).toBe(true);
    expect(element.props.children.props.canCancel).toBe(false);
    expect(element.props.children.props.canReversePayment).toBe(false);
    expect(element.props.children.props.detail.payments).toEqual([]);
  });

  it("forwards canCancel and canReversePayment permissions on InvoiceDetailPage cleanly", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) =>
        perm === "invoices:read" ||
        perm === "invoices:cancel" ||
        perm === "invoice_payments:reverse"
    );
    vi.mocked(invoiceActions.getInvoiceDetailAction).mockResolvedValue({
      success: true,
      data: {
        invoice: {
          id: "inv-issued",
          organizationId: "org-1",
          invoiceNumber: "INV-20261204-0001",
          customerId: "cust-1",
          customerNameSnapshot: "Alpha",
          customerEmailSnapshot: null,
          customerPhoneSnapshot: null,
          issueDate: "2026-12-01",
          dueDate: "2026-12-15",
          status: "issued",
          isOverdue: false,
          currency: "USD",
          taxName: "VAT",
          taxRate: 0,
          isTaxInclusive: false,
          isTaxExempt: true,
          subtotal: 200,
          invoiceDiscountAmount: 0,
          taxableAmount: 0,
          taxAmount: 0,
          totalAmount: 200,
          paidAmount: 0,
          outstandingBalance: 200,
          notes: null,
          paymentInstructions: null,
          issuedAt: "2026-12-01T10:00:00Z",
          issuedBy: "user-1",
          paidAt: null,
          cancelledAt: null,
          cancelledBy: null,
          cancellationReason: null,
          createdBy: "user-1",
          createdAt: "2026-12-01T10:00:00Z",
          updatedAt: "2026-12-01T10:00:00Z",
        },
        organization: {
          id: "org-1",
          name: "Acme",
          address: null,
          phone: null,
          email: null,
          taxId: null,
          currency: "USD",
          timezone: "UTC",
        },
        items: [],
        payments: [],
      },
    });
    vi.mocked(createClient).mockRejectedValue(new Error("Audit skipped"));

    const element = await InvoiceDetailPage({
      params: Promise.resolve({ slug: "acme", invoiceId: "inv-issued" }),
    });

    expect(element.props.children.props.canCancel).toBe(true);
    expect(element.props.children.props.canReversePayment).toBe(true);
  });
});
