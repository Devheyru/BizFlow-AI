# Feature 001: Authentication & Organization Foundation — Technical Reference

**Status:** Implemented & Verified (`65/65` tasks in [specs/001-auth-organization/tasks.md](../../specs/001-auth-organization/tasks.md))  
**Governing Documents:**
- [BizFlow AI Constitution v1.1.0](../../.specify/memory/constitution.md)
- [Feature 001 Specification](../../specs/001-auth-organization/spec.md)
- [Feature 001 Data Model](../../specs/001-auth-organization/data-model.md)

---

## 1. Business Capabilities & Implemented Workflows

- **Registration & Email Verification**: Password complexity validation via Zod, PKCE auth exchange at `/api/auth/callback` (`runtime = "nodejs"`), strict `is_email_verified()` gating, resend verification workflow (`/verify-email`).
- **Authentication & Recovery**: Constant-time anti-enumeration sign-in (`/sign-in`), profile settings & in-app authenticated password change (`/settings/profile`), and single-use HMAC-SHA256 recovery grant pipeline (`/forgot-password`, `/reset-password`) backed by `RECOVERY_GRANT_SECRET`.
- **Organization Onboarding & Switching**: Store wizard (`/onboarding/create-organization`) enforcing ISO 3166-1 alpha-2 country, ISO 4217 currency, IANA timezone, and creator-bound `(created_by, client_mutation_id)` idempotency; in-app workspace switching via `OrganizationSwitcher` and `bizflow_active_org` preference cookie.
- **Anti-Enumeration Tenant Context**: `resolveTenantContext()` / `getTenantContext()` (`src/lib/auth/context.ts`), enhanced in migration `34` with single-roundtrip `public.get_tenant_context_payload(p_slug)`, returns HTTP `404` on non-existent, inactive, or unauthorized organization slugs.

---

## 2. Routes, Server Actions & Database Objects

- **Routes (`src/app/`)**: `(auth)/sign-in`, `(auth)/sign-up`, `(auth)/verify-email`, `(auth)/forgot-password`, `(auth)/reset-password`, `api/auth/callback`, `onboarding/create-organization`, `settings/profile`, `[slug]/layout.tsx`, `[slug]/dashboard` *(upgraded in Feature 007)*.
- **Server Actions**:
  - `src/actions/auth-actions.ts`: `signUpAction`, `signInAction`, `signOutAction`, `resendVerificationAction`, `requestPasswordResetAction`, `resetPasswordAction`
  - `src/actions/organization-actions.ts`: `createOrganizationAction`, `switchOrganizationAction`
  - `src/actions/profile-actions.ts`: `getProfileAction`, `updateProfileAction`, `changePasswordAction`
- **Database Migrations**: `20261031000001` through `20261031000008` + `20261218000034_optimize_tenant_context_rpc.sql`.
- **Tables & Enums**: `profiles`, `organizations`, `organization_memberships`, `organization_audit_events`, `recovery_grants`; enums `app_role`, `membership_status`.
- **RPCs & Triggers**: `create_organization_with_owner`, `create_recovery_grant`, `verify_recovery_grant`, `consume_recovery_grant`, `get_tenant_context_payload`, `is_email_verified`, `get_user_organization_ids`, `is_org_member`, `handle_new_user`, `trg_check_owner_invariant`, `trg_check_org_immutable_fields`.

---

## 3. Security & Verification

- Universal `FORCE ROW LEVEL SECURITY` with deny-all direct DML on memberships and audit events; last active `owner` invariant (`P0008`).
- `RECOVERY_GRANT_SECRET` isolated with `"server-only"` in `src/lib/auth/recovery.ts`; single-use nonce lock rejects concurrent replays (`UNAUTHORIZED_RECOVERY`).
- Tested in `tests/unit/auth/*`, `tests/unit/validations/*`, `tests/integration/rls-tenant-isolation.test.ts` (and related auth/recovery integration suites), and `tests/e2e/{auth-flow,onboarding-flow,organization-switch,profile-password,tenant-isolation}.spec.ts`.
