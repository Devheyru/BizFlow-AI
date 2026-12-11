-- Feature 006 Phase 7 Final Security Remediation (F006-P7-04):
-- Enforces the durable upload-intent state machine directly at the Storage INSERT / UPSERT boundary:
-- 1. Replaces storage.objects "expense_attachments_insert" RLS policy so direct Storage INSERT requires
--    an exact matching active-org, active-expense, same-uploader upload intent in 'pending_upload'
--    status while acquiring row-level FOR UPDATE locks in global lock order (expenses -> intents).
-- 2. Adds storage.objects BEFORE INSERT / BEFORE UPDATE triggers on bucket 'expense-attachments' so
--    Storage API finalization (upsertObject as supabase_storage_admin) and any upsert/update path
--    cannot bypass the upload-intent state machine, cannot race cleanup across savepoints, and
--    prohibit overwrites/moves.
-- 3. Adds storage.objects AFTER INSERT trigger to transition confirmed 'pending_upload' intents to
--    'uploaded' atomically with committed Storage object creation.
-- 4. Tightens resolve_expense_attachment_upload_intent TTL check so in-flight 'uploaded' intents
--    also defer expired-TTL cleanup until upload_expires_at passes (while 'authorize_cleanup_uploaded'
--    still cleans explicit failed registrations immediately).

BEGIN;

-- ============================================================================
-- 1. Narrow Intent-Authorizing Storage INSERT Predicate (RLS Boundary)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.can_insert_expense_storage_object(
    p_storage_path TEXT,
    p_mime_type    TEXT,
    p_size_text    TEXT,
    p_owner        UUID DEFAULT NULL,
    p_owner_id     TEXT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_parts  TEXT[];
    v_org_id UUID;
    v_exp_id UUID;
    v_size   BIGINT;
    v_exp    RECORD;
    v_intent RECORD;
BEGIN
    IF auth.uid() IS NULL OR p_storage_path IS NULL THEN
        RETURN FALSE;
    END IF;

    IF p_storage_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$' THEN
        RETURN FALSE;
    END IF;

    IF p_owner IS NOT NULL AND p_owner <> auth.uid() THEN
        RETURN FALSE;
    END IF;

    IF NULLIF(trim(COALESCE(p_owner_id, '')), '') IS NOT NULL
       AND trim(p_owner_id) <> auth.uid()::text THEN
        RETURN FALSE;
    END IF;

    IF p_mime_type IS NULL
       OR p_mime_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp') THEN
        RETURN FALSE;
    END IF;

    IF p_size_text IS NULL OR p_size_text !~ '^[0-9]+$' THEN
        RETURN FALSE;
    END IF;

    BEGIN
        v_size := p_size_text::BIGINT;
    EXCEPTION WHEN numeric_value_out_of_range THEN
        RETURN FALSE;
    END;

    IF v_size < 1 OR v_size > 5242880 THEN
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

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = v_org_id
          AND user_id = auth.uid()
          AND status = 'active'
    ) THEN
        RETURN FALSE;
    END IF;

    IF NOT (
        public.check_user_permission(v_org_id, auth.uid(), 'expenses:create')
        OR public.check_user_permission(v_org_id, auth.uid(), 'expenses:update')
    ) THEN
        RETURN FALSE;
    END IF;

    -- Global lock order: expenses -> expense_attachment_upload_intents (FOR UPDATE conflicts with cleanup)
    SELECT id, organization_id, lifecycle_status
    INTO v_exp
    FROM public.expenses e
    WHERE e.id = v_exp_id
      AND e.organization_id = v_org_id
    FOR UPDATE;

    IF NOT FOUND OR v_exp.lifecycle_status <> 'active' THEN
        RETURN FALSE;
    END IF;

    SELECT id, organization_id, expense_id, storage_path, uploaded_by, status, mime_type
    INTO v_intent
    FROM public.expense_attachment_upload_intents i
    WHERE i.storage_path = p_storage_path
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    RETURN v_intent.organization_id = v_org_id
       AND v_intent.expense_id = v_exp_id
       AND v_intent.storage_path = p_storage_path
       AND v_intent.uploaded_by = auth.uid()
       AND v_intent.status = 'pending_upload'
       AND v_intent.mime_type = p_mime_type;
