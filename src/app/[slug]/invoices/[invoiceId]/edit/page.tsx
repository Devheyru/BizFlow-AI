import React from "react";
import { notFound, redirect } from "next/navigation";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { getInvoiceDetailAction } from "@/actions/invoice-actions";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import {
  loadInvoiceCustomerRecord,
  loadInvoiceFormDependencies,
} from "@/lib/invoices/form-data";
import { InvoiceForm } from "@/components/invoices/invoice-form";

interface EditInvoicePageProps {
  params: Promise<{ slug: string; invoiceId: string }>;
}

export default async function EditInvoicePage({ params }: EditInvoicePageProps) {
  const { slug, invoiceId } = await params;

  const context = await getTenantContext(slug);
  if (!hasPermission(context, "invoices:update")) {
    notFound();
  }

  const detailRes = await getInvoiceDetailAction(slug, invoiceId);
  if (!detailRes.success) {
    notFound();
  }

  const { invoice, items } = detailRes.data;

  // Issued, partially paid, paid, and cancelled invoices are immutable; redirect to detail view.
  if (invoice.status !== "draft") {
    redirect(`/${slug}/invoices/${invoiceId}`);
  }

  const canCreateCustomer = hasPermission(context, "customers:create");
  const canIssue = hasPermission(context, "invoices:issue");

  const [{ products, taxSettings }, fetchedCustomer] = await Promise.all([
    loadInvoiceFormDependencies(context.organization.id),
    loadInvoiceCustomerRecord(context.organization.id, invoice.customerId),
  ]);

  const initialCustomer =
    fetchedCustomer ??
    (invoice.customerId
      ? {
          id: invoice.customerId,
          organizationId: invoice.organizationId,
          name: invoice.customerNameSnapshot,
          phone: invoice.customerPhoneSnapshot,
          email: invoice.customerEmailSnapshot,
          notes: null,
          status: "active" as const,
          createdAt: invoice.createdAt,
          updatedAt: invoice.updatedAt,
        }
      : null);

  const defaultIssueDate = getOrgLocalDateString(context.organization.timezone);

  return (
    <div className="container mx-auto py-6 px-4 max-w-6xl">
      <InvoiceForm
        mode="edit"
        slug={slug}
        currency={invoice.currency}
        defaultIssueDate={defaultIssueDate}
        taxSettings={{
          taxName: invoice.taxName || taxSettings.taxName,
          defaultTaxRate: invoice.taxRate ?? taxSettings.defaultTaxRate,
          isTaxInclusive: invoice.isTaxInclusive ?? taxSettings.isTaxInclusive,
        }}
        products={products}
        canCreateCustomer={canCreateCustomer}
        canIssue={canIssue}
        initialInvoice={invoice}
        initialItems={items}
        initialCustomer={initialCustomer}
      />
    </div>
  );
}
