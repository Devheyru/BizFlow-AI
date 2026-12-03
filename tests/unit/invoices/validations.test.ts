import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveTenantContext } from "@/lib/auth/context";
import type { TenantContext } from "@/types/auth";
import {
  MAX_INVOICE_FINANCIAL_AMOUNT,
  cancelInvoiceSchema,
  createInvoiceSchema,
  createInvoiceSchemaForCurrency,
  extractTrustedOrganizationFromTenantContext,
  hasAtMostFourDecimals,
  invoiceListQuerySchema,
  isStrictCalendarDate,
  issueInvoiceSchema,
  recordInvoicePaymentSchema,
  recordInvoicePaymentSchemaForCurrency,
  reverseInvoicePaymentSchema,
  updateInvoiceSchema,
  updateInvoiceSchemaForCurrency,
  validateCreateInvoiceWithOrganization,
  validateRecordInvoicePaymentWithOrganization,
  validateUpdateInvoiceWithOrganization,
  type TrustedOrganizationCurrencyContext,
} from "@/lib/validations/invoices";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";
const TEST_USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEST_MEMBERSHIP_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function resolveTestTenantContext(
  orgId: string,
  currency: string,
  overrides?: {
    userId?: string;
    isActive?: boolean;
    membershipStatus?: string;
    membershipOrgId?: string;
    membershipUserId?: string;
  }
): Promise<TenantContext> {
  const userId = overrides?.userId ?? TEST_USER_ID;
  const isActive = overrides?.isActive ?? true;
  const membershipStatus = overrides?.membershipStatus ?? "active";
  const membershipOrgId = overrides?.membershipOrgId ?? orgId;
  const membershipUserId = overrides?.membershipUserId ?? userId;

  const mockClient = {
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: userId,
            email: "owner@example.com",
            email_confirmed_at: "2026-10-31T00:00:00Z",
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
                  data: isActive
                    ? {
                        id: orgId,
                        name: "Test Org",
                        slug: "test-org",
                        business_type: "Retail",
                        country: "US",
                        currency,
                        timezone: "UTC",
                        is_active: isActive,
                      }
                    : null,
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
                    data:
                      membershipStatus === "active"
                        ? {
                            id: TEST_MEMBERSHIP_ID,
                            organization_id: membershipOrgId,
                            user_id: membershipUserId,
                            role: "owner",
                            status: membershipStatus,
                          }
                        : null,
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
            data: [{ id: "invoices:create" }, { id: "invoices:update" }],
            error: null,
          }),
        };
      }
      return {};
    },
  } as unknown as SupabaseClient;

  const result = await resolveTenantContext("test-org", {
    supabaseClient: mockClient,
    getUserActiveOrganizations: async () => [
      {
        id: orgId,
        name: "Test Org",
        slug: "test-org",
        businessType: "Retail",
        country: "US",
        currency,
        timezone: "UTC",
        isActive: true,
        role: "owner",
      },
    ],
  });

  if (!result.ok) {
    throw new Error(`INVALID_TENANT_CONTEXT: Resolver failed with ${result.error}`);
  }
  return result.context;
}

async function makeTrustedOrg(
  orgId: string,
  currency: string
): Promise<TrustedOrganizationCurrencyContext> {
  const ctx = await resolveTestTenantContext(orgId, currency);
  return extractTrustedOrganizationFromTenantContext(ctx);
}

