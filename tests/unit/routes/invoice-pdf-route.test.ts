import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  handleInvoicePdfGet,
  sanitizePdfFilename,
} from "@/lib/invoices/pdf-route-handler";
import type { TenantContext } from "@/types/auth";

const VALID_INVOICE_ID = "11111111-1111-4111-8111-111111111111";

function makeTenantContext(permissions: string[]): TenantContext {
  return {
    user: { id: "user-1", email: "owner@acme.com" } as TenantContext["user"],
    organization: {
      id: "org-1",
      name: "Acme Wholesale Co",
      slug: "acme",
      currency: "USD",
      timezone: "UTC",
      is_active: true,
    } as TenantContext["organization"],
    membership: {
      id: "mem-1",
      organization_id: "org-1",
      user_id: "user-1",
      role: "owner",
      status: "active",
    } as TenantContext["membership"],
    role: "owner",
    permissions: new Set(permissions),
    activeOrganizations: [],
  } as unknown as TenantContext;
}

function makeRawRpcDetail(status: string = "issued", invoiceNumber: string | null = "INV-20261206-0001") {
  return {
    invoice: {
      id: VALID_INVOICE_ID,
      organization_id: "org-1",
      invoice_number: invoiceNumber,
      customer_id: "cust-1",
      customer_name_snapshot: "Alpha Retail",
      customer_email_snapshot: "alpha@retail.com",
      customer_phone_snapshot: "+15551112222",
      issue_date: "2026-12-01",
      due_date: "2026-12-15",
      status,
      is_overdue: false,
      currency: "USD",
      tax_name: "VAT",
      tax_rate: "15.0000",
      is_tax_inclusive: false,
      is_tax_exempt: false,
      subtotal: "200.0000",
      invoice_discount_amount: "0.0000",
      taxable_amount: "200.0000",
      tax_amount: "30.0000",
      total_amount: "230.0000",
      paid_amount: "50.0000",
      outstanding_balance: "180.0000",
      notes: "Thank you",
      payment_instructions: "Wire ACH",
      issued_at: "2026-12-01T10:00:00Z",
      issued_by: "user-1",
      paid_at: null,
      cancelled_at: null,
      cancelled_by: null,
      cancellation_reason: null,
      created_by: "user-1",
      created_at: "2026-12-01T09:00:00Z",
      updated_at: "2026-12-01T10:00:00Z",
    },
    organization: {
      id: "org-1",
      name: "Acme Wholesale Co",
      address: "100 Main St",
      phone: "+15550001111",
      email: "billing@acme.com",
      tax_id: "TAX-99",
      currency: "USD",
      timezone: "UTC",
    },
    items: [
      {
        id: "item-1",
        sort_order: 0,
        product_id: "prod-1",
        sku_snapshot: "SKU-1",
        unit_of_measure_snapshot: "piece",
        description: "Pro Widget",
        quantity: "2.0000",
        unit_price: "100.0000",
        line_discount_amount: "0.0000",
        allocated_invoice_disc: "0.0000",
        is_taxable: true,
        taxable_amount: "200.0000",
        allocated_tax_amount: "30.0000",
        total_price: "230.0000",
      },
    ],
    payments: [
      {
        id: "pay-1",
        payment_number: "IPAY-20261202-0001",
        payment_method: "card",
        amount: "50.0000",
        balance_after_payment: "180.0000",
        payment_date: "2026-12-02",
        reference_no: "CARD-123",
        notes: null,
        status: "recorded",
        reversed_at: null,
        reversed_by: null,
        reversal_reason: null,
        created_by: "user-1",
        created_at: "2026-12-02T10:00:00Z",
      },
    ],
  };
}

