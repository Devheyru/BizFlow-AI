import type { NextRequest } from "next/server";
import { handleReportExportGet } from "@/lib/analytics/export-route-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  return handleReportExportGet(request, slug, "pdf");
}
