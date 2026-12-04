import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { createClient } from "@/lib/supabase/server";
import { getTenantContext, resolveTenantContext } from "@/lib/auth/context";
import * as permissions from "@/lib/auth/permissions";
import InvoicesPage from "@/app/[slug]/invoices/page";
import type { TenantContext } from "@/types/auth";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  useRouter: () => ({
    push: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return {
    ...actual,
    getTenantContext: vi.fn(),
    resolveTenantContext: vi.fn(),
  };
});

vi.mock("@/lib/auth/permissions", () => ({
  hasPermission: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
}));

describe("InvoicesPage Real Action + Schema Integration (F006-P3-REMEDIATION-01)", () => {
  const orgId = "11111111-1111-4111-8111-111111111111";
  const userId = "22222222-2222-4222-8222-222222222222";
  const customerUuid = "33333333-3333-4333-8333-333333333333";

  const mockContext: TenantContext = {
    user: {
      id: userId,
      email: "owner@acme.com",
      app_metadata: {},
      user_metadata: {},
      aud: "authenticated",
      created_at: "2026-11-01T00:00:00Z",
    },
    organization: {
      id: orgId,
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
      created_by: userId,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    },
    membership: {
      id: "44444444-4444-4444-8444-444444444444",
      organization_id: orgId,
      user_id: userId,
      role: "owner",
      status: "active",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    },
    role: "owner",
    activeOrganizations: [],
    permissions: [],
  };

  let invoicesBuilderMock: {
    eq: ReturnType<typeof vi.fn>;
    in: ReturnType<typeof vi.fn>;
    lt: ReturnType<typeof vi.fn>;
    gte: ReturnType<typeof vi.fn>;
    lte: ReturnType<typeof vi.fn>;
    or: ReturnType<typeof vi.fn>;
    order: ReturnType<typeof vi.fn>;
    range: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getTenantContext).mockResolvedValue(mockContext);
    vi.mocked(resolveTenantContext).mockResolvedValue({
      ok: true,
      context: mockContext,
    });
    vi.mocked(permissions.hasPermission).mockReturnValue(true);

    invoicesBuilderMock = {
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      lt: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      lte: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [], count: 0, error: null }),
    };

    const customersQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({
        data: [{ id: customerUuid, name: "Acme Client", status: "active" }],
        error: null,
      }),
    };

    vi.mocked(createClient).mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table === "customers") return customersQuery;
        return {
          select: vi.fn(() => invoicesBuilderMock),
        };
      }),
    } as never);
  });

  it("forwards combined FR-010 URL params through real getInvoicesAction and applies tenant-scoped Supabase filters", async () => {
    await InvoicesPage({
      params: Promise.resolve({ slug: "acme" }),
      searchParams: Promise.resolve({
        search: "INV-001",
        status: "issued",
        overdueOnly: "true",
        customerId: customerUuid,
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

    expect(invoicesBuilderMock.eq).toHaveBeenCalledWith("organization_id", orgId);
    expect(invoicesBuilderMock.eq).toHaveBeenCalledWith("status", "issued");
    expect(invoicesBuilderMock.in).toHaveBeenCalledWith("status", ["issued", "partially_paid"]);
    expect(invoicesBuilderMock.lt).toHaveBeenCalledWith(
      "due_date",
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
    );
    expect(invoicesBuilderMock.eq).toHaveBeenCalledWith("customer_id", customerUuid);
    expect(invoicesBuilderMock.gte).toHaveBeenCalledWith("issue_date", "2026-11-01");
    expect(invoicesBuilderMock.lte).toHaveBeenCalledWith("issue_date", "2026-11-30");
    expect(invoicesBuilderMock.gte).toHaveBeenCalledWith("due_date", "2026-12-01");
    expect(invoicesBuilderMock.lte).toHaveBeenCalledWith("due_date", "2026-12-31");
    expect(invoicesBuilderMock.order).toHaveBeenCalledWith("due_date", { ascending: true });
    expect(invoicesBuilderMock.range).toHaveBeenCalledWith(20, 39);
  });

  it("rejects invalid query values (overdueOnly=bogus, bad customerId, impossible dates, dueTo < dueFrom) safely before querying invoices", async () => {
    const invalidCases: Array<{
      label: string;
      params: Record<string, string>;
      expectedError: RegExp;
    }> = [
      {
        label: "non-boolean overdueOnly",
        params: { overdueOnly: "bogus" },
        expectedError: /Expected boolean/i,
      },
      {
        label: "malformed customerId",
        params: { customerId: "not-a-uuid" },
        expectedError: /Invalid customer ID format/i,
      },
      {
        label: "impossible dueFrom",
        params: { dueFrom: "2026-02-30" },
        expectedError: /Invalid calendar date/i,
      },
      {
        label: "dueTo before dueFrom",
        params: { dueFrom: "2026-12-15", dueTo: "2026-12-01" },
        expectedError: /dueTo date must be on or after dueFrom date/i,
      },
      {
        label: "non-numeric page",
        params: { page: "abc" },
        expectedError: /Invalid input/i,
      },
    ];

    for (const tc of invalidCases) {
      invoicesBuilderMock.range.mockClear();
      const el = await InvoicesPage({
        params: Promise.resolve({ slug: "acme" }),
        searchParams: Promise.resolve(tc.params),
      });

      expect(
        invoicesBuilderMock.range,
        `${tc.label} must abort before hitting invoices table`
      ).not.toHaveBeenCalled();

      const { unmount } = render(el);
      const alertText = screen.getByRole("alert").textContent || "";
      expect(alertText, tc.label).toMatch(tc.expectedError);
      unmount();
    }
  });
});