END;
$$;

-- ============================================================================
-- 2. Storage Trigger Enforcement (Covers Final Commit Transaction & Blocks Updates)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.enforce_expense_storage_object_insert_intent()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_parts     TEXT[];
    v_org_id    UUID;
    v_exp_id    UUID;
    v_actor_id  UUID;
    v_mime_type TEXT;
    v_size_text TEXT;
    v_size      BIGINT;
    v_exp       RECORD;
    v_intent    RECORD;
BEGIN
    -- Block any UPDATE / ON CONFLICT DO UPDATE / cross-bucket move on expense-attachments
    IF TG_OP = 'UPDATE' THEN
        IF OLD.bucket_id = 'expense-attachments' OR NEW.bucket_id = 'expense-attachments' THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Updating expense-attachments objects is prohibited';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.bucket_id <> 'expense-attachments' THEN
        RETURN NEW;
    END IF;

    -- For authenticated sessions (including Storage API permission probes and direct SQL),
    -- let RLS WITH CHECK execute can_insert_expense_storage_object immediately after BEFORE INSERT
    -- so canonical RLS 42501 AccessDenied errors are preserved, while still guarding owner spoofing.
    IF auth.uid() IS NOT NULL THEN
        IF NEW.owner IS NOT NULL AND NEW.owner <> auth.uid() THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Invalid object owner';
        END IF;
        IF NULLIF(trim(COALESCE(NEW.owner_id, '')), '') IS NOT NULL
           AND trim(NEW.owner_id) <> auth.uid()::text THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Invalid object owner_id';
        END IF;
        RETURN NEW;
    END IF;

    -- Privileged Storage backend commit path (e.g., supabase_storage_admin upsertObject after
    -- SAVEPOINT permission probe): re-acquire expenses -> intents FOR UPDATE locks and enforce the
    -- complete durable intent contract for the lifetime of the outer committing transaction.
    BEGIN
        v_actor_id := COALESCE(NULLIF(trim(COALESCE(NEW.owner_id, '')), '')::UUID, NEW.owner);
    EXCEPTION WHEN invalid_text_representation THEN
        v_actor_id := NULL;
    END;

    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Upload intent owner required';
    END IF;

    IF NEW.name IS NULL OR NEW.name !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Invalid storage path';
    END IF;

    v_mime_type := NEW.metadata->>'mimetype';
    v_size_text := COALESCE(NEW.metadata->>'size', NEW.metadata->>'contentLength');

    IF v_mime_type IS NULL
       OR v_mime_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Disallowed attachment MIME type';
    END IF;

    IF v_size_text IS NULL OR v_size_text !~ '^[0-9]+$' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Missing attachment size metadata';
    END IF;

    BEGIN
        v_size := v_size_text::BIGINT;
    EXCEPTION WHEN numeric_value_out_of_range THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Attachment size out of range';
    END;

    IF v_size < 1 OR v_size > 5242880 THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Attachment exceeds 5 MB limit';
    END IF;

    v_parts := regexp_split_to_array(NEW.name, '/');
    BEGIN
        v_org_id := v_parts[1]::UUID;
        v_exp_id := v_parts[2]::UUID;
    EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Invalid path identifiers';
    END;

    IF NOT EXISTS (
        SELECT 1 FROM public.organizations WHERE id = v_org_id AND is_active = TRUE
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Organization inactive';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = v_org_id
          AND user_id = v_actor_id
          AND status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Membership inactive';
    END IF;

    IF NOT (
        public.check_user_permission(v_org_id, v_actor_id, 'expenses:create')
        OR public.check_user_permission(v_org_id, v_actor_id, 'expenses:update')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Missing expense upload permission';
    END IF;

    -- Global lock order: expenses -> expense_attachment_upload_intents (held until COMMIT)
    SELECT id, organization_id, lifecycle_status
    INTO v_exp
    FROM public.expenses e
    WHERE e.id = v_exp_id
      AND e.organization_id = v_org_id
    FOR UPDATE;

    IF NOT FOUND OR v_exp.lifecycle_status <> 'active' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Expense not active';
    END IF;

    SELECT id, organization_id, expense_id, storage_path, uploaded_by, status, mime_type
    INTO v_intent
    FROM public.expense_attachment_upload_intents i
    WHERE i.storage_path = NEW.name
    FOR UPDATE;

    IF NOT FOUND
       OR v_intent.organization_id <> v_org_id
       OR v_intent.expense_id <> v_exp_id
       OR v_intent.storage_path <> NEW.name
       OR v_intent.uploaded_by <> v_actor_id
       OR v_intent.status <> 'pending_upload'
       OR v_intent.mime_type <> v_mime_type THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Upload intent invalid or cancelled';
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_expense_storage_object_uploaded()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    UPDATE public.expense_attachment_upload_intents
    SET status = 'uploaded',
        updated_at = now()
    WHERE storage_path = NEW.name
      AND status = 'pending_upload';

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_expense_storage_insert_intent ON storage.objects;
DROP TRIGGER IF EXISTS trg_block_expense_storage_update ON storage.objects;
CREATE TRIGGER trg_enforce_expense_storage_insert_intent
    BEFORE INSERT ON storage.objects
    FOR EACH ROW
    WHEN (NEW.bucket_id = 'expense-attachments')
    EXECUTE FUNCTION public.enforce_expense_storage_object_insert_intent();

CREATE TRIGGER trg_block_expense_storage_update
    BEFORE UPDATE ON storage.objects
    FOR EACH ROW
    WHEN (OLD.bucket_id = 'expense-attachments' OR NEW.bucket_id = 'expense-attachments')
    EXECUTE FUNCTION public.enforce_expense_storage_object_insert_intent();

DROP TRIGGER IF EXISTS trg_mark_expense_storage_uploaded ON storage.objects;
CREATE TRIGGER trg_mark_expense_storage_uploaded
    AFTER INSERT ON storage.objects
    FOR EACH ROW
    WHEN (NEW.bucket_id = 'expense-attachments')
    EXECUTE FUNCTION public.mark_expense_storage_object_uploaded();

-- ============================================================================
-- 3. Replace Storage INSERT RLS Policy ("expense_attachments_insert")
-- ============================================================================
DROP POLICY IF EXISTS "expense_attachments_insert" ON storage.objects;
CREATE POLICY "expense_attachments_insert" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (
        bucket_id = 'expense-attachments'
        AND public.can_insert_expense_storage_object(
            name,
            metadata->>'mimetype',
            COALESCE(metadata->>'size', metadata->>'contentLength'),
            owner,
            owner_id
        )
    );

-- ============================================================================
-- 4. Update resolve_expense_attachment_upload_intent TTL Boundary
--    Defers expired recovery across BOTH 'pending_upload' and 'uploaded' while
--    now() < upload_expires_at, and self-heals if a cleaned_up path exists.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.resolve_expense_attachment_upload_intent(
    p_org_id          UUID,
    p_intent_id       UUID,
    p_resolution_mode TEXT DEFAULT 'inspect'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_intent         RECORD;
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

    IF NOT (
        public.check_user_permission(p_org_id, auth.uid(), 'expenses:create')
        OR public.check_user_permission(p_org_id, auth.uid(), 'expenses:update')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_resolution_mode IS NULL OR p_resolution_mode NOT IN ('inspect', 'authorize_cleanup_uploaded', 'authorize_cleanup_expired') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id AND id = p_intent_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF p_resolution_mode IN ('inspect', 'authorize_cleanup_uploaded') THEN
        IF v_intent.uploaded_by <> auth.uid() THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSE
        IF v_intent.uploaded_by <> auth.uid()
           AND NOT public.check_user_permission(p_org_id, auth.uid(), 'expenses:update') THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    END IF;

    -- Global lock order: expenses -> intents
    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = v_intent.expense_id
    FOR UPDATE;

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id AND id = p_intent_id
    FOR UPDATE;

    IF v_intent.status = 'registered' THEN
        RETURN jsonb_build_object(
            'resolved', true,
            'status', 'registered',
            'registered', true,
            'cleanup_authorized', false,
            'intent_id', v_intent.id,
            'attachment_id', v_intent.attachment_id,
            'expense_id', v_intent.expense_id,
            'storage_path', v_intent.storage_path
        );
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_intent.storage_path
    ) INTO v_storage_exists;

    IF v_intent.status = 'cleaned_up' THEN
        IF NOT v_storage_exists THEN
            RETURN jsonb_build_object(
                'resolved', true,
                'status', 'cleaned_up',
                'registered', false,
                'cleanup_authorized', false,
                'intent_id', v_intent.id
            );
        END IF;

        IF p_resolution_mode = 'inspect' THEN
            RETURN jsonb_build_object(
                'resolved', true,
                'status', 'cleaned_up',
                'registered', false,
                'cleanup_authorized', false,
                'storage_exists', true,
                'intent_id', v_intent.id
            );
        END IF;

        UPDATE public.expense_attachment_upload_intents
        SET status = 'cleanup_authorized', updated_at = now()
        WHERE organization_id = p_org_id AND id = p_intent_id;

        RETURN jsonb_build_object(
            'resolved', true,
            'status', 'cleanup_authorized',
            'registered', false,
            'cleanup_authorized', true,
            'intent_id', v_intent.id,
            'expense_id', v_intent.expense_id,
            'storage_path', v_intent.storage_path
        );
    END IF;

    IF v_intent.status = 'cleanup_authorized' THEN
        RETURN jsonb_build_object(
            'resolved', true,
            'status', 'cleanup_authorized',
            'registered', false,
            'cleanup_authorized', true,
            'intent_id', v_intent.id,
            'expense_id', v_intent.expense_id,
            'storage_path', v_intent.storage_path
        );
    END IF;

    IF p_resolution_mode = 'inspect' THEN
        RETURN jsonb_build_object(
            'resolved', true,
            'status', v_intent.status,
            'registered', false,
            'cleanup_authorized', false,
            'storage_exists', v_storage_exists,
            'upload_expired', (now() >= v_intent.upload_expires_at),
            'upload_expires_at', v_intent.upload_expires_at,
            'intent_id', v_intent.id
        );
    END IF;

    IF p_resolution_mode = 'authorize_cleanup_expired'
       AND v_intent.status IN ('pending_upload', 'uploaded')
       AND now() < v_intent.upload_expires_at THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED';
    END IF;

    IF NOT v_storage_exists THEN
        UPDATE public.expense_attachment_upload_intents
        SET status = 'cleaned_up', updated_at = now()
        WHERE organization_id = p_org_id AND id = p_intent_id;

        RETURN jsonb_build_object(
            'resolved', true,
            'status', 'cleaned_up',
            'registered', false,
            'cleanup_authorized', false,
            'intent_id', v_intent.id
        );
    END IF;

    UPDATE public.expense_attachment_upload_intents
    SET status = 'cleanup_authorized', updated_at = now()
    WHERE organization_id = p_org_id AND id = p_intent_id;

    RETURN jsonb_build_object(
        'resolved', true,
        'status', 'cleanup_authorized',
        'registered', false,
        'cleanup_authorized', true,
        'intent_id', v_intent.id,
        'expense_id', v_intent.expense_id,
        'storage_path', v_intent.storage_path
    );
END;
$$;

-- ============================================================================
-- 5. Strict Ownership, Safe search_path, and Least-Privilege Grants
-- ============================================================================
ALTER FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, UUID, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, UUID, TEXT) TO authenticated;

ALTER FUNCTION public.enforce_expense_storage_object_insert_intent() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_expense_storage_object_insert_intent() FROM PUBLIC, anon, authenticated, service_role;

ALTER FUNCTION public.mark_expense_storage_object_uploaded() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.mark_expense_storage_object_uploaded() FROM PUBLIC, anon, authenticated, service_role;

ALTER FUNCTION public.resolve_expense_attachment_upload_intent(UUID, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.resolve_expense_attachment_upload_intent(UUID, UUID, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_expense_attachment_upload_intent(UUID, UUID, TEXT) TO authenticated;

COMMIT;
