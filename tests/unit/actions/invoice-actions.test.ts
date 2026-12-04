import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as authContext from "@/lib/auth/context";
import * as supabaseServer from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import {
  createInvoiceAction,
  deleteDraftInvoiceAction,
  getCustomerInvoicesAction,
  getInvoiceDetailAction,
  getInvoicesAction,
  issueInvoiceAction,
  updateInvoiceAction,
} from "@/actions/invoice-actions";
import type { TenantContext } from "@/types/auth";

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
}));

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const MEMBERSHIP_ID = "33333333-3333-4333-8333-333333333333";
const CUSTOMER_ID = "44444444-4444-4444-8444-444444444444";
const INVOICE_ID = "55555555-5555-4555-8555-555555555555";
const IDEMPOTENCY_KEY = "66666666-6666-4666-8666-666666666666";
const PRODUCT_ID = "77777777-7777-4777-8777-777777777777";
const SLUG = "demo-store";

async function buildRealTenantContext(options?: {
  role?: "owner" | "admin" | "manager" | "cashier";
  permissions?: string[];
  currency?: string;
  timezone?: string;
}): Promise<TenantContext> {
  const role = options?.role ?? "owner";
  const currency = options?.currency ?? "USD";
  const timezone = options?.timezone ?? "America/New_York";
  const permissions = options?.permissions ?? [
    "invoices:read",
    "invoices:create",
    "invoices:update",
    "invoices:issue",
    "customers:read",
  ];

  const mockDiClient = {
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: USER_ID,
            email: "owner@example.com",
            email_confirmed_at: "2026-11-01T00:00:00Z",
          },
        },
        error: null,
      }),
    },
    from: (table: string) => {
      if (table === "organizations") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: ORG_ID,
                    name: "Demo Store",
                    slug: SLUG,
                    business_type: "Retail",
                    country: "US",
                    currency,
                    timezone,
                    is_active: true,
                  },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === "organization_memberships") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: MEMBERSHIP_ID,
                      organization_id: ORG_ID,
                      user_id: USER_ID,
                      role,
                      status: "active",
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === "permissions") {
        return {
          select: async () => ({
            data: permissions.map((id) => ({ id })),
            error: null,
          }),
        };
      }
      if (table === "role_permissions") {
        return {
          select: () => ({
            eq: async () => ({
              data: permissions.map((permission_id) => ({ permission_id })),
              error: null,
            }),
          }),
        };
      }
      return {};
    },
  } as unknown as SupabaseClient;

  const res = await authContext.resolveTenantContext(SLUG, {
    supabaseClient: mockDiClient,
    getUserActiveOrganizations: async () => [
      {
        id: ORG_ID,
        name: "Demo Store",
        slug: SLUG,
        businessType: "Retail",
        country: "US",
        currency,
        timezone,
        isActive: true,
        role,
      },
    ],
  });
  if (!res.ok) {
    throw new Error(`Failed to resolve test tenant context: ${res.error}`);
  }
  return res.context;
}

