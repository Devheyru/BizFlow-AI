import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  assertResolvedTenantContext,
  isResolvedTenantContext,
  resolveTenantContext,
} from "@/lib/auth/context";
import * as guards from "@/lib/auth/guards";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("@/lib/auth/guards", () => ({
  getUserActiveOrganizations: vi.fn(),
}));

describe("T036: resolveTenantContext Unit Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns unauthenticated when getUser returns null user", async () => {
    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: new Error("No session") }),
      },
    } as unknown as SupabaseClient;

    const result = await resolveTenantContext("test-slug", { supabaseClient: mockClient });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("unauthenticated");
    }
  });

  it("returns unverified when user.email_confirmed_at is null", async () => {
    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: {
            user: { id: "u-1", email: "unv@example.com", email_confirmed_at: null },
          },
          error: null,
        }),
      },
    } as unknown as SupabaseClient;

    const result = await resolveTenantContext("test-slug", { supabaseClient: mockClient });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("unverified");
    }
  });

  it("returns no_organizations when user belongs to 0 active organizations", async () => {
    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: {
            user: { id: "u-1", email: "user@example.com", email_confirmed_at: "2026-10-31" },
          },
          error: null,
        }),
      },
    } as unknown as SupabaseClient;

    vi.mocked(guards.getUserActiveOrganizations).mockResolvedValue([]);

    const result = await resolveTenantContext("test-slug", { supabaseClient: mockClient });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("no_organizations");
    }
  });

  it("returns not_found when requested slug does not match any active organization", async () => {
    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: {
            user: { id: "u-1", email: "user@example.com", email_confirmed_at: "2026-10-31" },
          },
          error: null,
        }),
      },
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            }),
          }),
        }),
      }),
    } as unknown as SupabaseClient;

    vi.mocked(guards.getUserActiveOrganizations).mockResolvedValue([
      {
        id: "org-1",
        name: "Store 1",
        slug: "store-1",
        businessType: "Retail",
        country: "US",
        currency: "USD",
        timezone: "UTC",
        isActive: true,
        role: "owner",
      },
    ]);

    const result = await resolveTenantContext("other-store", { supabaseClient: mockClient });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("not_found");
    }
  });

  it("returns forbidden when user does not have active membership in the organization", async () => {
    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: {
            user: { id: "u-1", email: "user@example.com", email_confirmed_at: "2026-10-31" },
          },
          error: null,
        }),
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "organizations") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: { id: "org-1", name: "Store 1", slug: "store-1", is_active: true },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "organization_memberships") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        return {};
      }),
    } as unknown as SupabaseClient;

    vi.mocked(guards.getUserActiveOrganizations).mockResolvedValue([
      {
        id: "org-1",
        name: "Store 1",
        slug: "store-1",
        businessType: "Retail",
        country: "US",
        currency: "USD",
        timezone: "UTC",
        isActive: true,
        role: "owner",
      },
    ]);

    const result = await resolveTenantContext("store-1", { supabaseClient: mockClient });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("forbidden");
    }
  });

  it("returns success context when user is authenticated, verified, and has active membership", async () => {
    const mockOrg = {
      id: "org-1",
      name: "Store 1",
      slug: "store-1",
      business_type: "Retail",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      is_active: true,
    };
    const mockMembership = {
      id: "mem-1",
      organization_id: "org-1",
      user_id: "u-1",
      role: "owner",
      status: "active",
    };

    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: {
            user: { id: "u-1", email: "owner@example.com", email_confirmed_at: "2026-10-31" },
          },
          error: null,
        }),
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "organizations") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: mockOrg, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === "organization_memberships") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: mockMembership, error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "permissions") {
          return {
            select: vi.fn().mockResolvedValue({
              data: [
                { id: "employees:read" },
                { id: "employees:invite" },
                { id: "employees:update_role" },
                { id: "employees:suspend" },
                { id: "employees:remove" },
                { id: "employees:invitations_read" },
                { id: "employees:invitations_revoke" },
              ],
              error: null,
            }),
          };
        }
        if (table === "role_permissions") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: [{ permission_id: "employees:read" }],
                error: null,
              }),
            }),
          };
        }
        return {};
      }),
    } as unknown as SupabaseClient;

    vi.mocked(guards.getUserActiveOrganizations).mockResolvedValue([
      {
        id: "org-1",
        name: "Store 1",
        slug: "store-1",
        businessType: "Retail",
        country: "US",
        currency: "USD",
        timezone: "America/New_York",
        isActive: true,
        role: "owner",
      },
    ]);

    const result = await resolveTenantContext("store-1", { supabaseClient: mockClient });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.context.organization.id).toBe("org-1");
      expect(result.context.role).toBe("owner");
      expect(result.context.user.id).toBe("u-1");
      expect(result.context.activeOrganizations).toHaveLength(1);
      expect(result.context.permissions).toContain("employees:read");
    }
  });

  it("fails closed (forbidden) when database permission query returns an error", async () => {
    const mockOrg = {
      id: "org-1",
      name: "Store 1",
      slug: "store-1",
      business_type: "Retail",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      is_active: true,
    };
    const mockMembership = {
      id: "mem-2",
      organization_id: "org-1",
      user_id: "u-2",
      role: "admin",
      status: "active",
    };

    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: {
            user: { id: "u-2", email: "admin@example.com", email_confirmed_at: "2026-10-31" },
          },
          error: null,
        }),
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "organizations") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: mockOrg, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === "organization_memberships") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: mockMembership, error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "role_permissions") {
          // Simulate database query failure / RLS denial
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: null,
                error: { code: "42501", message: "permission denied for table role_permissions" },
              }),
            }),
          };
        }
        return {};
      }),
    } as unknown as SupabaseClient;

    vi.mocked(guards.getUserActiveOrganizations).mockResolvedValue([
      {
        id: "org-1",
        name: "Store 1",
        slug: "store-1",
        businessType: "Retail",
        country: "US",
        currency: "USD",
        timezone: "America/New_York",
        isActive: true,
        role: "admin",
      },
    ]);

    const result = await resolveTenantContext("store-1", { supabaseClient: mockClient });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("forbidden");
    }
  });

  it("mints unforgeable runtime provenance only inside resolveTenantContext and rejects fabricated, spread, or proxied contexts", async () => {
    const mockOrg = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Store 1",
      slug: "store-1",
      business_type: "Retail",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      is_active: true,
    };
    const mockMembership = {
      id: "22222222-2222-4222-8222-222222222222",
      organization_id: mockOrg.id,
      user_id: "33333333-3333-4333-8333-333333333333",
      role: "owner",
      status: "active",
    };

    const mockClient = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: {
            user: {
              id: mockMembership.user_id,
              email: "owner@example.com",
              email_confirmed_at: "2026-10-31",
            },
          },
          error: null,
        }),
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "organizations") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: mockOrg, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === "organization_memberships") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: mockMembership, error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "permissions") {
          return {
            select: vi.fn().mockResolvedValue({
              data: [{ id: "invoices:create" }],
              error: null,
            }),
          };
        }
        return {};
      }),
    } as unknown as SupabaseClient;

    const result = await resolveTenantContext("store-1", {
      supabaseClient: mockClient,
      getUserActiveOrganizations: async () => [
        {
          id: mockOrg.id,
          name: mockOrg.name,
          slug: mockOrg.slug,
          businessType: mockOrg.business_type,
          country: mockOrg.country,
          currency: mockOrg.currency,
          timezone: mockOrg.timezone,
          isActive: true,
          role: "owner",
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("Expected resolver success");
    }

    const realCtx = result.context;
    expect(isResolvedTenantContext(realCtx)).toBe(true);
    expect(assertResolvedTenantContext(realCtx)).toBe(realCtx);
    expect(Object.isFrozen(realCtx)).toBe(true);
    expect(Object.isFrozen(realCtx.organization)).toBe(true);
    expect(Object.isFrozen(realCtx.membership)).toBe(true);

    // Structural literal with identical values is rejected
    const fabricated = {
      user: realCtx.user,
      organization: realCtx.organization,
      membership: realCtx.membership,
      role: realCtx.role,
      activeOrganizations: realCtx.activeOrganizations,
      permissions: realCtx.permissions,
    };
    expect(isResolvedTenantContext(fabricated)).toBe(false);
    expect(() => assertResolvedTenantContext(fabricated)).toThrow(/INVALID_TENANT_CONTEXT/);

    // Spread, Object.assign, Object.create, Proxy, and symbol-descriptor cloning all fail
    const spreadCopy = { ...realCtx };
    const assignCopy = Object.assign({}, realCtx);
    const protoClone = Object.create(realCtx);
    const proxyCopy = new Proxy(realCtx, {});
    const symbolCloned: Record<PropertyKey, unknown> = { ...realCtx };
    for (const sym of Object.getOwnPropertySymbols(realCtx)) {
      const desc = Object.getOwnPropertyDescriptor(realCtx, sym);
      if (desc) {
        Object.defineProperty(symbolCloned, sym, desc);
      }
    }

    for (const untrusted of [spreadCopy, assignCopy, protoClone, proxyCopy, symbolCloned]) {
      expect(isResolvedTenantContext(untrusted)).toBe(false);
      expect(() => assertResolvedTenantContext(untrusted as typeof realCtx)).toThrow(
        /INVALID_TENANT_CONTEXT/
      );
    }
  });
});

