import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveTenantContext } from "@/lib/auth/context";
import type { TenantContext } from "@/types/auth";
import { MAX_EXPENSE_ATTACHMENT_BYTES } from "@/lib/expenses/formatters";
import {
  extractTrustedOrganizationFromTenantContext,
  type TrustedOrganizationCurrencyContext,
} from "@/lib/validations/invoices";
import {
  correctPaidExpenseSchema,
  correctPaidExpenseSchemaForCurrency,
  createExpenseSchema,
  createExpenseSchemaForCurrency,
  expenseAttachmentMetadataSchema,
  expenseCategorySchema,
  expenseListQuerySchema,
  markExpensePaidSchema,
  summaryDateRangeSchema,
  updateExpenseCategorySchema,
  updateExpenseSchema,
  updateExpenseSchemaForCurrency,
  validateCorrectPaidExpenseWithOrganization,
  validateCreateExpenseWithOrganization,
  validateUpdateExpenseWithOrganization,
  voidExpenseSchema,
} from "@/lib/validations/expenses";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";
const TEST_USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEST_MEMBERSHIP_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function resolveTestTenantContext(
  orgId: string,
  currency: string
): Promise<TenantContext> {
  const mockClient = {
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: TEST_USER_ID,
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
                  data: {
                    id: orgId,
                    name: "Test Org",
                    slug: "test-org",
                    business_type: "Retail",
                    country: "US",
                    currency,
                    timezone: "UTC",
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
                      id: TEST_MEMBERSHIP_ID,
                      organization_id: orgId,
                      user_id: TEST_USER_ID,
                      role: "owner",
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
            data: [{ id: "expenses:create" }, { id: "expenses:update" }],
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
    throw new Error(`Resolver failed: ${result.error}`);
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

describe("Feature 006 Expense, Category, Attachment & Summary Zod Schemas (T031)", () => {
  it("validates expense category creation and update schemas", () => {
    expect(expenseCategorySchema.safeParse({ name: "  Utilities  " }).success).toBe(true);
    expect(expenseCategorySchema.safeParse({ name: "   " }).success).toBe(false);
    expect(
      updateExpenseCategorySchema.safeParse({
        categoryId: VALID_UUID,
        name: "Rent",
        description: null,
      }).success
    ).toBe(true);
  });

  it("enforces canonical F-05 settlement symmetry on createExpenseSchema", () => {
    // Unpaid with clean nulls -> PASS
    expect(
      createExpenseSchema.safeParse({
        title: "Internet Bill",
        categoryId: VALID_UUID,
        netAmount: 75,
        taxAmount: 10,
        expenseDate: "2026-11-30",
        paymentStatus: "unpaid",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);

    // Unpaid with stray settlement field -> FAIL
    expect(
      createExpenseSchema.safeParse({
        title: "Internet Bill",
        categoryId: VALID_UUID,
        netAmount: 75,
        expenseDate: "2026-11-30",
        paymentStatus: "unpaid",
        paymentMethod: "cash",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    // Paid non-cash missing reference -> FAIL
    expect(
      createExpenseSchema.safeParse({
        title: "Internet Bill",
        categoryId: VALID_UUID,
        netAmount: 75,
        expenseDate: "2026-11-30",
        paymentStatus: "paid",
        paymentDate: "2026-11-30",
        paymentMethod: "card",
        referenceNo: "  ",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    // Paid non-cash with reference -> PASS
    expect(
      createExpenseSchema.safeParse({
        title: "Internet Bill",
        categoryId: VALID_UUID,
        netAmount: 75,
        expenseDate: "2026-11-30",
        paymentStatus: "paid",
        paymentDate: "2026-11-30",
        paymentMethod: "card",
        referenceNo: "POS-8821",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);
  });

  it("validates updateExpenseSchema, markExpensePaidSchema, voidExpenseSchema, and correctPaidExpenseSchema", () => {
    expect(
      updateExpenseSchema.safeParse({
        expenseId: VALID_UUID,
        title: "Updated Bill",
        categoryId: VALID_UUID,
        netAmount: 10,
        taxAmount: 0,
        expenseDate: "2026-11-30",
      }).success
    ).toBe(true);

    expect(
      markExpensePaidSchema.safeParse({
        expenseId: VALID_UUID,
        paymentDate: "2026-11-30",
        paymentMethod: "bank_transfer",
        referenceNo: "BT-12",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);

    expect(
      voidExpenseSchema.safeParse({
        expenseId: VALID_UUID,
        reason: "ok", // too short
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(false);

    expect(
      correctPaidExpenseSchema.safeParse({
        expenseId: VALID_UUID,
        reason: "Vendor credit note adjustment",
        title: "Updated Cloud Hosting",
        categoryId: VALID_UUID,
        netAmount: 120,
        taxAmount: 18,
        expenseDate: "2026-11-28",
        paymentDate: "2026-11-30",
        paymentMethod: "cash",
        idempotencyKey: VALID_UUID_2,
      }).success
    ).toBe(true);
  });

  it("enforces MIME allow-list and 5 MB byte limit on expenseAttachmentMetadataSchema", () => {
    expect(
      expenseAttachmentMetadataSchema.safeParse({
        fileName: "receipt.pdf",
        mimeType: "application/pdf",
        fileSize: 1024,
      }).success
    ).toBe(true);

    expect(
      expenseAttachmentMetadataSchema.safeParse({
        fileName: "receipt.svg",
        mimeType: "image/svg+xml",
        fileSize: 1024,
      }).success
    ).toBe(false);

    expect(
      expenseAttachmentMetadataSchema.safeParse({
        fileName: "empty.png",
        mimeType: "image/png",
        fileSize: 0,
      }).success
    ).toBe(false);

    expect(
      expenseAttachmentMetadataSchema.safeParse({
        fileName: "huge.jpg",
        mimeType: "image/jpeg",
        fileSize: MAX_EXPENSE_ATTACHMENT_BYTES + 1,
      }).success
    ).toBe(false);
  });

  it("validates summaryDateRangeSchema and expenseListQuerySchema date range bounds", () => {
    expect(
      summaryDateRangeSchema.safeParse({ fromDate: "2026-11-01", toDate: "2026-11-30" }).success
    ).toBe(true);
    expect(
      summaryDateRangeSchema.safeParse({ fromDate: "2026-11-30", toDate: "2026-11-01" }).success
    ).toBe(false);

    expect(
      expenseListQuerySchema.safeParse({
        lifecycleStatus: "active",
        paymentStatus: "paid",
        page: 1,
        pageSize: 20,
      }).success
    ).toBe(true);
    expect(
      expenseListQuerySchema.safeParse({ fromDate: "2026-11-20", toDate: "2026-11-10" }).success
    ).toBe(false);
    expect(expenseListQuerySchema.safeParse({ pageSize: 101 }).success).toBe(false);
  });

  it("aligns expense money limits with SQL NUMERIC(14,4) (9999999999.9999) across schemas", () => {
    expect(
      createExpenseSchema.safeParse({
        title: "Max Net Expense",
        categoryId: "550e8400-e29b-41d4-a716-446655440000",
        netAmount: 9999999999.9999,
        taxAmount: 0,
        expenseDate: "2026-11-28",
        paymentStatus: "unpaid",
        idempotencyKey: "550e8400-e29b-41d4-a716-446655440003",
      }).success
    ).toBe(true);

    expect(
      createExpenseSchema.safeParse({
        title: "Overflow Total Expense",
        categoryId: "550e8400-e29b-41d4-a716-446655440000",
        netAmount: 9999999999.9999,
        taxAmount: 0.0001,
        expenseDate: "2026-11-28",
        paymentStatus: "unpaid",
        idempotencyKey: "550e8400-e29b-41d4-a716-446655440004",
      }).success
    ).toBe(false);

    expect(
      updateExpenseSchema.safeParse({
        expenseId: "550e8400-e29b-41d4-a716-446655440001",
        title: "Overflow Update Expense",
        categoryId: "550e8400-e29b-41d4-a716-446655440000",
        netAmount: 9999999999.9999,
        taxAmount: 0.0001,
        expenseDate: "2026-11-28",
      }).success
    ).toBe(false);

    expect(
      correctPaidExpenseSchema.safeParse({
        expenseId: "550e8400-e29b-41d4-a716-446655440001",
        reason: "Audit fix",
        title: "Overflow Corrected Expense",
        categoryId: "550e8400-e29b-41d4-a716-446655440000",
        netAmount: 9999999999.9999,
        taxAmount: 0.0001,
        expenseDate: "2026-11-28",
        paymentDate: "2026-11-28",
        paymentMethod: "cash",
        idempotencyKey: "550e8400-e29b-41d4-a716-446655440002",
      }).success
    ).toBe(false);
  });

  it("enforces organization currency precision and blocks client currency/org spoofing across create, update, and correctPaid expenses (P2-01, P2-04, P2-05)", async () => {
    const TRUSTED_ORG_ID = "33333333-3333-4333-8333-333333333333";
    const SPOOF_ORG_ID = "99999999-9999-4999-8999-999999999999";

    const cases: Array<{
      orgCurrency: string;
      netAmount: number;
      taxAmount: number;
      expected: boolean;
      spoofCurrency?: string;
    }> = [
      { orgCurrency: "JPY", netAmount: 1500, taxAmount: 0, expected: true, spoofCurrency: "USD" },
      { orgCurrency: "JPY", netAmount: 1500.4, taxAmount: 0, expected: false, spoofCurrency: "USD" },
      { orgCurrency: "JPY", netAmount: 1500, taxAmount: 150.5, expected: false },
      { orgCurrency: "USD", netAmount: 10.12, taxAmount: 1.5, expected: true, spoofCurrency: "JPY" },
      { orgCurrency: "USD", netAmount: 10.125, taxAmount: 0, expected: false, spoofCurrency: "KWD" },
      { orgCurrency: "USD", netAmount: 10, taxAmount: 1.005, expected: false },
      { orgCurrency: "KWD", netAmount: 10.123, taxAmount: 0.505, expected: true },
      { orgCurrency: "KWD", netAmount: 10.1234, taxAmount: 0, expected: false, spoofCurrency: "CLF" },
      { orgCurrency: "CLF", netAmount: 10.1234, taxAmount: 0.0001, expected: true },
      { orgCurrency: "CLF", netAmount: 10.12345, taxAmount: 0, expected: false },
    ];

    for (const c of cases) {
      const trustedOrg = await makeTrustedOrg(TRUSTED_ORG_ID, c.orgCurrency);
      const createRes = validateCreateExpenseWithOrganization(
        {
          title: "Precision Audit Expense",
          categoryId: VALID_UUID,
          netAmount: c.netAmount,
          taxAmount: c.taxAmount,
          expenseDate: "2026-11-30",
          paymentStatus: "unpaid",
          idempotencyKey: VALID_UUID_2,
          organizationId: SPOOF_ORG_ID,
          ...(c.spoofCurrency ? { currency: c.spoofCurrency } : {}),
        },
        trustedOrg
      );
      expect(createRes.success, `create ${c.orgCurrency} net=${c.netAmount} tax=${c.taxAmount}`).toBe(c.expected);
      if (createRes.success) {
        expect(createRes.organizationId).toBe(TRUSTED_ORG_ID);
        expect(createRes.currency).toBe(c.orgCurrency);
        expect("currency" in createRes.data).toBe(false);
        expect("organizationId" in createRes.data).toBe(false);
      }

      const updateRes = validateUpdateExpenseWithOrganization(
        {
          expenseId: VALID_UUID,
          title: "Precision Update Expense",
          categoryId: VALID_UUID,
          netAmount: c.netAmount,
          taxAmount: c.taxAmount,
          expenseDate: "2026-11-30",
          organizationId: SPOOF_ORG_ID,
          ...(c.spoofCurrency ? { currency: c.spoofCurrency } : {}),
        },
        trustedOrg
      );
      expect(updateRes.success, `update ${c.orgCurrency} net=${c.netAmount} tax=${c.taxAmount}`).toBe(c.expected);
      if (updateRes.success) {
        expect(updateRes.organizationId).toBe(TRUSTED_ORG_ID);
        expect(updateRes.currency).toBe(c.orgCurrency);
        expect("currency" in updateRes.data).toBe(false);
        expect("organizationId" in updateRes.data).toBe(false);
      }

      const correctRes = validateCorrectPaidExpenseWithOrganization(
        {
          expenseId: VALID_UUID,
          reason: "Precision audit correction",
          title: "Precision Correct Expense",
          categoryId: VALID_UUID,
          netAmount: c.netAmount,
          taxAmount: c.taxAmount,
          expenseDate: "2026-11-28",
          paymentDate: "2026-11-30",
          paymentMethod: "cash",
          idempotencyKey: VALID_UUID_2,
          organizationId: SPOOF_ORG_ID,
          ...(c.spoofCurrency ? { currency: c.spoofCurrency } : {}),
        },
        trustedOrg
      );
      expect(correctRes.success, `correct ${c.orgCurrency} net=${c.netAmount} tax=${c.taxAmount}`).toBe(c.expected);
      if (correctRes.success) {
        expect(correctRes.organizationId).toBe(TRUSTED_ORG_ID);
        expect(correctRes.currency).toBe(c.orgCurrency);
        expect("currency" in correctRes.data).toBe(false);
        expect("organizationId" in correctRes.data).toBe(false);
      }
    }

    for (const badCurrency of ["", "ZZZ", undefined as unknown as string]) {
      expect(() => createExpenseSchemaForCurrency(badCurrency)).toThrow(/INVALID_CURRENCY/);
      expect(() => updateExpenseSchemaForCurrency(badCurrency)).toThrow(/INVALID_CURRENCY/);
      expect(() => correctPaidExpenseSchemaForCurrency(badCurrency)).toThrow(/INVALID_CURRENCY/);
    }

    // Fail closed across all 3 expense wrappers on unbranded / inactive / spread / forged organization contexts
    const realContext = await resolveTestTenantContext(TRUSTED_ORG_ID, "USD");
    const realTrustedOrg = extractTrustedOrganizationFromTenantContext(realContext);
    const unbrandedOrg = {
      id: TRUSTED_ORG_ID,
      currency: "USD",
      is_active: true,
    } as unknown as TrustedOrganizationCurrencyContext;
    const spreadTrustedOrg = { ...realTrustedOrg } as unknown as TrustedOrganizationCurrencyContext;

    for (const untrustedOrg of [unbrandedOrg, spreadTrustedOrg]) {
      expect(() =>
        validateCreateExpenseWithOrganization(
          {
            title: "Untrusted Create",
            categoryId: VALID_UUID,
            netAmount: 10,
            taxAmount: 0,
            expenseDate: "2026-11-30",
            paymentStatus: "unpaid",
            idempotencyKey: VALID_UUID_2,
          },
          untrustedOrg
        )
      ).toThrow(/INVALID_TENANT_CONTEXT/);

      expect(() =>
        validateUpdateExpenseWithOrganization(
          {
            expenseId: VALID_UUID,
            title: "Untrusted Update",
            categoryId: VALID_UUID,
            netAmount: 10,
            taxAmount: 0,
            expenseDate: "2026-11-30",
          },
          untrustedOrg
        )
      ).toThrow(/INVALID_TENANT_CONTEXT/);

      expect(() =>
        validateCorrectPaidExpenseWithOrganization(
          {
            expenseId: VALID_UUID,
            reason: "Untrusted Correction",
            title: "Untrusted Correct",
            categoryId: VALID_UUID,
            netAmount: 10,
            taxAmount: 0,
            expenseDate: "2026-11-28",
            paymentDate: "2026-11-30",
            paymentMethod: "cash",
            idempotencyKey: VALID_UUID_2,
          },
          untrustedOrg
        )
      ).toThrow(/INVALID_TENANT_CONTEXT/);
    }
  });
});