describe("Feature 006 Invoice & Payment Zod Schemas (T030)", () => {
  it("validates real calendar dates and <= 4-decimal numbers including scientific notation", () => {
    expect(isStrictCalendarDate("0001-01-01")).toBe(true);
    expect(isStrictCalendarDate("0004-02-29")).toBe(true);
    expect(isStrictCalendarDate("0099-12-31")).toBe(true);
    expect(isStrictCalendarDate("0100-01-01")).toBe(true);
    expect(isStrictCalendarDate("0400-02-29")).toBe(true);
    expect(isStrictCalendarDate("2024-02-29")).toBe(true); // leap year
    expect(isStrictCalendarDate("0000-01-01")).toBe(false);
    expect(isStrictCalendarDate("0001-02-29")).toBe(false);
    expect(isStrictCalendarDate("0100-02-29")).toBe(false);
    expect(isStrictCalendarDate("2026-02-29")).toBe(false); // non-leap year
    expect(isStrictCalendarDate("2026-04-31")).toBe(false);
    expect(isStrictCalendarDate("2026-11-30T10:00:00Z")).toBe(false);

    expect(hasAtMostFourDecimals(12.3456)).toBe(true);
    expect(hasAtMostFourDecimals(12.34567)).toBe(false);
    expect(hasAtMostFourDecimals(1e-4)).toBe(true);
    expect(hasAtMostFourDecimals(1e-5)).toBe(false);
    expect(hasAtMostFourDecimals(Number.NaN)).toBe(false);
    expect(hasAtMostFourDecimals(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("validates createInvoiceSchema and rejects date inversion, NaN, and >200 items", () => {
    const valid = createInvoiceSchema.safeParse({
      customerId: VALID_UUID,
      issueDate: "2026-11-01",
      dueDate: "2026-11-15",
      items: [
        {
          description: "  Consulting ",
          quantity: 2,
          unitPrice: 50,
          lineDiscountAmount: 10,
          isTaxable: true,
        },
      ],
      invoiceDiscountAmount: 5,
      isTaxExempt: false,
      notes: "  Net 14 ",
      idempotencyKey: VALID_UUID_2,
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.items[0]!.description).toBe("Consulting");
      expect(valid.data.notes).toBe("Net 14");
    }

    // dueDate < issueDate
    expect(
      createInvoiceSchema.safeParse({
        customerId: VALID_UUID,
        issueDate: "2026-11-15",
        dueDate: "2026-11-01",
        items: [{ description: "Item", quantity: 1, unitPrice: 10 }],
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    // Structural schema validates shape without trusting client currency or candidate guessing
    const excessiveUnderUsd = createInvoiceSchemaForCurrency("USD").safeParse({
      customerId: VALID_UUID,
      issueDate: "2026-11-01",
      dueDate: "2026-11-15",
      items: [{ description: "Item", quantity: 1, unitPrice: 10, lineDiscountAmount: 11 }],
      idempotencyKey: VALID_UUID_2,
    });
    expect(excessiveUnderUsd.success).toBe(false);
    if (!excessiveUnderUsd.success) {
      expect(excessiveUnderUsd.error.issues[0]?.path).toEqual(["items", 0, "lineDiscountAmount"]);
    }

    const excessiveInvDisc = createInvoiceSchemaForCurrency("USD").safeParse({
      customerId: VALID_UUID,
      issueDate: "2026-11-01",
      dueDate: "2026-11-15",
      items: [{ description: "Item", quantity: 1, unitPrice: 100 }],
      invoiceDiscountAmount: 101,
      idempotencyKey: VALID_UUID_2,
    });
    expect(excessiveInvDisc.success).toBe(false);
    if (!excessiveInvDisc.success) {
      expect(excessiveInvDisc.error.issues[0]?.path).toEqual(["invoiceDiscountAmount"]);
    }

    // NaN / >4 decimals / 201 items
    expect(
      createInvoiceSchema.safeParse({
        customerId: VALID_UUID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        items: [{ description: "Item", quantity: 1, unitPrice: Number.NaN }],
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    expect(
      createInvoiceSchema.safeParse({
        customerId: VALID_UUID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        items: Array.from({ length: 201 }, (_, i) => ({
          description: `Item ${i}`,
          quantity: 1,
          unitPrice: 1,
        })),
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);
  });

  it("uses trusted organization currency for discount validation and blocks client currency override (F006-P2-04)", async () => {
    const ORG_ID = "33333333-3333-4333-8333-333333333333";
    const base = {
      customerId: VALID_UUID,
      issueDate: "2026-11-01",
      dueDate: "2026-11-15",
      idempotencyKey: VALID_UUID_2,
    };

    const trustedUsdOrg = await makeTrustedOrg(ORG_ID, "USD");
    const trustedJpyOrg = await makeTrustedOrg(ORG_ID, "JPY");

    // Mandatory F006-P2-04 regression: unitPrice = 10.004, lineDiscountAmount = 10.005
    // Under USD (round(10.004,2)=10.00 < round(10.005,2)=10.01): MUST BE REJECTED
    // Even if client submits `currency: "JPY"` in raw payload, USD org currency governs!
    const spoofAttemptUsd = validateCreateInvoiceWithOrganization(
      {
        ...base,
        currency: "JPY",
        items: [{ description: "Widget", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }],
      },
      trustedUsdOrg
    );
    expect(spoofAttemptUsd.success).toBe(false);

    // Same input without spoofed client currency MUST also be rejected under USD (no candidate guessing)
    expect(
      validateCreateInvoiceWithOrganization(
        {
          ...base,
          items: [{ description: "Widget", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }],
        },
        trustedUsdOrg
      ).success
    ).toBe(false);

    // Same input for a trusted JPY organization (round(10.004,0)=10 >= round(10.005,0)=10): ACCEPTED
    const validJpy = validateCreateInvoiceWithOrganization(
      {
        ...base,
        currency: "USD", // client override ignored; JPY org currency governs
        items: [{ description: "Widget", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }],
      },
      trustedJpyOrg
    );
    expect(validJpy.success).toBe(true);
    if (validJpy.success) {
      expect(validJpy.organizationId).toBe(ORG_ID);
      expect(validJpy.currency).toBe("JPY");
      expect("currency" in validJpy.data).toBe(false); // client currency stripped
    }

    // Table-driven trusted-currency discount bounds across JPY, USD, KWD, CLF
    const cases: Array<{
      orgCurrency: string;
      unitPrice: number;
      lineDiscountAmount?: number;
      invoiceDiscountAmount?: number;
      expected: boolean;
    }> = [
      { orgCurrency: "JPY", unitPrice: 100.6, lineDiscountAmount: 101, expected: true },
      { orgCurrency: "JPY", unitPrice: 100.6, lineDiscountAmount: 102, expected: false },
      { orgCurrency: "USD", unitPrice: 100.6, lineDiscountAmount: 101, expected: false },
      { orgCurrency: "USD", unitPrice: 10.006, lineDiscountAmount: 10.01, expected: true },
      { orgCurrency: "USD", unitPrice: 10.006, lineDiscountAmount: 10.02, expected: false },
      { orgCurrency: "USD", unitPrice: 100, invoiceDiscountAmount: 100.01, expected: false },
      { orgCurrency: "KWD", unitPrice: 10.0006, lineDiscountAmount: 10.001, expected: true },
      { orgCurrency: "KWD", unitPrice: 10.0006, lineDiscountAmount: 10.002, expected: false },
      { orgCurrency: "CLF", unitPrice: 10, lineDiscountAmount: 10, expected: true },
      { orgCurrency: "CLF", unitPrice: 10, lineDiscountAmount: 10.0001, expected: false },
    ];

    for (const c of cases) {
      const res = createInvoiceSchemaForCurrency(c.orgCurrency).safeParse({
        ...base,
        items: [
          {
            description: `${c.orgCurrency} Line`,
            quantity: 1,
            unitPrice: c.unitPrice,
            lineDiscountAmount: c.lineDiscountAmount ?? 0,
          },
        ],
        invoiceDiscountAmount: c.invoiceDiscountAmount ?? 0,
      });
      expect(res.success, `${c.orgCurrency} price=${c.unitPrice}`).toBe(c.expected);
    }

    // Update invoice schema with trusted organization context enforces identical currency authority
    expect(
      validateUpdateInvoiceWithOrganization(
        {
          customerId: VALID_UUID,
          invoiceId: VALID_UUID_2,
          issueDate: "2026-11-01",
          dueDate: "2026-11-15",
          items: [{ description: "Update Line", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }],
        },
        trustedUsdOrg
      ).success
    ).toBe(false);

    expect(
      updateInvoiceSchemaForCurrency("JPY").safeParse({
        customerId: VALID_UUID,
        invoiceId: VALID_UUID_2,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        items: [{ description: "Update Line", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }],
      }).success
    ).toBe(true);

    // Missing or invalid authoritative currency or tenant ID fails explicitly even from resolver seam
    for (const badCurrency of ["", "   ", "ZZZ", undefined as unknown as string]) {
      expect(() => createInvoiceSchemaForCurrency(badCurrency)).toThrow(/INVALID_CURRENCY/);
      expect(() => updateInvoiceSchemaForCurrency(badCurrency)).toThrow(/INVALID_CURRENCY/);
      await expect(makeTrustedOrg(ORG_ID, badCurrency)).rejects.toThrow(/INVALID_CURRENCY/);
    }
    await expect(makeTrustedOrg("not-a-uuid", "USD")).rejects.toThrow(/INVALID_TENANT_CONTEXT/);

    // Preserves 4-decimal input precision check on discount inputs even in JPY
    expect(
      createInvoiceSchemaForCurrency("JPY").safeParse({
        ...base,
        items: [{ description: "Bad Precision", quantity: 1, unitPrice: 100, lineDiscountAmount: 1.12345 }],
      }).success
    ).toBe(false);
  });

  it("matches PostgreSQL NUMERIC(14,4) financial ceiling while enforcing P0028 quantity limit", () => {
    expect(MAX_INVOICE_FINANCIAL_AMOUNT).toBe(9999999999.9999);

    // Financial amount up to 9,999,999,999.9999 accepted
    expect(
      createInvoiceSchemaForCurrency("CLF").safeParse({
        customerId: VALID_UUID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        items: [{ description: "Enterprise Asset", quantity: 1, unitPrice: 9999999999.9999 }],
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);

    expect(
      recordInvoicePaymentSchema.safeParse({
        invoiceId: VALID_UUID,
        paymentMethod: "cash",
        amount: 9999999999.9999,
        paymentDate: "2026-11-30",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);

    // Exceeding NUMERIC(14,4) rejected
    expect(
      recordInvoicePaymentSchema.safeParse({
        invoiceId: VALID_UUID,
        paymentMethod: "cash",
        amount: 10000000000,
        paymentDate: "2026-11-30",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    // Quantity enforces SQL P0028 max 999,999,999.9999
    expect(
      createInvoiceSchema.safeParse({
        customerId: VALID_UUID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        items: [{ description: "Units", quantity: 999999999.9999, unitPrice: 1 }],
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);

    expect(
      createInvoiceSchema.safeParse({
        customerId: VALID_UUID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        items: [{ description: "Units", quantity: 1000000000, unitPrice: 1 }],
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);
  });

  it("validates updateInvoiceSchema, issueInvoiceSchema, cancelInvoiceSchema, and reverseInvoicePaymentSchema", () => {
    expect(
      updateInvoiceSchema.safeParse({
        invoiceId: VALID_UUID,
        customerId: VALID_UUID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-01",
        items: [{ description: "A", quantity: 1, unitPrice: 0 }],
      }).success
    ).toBe(true);

    expect(
      issueInvoiceSchema.safeParse({ invoiceId: VALID_UUID, idempotencyKey: VALID_UUID_2 }).success
    ).toBe(true);
    expect(
      issueInvoiceSchema.safeParse({ invoiceId: "not-a-uuid", idempotencyKey: VALID_UUID_2 }).success
    ).toBe(false);

    expect(
      cancelInvoiceSchema.safeParse({
        invoiceId: VALID_UUID,
        reason: "  ab ", // trimmed length 2 < 3
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    expect(
      reverseInvoicePaymentSchema.safeParse({
        paymentId: VALID_UUID,
        reason: "Wrong bank transfer posted",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);
  });

  it("requires non-empty referenceNo for non-cash invoice payments", () => {
    expect(
      recordInvoicePaymentSchema.safeParse({
        invoiceId: VALID_UUID,
        paymentMethod: "cash",
        amount: 25,
        paymentDate: "2026-11-30",
        referenceNo: null,
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);

    expect(
      recordInvoicePaymentSchema.safeParse({
        invoiceId: VALID_UUID,
        paymentMethod: "bank_transfer",
        amount: 25,
        paymentDate: "2026-11-30",
        referenceNo: "   ",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    expect(
      recordInvoicePaymentSchema.safeParse({
        invoiceId: VALID_UUID,
        paymentMethod: "bank_transfer",
        amount: 25,
        paymentDate: "2026-11-30",
        referenceNo: "WIRE-8891",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);
  });

  it("validates invoiceListQuerySchema date ranges and prevents unsafe boolean coercion on pagination", () => {
    const ok = invoiceListQuerySchema.safeParse({
      status: "issued",
      overdueOnly: true,
      page: "2",
      pageSize: 50,
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.page).toBe(2);
      expect(ok.data.pageSize).toBe(50);
    }

    expect(invoiceListQuerySchema.safeParse({ page: true }).success).toBe(false);
    expect(invoiceListQuerySchema.safeParse({ page: 1.5 }).success).toBe(false);
    expect(
      invoiceListQuerySchema.safeParse({ issueFrom: "2026-11-20", issueTo: "2026-11-01" }).success
    ).toBe(false);
  });

  it("enforces organization currency precision & provenance trust boundaries for invoice payments and multi-currency discount matrix", async () => {
    const TRUSTED_ORG_ID = "33333333-3333-4333-8333-333333333333";
    const SPOOF_ORG_ID = "99999999-9999-4999-8999-999999999999";

    const trustedKwd = await makeTrustedOrg(TRUSTED_ORG_ID, "KWD");
    const trustedClf = await makeTrustedOrg(TRUSTED_ORG_ID, "CLF");

    // KWD & CLF boundary checks for unitPrice=10.0004, lineDiscount=10.0005
    expect(
      validateCreateInvoiceWithOrganization(
        {
          customerId: VALID_UUID,
          issueDate: "2026-11-01",
          dueDate: "2026-11-15",
          organizationId: SPOOF_ORG_ID,
          currency: "JPY",
          items: [{ description: "KWD edge", quantity: 1, unitPrice: 10.0004, lineDiscountAmount: 10.0005 }],
          idempotencyKey: VALID_UUID_2,
        },
        trustedKwd
      ).success
    ).toBe(false); // round(10.0004,3)=10.000 < round(10.0005,3)=10.001

    const clfRes = validateCreateInvoiceWithOrganization(
      {
        customerId: VALID_UUID,
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        organizationId: SPOOF_ORG_ID,
        currency: "USD",
        items: [{ description: "CLF exact", quantity: 1, unitPrice: 10.0005, lineDiscountAmount: 10.0005 }],
        idempotencyKey: VALID_UUID_2,
      },
      trustedClf
    );
    expect(clfRes.success).toBe(true);
    if (clfRes.success) {
      expect(clfRes.organizationId).toBe(TRUSTED_ORG_ID);
      expect(clfRes.currency).toBe("CLF");
      expect("organizationId" in clfRes.data).toBe(false);
      expect("currency" in clfRes.data).toBe(false);
    }

    // Invoice payment currency precision matrix (matching public.record_invoice_payment P0016)
    const paymentMatrix: Array<{ orgCurrency: string; amount: number; expected: boolean; clientCurrency?: string }> = [
      { orgCurrency: "JPY", amount: 500, expected: true },
      { orgCurrency: "JPY", amount: 500.5, expected: false, clientCurrency: "USD" }, // USD spoof ignored under JPY org
      { orgCurrency: "USD", amount: 50.12, expected: true },
      { orgCurrency: "USD", amount: 50.123, expected: false, clientCurrency: "KWD" }, // KWD spoof ignored under USD org
      { orgCurrency: "KWD", amount: 50.123, expected: true },
      { orgCurrency: "KWD", amount: 50.1234, expected: false, clientCurrency: "CLF" },
      { orgCurrency: "CLF", amount: 50.1234, expected: true },
      { orgCurrency: "CLF", amount: 50.12345, expected: false },
    ];

    for (const c of paymentMatrix) {
      const trustedOrg = await makeTrustedOrg(TRUSTED_ORG_ID, c.orgCurrency);
      const res = validateRecordInvoicePaymentWithOrganization(
        {
          invoiceId: VALID_UUID,
          paymentMethod: "cash",
          amount: c.amount,
          paymentDate: "2026-11-30",
          idempotencyKey: VALID_UUID_2,
          organizationId: SPOOF_ORG_ID,
          ...(c.clientCurrency ? { currency: c.clientCurrency } : {}),
        },
        trustedOrg
      );
      expect(res.success, `${c.orgCurrency} payment=${c.amount}`).toBe(c.expected);
      if (res.success) {
        expect(res.organizationId).toBe(TRUSTED_ORG_ID);
        expect(res.currency).toBe(c.orgCurrency);
      }
    }

    // Reject forged, copied, spread, proxied, inactive, or unbranded tenant contexts across extraction & all invoice wrappers
    expect(() => recordInvoicePaymentSchemaForCurrency("ZZZ")).toThrow(/INVALID_CURRENCY/);

    const realResolvedContext = await resolveTestTenantContext(TRUSTED_ORG_ID, "USD");
    const trustedFromReal = extractTrustedOrganizationFromTenantContext(realResolvedContext);
    expect(trustedFromReal.id).toBe(TRUSTED_ORG_ID);
    expect(trustedFromReal.currency).toBe("USD");

    // 1. Manually fabricated structurally valid TenantContext is REJECTED
    const fabricatedContext: TenantContext = {
      user: { id: TEST_USER_ID } as TenantContext["user"],
      organization: {
        id: TRUSTED_ORG_ID,
        currency: "USD",
        is_active: true,
      } as TenantContext["organization"],
      membership: {
        id: TEST_MEMBERSHIP_ID,
        organization_id: TRUSTED_ORG_ID,
        user_id: TEST_USER_ID,
        role: "owner",
        status: "active",
      } as TenantContext["membership"],
      role: "owner",
      activeOrganizations: [],
      permissions: [],
    };
    expect(() => extractTrustedOrganizationFromTenantContext(fabricatedContext)).toThrow(
      /INVALID_TENANT_CONTEXT/
    );

    // 2. Copied, spread, Object.create, and Proxy copies of real resolver context are REJECTED
    expect(() =>
      extractTrustedOrganizationFromTenantContext({ ...realResolvedContext })
    ).toThrow(/INVALID_TENANT_CONTEXT/);
    expect(() =>
      extractTrustedOrganizationFromTenantContext(Object.assign({}, realResolvedContext))
    ).toThrow(/INVALID_TENANT_CONTEXT/);
    expect(() =>
      extractTrustedOrganizationFromTenantContext(Object.create(realResolvedContext))
    ).toThrow(/INVALID_TENANT_CONTEXT/);
    expect(() =>
      extractTrustedOrganizationFromTenantContext(new Proxy(realResolvedContext, {}))
    ).toThrow(/INVALID_TENANT_CONTEXT/);

    // 3. Inactive org, suspended/mismatched membership, or non-UUID user ID are rejected fail-closed
    await expect(resolveTestTenantContext(TRUSTED_ORG_ID, "USD", { isActive: false })).rejects.toThrow(
      /INVALID_TENANT_CONTEXT/
    );
    await expect(
      resolveTestTenantContext(TRUSTED_ORG_ID, "USD", { membershipStatus: "suspended" })
    ).rejects.toThrow(/INVALID_TENANT_CONTEXT/);
    await expect(
      resolveTestTenantContext(TRUSTED_ORG_ID, "USD", {
        membershipOrgId: "44444444-4444-4444-8444-444444444444",
      })
    ).rejects.toThrow(/INVALID_TENANT_CONTEXT/);
    await expect(
      resolveTestTenantContext(TRUSTED_ORG_ID, "USD", {
        membershipUserId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      })
    ).rejects.toThrow(/INVALID_TENANT_CONTEXT/);
    const nonUuidUserCtx = await resolveTestTenantContext(TRUSTED_ORG_ID, "USD", {
      userId: "not-a-uuid",
    });
    expect(() => extractTrustedOrganizationFromTenantContext(nonUuidUserCtx)).toThrow(
      /INVALID_TENANT_CONTEXT/
    );

    // 4. All 3 invoice wrappers reject unbranded objects AND spread copies of extracted TrustedOrganizationCurrencyContext
    const unbrandedOrg = {
      id: TRUSTED_ORG_ID,
      currency: "USD",
      is_active: true,
    } as unknown as TrustedOrganizationCurrencyContext;
    const spreadTrustedOrg = { ...trustedFromReal } as unknown as TrustedOrganizationCurrencyContext;

    for (const untrustedOrg of [unbrandedOrg, spreadTrustedOrg]) {
      expect(() =>
        validateCreateInvoiceWithOrganization(
          {
            customerId: VALID_UUID,
            issueDate: "2026-11-01",
            dueDate: "2026-11-15",
            items: [{ description: "Untrusted", quantity: 1, unitPrice: 10 }],
            idempotencyKey: VALID_UUID_2,
          },
          untrustedOrg
        )
      ).toThrow(/INVALID_TENANT_CONTEXT/);

      expect(() =>
        validateUpdateInvoiceWithOrganization(
          {
            customerId: VALID_UUID,
            invoiceId: VALID_UUID_2,
            issueDate: "2026-11-01",
            dueDate: "2026-11-15",
            items: [{ description: "Untrusted", quantity: 1, unitPrice: 10 }],
          },
          untrustedOrg
        )
      ).toThrow(/INVALID_TENANT_CONTEXT/);

      expect(() =>
        validateRecordInvoicePaymentWithOrganization(
          {
            invoiceId: VALID_UUID,
            paymentMethod: "cash",
            amount: 10,
            paymentDate: "2026-11-30",
            idempotencyKey: VALID_UUID_2,
          },
          untrustedOrg
        )
      ).toThrow(/INVALID_TENANT_CONTEXT/);
    }
  });
});
