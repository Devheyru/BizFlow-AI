import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getUserActiveOrganizations } from "@/lib/auth/guards";
import type {
  Organization,
  OrganizationMembership,
  OrganizationSummary,
  PermissionKey,
  TenantContext,
} from "@/types/auth";
import type { SupabaseClient } from "@supabase/supabase-js";

export type TenantResolutionError =
  | "unauthenticated"
  | "unverified"
  | "no_organizations"
  | "not_found"
  | "forbidden";

export type TenantResolutionResult =
  | { ok: true; context: TenantContext }
  | { ok: false; error: TenantResolutionError };

const TENANT_CONTEXT_PROVENANCE_SYMBOL: unique symbol = Symbol(
  "bizflow.resolved_tenant_context_provenance"
);
const TENANT_CONTEXT_PROVENANCE_TOKEN = Object.freeze({
  issuer: "resolveTenantContext",
} as const);
const verifiedResolvedTenantContexts = new WeakSet<TenantContext>();

/**
 * Runtime provenance predicate verifying that `context` is the exact frozen instance
 * returned by `resolveTenantContext()` (cannot be forged via structural literals, spreads,
 * `Object.assign`, `Object.create`, proxies, or symbol snooping).
 */
export function isResolvedTenantContext(context: unknown): context is TenantContext {
  if (!context || typeof context !== "object") {
    return false;
  }
  const candidate = context as TenantContext &
    Partial<Record<typeof TENANT_CONTEXT_PROVENANCE_SYMBOL, unknown>>;
  return (
    verifiedResolvedTenantContexts.has(candidate) &&
    Object.hasOwn(candidate, TENANT_CONTEXT_PROVENANCE_SYMBOL) &&
    candidate[TENANT_CONTEXT_PROVENANCE_SYMBOL] === TENANT_CONTEXT_PROVENANCE_TOKEN
  );
}

/**
 * Verifies at runtime that a `TenantContext` originated directly from `resolveTenantContext()`.
 * Throws `INVALID_TENANT_CONTEXT` for forged, copied, spread, or unverified context objects.
 */
export function assertResolvedTenantContext(context: TenantContext): TenantContext {
  if (!isResolvedTenantContext(context)) {
    throw new Error(
      "INVALID_TENANT_CONTEXT: Tenant context must originate directly from resolveTenantContext()"
    );
  }
  return context;
}

/**
 * Resolves tenant authorization and data context on the server without throwing navigation exceptions.
 * Useful for programmatic checks, server actions, and unit tests.
 *
 * Enforces Constitutional Rules:
 * 1. Resolves caller identity strictly from `supabase.auth.getUser()`, never from client headers.
 * 2. Enforces email verification.
 * 3. Enforces PostgreSQL Row-Level Security: queries using the authenticated user's client.
 * 4. Verifies active organization status (`is_active = true`) and active membership (`status = 'active'`).
 * 5. Resolves user's actual database role (`membership.role`).
 * 6. Resolves authoritative permissions: Owner receives all registered permissions; other roles query role_permissions.
 */
type TenantContextRpcPayload =
  | { status: "unauthenticated" | "no_organizations" | "not_found" | "forbidden" }
  | {
      status: "ok";
      active_organizations: OrganizationSummary[];
      organization: Organization;
      membership: OrganizationMembership;
      permissions: PermissionKey[];
    };

const getRequestTenantCache = cache(
  () => new Map<string, Promise<TenantResolutionResult>>()
);

export async function resolveTenantContext(
  slug: string,
  options?: {
    supabaseClient?: SupabaseClient;
    getUserActiveOrganizations?: (userId: string) => Promise<OrganizationSummary[]>;
  }
): Promise<TenantResolutionResult> {
  const cleanSlug = typeof slug === "string" ? slug.trim() : "";
  if (options?.supabaseClient || options?.getUserActiveOrganizations) {
    return resolveTenantContextUncached(cleanSlug, options);
  }

  const requestCache = getRequestTenantCache();
  const cached = requestCache.get(cleanSlug);
  if (cached) {
    return cached;
  }

  const pending = resolveTenantContextUncached(cleanSlug).catch((err) => {
    requestCache.delete(cleanSlug);
    throw err;
  });
  requestCache.set(cleanSlug, pending);
  return pending;
}

