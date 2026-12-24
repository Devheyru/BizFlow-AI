# Feature 002: Employee Management & RBAC — Technical Reference

**Status:** Implemented & Verified (`65/65` tasks in [specs/002-employee-rbac/tasks.md](../../specs/002-employee-rbac/tasks.md))  
**Governing Documents:**
- [BizFlow AI Constitution v1.1.0](../../.specify/memory/constitution.md)
- [Feature 002 Specification](../../specs/002-employee-rbac/spec.md)
- [Feature 002 Data Model](../../specs/002-employee-rbac/data-model.md)

---

## 1. Business Capabilities & Implemented Workflows

- **Centralized Granular RBAC**: Four system roles (`owner`, `admin`, `manager`, `cashier`) mapped to colon-delimited `<resource>:<action>` permissions in `public.permissions` and `public.role_permissions` (`7` initial Feature 002 employee permissions; expanded cleanly across Features 003–007 to `53` total registered permissions).
- **Fail-Closed Permission Evaluation**: `public.check_user_permission(p_org_id, p_user_id, p_permission)` and TypeScript `hasPermission()` (`src/lib/auth/permissions.ts`) require the key to exist in the registered catalog, active organization, and active membership. Unknown keys always return `false` (including for `owner`).
- **Workforce Management**: Team directory (`/employees`), role changes below caller authority tier, member suspension/reactivation, and terminal revocation (`status = 'revoked'`, `P0025`).
- **Transactional Invitations**: Single-use SHA-256 hashed 7-day invitation tokens (`public.organization_invitations`), HTTP-only `bizflow_invitation_token` cookie continuity through `/invitations/accept`, `/sign-in`, `/sign-up`, and `/api/auth/callback`, plus decoupled transactional email dispatch via Resend (`src/lib/email/invitation-mailer.ts`).

---

## 2. Routes, Server Actions & Database Objects

- **Routes**: `src/app/[slug]/employees/page.tsx`, `src/app/invitations/accept/page.tsx`.
- **Server Actions**:
  - `src/actions/employee-actions.ts`: `getEmployeesAction`, `updateMemberRoleAction`, `updateMemberStatusAction`, `removeMemberAction`
  - `src/actions/invitation-actions.ts`: `inviteEmployeeAction`, `resendInvitationAction`, `revokeInvitationAction`, `getPendingInvitationsAction`, `validateInvitationTokenAction`, `acceptInvitationAction`, `declineInvitationAction`, `dismissInvitationAction`
- **Database Migration**: `20261103000009_employee_management_rbac.sql` (+ permission additions in migrations `10`, `17`, `21`, `26`, `38` and RLS helper `get_permitted_organization_ids` in `33`).
- **Tables**: `organization_invitations`, `permissions`, `role_permissions`.
- **RPCs**: `check_user_permission`, `get_organization_employees`, `create_organization_invitation`, `validate_invitation_token`, `accept_organization_invitation`, `decline_organization_invitation`, `revoke_organization_invitation`, `resend_organization_invitation`, `update_organization_member_role`, `update_organization_member_status`.

---

## 3. Permissions (`employees:*`) & Verification

- **Feature 002 Keys (`7`)**: `employees:read`, `employees:invite`, `employees:update_role`, `employees:suspend`, `employees:remove`, `employees:invitations_read`, `employees:invitations_revoke`.
- **Production Email Dependency**: Invitations require valid `RESEND_API_KEY` and verified `EMAIL_FROM` in production; misconfiguration safely preserves the committed DB invitation while returning a `EMAIL_DELIVERY_FAILED` warning.
- **Tests**: Covered by `tests/unit/auth/permissions.test.ts`, `tests/unit/actions/invitation-actions.test.ts`, `tests/integration/permissions-catalog.test.ts` (and employee/invitation integration specs), and `tests/e2e/employee-management.spec.ts`.