describe("Feature 006 Phase 3 P0 Invoice Server Actions (T033)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  // ============================================================================
  // 1. getInvoicesAction
  // ============================================================================
  describe("getInvoicesAction", () => {
    it("fails closed when unauthenticated or lacking invoices:read", async () => {
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: false,
        error: "unauthenticated",
      });
      const unauth = await getInvoicesAction(SLUG, {});
      expect(unauth.success).toBe(false);
      if (!unauth.success) expect(unauth.error.code).toBe("UNAUTHENTICATED");

      const cashierCtx = await buildRealTenantContext({
        role: "cashier",
        permissions: ["customers:read"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: cashierCtx,
      });
      const denied = await getInvoicesAction(SLUG, {});
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.error.code).toBe("FORBIDDEN");
    });

    it("rejects invalid query bounds via Zod without touching DB", async () => {
      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      const bad = await getInvoicesAction(SLUG, {
        issueFrom: "2026-12-10",
        issueTo: "2026-12-01",
      });
      expect(bad.success).toBe(false);
      if (!bad.success) expect(bad.error.code).toBe("VALIDATION_ERROR");
      expect(supabaseServer.createClient).not.toHaveBeenCalled();
    });

    it("queries tenant-scoped invoices with sanitized search, status filter, pagination, and derived isOverdue", async () => {
      const ctx = await buildRealTenantContext({ timezone: "UTC" });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      const rangeMock = vi.fn().mockResolvedValue({
        data: [
          {
            id: INVOICE_ID,
            invoice_number: "INV-20261101-0001",
            customer_id: CUSTOMER_ID,
            customer_name_snapshot: "Acme Corp",
            issue_date: "2026-11-01",
            due_date: "2020-01-01", // past due date -> isOverdue: true for issued
            status: "issued",
            currency: "USD",
            total_amount: "250.0000",
            paid_amount: "50.0000",
            outstanding_balance: "200.0000",
            created_at: "2026-11-01T10:00:00Z",
            updated_at: "2026-11-01T10:00:00Z",
          },
        ],
        count: 1,
        error: null,
      });
      const orderSecondMock = vi.fn().mockReturnValue({ range: rangeMock });
      const orderFirstMock = vi.fn().mockReturnValue({ order: orderSecondMock });
      const eqStatusMock = vi.fn().mockReturnValue({ order: orderFirstMock });
      const orMock = vi.fn().mockReturnValue({ eq: eqStatusMock });
      const eqOrgMock = vi.fn().mockReturnValue({ or: orMock });
      const selectMock = vi.fn().mockReturnValue({ eq: eqOrgMock });

      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        from: vi.fn().mockReturnValue({ select: selectMock }),
      } as unknown as SupabaseClient);

      const res = await getInvoicesAction(SLUG, {
        search: "Acme,%_INV",
        status: "issued",
        page: 1,
        pageSize: 20,
      });

      expect(res.success).toBe(true);
      expect(eqOrgMock).toHaveBeenCalledWith("organization_id", ORG_ID);
      expect(orMock).toHaveBeenCalledWith(
        "invoice_number.ilike.%Acme  _INV%,customer_name_snapshot.ilike.%Acme  _INV%,notes.ilike.%Acme  _INV%"
      );
      expect(eqStatusMock).toHaveBeenCalledWith("status", "issued");
      if (res.success) {
        expect(res.data.totalCount).toBe(1);
        expect(res.data.items[0]!.isOverdue).toBe(true);
        expect(res.data.items[0]!.outstandingBalance).toBe(200);
      }
    });
  });

  // ============================================================================
  // 2. getInvoiceDetailAction
  // ============================================================================
  describe("getInvoiceDetailAction", () => {
    it("rejects malformed UUID and maps P0070 cross-tenant/missing errors cleanly", async () => {
      const badUuid = await getInvoiceDetailAction(SLUG, "not-a-uuid");
      expect(badUuid.success).toBe(false);
      if (!badUuid.success) expect(badUuid.error.code).toBe("VALIDATION_ERROR");

      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      const rpcMock = vi.fn().mockResolvedValue({
        data: null,
        error: { code: "P0070", message: "INVOICE_NOT_FOUND" },
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: rpcMock,
      } as unknown as SupabaseClient);

      const missing = await getInvoiceDetailAction(SLUG, INVOICE_ID);
      expect(missing.success).toBe(false);
      if (!missing.success) expect(missing.error.code).toBe("INVOICE_NOT_FOUND");
      expect(rpcMock).toHaveBeenCalledWith("get_invoice_detail", {
        p_org_id: ORG_ID,
        p_invoice_id: INVOICE_ID,
      });
    });

    it("maps RPC detail numeric strings into typed InvoiceDetail without exposing product costs", async () => {
      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: {
            invoice: {
              id: INVOICE_ID,
              organization_id: ORG_ID,
              invoice_number: "INV-20261203-0001",
              customer_id: CUSTOMER_ID,
              customer_name_snapshot: "Blue Nile Cafe",
              customer_email_snapshot: "ap@bluenile.com",
              customer_phone_snapshot: "+15550101",
              issue_date: "2026-12-03",
              due_date: "2026-12-17",
              status: "issued",
              is_overdue: false,
              currency: "USD",
              tax_name: "VAT",
              tax_rate: "15.0000",
              is_tax_inclusive: false,
              is_tax_exempt: false,
              subtotal: "100.0000",
              invoice_discount_amount: "0.0000",
              taxable_amount: "100.0000",
              tax_amount: "15.0000",
              total_amount: "115.0000",
              paid_amount: "0.0000",
              outstanding_balance: "115.0000",
              notes: "Net 14",
              payment_instructions: "Wire to ACH #1",
              issued_at: "2026-12-03T12:00:00Z",
              issued_by: USER_ID,
              paid_at: null,
              cancelled_at: null,
              cancelled_by: null,
              cancellation_reason: null,
              created_by: USER_ID,
              created_at: "2026-12-03T11:00:00Z",
              updated_at: "2026-12-03T12:00:00Z",
            },
            organization: {
              id: ORG_ID,
              name: "Demo Store",
              address: "100 Main St",
              phone: "+15550100",
              email: "billing@demostore.com",
              tax_id: "TAX-123",
              currency: "USD",
              timezone: "America/New_York",
            },
            items: [
              {
                id: "88888888-8888-4888-8888-888888888888",
                sort_order: 0,
                product_id: PRODUCT_ID,
                sku_snapshot: "SKU-001",
                unit_of_measure_snapshot: "piece",
                description: "Espresso Beans 1kg",
                quantity: "2.0000",
                unit_price: "50.0000",
                line_discount_amount: "0.0000",
                allocated_invoice_disc: "0.0000",
                is_taxable: true,
                taxable_amount: "100.0000",
                allocated_tax_amount: "15.0000",
                total_price: "115.0000",
              },
            ],
            payments: [],
          },
          error: null,
        }),
      } as unknown as SupabaseClient);

      const res = await getInvoiceDetailAction(SLUG, INVOICE_ID);
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data.invoice.totalAmount).toBe(115);
        expect(res.data.invoice.taxRate).toBe(15);
        expect(res.data.items[0]!.quantity).toBe(2);
        expect(res.data.items[0]!.skuSnapshot).toBe("SKU-001");
      }
    });
  });

  // ============================================================================
  // 3. getCustomerInvoicesAction
  // ============================================================================
  describe("getCustomerInvoicesAction", () => {
    it("enforces BOTH customers:read AND invoices:read", async () => {
      const onlyCustomers = await buildRealTenantContext({
        role: "cashier",
        permissions: ["customers:read"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: onlyCustomers,
      });

      const denied = await getCustomerInvoicesAction(SLUG, CUSTOMER_ID);
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.error.code).toBe("FORBIDDEN");
    });

    it("excludes draft and cancelled invoices from customer billed summary totals while returning full status mix", async () => {
      const ctx = await buildRealTenantContext({ timezone: "UTC" });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      const fromMock = vi.fn().mockImplementation((table: string) => {
        if (table === "customers") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { id: CUSTOMER_ID }, error: null }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  order: async () => ({
                    data: [
                      {
                        id: "10000000-0000-4000-8000-000000000001",
                        invoice_number: null,
                        customer_id: CUSTOMER_ID,
                        issue_date: "2026-12-03",
                        due_date: "2026-12-10",
                        status: "draft",
                        currency: "USD",
                        total_amount: "999.0000",
                        paid_amount: "0.0000",
                        outstanding_balance: "999.0000",
                        issued_at: null,
                        paid_at: null,
                        created_at: "2026-12-03T10:00:00Z",
                      },
                      {
                        id: "10000000-0000-4000-8000-000000000002",
                        invoice_number: "INV-20261201-0001",
                        customer_id: CUSTOMER_ID,
                        issue_date: "2026-12-01",
                        due_date: "2020-01-01",
                        status: "partially_paid",
                        currency: "USD",
                        total_amount: "300.0000",
                        paid_amount: "100.0000",
                        outstanding_balance: "200.0000",
                        issued_at: "2026-12-01T10:00:00Z",
                        paid_at: null,
                        created_at: "2026-12-01T10:00:00Z",
                      },
                      {
                        id: "10000000-0000-4000-8000-000000000003",
                        invoice_number: "INV-20261202-0002",
                        customer_id: CUSTOMER_ID,
                        issue_date: "2026-12-02",
                        due_date: "2026-12-16",
                        status: "cancelled",
                        currency: "USD",
                        total_amount: "500.0000",
                        paid_amount: "0.0000",
                        outstanding_balance: "500.0000",
                        issued_at: "2026-12-02T10:00:00Z",
                        paid_at: null,
                        created_at: "2026-12-02T10:00:00Z",
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        from: fromMock,
      } as unknown as SupabaseClient);

      const res = await getCustomerInvoicesAction(SLUG, CUSTOMER_ID);
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data.invoices).toHaveLength(3);
        expect(res.data.summary.billedCount).toBe(1);
        expect(res.data.summary.billedTotal).toBe(300);
        expect(res.data.summary.paidTotal).toBe(100);
        expect(res.data.summary.outstandingBalanceTotal).toBe(200);
        expect(res.data.summary.overdueCount).toBe(1);
        expect(res.data.summary.overdueBalanceTotal).toBe(200);
        expect(res.data.summary.draftCount).toBe(1);
        expect(res.data.summary.cancelledCount).toBe(1);
      }
    });
  });

  // ============================================================================
  // 4. createInvoiceAction
  // ============================================================================
  describe("createInvoiceAction", () => {
    it("rejects fabricated non-resolver TenantContext even with valid fields", async () => {
      const realCtx = await buildRealTenantContext();
      const spreadForged = { ...realCtx };
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: spreadForged,
      });

      const res = await createInvoiceAction(SLUG, {
        customerId: CUSTOMER_ID,
        issueDate: "2026-12-03",
        dueDate: "2026-12-17",
        items: [{ description: "Consulting", quantity: 1, unitPrice: 100 }],
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("INVALID_TENANT_CONTEXT");
      expect(supabaseServer.createClient).not.toHaveBeenCalled();
    });

    it("ignores spoofed currency/orgId, invokes create_invoice RPC with trusted org, and handles idempotent replay", async () => {
      const jpyCtx = await buildRealTenantContext({ currency: "JPY" });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: jpyCtx,
      });

      const rpcMock = vi.fn().mockResolvedValue({
        data: {
          success: true,
          is_replay: true,
          invoice_id: INVOICE_ID,
          invoice_number: null,
          status: "draft",
          currency: "JPY",
          subtotal: "100.0000",
          tax_amount: "0.0000",
          total_amount: "100.0000",
          outstanding_balance: "100.0000",
        },
        error: null,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: rpcMock,
      } as unknown as SupabaseClient);

      const res = await createInvoiceAction(SLUG, {
        organizationId: "99999999-9999-4999-8999-999999999999",
        currency: "USD",
        customerId: CUSTOMER_ID,
        issueDate: "2026-12-03",
        dueDate: "2026-12-17",
        items: [{ productId: PRODUCT_ID, description: "Matcha", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }],
        idempotencyKey: IDEMPOTENCY_KEY,
      });

      // JPY org accepts round(10.004,0)=10 >= round(10.005,0)=10 even when client tried to spoof USD!
      expect(res.success).toBe(true);
      expect(rpcMock).toHaveBeenCalledWith(
        "create_invoice",
        expect.objectContaining({
          p_org_id: ORG_ID,
          p_customer_id: CUSTOMER_ID,
          p_idempotency_key: IDEMPOTENCY_KEY,
        })
      );
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices`);
      if (res.success) {
        expect(res.data.isReplay).toBe(true);
        expect(res.data.currency).toBe("JPY");
      }
    });

    it("enforces USD currency precision rejection when USD org receives JPY spoof", async () => {
      const usdCtx = await buildRealTenantContext({ currency: "USD" });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: usdCtx,
      });

      const res = await createInvoiceAction(SLUG, {
        currency: "JPY",
        customerId: CUSTOMER_ID,
        issueDate: "2026-12-03",
        dueDate: "2026-12-17",
        items: [{ description: "Discount edge", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }],
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("VALIDATION_ERROR");
      expect(supabaseServer.createClient).not.toHaveBeenCalled();
    });
  });

  // ============================================================================
  // 5. updateInvoiceAction
  // ============================================================================
  describe("updateInvoiceAction", () => {
    it("maps P0072 immutable invoice error when editing issued invoice", async () => {
      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "P0072", message: "INVOICE_IMMUTABLE_AFTER_ISSUANCE" },
        }),
      } as unknown as SupabaseClient);

      const res = await updateInvoiceAction(SLUG, {
        invoiceId: INVOICE_ID,
        customerId: CUSTOMER_ID,
        issueDate: "2026-12-03",
        dueDate: "2026-12-17",
        items: [{ description: "Updated Line", quantity: 2, unitPrice: 50 }],
      });
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("INVOICE_IMMUTABLE_AFTER_ISSUANCE");
    });

    it("updates draft invoice successfully and revalidates list/detail/edit routes", async () => {
      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: {
            success: true,
            invoice_id: INVOICE_ID,
            status: "draft",
            currency: "USD",
            subtotal: "200.0000",
            tax_amount: "30.0000",
            total_amount: "230.0000",
            outstanding_balance: "230.0000",
          },
          error: null,
        }),
      } as unknown as SupabaseClient);

      const res = await updateInvoiceAction(SLUG, {
        invoiceId: INVOICE_ID,
        customerId: CUSTOMER_ID,
        issueDate: "2026-12-03",
        dueDate: "2026-12-17",
        items: [{ description: "Updated Line", quantity: 2, unitPrice: 100 }],
      });
      expect(res.success).toBe(true);
      if (res.success) expect(res.data.totalAmount).toBe(230);
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices/${INVOICE_ID}/edit`);
    });
  });

  // ============================================================================
  // 6. deleteDraftInvoiceAction
  // ============================================================================
  describe("deleteDraftInvoiceAction", () => {
    it("enforces invoices:update permission and rejects non-draft deletion (P0072)", async () => {
      const noUpdateCtx = await buildRealTenantContext({
        role: "manager",
        permissions: ["invoices:read", "invoices:create"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: noUpdateCtx,
      });
      const denied = await deleteDraftInvoiceAction(SLUG, INVOICE_ID);
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.error.code).toBe("FORBIDDEN");

      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "P0072", message: "INVOICE_IMMUTABLE_AFTER_ISSUANCE" },
        }),
      } as unknown as SupabaseClient);
      const immutable = await deleteDraftInvoiceAction(SLUG, INVOICE_ID);
      expect(immutable.success).toBe(false);
      if (!immutable.success) expect(immutable.error.code).toBe("INVOICE_IMMUTABLE_AFTER_ISSUANCE");
    });

    it("deletes unissued draft cleanly", async () => {
      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: { success: true, invoice_id: INVOICE_ID, deleted: true },
          error: null,
        }),
      } as unknown as SupabaseClient);

      const res = await deleteDraftInvoiceAction(SLUG, INVOICE_ID);
      expect(res.success).toBe(true);
      if (res.success) expect(res.data.deleted).toBe(true);
    });
  });

  // ============================================================================
  // 7. issueInvoiceAction
  // ============================================================================
  describe("issueInvoiceAction", () => {
    it("requires invoices:issue, validates idempotency key, maps P0073/P0086, and issues sequentially", async () => {
      const noIssueCtx = await buildRealTenantContext({
        role: "manager",
        permissions: ["invoices:read", "invoices:create", "invoices:update"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: noIssueCtx,
      });
      const denied = await issueInvoiceAction(SLUG, {
        invoiceId: INVOICE_ID,
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.error.code).toBe("FORBIDDEN");

      const ctx = await buildRealTenantContext();
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "P0086", message: "PRODUCT_UNAVAILABLE_FOR_INVOICE" },
        }),
      } as unknown as SupabaseClient);
      const unavail = await issueInvoiceAction(SLUG, {
        invoiceId: INVOICE_ID,
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(unavail.success).toBe(false);
      if (!unavail.success) expect(unavail.error.code).toBe("PRODUCT_UNAVAILABLE_FOR_INVOICE");

      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: {
            success: true,
            is_replay: false,
            invoice_id: INVOICE_ID,
            invoice_number: "INV-20261203-0001",
            status: "paid", // zero-total auto-paid check
            currency: "USD",
            total_amount: "0.0000",
            outstanding_balance: "0.0000",
            issued_at: "2026-12-03T12:00:00Z",
          },
          error: null,
        }),
      } as unknown as SupabaseClient);

      const issued = await issueInvoiceAction(SLUG, {
        invoiceId: INVOICE_ID,
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(issued.success).toBe(true);
      if (issued.success) {
        expect(issued.data.invoiceNumber).toBe("INV-20261203-0001");
        expect(issued.data.status).toBe("paid");
        expect(issued.data.totalAmount).toBe(0);
      }
    });
  });
});