async function resolveTenantContextUncached(
  cleanSlug: string,
  options?: {
    supabaseClient?: SupabaseClient;
    getUserActiveOrganizations?: (userId: string) => Promise<OrganizationSummary[]>;
  }
): Promise<TenantResolutionResult> {
  const supabase = options?.supabaseClient || (await createClient());

  let user;
  let activeOrganizations: OrganizationSummary[];
  let organization: Organization;
  let membership: OrganizationMembership;
  let permissions: PermissionKey[] = [];

  if (options?.supabaseClient || options?.getUserActiveOrganizations) {
    // 1. Resolve authenticated user identity using auth.getUser() (FR-013)
    const {
      data: { user: authUser },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !authUser) {
      return { ok: false, error: "unauthenticated" };
    }

    // 2. Enforce email verification (FR-003, Principle I)
    if (!authUser.email_confirmed_at) {
      return { ok: false, error: "unverified" };
    }

    if (!cleanSlug) {
      return { ok: false, error: "not_found" };
    }

    user = authUser;

    // Test / custom-injector path: preserve exact mockable call sequence
    const loadActiveOrganizations =
      options.getUserActiveOrganizations ?? getUserActiveOrganizations;
    activeOrganizations = await loadActiveOrganizations(user.id);
    if (activeOrganizations.length === 0) {
      return { ok: false, error: "no_organizations" };
    }

    const { data: orgData, error: orgError } = await supabase
      .from("organizations")
      .select("*")
      .eq("slug", cleanSlug)
      .eq("is_active", true)
      .maybeSingle();

    if (orgError || !orgData || orgData.is_active !== true) {
      return { ok: false, error: "not_found" };
    }

    const { data: memData, error: memError } = await supabase
      .from("organization_memberships")
      .select("*")
      .eq("organization_id", orgData.id)
      .eq("user_id", user.id)
      .eq("status", "active")
      .maybeSingle();

    if (
      memError ||
      !memData ||
      memData.status !== "active" ||
      memData.organization_id !== orgData.id ||
      memData.user_id !== user.id
    ) {
      return { ok: false, error: "forbidden" };
    }

    organization = orgData;
    membership = memData;

    // Authoritative Permission Resolution (FR-033, FR-034, Principle IV)
    if (membership.role === "owner") {
      const { data: dbPerms, error: permsErr } = await supabase
        .from("permissions")
        .select("id");

      if (permsErr || !dbPerms) {
        return { ok: false, error: "forbidden" };
      }
      permissions = dbPerms.map((p) => p.id as PermissionKey);
    } else {
      const { data: rolePerms, error: rolePermsErr } = await supabase
        .from("role_permissions")
        .select("permission_id")
        .eq("role", membership.role);

      if (rolePermsErr || !rolePerms) {
        return { ok: false, error: "forbidden" };
      }
      permissions = rolePerms.map((rp) => rp.permission_id as PermissionKey);
    }
  } else {
    // Production fast path: verify user via getUser() then single SECURITY INVOKER RPC
    const {
      data: { user: authUser },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !authUser) {
      return { ok: false, error: "unauthenticated" };
    }

    if (!authUser.email_confirmed_at) {
      return { ok: false, error: "unverified" };
    }

    if (!cleanSlug) {
      return { ok: false, error: "not_found" };
    }

    user = authUser;

    const { data: rpcPayload, error: rpcError } = await supabase.rpc(
      "get_tenant_context_payload",
      { p_slug: cleanSlug }
    );
    if (rpcError || !rpcPayload || typeof rpcPayload !== "object") {
      return { ok: false, error: "forbidden" };
    }

    const payload = rpcPayload as TenantContextRpcPayload;
    if (payload.status !== "ok") {
      return { ok: false, error: payload.status };
    }

    if (
      !Array.isArray(payload.active_organizations) ||
      payload.active_organizations.length === 0 ||
      !payload.organization ||
      payload.organization.is_active !== true ||
      !payload.membership ||
      payload.membership.status !== "active" ||
      payload.membership.organization_id !== payload.organization.id ||
      payload.membership.user_id !== user.id ||
      !Array.isArray(payload.permissions)
    ) {
      return { ok: false, error: "forbidden" };
    }

    activeOrganizations = payload.active_organizations;
    organization = payload.organization;
    membership = payload.membership;
    permissions = payload.permissions;
  }

  const resolvedContext: TenantContext = {
    user: Object.freeze({ ...user }),
    organization: Object.freeze({ ...organization }),
    membership: Object.freeze({ ...membership }),
    role: membership.role,
    activeOrganizations: Object.freeze([...activeOrganizations]) as OrganizationSummary[],
    permissions: Object.freeze([...permissions]) as PermissionKey[],
  };

  Object.defineProperty(resolvedContext, TENANT_CONTEXT_PROVENANCE_SYMBOL, {
    value: TENANT_CONTEXT_PROVENANCE_TOKEN,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.freeze(resolvedContext);
  verifiedResolvedTenantContexts.add(resolvedContext);

  return {
    ok: true,
    context: resolvedContext,
  };
}

/**
 * Server-Side Tenant Context Resolution Guard (T036, FR-013).
 *
 * Intended for Server Components and Route Layouts:
 * - Redirects unauthenticated visitors to `/sign-in`.
 * - Redirects unverified users to `/verify-email`.
 * - Redirects 0-organization users to `/onboarding/create-organization`.
 * - Triggers `notFound()` (HTTP 404) for non-existent, inactive, or unauthorized organizations (preventing tenant enumeration).
 * - Returns a strongly-typed `TenantContext` containing verified user, organization, membership, and role.
 */
export async function getTenantContext(slug: string): Promise<TenantContext> {
  const result = await resolveTenantContext(slug);

  if (!result.ok) {
    switch (result.error) {
      case "unauthenticated":
        redirect("/sign-in");
      case "unverified":
        redirect("/verify-email");
      case "no_organizations":
        redirect("/onboarding/create-organization");
      case "not_found":
      case "forbidden":
      default:
        // Render 404 Not Found to prevent leaking organization existence to unauthorized users
        notFound();
    }
  }

  return result.context;
}

export const requireTenantContext = getTenantContext;
