-- Feature 006 Phase 7 Remediation (F006-P7-01):
-- Forward-only hardening for two-phase expense attachment deletion consistency and
-- concurrent lifecycle / Storage compensation safety.
-- Never modifies historical migration 20261128000026_invoices_expenses_schema.sql.

BEGIN;

ALTER TABLE public.expense_attachments
    ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ NULL DEFAULT NULL;

-- Security-definer predicate for Storage DELETE policy on bucket 'expense-attachments'.
-- Runs as postgres so RLS on public.expense_attachments (which requires expenses:read)
-- never shadows the unregistered-orphan check for callers lacking expenses:read:
-- 1. Registered attachments (row exists in public.expense_attachments) can ONLY be
--    deleted while parent expenses.lifecycle_status = 'active' and caller holds expenses:update.
--    Voided and corrected expenses retain all registered attachments strictly read-only.
-- 2. Unregistered Storage uploads (no row in public.expense_attachments, e.g. compensating
--    cleanup after register_expense_attachment fails due to concurrent void/correction or
--    an expenses:create-only caller) can be removed by expenses:create or expenses:update.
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
    v_is_registered BOOLEAN;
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

    SELECT EXISTS (
        SELECT 1 FROM public.expense_attachments a
        WHERE a.organization_id = v_org_id
          AND a.expense_id = v_exp_id
          AND a.storage_path = p_storage_path
    ) INTO v_is_registered;

    IF v_is_registered THEN
        RETURN v_exp.lifecycle_status = 'active'
           AND public.check_user_permission(v_org_id, auth.uid(), 'expenses:update');
    END IF;

    -- Unregistered Storage orphan cleanup allowed for expenses:create or expenses:update
    RETURN public.check_user_permission(v_org_id, auth.uid(), 'expenses:create')
        OR public.check_user_permission(v_org_id, auth.uid(), 'expenses:update');
END;
$$;

DROP POLICY IF EXISTS "expense_attachments_delete" ON storage.objects;
CREATE POLICY "expense_attachments_delete" ON storage.objects
    FOR DELETE TO authenticated
    USING (
        bucket_id = 'expense-attachments'
        AND public.can_delete_expense_storage_object(objects.name)
    );

-- Phase 1 of safe deletion: lock parent expense, enforce active parent (unless finalizing
-- an already Storage-deleted pending cleanup), mark deletion_requested_at, keep metadata intact.
CREATE OR REPLACE FUNCTION public.begin_expense_attachment_delete(
    p_org_id        UUID,
    p_attachment_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_att            RECORD;
    v_exp            RECORD;
    v_storage_exists BOOLEAN;
    v_requested_at   TIMESTAMPTZ;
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

    IF NOT public.check_user_permission(p_org_id, auth.uid(), 'expenses:update') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE organization_id = p_org_id AND id = p_attachment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = v_att.expense_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_att.storage_path
    ) INTO v_storage_exists;

    -- Reject voided/corrected parents unless a prior deletion already removed Storage bytes
    -- and is strictly retrying metadata cleanup.
    IF NOT (v_att.deletion_requested_at IS NOT NULL AND NOT v_storage_exists) THEN
        IF v_exp.lifecycle_status = 'voided' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0083', MESSAGE = 'EXPENSE_VOIDED';
        END IF;

        IF v_exp.lifecycle_status = 'corrected' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0088', MESSAGE = 'EXPENSE_NOT_ACTIVE';
        END IF;
    END IF;

    v_requested_at := COALESCE(v_att.deletion_requested_at, now());

    UPDATE public.expense_attachments
    SET deletion_requested_at = v_requested_at
    WHERE organization_id = p_org_id AND id = p_attachment_id;

    RETURN jsonb_build_object(
        'success', true,
        'attachment_id', p_attachment_id,
        'expense_id', v_att.expense_id,
        'storage_path', v_att.storage_path,
        'deletion_requested_at', v_requested_at
    );
END;
$$;

-- Phase 2a rollback: clears deletion_requested_at ONLY if Storage object still exists.
CREATE OR REPLACE FUNCTION public.abort_expense_attachment_delete(
    p_org_id        UUID,
    p_attachment_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_att            RECORD;
    v_exp            RECORD;
    v_storage_exists BOOLEAN;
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

    IF NOT public.check_user_permission(p_org_id, auth.uid(), 'expenses:update') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE organization_id = p_org_id AND id = p_attachment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = v_att.expense_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_att.storage_path
    ) INTO v_storage_exists;

    IF NOT v_storage_exists THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_STORAGE_ALREADY_REMOVED';
    END IF;

    UPDATE public.expense_attachments
    SET deletion_requested_at = NULL
    WHERE organization_id = p_org_id AND id = p_attachment_id;

    RETURN jsonb_build_object(
        'success', true,
        'attachment_id', p_attachment_id,
        'storage_path', v_att.storage_path
    );
END;
$$;

-- Phase 2b finalization: deletes DB metadata ONLY after verifying deletion_requested_at is set
-- AND Storage object no longer exists in storage.objects.
CREATE OR REPLACE FUNCTION public.finalize_expense_attachment_delete(
    p_org_id        UUID,
    p_attachment_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_att            RECORD;
    v_exp            RECORD;
    v_storage_exists BOOLEAN;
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

    IF NOT public.check_user_permission(p_org_id, auth.uid(), 'expenses:update') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE organization_id = p_org_id AND id = p_attachment_id
    FOR UPDATE;

    IF NOT FOUND OR v_att.deletion_requested_at IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = v_att.expense_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_att.storage_path
    ) INTO v_storage_exists;

    -- Refuse to delete DB metadata if Storage object still exists!
    IF v_storage_exists THEN
        IF v_exp.lifecycle_status = 'voided' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0083', MESSAGE = 'EXPENSE_VOIDED';
        END IF;

        IF v_exp.lifecycle_status = 'corrected' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0088', MESSAGE = 'EXPENSE_NOT_ACTIVE';
        END IF;

        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_STORAGE_DELETE_INCOMPLETE';
    END IF;

    DELETE FROM public.expense_attachments
    WHERE organization_id = p_org_id AND id = p_attachment_id;

    INSERT INTO public.organization_audit_events (organization_id, actor_id, event_type, metadata)
    VALUES (
        p_org_id, auth.uid(), 'expense_attachment.removed',
        jsonb_build_object(
            'expense_id', v_att.expense_id,
            'attachment_id', p_attachment_id,
            'storage_path', v_att.storage_path
        )
    );

    RETURN jsonb_build_object(
        'success', true,
        'attachment_id', p_attachment_id,
        'storage_path', v_att.storage_path
    );
END;
$$;

ALTER FUNCTION public.can_delete_expense_storage_object(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.can_delete_expense_storage_object(TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.can_delete_expense_storage_object(TEXT) TO authenticated;

ALTER FUNCTION public.begin_expense_attachment_delete(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.begin_expense_attachment_delete(UUID, UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.begin_expense_attachment_delete(UUID, UUID) TO authenticated;

ALTER FUNCTION public.abort_expense_attachment_delete(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.abort_expense_attachment_delete(UUID, UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.abort_expense_attachment_delete(UUID, UUID) TO authenticated;

ALTER FUNCTION public.finalize_expense_attachment_delete(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.finalize_expense_attachment_delete(UUID, UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.finalize_expense_attachment_delete(UUID, UUID) TO authenticated;

COMMIT;
