import type { NextRequest } from "next/server";
import { handleInvoicePdfGet } from "@/lib/invoices/pdf-route-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface InvoicePdfRouteContext {
  params: Promise<{ slug: string; invoiceId: string }>;
}

/**
 * Authenticated PDF Route Handler (`T051`, `FR-036`, `SEC-005`, `AC-14`).
 * GET /[slug]/invoices/[invoiceId]/pdf
 */
export async function GET(
  request: NextRequest,
  context: InvoicePdfRouteContext
) {
  const params = await context.params;
  return handleInvoicePdfGet(request, params);
}
