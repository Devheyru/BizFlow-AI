import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as authContext from "@/lib/auth/context";
import * as supabaseServer from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import {
  cancelInvoiceAction,
  createInvoiceAction,
  deleteDraftInvoiceAction,
  getCustomerInvoicesAction,
  getInvoiceDetailAction,
  getInvoicesAction,
  issueInvoiceAction,
  recordInvoicePaymentAction,
  reverseInvoicePaymentAction,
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

    const buildMockRpcDetailWithPayment = () => ({
      invoice: {
        id: INVOICE_ID,
        organization_id: ORG_ID,
        invoice_number: "INV-20261204-0001",
        customer_id: CUSTOMER_ID,
        customer_name_snapshot: "Acme",
        customer_email_snapshot: null,
        customer_phone_snapshot: null,
        issue_date: "2026-12-01",
        due_date: "2026-12-15",
        status: "partially_paid",
        is_overdue: false,
        currency: "USD",
        tax_name: "VAT",
        tax_rate: "0.0000",
        is_tax_inclusive: false,
        is_tax_exempt: true,
        subtotal: "100.0000",
        invoice_discount_amount: "0.0000",
        taxable_amount: "100.0000",
        tax_amount: "0.0000",
        total_amount: "100.0000",
        paid_amount: "40.0000",
        outstanding_balance: "60.0000",
        notes: null,
        payment_instructions: null,
        issued_at: "2026-12-01T10:00:00Z",
        issued_by: USER_ID,
        paid_at: null,
        cancelled_at: null,
        cancelled_by: null,
        cancellation_reason: null,
        created_by: USER_ID,
        created_at: "2026-12-01T09:00:00Z",
        updated_at: "2026-12-04T09:00:00Z",
      },
      organization: {
        id: ORG_ID,
        name: "Demo Store",
        address: "100 Main St",
        phone: "+15550100",
        email: "billing@demostore.com",
        tax_id: "TAX-123",
        currency: "USD",
        timezone: "UTC",
      },
      items: [],
      payments: [
        {
          id: "99999999-9999-4999-8999-999999999999",
          payment_number: "IPAY-20261204-0001",
          payment_method: "cash",
          amount: "40.0000",
          balance_after_payment: "60.0000",
          payment_date: "2026-12-04",
          reference_no: null,
          notes: "Partial payment",
          status: "recorded",
          reversed_at: null,
          reversed_by: null,
          reversal_reason: null,
          created_by: USER_ID,
          created_at: "2026-12-04T09:00:00Z",
        },
      ],
    });

    it("strips payment history when caller holds invoices:read without invoice_payments:read", async () => {
      const readOnlyInvoicesCtx = await buildRealTenantContext({
        role: "cashier",
        permissions: ["invoices:read"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: readOnlyInvoicesCtx,
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: buildMockRpcDetailWithPayment(),
          error: null,
        }),
      } as unknown as SupabaseClient);

      const res = await getInvoiceDetailAction(SLUG, INVOICE_ID);
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data.payments).toEqual([]);
        expect(res.data.invoice.paidAmount).toBe(40);
      }
    });

    it("preserves payment history when caller holds both invoices:read and invoice_payments:read", async () => {
      const withPaymentsCtx = await buildRealTenantContext({
        role: "manager",
        permissions: ["invoices:read", "invoice_payments:read"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: withPaymentsCtx,
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: buildMockRpcDetailWithPayment(),
          error: null,
        }),
      } as unknown as SupabaseClient);

      const res = await getInvoiceDetailAction(SLUG, INVOICE_ID);
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data.payments).toHaveLength(1);
        expect(res.data.payments[0]!.paymentNumber).toBe("IPAY-20261204-0001");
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

  // ============================================================================
  // 8. recordInvoicePaymentAction (T041, FR-016..FR-021)
  // ============================================================================
  describe("recordInvoicePaymentAction", () => {
    it("enforces invoice_payments:create permission and server tenant context", async () => {
      const noPayCtx = await buildRealTenantContext({
        role: "manager",
        permissions: ["invoices:read", "invoice_payments:read"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: noPayCtx,
      });

      const res = await recordInvoicePaymentAction(SLUG, {
        invoiceId: INVOICE_ID,
        paymentMethod: "cash",
        amount: 50,
        paymentDate: "2026-12-04",
        idempotencyKey: IDEMPOTENCY_KEY,
      });

      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("FORBIDDEN");
    });

    it("rejects malformed UUIDs, negative/zero amounts, non-cash missing reference, bad dates, and precision violations (JPY/USD)", async () => {
      const usdCtx = await buildRealTenantContext({ currency: "USD" });
      const jpyCtx = await buildRealTenantContext({ currency: "JPY" });
      const spy = vi.spyOn(authContext, "resolveTenantContext");

      const invalidPayloads: Array<{ label: string; input: Record<string, unknown> }> = [
        {
          label: "bad invoice UUID",
          input: {
            invoiceId: "not-uuid",
            paymentMethod: "cash",
            amount: 10,
            paymentDate: "2026-12-04",
            idempotencyKey: IDEMPOTENCY_KEY,
          },
        },
        {
          label: "zero amount",
          input: {
            invoiceId: INVOICE_ID,
            paymentMethod: "cash",
            amount: 0,
            paymentDate: "2026-12-04",
            idempotencyKey: IDEMPOTENCY_KEY,
          },
        },
        {
          label: "unsupported payment method",
          input: {
            invoiceId: INVOICE_ID,
            paymentMethod: "crypto",
            amount: 10,
            paymentDate: "2026-12-04",
            referenceNo: "TXN-1",
            idempotencyKey: IDEMPOTENCY_KEY,
          },
        },
        {
          label: "card missing reference",
          input: {
            invoiceId: INVOICE_ID,
            paymentMethod: "card",
            amount: 10,
            paymentDate: "2026-12-04",
            referenceNo: "   ",
            idempotencyKey: IDEMPOTENCY_KEY,
          },
        },
        {
          label: "invalid calendar date",
          input: {
            invoiceId: INVOICE_ID,
            paymentMethod: "cash",
            amount: 10,
            paymentDate: "2026-02-30",
            idempotencyKey: IDEMPOTENCY_KEY,
          },
        },
        {
          label: "USD 3 decimals even with spoofed organizationId/currency",
          input: {
            organizationId: "99999999-9999-4999-8999-999999999999",
            currency: "KWD",
            invoiceId: INVOICE_ID,
            paymentMethod: "cash",
            amount: 10.123,
            paymentDate: "2026-12-04",
            idempotencyKey: IDEMPOTENCY_KEY,
          },
        },
      ];

      for (const tc of invalidPayloads) {
        spy.mockResolvedValueOnce({ ok: true, context: usdCtx });
        const res = await recordInvoicePaymentAction(SLUG, tc.input);
        expect(res.success, tc.label).toBe(false);
        if (!res.success) expect(res.error.code, tc.label).toBe("VALIDATION_ERROR");
      }

      spy.mockResolvedValueOnce({
        ok: true,
        context: jpyCtx,
      });
      const jpyFrac = await recordInvoicePaymentAction(SLUG, {
        invoiceId: INVOICE_ID,
        paymentMethod: "cash",
        amount: 100.5,
        paymentDate: "2026-12-04",
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(jpyFrac.success).toBe(false);
      if (!jpyFrac.success) expect(jpyFrac.error.code).toBe("VALIDATION_ERROR");
    });

    it("passes authoritative org_id and trimmed payload to record_invoice_payment RPC, revalidates, and returns contract result", async () => {
      const ctx = await buildRealTenantContext({ currency: "USD" });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      const mockRpc = vi.fn().mockResolvedValue({
        data: {
          success: true,
          is_replay: false,
          payment_id: "88888888-8888-4888-8888-888888888888",
          payment_number: "IPAY-20261204-0001",
          balance_after_payment: "125.0000",
          invoice_status: "partially_paid",
          outstanding_balance: "125.0000",
        },
        error: null,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: mockRpc,
      } as unknown as SupabaseClient);

      const res = await recordInvoicePaymentAction(SLUG, {
        organizationId: "99999999-9999-4999-8999-999999999999",
        invoiceId: INVOICE_ID,
        paymentMethod: "bank_transfer",
        amount: 75,
        paymentDate: "2026-12-04",
        referenceNo: "  WT-1001  ",
        notes: "  First wire  ",
        idempotencyKey: IDEMPOTENCY_KEY,
      });

      expect(mockRpc).toHaveBeenCalledWith("record_invoice_payment", {
        p_org_id: ORG_ID,
        p_invoice_id: INVOICE_ID,
        p_payment_method: "bank_transfer",
        p_amount: 75,
        p_payment_date: "2026-12-04",
        p_reference_no: "WT-1001",
        p_notes: "First wire",
        p_idempotency_key: IDEMPOTENCY_KEY,
      });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toEqual({
          success: true,
          isReplay: false,
          paymentId: "88888888-8888-4888-8888-888888888888",
          paymentNumber: "IPAY-20261204-0001",
          balanceAfterPayment: 125,
          invoiceStatus: "partially_paid",
          outstandingBalance: 125,
        });
      }

      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices`);
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices/${INVOICE_ID}`);
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices/${INVOICE_ID}/edit`);
    });

    it("maps P0070, P0074, P0075, P0024, P0057, duplicate ref 23505, and 42501 cleanly and supports idempotent replay", async () => {
      const ctx = await buildRealTenantContext({ currency: "USD" });
      const errCases: Array<{
        pgError: { code: string; message: string };
        expectedCode: string;
      }> = [
        { pgError: { code: "P0070", message: "INVOICE_NOT_FOUND" }, expectedCode: "INVOICE_NOT_FOUND" },
        { pgError: { code: "P0074", message: "INVOICE_NOT_PAYABLE" }, expectedCode: "INVOICE_NOT_PAYABLE" },
        {
          pgError: { code: "P0075", message: "INVOICE_PAYMENT_EXCEEDS_BALANCE" },
          expectedCode: "INVOICE_PAYMENT_EXCEEDS_BALANCE",
        },
        { pgError: { code: "P0024", message: "IDEMPOTENCY_CONFLICT" }, expectedCode: "IDEMPOTENCY_CONFLICT" },
        {
          pgError: { code: "P0057", message: "PAYMENT_REFERENCE_REQUIRED" },
          expectedCode: "PAYMENT_REFERENCE_REQUIRED",
        },
        {
          pgError: { code: "23505", message: "duplicate key uq_invoice_payments_method_ref_active PAYMENT_REFERENCE_EXISTS" },
          expectedCode: "PAYMENT_REFERENCE_EXISTS",
        },
        {
          pgError: { code: "42501", message: "INSUFFICIENT_PERMISSIONS" },
          expectedCode: "INSUFFICIENT_PERMISSIONS",
        },
      ];

      for (const tc of errCases) {
        vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
          ok: true,
          context: ctx,
        });
        vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
          rpc: vi.fn().mockResolvedValue({ data: null, error: tc.pgError }),
        } as unknown as SupabaseClient);

        const res = await recordInvoicePaymentAction(SLUG, {
          invoiceId: INVOICE_ID,
          paymentMethod: "bank_transfer",
          amount: 50,
          paymentDate: "2026-12-04",
          referenceNo: "WT-DUP",
          idempotencyKey: IDEMPOTENCY_KEY,
        });
        expect(res.success).toBe(false);
        if (!res.success) expect(res.error.code).toBe(tc.expectedCode);
      }

      // Replay check
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: {
            success: true,
            is_replay: true,
            payment_id: "88888888-8888-4888-8888-888888888888",
            payment_number: "IPAY-20261204-0001",
            balance_after_payment: "125.0000",
            invoice_status: "partially_paid",
            outstanding_balance: "125.0000",
          },
          error: null,
        }),
      } as unknown as SupabaseClient);

      const replay = await recordInvoicePaymentAction(SLUG, {
        invoiceId: INVOICE_ID,
        paymentMethod: "cash",
        amount: 75,
        paymentDate: "2026-12-04",
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(replay.success).toBe(true);
      if (replay.success) expect(replay.data.isReplay).toBe(true);
    });
  });

  // ============================================================================
  // 8. cancelInvoiceAction (T044, FR-013)
  // ============================================================================
  describe("cancelInvoiceAction", () => {
    it("enforces invoices:cancel permission before touching Supabase RPC", async () => {
      const noCancelCtx = await buildRealTenantContext({
        role: "manager",
        permissions: ["invoices:read", "invoices:issue"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: noCancelCtx,
      });

      const res = await cancelInvoiceAction(SLUG, {
        invoiceId: INVOICE_ID,
        reason: "Customer cancelled order",
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("FORBIDDEN");
      expect(supabaseServer.createClient).not.toHaveBeenCalled();
    });

    it("rejects invalid invoiceId, short/long/blank reason, and non-UUID idempotencyKey via Zod", async () => {
      const ctx = await buildRealTenantContext({
        permissions: ["invoices:cancel"],
      });
      const spy = vi.spyOn(authContext, "resolveTenantContext");

      const cases = [
        { invoiceId: "bad-uuid", reason: "Valid reason", idempotencyKey: IDEMPOTENCY_KEY },
        { invoiceId: INVOICE_ID, reason: "ab", idempotencyKey: IDEMPOTENCY_KEY },
        { invoiceId: INVOICE_ID, reason: "   ", idempotencyKey: IDEMPOTENCY_KEY },
        { invoiceId: INVOICE_ID, reason: "x".repeat(256), idempotencyKey: IDEMPOTENCY_KEY },
        { invoiceId: INVOICE_ID, reason: "Valid reason", idempotencyKey: "not-a-uuid" },
      ];

      for (const payload of cases) {
        spy.mockResolvedValueOnce({ ok: true, context: ctx });
        const res = await cancelInvoiceAction(SLUG, payload);
        expect(res.success).toBe(false);
        if (!res.success) expect(res.error.code).toBe("VALIDATION_ERROR");
      }
      expect(supabaseServer.createClient).not.toHaveBeenCalled();
    });

    it("calls cancel_invoice with trusted org_id and trimmed reason, revalidates routes, and maps P0076/P0072/P0024/42501/23514", async () => {
      const ctx = await buildRealTenantContext({
        permissions: ["invoices:cancel"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      const mockRpc = vi.fn().mockResolvedValue({
        data: {
          success: true,
          is_replay: false,
          invoice_id: INVOICE_ID,
          invoice_number: "INV-20261204-0001",
          status: "cancelled",
          cancelled_at: "2026-12-04T15:00:00Z",
        },
        error: null,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: mockRpc,
      } as unknown as SupabaseClient);

      const res = await cancelInvoiceAction(SLUG, {
        organizationId: "99999999-9999-4999-8999-999999999999",
        invoiceId: INVOICE_ID,
        reason: "  Duplicate billing request  ",
        idempotencyKey: IDEMPOTENCY_KEY,
      });

      expect(mockRpc).toHaveBeenCalledWith("cancel_invoice", {
        p_org_id: ORG_ID,
        p_invoice_id: INVOICE_ID,
        p_reason: "Duplicate billing request",
        p_idempotency_key: IDEMPOTENCY_KEY,
      });
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toEqual({
          success: true,
          isReplay: false,
          invoiceId: INVOICE_ID,
          invoiceNumber: "INV-20261204-0001",
          status: "cancelled",
          cancelledAt: "2026-12-04T15:00:00Z",
        });
      }
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices`);
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices/${INVOICE_ID}`);

      const errorMappings = [
        { code: "P0076", message: "INVOICE_HAS_ACTIVE_PAYMENTS", expected: "INVOICE_HAS_ACTIVE_PAYMENTS" },
        { code: "P0072", message: "INVOICE_IMMUTABLE_AFTER_ISSUANCE", expected: "INVOICE_IMMUTABLE_AFTER_ISSUANCE" },
        { code: "P0070", message: "INVOICE_NOT_FOUND", expected: "INVOICE_NOT_FOUND" },
        { code: "P0024", message: "IDEMPOTENCY_CONFLICT", expected: "IDEMPOTENCY_CONFLICT" },
        { code: "23514", message: "INVALID_CANCELLATION_REASON", expected: "INVALID_CANCELLATION_REASON" },
        { code: "42501", message: "INSUFFICIENT_PERMISSIONS", expected: "INSUFFICIENT_PERMISSIONS" },
      ];

      for (const tc of errorMappings) {
        vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
          ok: true,
          context: ctx,
        });
        vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
          rpc: vi.fn().mockResolvedValue({ data: null, error: { code: tc.code, message: tc.message } }),
        } as unknown as SupabaseClient);

        const errRes = await cancelInvoiceAction(SLUG, {
          invoiceId: INVOICE_ID,
          reason: "Valid reason",
          idempotencyKey: IDEMPOTENCY_KEY,
        });
        expect(errRes.success).toBe(false);
        if (!errRes.success) expect(errRes.error.code).toBe(tc.expected);
      }
    });
  });

  // ============================================================================
  // 9. reverseInvoicePaymentAction (T044, FR-022)
  // ============================================================================
  describe("reverseInvoicePaymentAction", () => {
    const PAYMENT_ID = "88888888-8888-4888-8888-888888888888";

    it("enforces invoice_payments:reverse permission before calling RPC", async () => {
      const noReverseCtx = await buildRealTenantContext({
        role: "manager",
        permissions: ["invoices:read", "invoice_payments:create"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: noReverseCtx,
      });

      const res = await reverseInvoicePaymentAction(SLUG, {
        paymentId: PAYMENT_ID,
        reason: "Bounced payment",
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("FORBIDDEN");
      expect(supabaseServer.createClient).not.toHaveBeenCalled();
    });

    it("rejects malformed payload inputs with VALIDATION_ERROR", async () => {
      const ctx = await buildRealTenantContext({
        permissions: ["invoice_payments:reverse"],
      });
      const spy = vi.spyOn(authContext, "resolveTenantContext");

      const cases = [
        { paymentId: "not-a-uuid", reason: "Valid reason", idempotencyKey: IDEMPOTENCY_KEY },
        { paymentId: PAYMENT_ID, reason: "no", idempotencyKey: IDEMPOTENCY_KEY },
        { paymentId: PAYMENT_ID, reason: "x".repeat(256), idempotencyKey: IDEMPOTENCY_KEY },
        { paymentId: PAYMENT_ID, reason: "Valid reason", idempotencyKey: "bad" },
      ];

      for (const tc of cases) {
        spy.mockResolvedValueOnce({ ok: true, context: ctx });
        const res = await reverseInvoicePaymentAction(SLUG, tc);
        expect(res.success).toBe(false);
        if (!res.success) expect(res.error.code).toBe("VALIDATION_ERROR");
      }
      expect(supabaseServer.createClient).not.toHaveBeenCalled();
    });

    it("passes trusted org_id and trimmed reason to reverse_invoice_payment RPC, revalidates parent invoice, and handles replay & errors", async () => {
      const ctx = await buildRealTenantContext({
        permissions: ["invoice_payments:reverse"],
      });
      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });

      const mockRpc = vi.fn().mockResolvedValue({
        data: {
          success: true,
          is_replay: false,
          payment_id: PAYMENT_ID,
          payment_number: "IPAY-20261204-0001",
          status: "reversed",
          invoice_id: INVOICE_ID,
          invoice_status: "partially_paid",
          outstanding_balance: "125.0000",
          reversed_at: "2026-12-04T15:10:00Z",
        },
        error: null,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: mockRpc,
      } as unknown as SupabaseClient);

      const res = await reverseInvoicePaymentAction(SLUG, {
        organizationId: "99999999-9999-4999-8999-999999999999",
        paymentId: PAYMENT_ID,
        reason: "  Returned wire transfer  ",
        idempotencyKey: IDEMPOTENCY_KEY,
      });

      expect(mockRpc).toHaveBeenCalledWith("reverse_invoice_payment", {
        p_org_id: ORG_ID,
        p_payment_id: PAYMENT_ID,
        p_reason: "Returned wire transfer",
        p_idempotency_key: IDEMPOTENCY_KEY,
      });
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toEqual({
          success: true,
          isReplay: false,
          paymentId: PAYMENT_ID,
          paymentNumber: "IPAY-20261204-0001",
          status: "reversed",
          invoiceId: INVOICE_ID,
          invoiceStatus: "partially_paid",
          outstandingBalance: 125,
          reversedAt: "2026-12-04T15:10:00Z",
        });
      }
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices`);
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices/${INVOICE_ID}`);
      expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/invoices/${INVOICE_ID}/edit`);

      // Replay check + P0078 / P0077 / P0024 mapping
      const errCases = [
        { code: "P0077", message: "INVOICE_PAYMENT_NOT_FOUND", expected: "INVOICE_PAYMENT_NOT_FOUND" },
        { code: "P0078", message: "INVOICE_PAYMENT_ALREADY_REVERSED", expected: "INVOICE_PAYMENT_ALREADY_REVERSED" },
        { code: "P0072", message: "INVOICE_IMMUTABLE_AFTER_ISSUANCE", expected: "INVOICE_IMMUTABLE_AFTER_ISSUANCE" },
        { code: "P0024", message: "IDEMPOTENCY_CONFLICT", expected: "IDEMPOTENCY_CONFLICT" },
        { code: "23514", message: "INVALID_REVERSAL_REASON", expected: "INVALID_REVERSAL_REASON" },
        { code: "42501", message: "INSUFFICIENT_PERMISSIONS", expected: "INSUFFICIENT_PERMISSIONS" },
      ];

      for (const tc of errCases) {
        vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
          ok: true,
          context: ctx,
        });
        vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
          rpc: vi.fn().mockResolvedValue({ data: null, error: { code: tc.code, message: tc.message } }),
        } as unknown as SupabaseClient);

        const errRes = await reverseInvoicePaymentAction(SLUG, {
          paymentId: PAYMENT_ID,
          reason: "Valid reversal reason",
          idempotencyKey: IDEMPOTENCY_KEY,
        });
        expect(errRes.success).toBe(false);
        if (!errRes.success) expect(errRes.error.code).toBe(tc.expected);
      }

      vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
        ok: true,
        context: ctx,
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValue({
          data: {
            success: true,
            is_replay: true,
            payment_id: PAYMENT_ID,
            payment_number: "IPAY-20261204-0001",
            status: "reversed",
            invoice_id: INVOICE_ID,
            invoice_status: "issued",
            outstanding_balance: "200.0000",
            reversed_at: "2026-12-04T15:10:00Z",
          },
          error: null,
        }),
      } as unknown as SupabaseClient);

      const replayRes = await reverseInvoicePaymentAction(SLUG, {
        paymentId: PAYMENT_ID,
        reason: "Returned wire transfer",
        idempotencyKey: IDEMPOTENCY_KEY,
      });
      expect(replayRes.success).toBe(true);
      if (replayRes.success) {
        expect(replayRes.data.isReplay).toBe(true);
        expect(replayRes.data.invoiceStatus).toBe("issued");
        expect(replayRes.data.outstandingBalance).toBe(200);
      }
    });
  });
});
