import React from "react";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { getInvoiceDetailAction } from "@/actions/invoice-actions";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import {
  InvoiceDetailView,
  type InvoiceAuditEventItem,
} from "@/components/invoices/invoice-detail-view";

interface InvoiceDetailPageProps {
  params: Promise<{ slug: string; invoiceId: string }>;
}

function extractActorName(actor: unknown): string | null {
  const row = Array.isArray(actor) ? actor[0] : actor;
  if (!row || typeof row !== "object") return null;
  const first =
    "first_name" in row && typeof row.first_name === "string" ? row.first_name.trim() : "";
  const last =
    "last_name" in row && typeof row.last_name === "string" ? row.last_name.trim() : "";
  const full = `${first} ${last}`.trim();
  return full || null;
}

export default async function InvoiceDetailPage({ params }: InvoiceDetailPageProps) {
  const { slug, invoiceId } = await params;

  const context = await getTenantContext(slug);
  if (!hasPermission(context, "invoices:read")) {
    notFound();
  }

  const detailRes = await getInvoiceDetailAction(slug, invoiceId);
  if (!detailRes.success) {
    notFound();
  }

  const canUpdate = hasPermission(context, "invoices:update");
  const canIssue = hasPermission(context, "invoices:issue");
  const canCancel = hasPermission(context, "invoices:cancel");
  const canViewCustomer = hasPermission(context, "customers:read");
  const canViewPayments = hasPermission(context, "invoice_payments:read");
  const canRecordPayment = hasPermission(context, "invoice_payments:create");
  const canReversePayment = hasPermission(context, "invoice_payments:reverse");
  const defaultPaymentDate = getOrgLocalDateString(context.organization.timezone);

  const sanitizedDetail = canViewPayments
    ? detailRes.data
    : { ...detailRes.data, payments: [] };

  // Query organization_audit_events cleanly; RLS limits reads to owner/admin so
  // non-privileged roles gracefully receive an empty array.
  let auditEvents: InvoiceAuditEventItem[] = [];
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("organization_audit_events")
      .select(
        "id, event_type, metadata, created_at, actor_id, actor:profiles(first_name, last_name)"
      )
      .eq("organization_id", context.organization.id)
      .contains("metadata", { invoice_id: invoiceId })
      .order("created_at", { ascending: false });

    if (!error && data) {
      auditEvents = data.map((row) => ({
        id: row.id,
        eventType: row.event_type,
        actorName: extractActorName(row.actor),
        createdAt: row.created_at,
        metadata:
          row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
            ? (row.metadata as Record<string, unknown>)
            : {},
      }));
    }
  } catch {
    auditEvents = [];
  }

  return (
    <div className="container mx-auto py-6 px-4 max-w-6xl">
      <InvoiceDetailView
        slug={slug}
        detail={sanitizedDetail}
        auditEvents={auditEvents}
        canUpdate={canUpdate}
        canIssue={canIssue}
        canCancel={canCancel}
        canViewCustomer={canViewCustomer}
        canViewPayments={canViewPayments}
        canRecordPayment={canRecordPayment}
        canReversePayment={canReversePayment}
        defaultPaymentDate={defaultPaymentDate}
      />
    </div>
  );
}
