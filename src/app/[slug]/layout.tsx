import React from "react";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { TenantHeader } from "@/components/layout/TenantHeader";
import { AnalyticsQueryProvider } from "@/components/providers/analytics-query-provider";

interface TenantLayoutProps {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}

/**
 * Tenant Workspace Layout (T038, Feature 003 T027, Feature 004 F004-UI-02).
 *
 * Resolves tenant context on the server via `getTenantContext()` before rendering
 * workspace content. Rejects unauthorized access with HTTP 404 (via notFound()),
 * preventing tenant existence disclosure.
 *
 * Evaluates authoritative `products:read` and `inventory:read` permissions on the server
 * and passes `canViewProducts` and `canViewInventory` to TenantHeader for navigation gating.
 */
export default async function TenantLayout({ children, params }: TenantLayoutProps) {
  const { slug } = await params;
  const context = await getTenantContext(slug);
  const canViewProducts = hasPermission(context, "products:read");
  const canViewInventory = hasPermission(context, "inventory:read");
  const canViewInvoices = hasPermission(context, "invoices:read");
  const canViewExpenses = hasPermission(context, "expenses:read");
  const canViewReports = hasPermission(context, "reports:read");
  const activePermissions =
    context.membership?.status === "active" ? (context.permissions ?? []) : [];

  return (
    <AnalyticsQueryProvider
      organizationId={context.organization.id}
      role={context.role}
      permissions={activePermissions}
    >
      <div className="min-h-screen flex flex-col bg-gray-50 dark:bg-gray-950 text-gray-900 dark:text-gray-100">
        <TenantHeader
          organization={context.organization}
          role={context.role}
          user={context.user}
          activeOrganizations={context.activeOrganizations}
          canViewProducts={canViewProducts}
          canViewInventory={canViewInventory}
          canViewInvoices={canViewInvoices}
          canViewExpenses={canViewExpenses}
          canViewReports={canViewReports}
        />
        <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          {children}
        </main>
      </div>
    </AnalyticsQueryProvider>
  );
}