describe("Authenticated Invoice PDF Route Handler Unit Tests (T051, SEC-005, AC-14)", () => {
  it("fails closed with 401/403/404 and zero PDF bytes when unauthenticated, forbidden, or cross-tenant", async () => {
    const req = new NextRequest(`http://localhost:3000/acme/invoices/${VALID_INVOICE_ID}/pdf`);

    // 1. Unauthenticated -> 401 + zero %PDF bytes + private, no-store
    const unauthRes = await handleInvoicePdfGet(
      req,
      { slug: "acme", invoiceId: VALID_INVOICE_ID },
      {
        resolveTenantContext: async () => ({ ok: false, error: "unauthenticated" }),
      }
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await unauthRes.text()).not.toContain("%PDF");

    // 2. Missing invoices:read (Cashier) -> 403 + zero %PDF bytes
    const cashierRes = await handleInvoicePdfGet(
      req,
      { slug: "acme", invoiceId: VALID_INVOICE_ID },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeTenantContext(["customers:read"]),
        }),
        hasPermission: () => false,
      }
    );
    expect(cashierRes.status).toBe(403);
    expect(await cashierRes.text()).not.toContain("%PDF");

    // 3. Invalid UUID -> 404
    const badIdRes = await handleInvoicePdfGet(
      req,
      { slug: "acme", invoiceId: "not-a-uuid" },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeTenantContext(["invoices:read"]),
        }),
        hasPermission: () => true,
      }
    );
    expect(badIdRes.status).toBe(404);
    expect(await badIdRes.text()).not.toContain("%PDF");

    // 4. Cross-tenant P0070 -> 404 + zero %PDF bytes
    const crossTenantRes = await handleInvoicePdfGet(
      req,
      { slug: "acme", invoiceId: VALID_INVOICE_ID },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeTenantContext(["invoices:read"]),
        }),
        hasPermission: () => true,
        createClient: (async () => ({
          rpc: vi.fn().mockResolvedValue({
            data: null,
            error: { message: "P0070 INVOICE_NOT_FOUND", code: "P0070" },
          }),
        })) as never,
      }
    );
    expect(crossTenantRes.status).toBe(404);
    expect(await crossTenantRes.text()).not.toContain("%PDF");
  });

  it("blocks draft PDF without ?preview=draft and serves watermarked draft PDF when ?preview=draft is present", async () => {
    const draftRpcMock = vi.fn().mockResolvedValue({
      data: makeRawRpcDetail("draft", null),
      error: null,
    });
    const deps = {
      resolveTenantContext: async () => ({
        ok: true as const,
        context: makeTenantContext(["invoices:read", "invoice_payments:read"]),
      }),
      hasPermission: () => true,
      createClient: (async () => ({ rpc: draftRpcMock })) as never,
    };

    const blockedRes = await handleInvoicePdfGet(
      new NextRequest(`http://localhost:3000/acme/invoices/${VALID_INVOICE_ID}/pdf`),
      { slug: "acme", invoiceId: VALID_INVOICE_ID },
      deps
    );
    expect(blockedRes.status).toBe(422);
    expect(await blockedRes.text()).not.toContain("%PDF");

    const previewRes = await handleInvoicePdfGet(
      new NextRequest(
        `http://localhost:3000/acme/invoices/${VALID_INVOICE_ID}/pdf?preview=draft`
      ),
      { slug: "acme", invoiceId: VALID_INVOICE_ID },
      deps
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("content-type")).toBe("application/pdf");
    expect(previewRes.headers.get("cache-control")).toBe("private, no-store");
    const buf = Buffer.from(await previewRes.arrayBuffer());
    expect(buf.toString("latin1").startsWith("%PDF-1.4")).toBe(true);
    expect(buf.toString("latin1")).toContain("(DRAFT) Tj");
  });

  it("streams binary PDF with attachment filename and strips payment history if invoice_payments:read is absent", async () => {
    const rpcMock = vi.fn().mockResolvedValue({
      data: makeRawRpcDetail("issued", "INV-20261206-0001"),
      error: null,
    });

    const res = await handleInvoicePdfGet(
      new NextRequest(`http://localhost:3000/acme/invoices/${VALID_INVOICE_ID}/pdf`),
      { slug: "acme", invoiceId: VALID_INVOICE_ID },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeTenantContext(["invoices:read"]),
        }),
        hasPermission: (_ctx, perm) => perm === "invoices:read",
        createClient: (async () => ({ rpc: rpcMock })) as never,
      }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="INV-20261206-0001.pdf"'
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");

    const text = Buffer.from(await res.arrayBuffer()).toString("latin1");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("INV-20261206-0001");
    expect(text).not.toContain("IPAY-20261202-0001");

    expect(sanitizePdfFilename('INV/../2026"\r\n', VALID_INVOICE_ID)).toBe(
      "INV-..-2026.pdf"
    );
  });

  it("preserves exact PostgreSQL NUMERIC strings (1.0050, 2.6750, >53-bit) into PDF and rejects malformed financial data without falling back to zero", async () => {
    const boundaryRpc = makeRawRpcDetail("partially_paid", "INV-20261207-0002");
    boundaryRpc.invoice.subtotal = "9007199254740993.0050";
    boundaryRpc.invoice.invoice_discount_amount = "1.0050";
    boundaryRpc.invoice.taxable_amount = "2.6750";
    boundaryRpc.invoice.tax_amount = "1.0050";
    boundaryRpc.invoice.total_amount = "9007199254740993.0050";
    boundaryRpc.invoice.paid_amount = "1.0050";
    boundaryRpc.invoice.outstanding_balance = "2.6750";
    boundaryRpc.items[0]!.unit_price = "1.0050";
    boundaryRpc.items[0]!.line_discount_amount = "2.6750";
    boundaryRpc.items[0]!.allocated_tax_amount = "1.0050";
    boundaryRpc.items[0]!.total_price = "2.6750";
    boundaryRpc.payments[0]!.amount = "1.0050";
    boundaryRpc.payments[0]!.balance_after_payment = "2.6750";

    const okRes = await handleInvoicePdfGet(
      new NextRequest(`http://localhost:3000/acme/invoices/${VALID_INVOICE_ID}/pdf`),
      { slug: "acme", invoiceId: VALID_INVOICE_ID },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeTenantContext(["invoices:read", "invoice_payments:read"]),
        }),
        hasPermission: () => true,
        createClient: (async () => ({
          rpc: vi.fn().mockResolvedValue({ data: boundaryRpc, error: null }),
        })) as never,
      }
    );

    expect(okRes.status).toBe(200);
    const pdfText = Buffer.from(await okRes.arrayBuffer()).toString("latin1");
    expect(pdfText).toContain("($9,007,199,254,740,993.01)");
    expect(pdfText).toContain("($1.01)");
    expect(pdfText).toContain("($2.68)");
    expect(pdfText).not.toContain("($1.00)");
    expect(pdfText).not.toContain("($2.67)");

    // Malformed numeric inputs MUST fail closed with 422 JSON and zero PDF bytes
    for (const badVal of ["corrupt", "", null, Number.NaN]) {
      const corruptRpc = makeRawRpcDetail("issued", "INV-20261207-0003");
      (corruptRpc.invoice as Record<string, unknown>).total_amount = badVal;
      const errRes = await handleInvoicePdfGet(
        new NextRequest(`http://localhost:3000/acme/invoices/${VALID_INVOICE_ID}/pdf`),
        { slug: "acme", invoiceId: VALID_INVOICE_ID },
        {
          resolveTenantContext: async () => ({
            ok: true,
            context: makeTenantContext(["invoices:read"]),
          }),
          hasPermission: () => true,
          createClient: (async () => ({
            rpc: vi.fn().mockResolvedValue({ data: corruptRpc, error: null }),
          })) as never,
        }
      );

      expect(errRes.status).toBe(422);
      expect(errRes.headers.get("cache-control")).toBe("private, no-store");
      const errBody = await errRes.text();
      expect(errBody).toContain("INVALID_FINANCIAL_DATA");
      expect(errBody).not.toContain("%PDF");
    }
  });
});
