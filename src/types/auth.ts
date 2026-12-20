import type { User } from "@supabase/supabase-js";
import type { Database, Tables, Enums } from "./database";

// ============================================================================
// Core Database Entity Aliases
// ============================================================================
export type Profile = Tables<"profiles">;
export type ProfileInsert = Database["public"]["Tables"]["profiles"]["Insert"];
export type ProfileUpdate = Database["public"]["Tables"]["profiles"]["Update"];

export type Organization = Tables<"organizations">;
export type OrganizationInsert = Database["public"]["Tables"]["organizations"]["Insert"];
export type OrganizationUpdate = Database["public"]["Tables"]["organizations"]["Update"];

export type OrganizationMembership = Tables<"organization_memberships">;
export type OrganizationMembershipInsert = Database["public"]["Tables"]["organization_memberships"]["Insert"];
export type OrganizationMembershipUpdate = Database["public"]["Tables"]["organization_memberships"]["Update"];

export type OrganizationAuditEvent = Tables<"organization_audit_events">;
export type OrganizationAuditEventInsert = Database["public"]["Tables"]["organization_audit_events"]["Insert"];

export type AppRole = Enums<"app_role">;
export type MembershipStatus = Enums<"membership_status">;
export type InvitationStatus = Enums<"invitation_status">;

// ============================================================================
// Permission & Authorization Domain Models
// ============================================================================
export type PermissionKey =
  | "employees:read"
  | "employees:invite"
  | "employees:update_role"
  | "employees:suspend"
  | "employees:remove"
  | "employees:invitations_read"
  | "employees:invitations_revoke"
  | "products:read"
  | "products:read_cost"
  | "products:create"
  | "products:update"
  | "products:archive"
  | "categories:read"
  | "categories:create"
  | "categories:update"
  | "categories:archive"
  | "inventory:read"
  | "inventory:read_valuation"
  | "inventory:receive"
  | "inventory:adjust"
  | "inventory:history"
  // Feature 005: Customers & Sales
  | "customers:read"
  | "customers:create"
  | "customers:update"
  | "customers:archive"
  | "sales:read"
  | "sales:create"
  | "sales:void"
  | "returns:read"
  | "returns:create"
  | "payments:read"
  | "refunds:read"
  | "tax_settings:update"
  // Feature 006: Invoices & Expenses (16)
  | "invoices:read"
  | "invoices:create"
  | "invoices:update"
  | "invoices:issue"
  | "invoices:cancel"
  | "invoice_payments:read"
  | "invoice_payments:create"
  | "invoice_payments:reverse"
  | "expenses:read"
  | "expenses:create"
  | "expenses:update"
  | "expenses:pay"
  | "expenses:void"
  | "expense_categories:read"
  | "expense_categories:manage"
  | "financial_summaries:read"
  // Feature 007: Dashboard & Analytics (4)
  | "dashboard:read"
  | "reports:read"
  | "analytics:profitability"
  | "reports:export";

// ============================================================================
// Server Action Result Pattern
// ============================================================================
export interface ActionError {
  code: string;
  message: string;
  details?: Record<string, string[]>;
}

export type ActionResult<T = void> =
  | { success: true; data: T }
  | { success: false; error: ActionError };

// ============================================================================
// Authentication & Session Domain Models
// ============================================================================
export interface UserProfile {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  isEmailVerified: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  businessType: string;
  country: string;
  currency: string;
  timezone: string;
  isActive: boolean;
  role: AppRole;
  membershipStatus?: MembershipStatus;
  isIdempotentReplay?: boolean;
  redirectUrl?: string;
}

export interface AuthenticatedUserSession {
  userId: string;
  email: string;
  isEmailVerified: boolean;
  profile: Profile | null;
  activeOrganization: OrganizationSummary | null;
  userOrganizations: OrganizationSummary[];
}

export interface TenantContext {
  user: User;
  organization: Organization;
  membership: OrganizationMembership;
  role: AppRole;
  activeOrganizations: OrganizationSummary[];
  permissions: PermissionKey[];
}

// ============================================================================
// Server Action Return Types
// ============================================================================
export interface SignUpResult {
  userId: string;
  email: string;
  isEmailVerified: boolean;
  message: string;
  pendingInviteToken?: string;
}

export interface SignInResult {
  userId: string;
  email: string;
  isEmailVerified: boolean;
  hasActiveOrganization: boolean;
  activeOrganizationId?: string;
  activeOrgSlug?: string;
  redirectUrl: string;
}

export interface SignOutResult {
  success: boolean;
}

export interface PasswordResetResult {
  message: string;
}

export interface ResetPasswordExecutionResult {
  redirectUrl: string;
  revocationStatus: "revoked" | "failed";
  warning?: string;
}

export interface ChangePasswordExecutionResult {
  message: string;
  revocationStatus: "revoked" | "failed";
  warning?: string;
}

export interface CreateOrganizationResult {
  organization: Organization;
  membership: OrganizationMembership;
  redirectUrl: string;
}

export interface SwitchOrganizationResult {
  organizationId: string;
  slug: string;
  redirectUrl: string;
}
