import React from "react";
import { notFound } from "next/navigation";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import {
  getCustomerDetailAction,
  getCustomerPurchaseHistoryAction,
} from "@/actions/customer-actions";
import { getCustomerInvoicesAction } from "@/actions/invoice-actions";
import { CustomerDetailView } from "@/components/customers/customer-detail-view";
import type { CustomerPurchaseHistoryItem } from "@/actions/customer-actions";
import type { CustomerInvoicesResult } from "@/types/invoices";

interface CustomerDetailPageProps {
  params: Promise<{
    slug: string;
    customerId: string;
  }>;
}

export default async function CustomerDetailPage({
  params,
}: CustomerDetailPageProps) {
  const { slug, customerId } = await params;

  // 1. Resolve tenant context & enforce fail-closed authorization (CUS-001, Principle IV)
  const context = await getTenantContext(slug);
  if (!hasPermission(context, "customers:read")) {
    notFound();
  }

  // 2. Authoritative permission checks
  const canUpdate = hasPermission(context, "customers:update");
  const canArchive = hasPermission(context, "customers:archive");
  const canViewSales = hasPermission(context, "sales:read");
  const canViewInvoices = hasPermission(context, "invoices:read");
  const canCreateInvoice = hasPermission(context, "invoices:create");

  // 3. Fetch Customer Detail
  const customerRes = await getCustomerDetailAction(slug, customerId);
  if (!customerRes.success) {
    notFound();
  }

  // 4. Fetch Purchase History & Customer Invoices (strictly gated by RBAC)
  let purchaseHistory: CustomerPurchaseHistoryItem[] = [];
  if (canViewSales) {
    const histRes = await getCustomerPurchaseHistoryAction(slug, customerId);
    if (histRes.success) {
      purchaseHistory = histRes.data;
    }
  }

  let customerInvoices: CustomerInvoicesResult | null = null;
  let invoicesError: string | null = null;
  if (canViewInvoices) {
    const invoicesRes = await getCustomerInvoicesAction(slug, customerId);
    if (invoicesRes.success) {
      customerInvoices = invoicesRes.data;
    } else {
      invoicesError = invoicesRes.error.message;
    }
  }

  return (
    <div className="container mx-auto py-6 px-4 max-w-7xl">
      <CustomerDetailView
        slug={slug}
        customer={customerRes.data}
        purchaseHistory={purchaseHistory}
        canUpdate={canUpdate}
        canArchive={canArchive}
        canViewSales={canViewSales}
        canViewInvoices={canViewInvoices}
        canCreateInvoice={canCreateInvoice}
        customerInvoices={customerInvoices}
        invoicesError={invoicesError}
        currency={context.organization.currency}
      />
    </div>
  );
}
