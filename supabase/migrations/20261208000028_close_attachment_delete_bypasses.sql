-- Feature 006 Phase 7 Security Remediation (F006-P7-02):
-- Closes all bypasses of the two-phase expense attachment deletion protocol:
-- 1. Hardens can_delete_expense_storage_object(TEXT) so registered attachments require
--    deletion_requested_at IS NOT NULL (blocking direct Storage API deletion).
-- 2. Revokes EXECUTE on legacy public.delete_expense_attachment(UUID, UUID) from
--    PUBLIC, anon, authenticated, and service_role.
-- 3. Adds narrow SECURITY DEFINER upload-outcome resolver public.resolve_expense_attachment_upload
--    so ambiguous registration RPC failures never expose broad lookup privileges or
--    blindly delete a committed attachment.

BEGIN;

-- 1. Replace Storage DELETE RLS predicate so registered attachments CANNOT be deleted
--    via direct Storage calls unless begin_expense_attachment_delete set deletion_requested_at.
CREATE OR REPLACE FUNCTION public.can_delete_expense_storage_object(
    p_storage_path TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_parts  TEXT[];
    v_org_id UUID;
    v_exp_id UUID;
    v_exp    RECORD;
    v_att    RECORD;
BEGIN
    IF auth.uid() IS NULL OR p_storage_path IS NULL THEN
        RETURN FALSE;
    END IF;

    IF p_storage_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$' THEN
        RETURN FALSE;
    END IF;

    v_parts := regexp_split_to_array(p_storage_path, '/');
    BEGIN
        v_org_id := v_parts[1]::UUID;
        v_exp_id := v_parts[2]::UUID;
    EXCEPTION WHEN invalid_text_representation THEN
        RETURN FALSE;
    END;

    IF NOT EXISTS (
        SELECT 1 FROM public.organizations WHERE id = v_org_id AND is_active = TRUE
    ) THEN
        RETURN FALSE;
    END IF;

    IF NOT public.is_org_member(v_org_id) THEN
        RETURN FALSE;
    END IF;

    SELECT id, lifecycle_status INTO v_exp
    FROM public.expenses
    WHERE id = v_exp_id
      AND organization_id = v_org_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    SELECT id, organization_id, expense_id, deletion_requested_at
    INTO v_att
    FROM public.expense_attachments a
    WHERE a.storage_path = p_storage_path;

    IF FOUND THEN
        RETURN v_att.organization_id = v_org_id
           AND v_att.expense_id = v_exp_id
           AND v_att.deletion_requested_at IS NOT NULL
           AND v_exp.lifecycle_status = 'active'
           AND public.check_user_permission(v_org_id, auth.uid(), 'expenses:update');
    END IF;

    -- Genuinely unregistered Storage orphan cleanup allowed for active org members
    -- holding expenses:create or expenses:update for the same-org expense path.
    RETURN public.check_user_permission(v_org_id, auth.uid(), 'expenses:create')
        OR public.check_user_permission(v_org_id, auth.uid(), 'expenses:update');
END;
$$;

ALTER FUNCTION public.can_delete_expense_storage_object(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.can_delete_expense_storage_object(TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.can_delete_expense_storage_object(TEXT) TO authenticated;

-- 2. Revoke legacy single-step delete_expense_attachment RPC from all application roles
--    so the two-phase begin -> storage.remove -> finalize protocol is non-bypassable.
REVOKE ALL ON FUNCTION public.delete_expense_attachment(UUID, UUID)
    FROM PUBLIC, anon, authenticated, service_role;

-- 3. Narrow uploader-only outcome resolver for ambiguous register_expense_attachment calls.
--    Does not broaden public.expense_attachments SELECT permissions and verifies exact
--    (organization_id, expense_id, storage_path, uploaded_by) ownership.
CREATE OR REPLACE FUNCTION public.resolve_expense_attachment_upload(
    p_org_id       UUID,
    p_expense_id   UUID,
    p_storage_path TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_expected_pfx TEXT;
    v_att          RECORD;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organizations WHERE id = p_org_id AND is_active = TRUE
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = p_org_id AND user_id = auth.uid() AND status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT (
        public.check_user_permission(p_org_id, auth.uid(), 'expenses:create')
        OR public.check_user_permission(p_org_id, auth.uid(), 'expenses:update')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.expenses
        WHERE organization_id = p_org_id AND id = p_expense_id
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    v_expected_pfx := p_org_id::text || '/' || p_expense_id::text || '/';
    IF p_storage_path IS NULL
       OR left(p_storage_path, length(v_expected_pfx)) <> v_expected_pfx
       OR p_storage_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    SELECT id, organization_id, expense_id, storage_path, uploaded_by
    INTO v_att
    FROM public.expense_attachments
    WHERE organization_id = p_org_id
      AND expense_id = p_expense_id
      AND storage_path = p_storage_path;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'resolved', true,
            'registered', false
        );
    END IF;

    IF v_att.uploaded_by <> auth.uid() THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    RETURN jsonb_build_object(
        'resolved', true,
        'registered', true,
        'attachment_id', v_att.id,
        'expense_id', v_att.expense_id,
        'storage_path', v_att.storage_path
    );
END;
$$;

ALTER FUNCTION public.resolve_expense_attachment_upload(UUID, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.resolve_expense_attachment_upload(UUID, UUID, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_expense_attachment_upload(UUID, UUID, TEXT) TO authenticated;

COMMIT;
