import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveTenantContext } from "@/lib/auth/context";
import {
  buildCanonicalCancelInvoicePayload,
  buildCanonicalCorrectPaidExpensePayload,
  buildCanonicalCreateExpensePayload,
  buildCanonicalCreateInvoicePayload,
  buildCanonicalIssueInvoicePayload,
  buildCanonicalMarkExpensePaidPayload,
  buildCanonicalRecordInvoicePaymentPayload,
  buildCanonicalReverseInvoicePaymentPayload,
  buildCanonicalVoidExpensePayload,
  sha256HexSync,
} from "@/lib/invoices/canonical-hash";
import {
  SUPPORTED_ISO_4217_CURRENCIES,
  calculateInvoiceTotals,
  getAuthoritativeCurrencyExponent,
  getOrgLocalDateString,
  isStrictCalendarDate,
} from "@/lib/invoices/financial-calc";
import {
  extractTrustedOrganizationFromTenantContext,
  validateCreateInvoiceWithOrganization,
  validateRecordInvoicePaymentWithOrganization,
  type TrustedOrganizationCurrencyContext,
} from "@/lib/validations/invoices";
import { validateCreateExpenseWithOrganization } from "@/lib/validations/expenses";

const DB_URL =
  process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const TEST_USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEST_MEMBERSHIP_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function makeTrustedOrg(
  orgId: string,
  currency: string
): Promise<TrustedOrganizationCurrencyContext> {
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
                    name: "Parity Org",
                    slug: "parity-org",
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
            data: [{ id: "invoices:create" }, { id: "expenses:create" }],
            error: null,
          }),
        };
      }
      return {};
    },
  } as unknown as SupabaseClient;

  const result = await resolveTenantContext("parity-org", {
    supabaseClient: mockClient,
    getUserActiveOrganizations: async () => [
      {
        id: orgId,
        name: "Parity Org",
        slug: "parity-org",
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
  return extractTrustedOrganizationFromTenantContext(result.context);
}

describe("Feature 006 Phase 2 — Live PostgreSQL Financial & Canonical Hash Parity", () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  it("matches PostgreSQL _f006_compute_invoice_totals across USD/JPY/KWD/CLF, inclusive/exclusive, D4 non-taxable, and F-08 residual cases", async () => {
    const scenarios = [
      {
        name: "USD exclusive mixed taxable/non-taxable with trailing $0 bonus item & residual discount",
        currency: "USD",
        invoiceDiscountAmount: 10,
        taxRate: 15,
        isTaxInclusive: false,
        isTaxExempt: false,
        items: [
          { sortOrder: 0, description: "Line A", quantity: 1, unitPrice: 33.33, lineDiscountAmount: 0, isTaxable: true },
          { sortOrder: 1, description: "Line B", quantity: 1, unitPrice: 33.33, lineDiscountAmount: 0, isTaxable: false },
          { sortOrder: 2, description: "Line C", quantity: 1, unitPrice: 33.34, lineDiscountAmount: 0, isTaxable: true },
          { sortOrder: 3, description: "Free Bonus", quantity: 1, unitPrice: 0, lineDiscountAmount: 0, isTaxable: true },
        ],
      },
      {
        name: "USD tax-inclusive mixed taxable & non-taxable with tax exemption = false",
        currency: "USD",
        invoiceDiscountAmount: 12.34,
        taxRate: 15,
        isTaxInclusive: true,
        isTaxExempt: false,
        items: [
          { sortOrder: 0, description: "Widget", quantity: 3, unitPrice: 19.99, lineDiscountAmount: 1.5, isTaxable: true },
          { sortOrder: 1, description: "Exempt Courier", quantity: 1, unitPrice: 25, lineDiscountAmount: 0, isTaxable: false },
        ],
      },
      {
        name: "JPY 0-decimal rounding (including 100.6 -> 101 lineDiscount = 101)",
        currency: "JPY",
        invoiceDiscountAmount: 100,
        taxRate: 10,
        isTaxInclusive: true,
        isTaxExempt: false,
        items: [
          { sortOrder: 0, description: "Sushi A", quantity: 3, unitPrice: 333, lineDiscountAmount: 0, isTaxable: true },
          { sortOrder: 1, description: "Sushi B", quantity: 1, unitPrice: 100.6, lineDiscountAmount: 101, isTaxable: false },
        ],
      },
      {
        name: "KWD 3-decimal tax-exempt with taxable and non-taxable items",
        currency: "KWD",
        invoiceDiscountAmount: 0.333,
        taxRate: 5,
        isTaxInclusive: false,
        isTaxExempt: true,
        items: [
          { sortOrder: 0, description: "Lab Sample A", quantity: 3, unitPrice: 1.111, lineDiscountAmount: 0, isTaxable: true },
          { sortOrder: 1, description: "Lab NonTax B", quantity: 2, unitPrice: 2.222, lineDiscountAmount: 0, isTaxable: false },
        ],
      },
      {
        name: "CLF 4-decimal exclusive calculation",
        currency: "CLF",
        invoiceDiscountAmount: 0.1234,
        taxRate: 19,
        isTaxInclusive: false,
        isTaxExempt: false,
        items: [
          { sortOrder: 0, description: "Unidad", quantity: 2, unitPrice: 1.2345, lineDiscountAmount: 0.0005, isTaxable: true },
        ],
      },
      {
        name: "100% discounted zero-subtotal invoice",
        currency: "USD",
        invoiceDiscountAmount: 0,
        taxRate: 15,
        isTaxInclusive: false,
        isTaxExempt: false,
        items: [
          { sortOrder: 0, description: "Comp", quantity: 1, unitPrice: 50, lineDiscountAmount: 50, isTaxable: true },
        ],
      },
    ];

    for (const s of scenarios) {
      const schemaRes = validateCreateInvoiceWithOrganization(
        {
          customerId: "22222222-2222-4222-8222-222222222222",
          issueDate: "2026-11-01",
          dueDate: "2026-11-15",
          currency: s.currency === "JPY" ? "USD" : "JPY", // spoofed client currency must be ignored
          items: s.items,
          invoiceDiscountAmount: s.invoiceDiscountAmount,
          isTaxExempt: s.isTaxExempt,
          idempotencyKey: "11111111-1111-4111-8111-111111111111",
        },
        await makeTrustedOrg("00000000-0000-0000-0000-000000000000", s.currency)
      );
      expect(schemaRes.success, `${s.name} Zod schema`).toBe(true);

      const tsRes = calculateInvoiceTotals({
        items: s.items,
        invoiceDiscountAmount: s.invoiceDiscountAmount,
        taxRate: s.taxRate,
        isTaxInclusive: s.isTaxInclusive,
        isTaxExempt: s.isTaxExempt,
        currency: s.currency,
      });

      const pgItems = s.items.map((it) => ({
        sort_order: it.sortOrder,
        description: it.description,
        quantity: it.quantity,
        unit_price: it.unitPrice,
        line_discount_amount: it.lineDiscountAmount,
        is_taxable: it.isTaxable,
      }));

      const { rows } = await client.query<{ calc: Record<string, unknown> }>(
        `SELECT public._f006_compute_invoice_totals(
          '00000000-0000-0000-0000-000000000000'::uuid,
          $1::text,
          $2::jsonb,
          $3::numeric,
          $4::boolean,
          $5::numeric,
          $6::boolean,
          false
        ) AS calc`,
        [
          s.currency,
          JSON.stringify(pgItems),
          s.invoiceDiscountAmount,
          s.isTaxExempt,
          s.taxRate,
          s.isTaxInclusive,
        ]
      );

      const pgCalc = rows[0]!.calc;
      expect(tsRes.subtotal, `${s.name} subtotal`).toBe(Number(pgCalc.subtotal));
      expect(tsRes.invoiceDiscountAmount, `${s.name} inv_disc`).toBe(
        Number(pgCalc.invoice_discount_amount)
      );
      expect(tsRes.taxableAmount, `${s.name} taxable`).toBe(Number(pgCalc.taxable_amount));
      expect(tsRes.taxAmount, `${s.name} tax`).toBe(Number(pgCalc.tax_amount));
      expect(tsRes.totalAmount, `${s.name} total`).toBe(Number(pgCalc.total_amount));

      const pgLines = pgCalc.items as Array<Record<string, unknown>>;
      expect(tsRes.items).toHaveLength(pgLines.length);
      for (let i = 0; i < tsRes.items.length; i++) {
        expect(tsRes.items[i]!.allocatedInvoiceDisc).toBe(
          Number(pgLines[i]!.allocated_invoice_disc)
        );
        expect(tsRes.items[i]!.taxableAmount).toBe(Number(pgLines[i]!.taxable_amount));
        expect(tsRes.items[i]!.allocatedTaxAmount).toBe(
          Number(pgLines[i]!.allocated_tax_amount)
        );
        expect(tsRes.items[i]!.totalPrice).toBe(Number(pgLines[i]!.total_price));
      }
    }
  });

  it("rejects negative/excess discounts consistently with PostgreSQL _f006_compute_invoice_totals (F006-P2-02)", async () => {
    const invalidCases = [
      {
        name: "negative line discount",
        currency: "USD",
        invDisc: 0,
        items: [{ description: "Item", quantity: 1, unitPrice: 10, lineDiscountAmount: -1 }],
      },
      {
        name: "negative invoice discount",
        currency: "USD",
        invDisc: -5,
        items: [{ description: "Item", quantity: 1, unitPrice: 10, lineDiscountAmount: 0 }],
      },
      {
        name: "line discount exceeding rounded gross",
        currency: "JPY",
        invDisc: 0,
        items: [{ description: "Item", quantity: 1, unitPrice: 100.4, lineDiscountAmount: 101 }],
      },
      {
        name: "invoice discount exceeding rounded subtotal",
        currency: "USD",
        invDisc: 100.01,
        items: [{ description: "Item", quantity: 1, unitPrice: 100, lineDiscountAmount: 0 }],
      },
    ];

    for (const c of invalidCases) {
      expect(() =>
        calculateInvoiceTotals({
          items: c.items,
          invoiceDiscountAmount: c.invDisc,
          currency: c.currency,
        })
      ).toThrow();

      await expect(
        client.query(
          `SELECT public._f006_compute_invoice_totals(
            '00000000-0000-0000-0000-000000000000'::uuid,
            $1::text,
            $2::jsonb,
            $3::numeric,
            false,
            0,
            false,
            false
          )`,
          [
            c.currency,
            JSON.stringify(
              c.items.map((it, idx) => ({
                sort_order: idx,
                description: it.description,
                quantity: it.quantity,
                unit_price: it.unitPrice,
                line_discount_amount: it.lineDiscountAmount,
                is_taxable: true,
              }))
            ),
            c.invDisc,
          ]
        )
      ).rejects.toThrow();
    }
  });

  it("matches PostgreSQL currency precision validation & SHA-256 canonical hashes across all 9 idempotent RPCs and USD/JPY/KWD/CLF", async () => {
    const orgId = "11111111-1111-4111-8111-111111111111";
    const custId = "22222222-2222-4222-8222-222222222222";
    const invId = "33333333-3333-4333-8333-333333333333";
    const payId = "44444444-4444-4444-8444-444444444444";
    const catId = "55555555-5555-4555-8555-555555555555";
    const expId = "66666666-6666-4666-8666-666666666666";
    const prodId = "77777777-7777-4777-8777-777777777777";

    // Verify PostgreSQL trunc(amt, get_currency_exponent(curr)) <> amt matches TS canonical builder rejections
    const precisionMatrix = [
      { currency: "JPY", net: 1500.4, tax: 0, valid: false },
      { currency: "JPY", net: 1500, tax: 0, valid: true },
      { currency: "USD", net: 10.125, tax: 0, valid: false },
      { currency: "USD", net: 10.12, tax: 1.5, valid: true },
      { currency: "KWD", net: 10.1234, tax: 0, valid: false },
      { currency: "KWD", net: 10.123, tax: 0.5, valid: true },
      { currency: "CLF", net: 10.12345, tax: 0, valid: false },
      { currency: "CLF", net: 10.1234, tax: 0.0001, valid: true },
    ];

    for (const p of precisionMatrix) {
      const { rows } = await client.query<{ is_valid: boolean }>(
        `SELECT (
           trunc($1::numeric, public.get_currency_exponent($3)) = $1::numeric
           AND trunc($2::numeric, public.get_currency_exponent($3)) = $2::numeric
         ) AS is_valid`,
        [p.net, p.tax, p.currency]
      );
      expect(rows[0]!.is_valid).toBe(p.valid);

      if (!p.valid) {
        expect(() =>
          buildCanonicalCreateExpensePayload({
            orgId,
            title: "Precision Check",
            categoryId: catId,
            netAmount: p.net,
            taxAmount: p.tax,
            expenseDate: "2026-11-30",
            paymentStatus: "unpaid",
            currency: p.currency,
          })
        ).toThrow(/DECIMAL_PRECISION_EXCEEDED/);
      } else {
        const tsStr = buildCanonicalCreateExpensePayload({
          orgId,
          title: "Precision Check",
          categoryId: catId,
          netAmount: p.net,
          taxAmount: p.tax,
          expenseDate: "2026-11-30",
          paymentStatus: "unpaid",
          currency: p.currency,
        });

        const { rows: pgRows } = await client.query<{ canon_text: string; canon_hash: string }>(
          `WITH p AS (
             SELECT jsonb_build_object(
               'op', 'create_expense',
               'org_id', $1::text,
               'title', 'Precision Check',
               'category_id', $2::text,
               'net_amount', to_char(round($3::numeric, public.get_currency_exponent($5)), 'FM9999999990.0000'),
               'tax_amount', to_char(round($4::numeric, public.get_currency_exponent($5)), 'FM9999999990.0000'),
               'expense_date', '2026-11-30',
               'payee_name', NULL,
               'description', NULL,
               'payment_status', 'unpaid',
               'payment_date', NULL,
               'payment_method', NULL,
               'reference_no', NULL
             )::text AS canon_text
           )
           SELECT canon_text, encode(sha256(convert_to(canon_text, 'UTF8')), 'hex') AS canon_hash FROM p`,
          [orgId, catId, p.net, p.tax, p.currency]
        );
        expect(tsStr).toBe(pgRows[0]!.canon_text);
        expect(sha256HexSync(tsStr)).toBe(pgRows[0]!.canon_hash);
      }
    }

    // 1. create_invoice
    const tsCreateInvStr = buildCanonicalCreateInvoicePayload({
      orgId,
      customerId: custId,
      issueDate: "2026-11-01",
      dueDate: "2026-11-15",
      items: [
        { sortOrder: 0, productId: prodId, description: "Line 1", quantity: 2, unitPrice: 12.5, lineDiscountAmount: 1, isTaxable: true },
        { sortOrder: 1, productId: null, description: "Line 2", quantity: 1.5, unitPrice: 100, lineDiscountAmount: 0, isTaxable: false },
      ],
      invoiceDiscountAmount: 5,
      isTaxExempt: false,
      notes: "Note line",
      paymentInstructions: null,
    });

    const { rows: r1 } = await client.query<{ canon_text: string; canon_hash: string }>(
      `WITH norm AS (
         SELECT COALESCE(jsonb_agg(
           jsonb_build_object(
             'sort_order', COALESCE((value->>'sort_order')::integer, (ord - 1)::integer),
             'product_id', NULLIF(trim(COALESCE(value->>'product_id', '')), ''),
             'description', trim(COALESCE(value->>'description', '')),
             'quantity', to_char((value->>'quantity')::numeric, 'FM9999999990.0000'),
             'unit_price', to_char((value->>'unit_price')::numeric, 'FM9999999990.0000'),
             'line_discount_amount', to_char(COALESCE((value->>'line_discount_amount')::numeric, 0.0000), 'FM9999999990.0000'),
             'is_taxable', COALESCE((value->>'is_taxable')::boolean, true)
           ) ORDER BY COALESCE((value->>'sort_order')::integer, (ord - 1)::integer) ASC, trim(COALESCE(value->>'description', '')) ASC
         ), '[]'::jsonb) AS norm_items
         FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS t(value, ord)
       ),
       payload AS (
         SELECT jsonb_build_object(
           'op', 'create_invoice',
           'org_id', $1::uuid::text,
           'customer_id', $2::uuid::text,
           'issue_date', $3::date::text,
           'due_date', $4::date::text,
           'items', norm_items,
           'invoice_discount_amount', to_char($6::numeric, 'FM9999999990.0000'),
           'is_tax_exempt', $7::boolean,
           'notes', NULLIF(trim(COALESCE($8::text, '')), ''),
           'payment_instructions', NULLIF(trim(COALESCE($9::text, '')), '')
         )::text AS canon_text
         FROM norm
       )
       SELECT canon_text, encode(sha256(convert_to(canon_text, 'UTF8')), 'hex') AS canon_hash FROM payload`,
      [
        orgId,
        custId,
        "2026-11-01",
        "2026-11-15",
        JSON.stringify([
          { sort_order: 0, product_id: prodId, description: "Line 1", quantity: 2, unit_price: 12.5, line_discount_amount: 1, is_taxable: true },
          { sort_order: 1, product_id: null, description: "Line 2", quantity: 1.5, unit_price: 100, line_discount_amount: 0, is_taxable: false },
        ]),
        5,
        false,
        "Note line",
        null,
      ]
    );
    expect(tsCreateInvStr).toBe(r1[0]!.canon_text);
    expect(sha256HexSync(tsCreateInvStr)).toBe(r1[0]!.canon_hash);

    // Remaining 8 idempotent RPC hashes
    const checks: Array<{ name: string; tsPayload: string; pgExpr: string; params: unknown[] }> = [
      {
        name: "issue_invoice",
        tsPayload: buildCanonicalIssueInvoicePayload({ orgId, invoiceId: invId }),
        pgExpr: `jsonb_build_object('op', 'issue_invoice', 'org_id', $1::text, 'invoice_id', $2::text)::text`,
        params: [orgId, invId],
      },
      {
        name: "cancel_invoice",
        tsPayload: buildCanonicalCancelInvoicePayload({ orgId, invoiceId: invId, reason: "Entered by mistake" }),
        pgExpr: `jsonb_build_object('op', 'cancel_invoice', 'org_id', $1::text, 'invoice_id', $2::text, 'reason', $3::text)::text`,
        params: [orgId, invId, "Entered by mistake"],
      },
      {
        name: "record_invoice_payment",
        tsPayload: buildCanonicalRecordInvoicePaymentPayload({
          orgId,
          invoiceId: invId,
          paymentMethod: "bank_transfer",
          amount: 75.5,
          paymentDate: "2026-11-30",
          referenceNo: "WIRE-01",
          notes: null,
          currency: "USD",
        }),
        pgExpr: `jsonb_build_object('op', 'record_invoice_payment', 'org_id', $1::text, 'invoice_id', $2::text, 'payment_method', $3::text, 'amount', to_char($4::numeric, 'FM9999999990.0000'), 'payment_date', $5::date::text, 'reference_no', $6::text, 'notes', $7::text)::text`,
        params: [orgId, invId, "bank_transfer", 75.5, "2026-11-30", "WIRE-01", null],
      },
      {
        name: "reverse_invoice_payment",
        tsPayload: buildCanonicalReverseInvoicePaymentPayload({ orgId, paymentId: payId, reason: "Duplicate entry" }),
        pgExpr: `jsonb_build_object('op', 'reverse_invoice_payment', 'org_id', $1::text, 'payment_id', $2::text, 'reason', $3::text)::text`,
        params: [orgId, payId, "Duplicate entry"],
      },
      {
        name: "create_expense",
        tsPayload: buildCanonicalCreateExpensePayload({
          orgId,
          title: "Office Supplies",
          categoryId: catId,
          netAmount: 45,
          taxAmount: 6.75,
          expenseDate: "2026-11-29",
          payeeName: "Staples",
          description: null,
          paymentStatus: "paid",
          paymentDate: "2026-11-30",
          paymentMethod: "card",
          referenceNo: "POS-44",
          currency: "USD",
        }),
        pgExpr: `jsonb_build_object('op', 'create_expense', 'org_id', $1::text, 'title', $2::text, 'category_id', $3::text, 'net_amount', to_char($4::numeric, 'FM9999999990.0000'), 'tax_amount', to_char($5::numeric, 'FM9999999990.0000'), 'expense_date', $6::date::text, 'payee_name', $7::text, 'description', $8::text, 'payment_status', $9::text, 'payment_date', $10::date::text, 'payment_method', $11::text, 'reference_no', $12::text)::text`,
        params: [orgId, "Office Supplies", catId, 45, 6.75, "2026-11-29", "Staples", null, "paid", "2026-11-30", "card", "POS-44"],
      },
      {
        name: "mark_expense_paid",
        tsPayload: buildCanonicalMarkExpensePaidPayload({
          orgId,
          expenseId: expId,
          paymentDate: "2026-11-30",
          paymentMethod: "cash",
          referenceNo: null,
        }),
        pgExpr: `jsonb_build_object('op', 'mark_expense_paid', 'org_id', $1::text, 'expense_id', $2::text, 'payment_date', $3::date::text, 'payment_method', $4::text, 'reference_no', $5::text)::text`,
        params: [orgId, expId, "2026-11-30", "cash", null],
      },
      {
        name: "void_expense",
        tsPayload: buildCanonicalVoidExpensePayload({ orgId, expenseId: expId, reason: "Erroneous duplicate" }),
        pgExpr: `jsonb_build_object('op', 'void_expense', 'org_id', $1::text, 'expense_id', $2::text, 'reason', $3::text)::text`,
        params: [orgId, expId, "Erroneous duplicate"],
      },
      {
        name: "correct_paid_expense",
        tsPayload: buildCanonicalCorrectPaidExpensePayload({
          orgId,
          expenseId: expId,
          reason: "Fix net and tax split",
          title: "Cloud Hosting",
          categoryId: catId,
          netAmount: 100,
          taxAmount: 15,
          expenseDate: "2026-11-28",
          payeeName: null,
          description: "Adjusted bill",
          paymentDate: "2026-11-30",
          paymentMethod: "bank_transfer",
          referenceNo: "BT-500",
          currency: "USD",
        }),
        pgExpr: `jsonb_build_object('op', 'correct_paid_expense', 'org_id', $1::text, 'expense_id', $2::text, 'reason', $3::text, 'title', $4::text, 'category_id', $5::text, 'net_amount', to_char($6::numeric, 'FM9999999990.0000'), 'tax_amount', to_char($7::numeric, 'FM9999999990.0000'), 'expense_date', $8::date::text, 'payee_name', $9::text, 'description', $10::text, 'payment_date', $11::date::text, 'payment_method', $12::text, 'reference_no', $13::text)::text`,
        params: [orgId, expId, "Fix net and tax split", "Cloud Hosting", catId, 100, 15, "2026-11-28", null, "Adjusted bill", "2026-11-30", "bank_transfer", "BT-500"],
      },
    ];

    for (const c of checks) {
      const { rows } = await client.query<{ canon_text: string; canon_hash: string }>(
        `WITH p AS (SELECT ${c.pgExpr} AS canon_text)
         SELECT canon_text, encode(sha256(convert_to(canon_text, 'UTF8')), 'hex') AS canon_hash FROM p`,
        c.params
      );
      expect(c.tsPayload, `${c.name} canonical JSONB text`).toBe(rows[0]!.canon_text);
      expect(sha256HexSync(c.tsPayload), `${c.name} SHA-256 hex`).toBe(rows[0]!.canon_hash);
    }
  });

  it("matches PostgreSQL timezone local date conversion for overdue derivation", async () => {
    const now = new Date();
    const { rows } = await client.query<{ ny: string; tokyo: string; utc: string }>(
      `SELECT
         to_char((now() AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS ny,
         to_char((now() AT TIME ZONE 'Asia/Tokyo')::date, 'YYYY-MM-DD') AS tokyo,
         to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS utc`
    );

    expect(getOrgLocalDateString("America/New_York", now)).toBe(rows[0]!.ny);
    expect(getOrgLocalDateString("Asia/Tokyo", now)).toBe(rows[0]!.tokyo);
    expect(getOrgLocalDateString("UTC", now)).toBe(rows[0]!.utc);
  });

  it("matches PostgreSQL get_currency_exponent allowlist and trusted-currency USD vs JPY discount parity (F006-P2-04, F006-P2-05)", async () => {
    for (const code of SUPPORTED_ISO_4217_CURRENCIES) {
      const { rows } = await client.query<{ exp: number }>(
        `SELECT public.get_currency_exponent($1::text) AS exp`,
        [code]
      );
      expect(getAuthoritativeCurrencyExponent(code), `ISO currency ${code}`).toBe(rows[0]!.exp);
    }

    for (const bad of ["ZZZ", "INVALID"]) {
      expect(() => getAuthoritativeCurrencyExponent(bad)).toThrow(/INVALID_CURRENCY/);
      await expect(
        client.query(`SELECT public.get_currency_exponent($1::text)`, [bad])
      ).rejects.toThrow();
    }

    // F006-P2-04 boundary: quantity=1, unitPrice=10.004, lineDiscountAmount=10.005
    // USD org rejects (even if client submits currency: "JPY"); JPY org accepts!
    const orgId = "11111111-1111-4111-8111-111111111111";
    const invId = "33333333-3333-4333-8333-333333333333";
    const customerId = "22222222-2222-4222-8222-222222222222";
    const items = [{ description: "Precision Edge", quantity: 1, unitPrice: 10.004, lineDiscountAmount: 10.005 }];

    expect(
      validateCreateInvoiceWithOrganization(
        {
          customerId,
          issueDate: "2026-11-01",
          dueDate: "2026-11-15",
          currency: "JPY",
          items,
          idempotencyKey: "11111111-1111-4111-8111-111111111112",
        },
        await makeTrustedOrg(orgId, "USD")
      ).success
    ).toBe(false);

    await expect(
      client.query(
        `SELECT public._f006_compute_invoice_totals(
          '00000000-0000-0000-0000-000000000000'::uuid,
          'USD',
          $1::jsonb,
          0,
          false,
          0,
          false,
          false
        )`,
        [JSON.stringify([{ description: "Precision Edge", quantity: 1, unit_price: 10.004, line_discount_amount: 10.005 }])]
      )
    ).rejects.toThrow(/DISCOUNT_EXCEEDS_MAXIMUM/);

    expect(
      validateCreateInvoiceWithOrganization(
        {
          customerId,
          issueDate: "2026-11-01",
          dueDate: "2026-11-15",
          items,
          idempotencyKey: "11111111-1111-4111-8111-111111111112",
        },
        await makeTrustedOrg(orgId, "JPY")
      ).success
    ).toBe(true);

    const { rows: jpyPg } = await client.query<{ calc: Record<string, unknown> }>(
      `SELECT public._f006_compute_invoice_totals(
        '00000000-0000-0000-0000-000000000000'::uuid,
        'JPY',
        $1::jsonb,
        0,
        false,
        0,
        false,
        false
      ) AS calc`,
      [JSON.stringify([{ description: "Precision Edge", quantity: 1, unit_price: 10.004, line_discount_amount: 10.005 }])]
    );
    const jpyTs = calculateInvoiceTotals({ items, currency: "JPY" });
    expect(jpyTs.subtotal).toBe(Number(jpyPg[0]!.calc.subtotal));
    expect(jpyTs.totalAmount).toBe(Number(jpyPg[0]!.calc.total_amount));

    // record_invoice_payment canonical parity across JPY/USD/KWD/CLF
    for (const p of [
      { currency: "JPY", amount: 500 },
      { currency: "USD", amount: 125.5 },
      { currency: "KWD", amount: 10.123 },
      { currency: "CLF", amount: 1.2345 },
    ]) {
      const tsPayload = buildCanonicalRecordInvoicePaymentPayload({
        orgId,
        invoiceId: invId,
        paymentMethod: "cash",
        amount: p.amount,
        paymentDate: "2026-11-30",
        currency: p.currency,
      });
      const { rows: pgPay } = await client.query<{ canon_text: string; canon_hash: string }>(
        `WITH p AS (
           SELECT jsonb_build_object(
             'op', 'record_invoice_payment',
             'org_id', $1::text,
             'invoice_id', $2::text,
             'payment_method', 'cash',
             'amount', to_char($3::numeric, 'FM9999999990.0000'),
             'payment_date', '2026-11-30',
             'reference_no', NULL,
             'notes', NULL
           )::text AS canon_text
         )
         SELECT canon_text, encode(sha256(convert_to(canon_text, 'UTF8')), 'hex') AS canon_hash FROM p`,
        [orgId, invId, p.amount]
      );
      expect(tsPayload).toBe(pgPay[0]!.canon_text);
      expect(sha256HexSync(tsPayload)).toBe(pgPay[0]!.canon_hash);
    }

    // Trusted-org payment & expense Zod validation matches PostgreSQL trunc(amt, get_currency_exponent(org.currency))
    for (const row of [
      { currency: "JPY", amt: 1500.4, valid: false },
      { currency: "JPY", amt: 1500, valid: true },
      { currency: "USD", amt: 10.125, valid: false },
      { currency: "USD", amt: 10.12, valid: true },
      { currency: "KWD", amt: 10.1234, valid: false },
      { currency: "KWD", amt: 10.123, valid: true },
      { currency: "CLF", amt: 10.12345, valid: false },
      { currency: "CLF", amt: 10.1234, valid: true },
    ]) {
      const { rows: pgPrec } = await client.query<{ ok: boolean }>(
        `SELECT (trunc($1::numeric, public.get_currency_exponent($2)) = $1::numeric) AS ok`,
        [row.amt, row.currency]
      );
      expect(pgPrec[0]!.ok).toBe(row.valid);

      const trustedOrg = await makeTrustedOrg(orgId, row.currency);
      const payVal = validateRecordInvoicePaymentWithOrganization(
        {
          invoiceId: invId,
          paymentMethod: "cash",
          amount: row.amt,
          paymentDate: "2026-11-30",
          currency: row.currency === "JPY" ? "USD" : "JPY", // spoofed client currency must be ignored
          idempotencyKey: "11111111-1111-4111-8111-111111111113",
        },
        trustedOrg
      );
      expect(payVal.success, `payment ${row.currency} ${row.amt}`).toBe(row.valid);

      const expVal = validateCreateExpenseWithOrganization(
        {
          title: "SQL Parity Expense",
          categoryId: "55555555-5555-4555-8555-555555555555",
          netAmount: row.amt,
          taxAmount: 0,
          expenseDate: "2026-11-30",
          paymentStatus: "unpaid",
          currency: row.currency === "JPY" ? "USD" : "JPY", // spoofed client currency must be ignored
          idempotencyKey: "11111111-1111-4111-8111-111111111114",
        },
        trustedOrg
      );
      expect(expVal.success, `expense ${row.currency} ${row.amt}`).toBe(row.valid);
    }
  });

  it("matches PostgreSQL Proleptic Gregorian DATE acceptance and rejection across years 0000–9999", async () => {
    const dateCases: Array<{ value: string; expectedValid: boolean }> = [
      { value: "0000-01-01", expectedValid: false },
      { value: "0001-01-01", expectedValid: true },
      { value: "0001-02-29", expectedValid: false },
      { value: "0004-02-29", expectedValid: true },
      { value: "0099-12-31", expectedValid: true },
      { value: "0100-01-01", expectedValid: true },
      { value: "0100-02-29", expectedValid: false },
      { value: "0400-02-29", expectedValid: true },
      { value: "2024-02-29", expectedValid: true },
      { value: "2026-02-29", expectedValid: false },
      { value: "2026-04-31", expectedValid: false },
      { value: "9999-12-31", expectedValid: true },
    ];

    for (const c of dateCases) {
      expect(isStrictCalendarDate(c.value), `TS isStrictCalendarDate(${c.value})`).toBe(
        c.expectedValid
      );
      if (c.expectedValid) {
        const { rows } = await client.query<{ parsed: string }>(
          `SELECT $1::date::text AS parsed`,
          [c.value]
        );
        expect(rows[0]!.parsed).toBe(c.value);
      } else {
        await expect(client.query(`SELECT $1::date AS parsed`, [c.value])).rejects.toThrow();
      }
    }
  });
});
