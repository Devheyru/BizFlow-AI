import type { AppRole, PermissionKey, TenantContext } from "@/types/auth";

/**
 * Authoritative System Permissions Catalog (Features 002, 003 & 004)
 * All permissions strictly use colon-separated `<resource>:<action>` format.
 */
export const SYSTEM_PERMISSIONS = [
  // Feature 002: Employees
  "employees:read",
  "employees:invite",
  "employees:update_role",
  "employees:suspend",
  "employees:remove",
  "employees:invitations_read",
  "employees:invitations_revoke",
  // Feature 003: Products & Categories
  "products:read",
  "products:read_cost",
  "products:create",
  "products:update",
  "products:archive",
  "categories:read",
  "categories:create",
  "categories:update",
  "categories:archive",
  // Feature 004: Inventory & Stock Management
  "inventory:read",
  "inventory:read_valuation",
  "inventory:receive",
  "inventory:adjust",
  "inventory:history",
  // Feature 005: Customers & Sales
  "customers:read",
  "customers:create",
  "customers:update",
  "customers:archive",
  "sales:read",
  "sales:create",
  "sales:void",
  "returns:read",
  "returns:create",
  "payments:read",
  "refunds:read",
  "tax_settings:update",
  // Feature 006: Invoices & Expenses (16)
  "invoices:read",
  "invoices:create",
  "invoices:update",
  "invoices:issue",
  "invoices:cancel",
  "invoice_payments:read",
  "invoice_payments:create",
  "invoice_payments:reverse",
  "expenses:read",
  "expenses:create",
  "expenses:update",
  "expenses:pay",
  "expenses:void",
  "expense_categories:read",
  "expense_categories:manage",
  "financial_summaries:read",
  // Feature 007: Dashboard & Analytics (4)
  "dashboard:read",
  "reports:read",
  "analytics:profitability",
  "reports:export",
] as const;

export type SystemPermission = (typeof SYSTEM_PERMISSIONS)[number];

/**
 * Deterministic Role-to-Permission Mappings
 * Note: 'owner' receives all registered system permissions dynamically via hasPermission.
 */
export const ROLE_PERMISSIONS: Record<AppRole, readonly PermissionKey[]> = {
  owner: SYSTEM_PERMISSIONS,
  admin: [
    "employees:read",
    "employees:invite",
    "employees:update_role",
    "employees:suspend",
    "employees:remove",
    "employees:invitations_read",
    "employees:invitations_revoke",
    "products:read",
    "products:read_cost",
    "products:create",
    "products:update",
    "products:archive",
    "categories:read",
    "categories:create",
    "categories:update",
    "categories:archive",
    "inventory:read",
    "inventory:read_valuation",
    "inventory:receive",
    "inventory:adjust",
    "inventory:history",
    // Feature 005: Customers & Sales (all 12)
    "customers:read",
    "customers:create",
    "customers:update",
    "customers:archive",
    "sales:read",
    "sales:create",
    "sales:void",
    "returns:read",
    "returns:create",
    "payments:read",
    "refunds:read",
    "tax_settings:update",
    // Feature 006: Invoices & Expenses (all 16)
    "invoices:read",
    "invoices:create",
    "invoices:update",
    "invoices:issue",
    "invoices:cancel",
    "invoice_payments:read",
    "invoice_payments:create",
    "invoice_payments:reverse",
    "expenses:read",
    "expenses:create",
    "expenses:update",
    "expenses:pay",
    "expenses:void",
    "expense_categories:read",
    "expense_categories:manage",
    "financial_summaries:read",
    // Feature 007: Dashboard & Analytics (all 4)
    "dashboard:read",
    "reports:read",
    "analytics:profitability",
    "reports:export",
  ],
  manager: [
    "employees:read",
    "products:read",
    "products:read_cost",
    "products:create",
    "products:update",
    "categories:read",
    "categories:create",
    "categories:update",
    "inventory:read",
    "inventory:read_valuation",
    "inventory:receive",
    "inventory:adjust",
    "inventory:history",
    // Feature 005: Customers & Sales (11: all except tax_settings:update)
    "customers:read",
    "customers:create",
    "customers:update",
    "customers:archive",
    "sales:read",
    "sales:create",
    "sales:void",
    "returns:read",
    "returns:create",
    "payments:read",
    "refunds:read",
    // Feature 006: Invoices & Expenses (12: denies invoice_payments:reverse, expenses:void, expense_categories:manage, financial_summaries:read)
    "invoices:read",
    "invoices:create",
    "invoices:update",
    "invoices:issue",
    "invoices:cancel",
    "invoice_payments:read",
    "invoice_payments:create",
    "expenses:read",
    "expenses:create",
    "expenses:update",
    "expenses:pay",
    "expense_categories:read",
    // Feature 007: Dashboard & Analytics (3: denies reports:export; financial_summaries:read remains denied)
    "dashboard:read",
    "reports:read",
    "analytics:profitability",
  ],
  cashier: [
    "products:read",
    "categories:read",
    "inventory:read",
    // Feature 005: Customers & Sales (7)
    "customers:read",
    "customers:create",
    "customers:update",
    "sales:read",
    "sales:create",
    "returns:read",
    "payments:read",
    // Feature 006: Invoices & Expenses (0 — strictly denied all 16)
    // Feature 007: Dashboard & Analytics (1: dashboard:read only; retains pre-existing F002–005 domain permissions)
    "dashboard:read",
  ],
};

/**
 * Authoritative 4-Rule Permission Resolution Engine (FR-032, FR-033, FR-034, Principle IV)
 *
 * Rules:
 * 1. Catalog Existence Requirement: The evaluated permission key MUST exist in SYSTEM_PERMISSIONS.
 *    Any unknown, unregistered, or misspelled permission string evaluates to false for ALL roles (including Owner).
 * 2. Active Membership Requirement: Tenant context must represent an active member in an active organization.
 * 3. Owner Automatic Access: Active Owners dynamically receive access to all registered permissions in the catalog.
 * 4. Deterministic Role Evaluation: Admin, Manager, and Cashier evaluate against context.permissions or static mapping.
 */
export function hasPermission(
  context: TenantContext | null | undefined,
  permission: string
): boolean {
  if (!context) {
    return false;
  }

  // Rule 1: Unknown/unregistered permissions MUST ALWAYS return false, even for Owner
  if (!SYSTEM_PERMISSIONS.includes(permission as SystemPermission)) {
    return false;
  }

  // Rule 2: Active membership check
  if (context.membership?.status !== "active" || !context.organization?.is_active) {
    return false;
  }

  // Rule 3: Dynamic Owner access for all registered permissions
  if (context.role === "owner") {
    return true;
  }

  // Rule 4: Evaluated against context permissions (fail-closed if array is empty or permission not present)
  if (Array.isArray(context.permissions)) {
    return context.permissions.includes(permission as PermissionKey);
  }

  const rolePerms = ROLE_PERMISSIONS[context.role] ?? [];
  return rolePerms.includes(permission as PermissionKey);
}
