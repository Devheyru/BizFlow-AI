import React from "react";
import { notFound } from "next/navigation";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import {
  loadInvoiceCustomerRecord,
  loadInvoiceFormDependencies,
} from "@/lib/invoices/form-data";
import { InvoiceForm } from "@/components/invoices/invoice-form";

interface NewInvoicePageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function pickString(val: string | string[] | undefined): string | undefined {
  return typeof val === "string" ? val : Array.isArray(val) ? val[0] : undefined;
}

export default async function NewInvoicePage({
  params,
  searchParams,
}: NewInvoicePageProps) {
  const { slug } = await params;
  const resolvedSearchParams = await searchParams;

  const context = await getTenantContext(slug);
  if (!hasPermission(context, "invoices:create")) {
    notFound();
  }

  const canCreateCustomer = hasPermission(context, "customers:create");
  const canReadCustomers = hasPermission(context, "customers:read");
  const canIssue = hasPermission(context, "invoices:issue");
  const customerIdParam = pickString(resolvedSearchParams.customerId);

  const [{ products, taxSettings }, initialCustomer] = await Promise.all([
    loadInvoiceFormDependencies(context.organization.id),
    canReadCustomers && customerIdParam
      ? loadInvoiceCustomerRecord(context.organization.id, customerIdParam)
      : Promise.resolve(null),
  ]);

  const defaultIssueDate = getOrgLocalDateString(context.organization.timezone);

  return (
    <div className="container mx-auto py-6 px-4 max-w-6xl">
      <InvoiceForm
        mode="create"
        slug={slug}
        currency={context.organization.currency}
        defaultIssueDate={defaultIssueDate}
        taxSettings={taxSettings}
        products={products}
        canCreateCustomer={canCreateCustomer}
        canIssue={canIssue}
        initialCustomer={initialCustomer}
      />
    </div>
  );
}
