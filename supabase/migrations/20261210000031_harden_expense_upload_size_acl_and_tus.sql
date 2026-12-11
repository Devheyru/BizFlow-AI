-- Feature 006 Phase 7 Final Security Remediation:
-- 1. Enforces exact equality between persisted upload-intent file_size and actual Storage object
--    size in BOTH the authenticated RLS authorization path (can_insert_expense_storage_object)
--    and privileged Storage commit trigger (enforce_expense_storage_object_insert_intent), plus
--    register_expense_attachment_with_intent registration checks.
-- 2. Closes the authenticated direct-SQL INSERT ghost-attachment vector via a DEFERRABLE INITIALLY
--    DEFERRED SECURITY INVOKER constraint trigger on storage.objects while preserving
--    storage-api testPermission probes and privileged upsertObject commits.
-- 3. Restricts mark_expense_storage_object_uploaded strictly to non-authenticated Storage backend
--    upsertObject commits and bounds unresolved upload intents per expense (10) and org (30) to
--    prevent unbounded staged/TUS consumption.

BEGIN;

-- ============================================================================
-- 1. Exact Size & Preflight Intent Authorization (RLS Boundary)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.can_insert_expense_storage_object(
    p_storage_path        TEXT,
    p_mime_type           TEXT,
    p_size_text           TEXT,
    p_content_length_text TEXT DEFAULT NULL,
    p_owner               UUID DEFAULT NULL,
    p_owner_id            TEXT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_parts          TEXT[];
    v_org_id         UUID;
    v_exp_id         UUID;
    v_actual_size    BIGINT;
    v_content_length BIGINT;
    v_exp            RECORD;
    v_intent         RECORD;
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

    -- Reject when both actual object size and preflight contentLength are absent.
    IF NULLIF(trim(COALESCE(p_size_text, '')), '') IS NULL
       AND NULLIF(trim(COALESCE(p_content_length_text, '')), '') IS NULL THEN
        RETURN FALSE;
    END IF;

    IF NULLIF(trim(COALESCE(p_size_text, '')), '') IS NOT NULL THEN
        IF p_size_text !~ '^[0-9]+$' THEN
            RETURN FALSE;
        END IF;
        BEGIN
            v_actual_size := p_size_text::BIGINT;
        EXCEPTION WHEN numeric_value_out_of_range THEN
            RETURN FALSE;
        END;
        IF v_actual_size < 1 OR v_actual_size > 5242880 THEN
            RETURN FALSE;
        END IF;
    END IF;

    IF NULLIF(trim(COALESCE(p_content_length_text, '')), '') IS NOT NULL THEN
        IF p_content_length_text !~ '^[0-9]+$' THEN
            RETURN FALSE;
        END IF;
        BEGIN
            v_content_length := p_content_length_text::BIGINT;
        EXCEPTION WHEN numeric_value_out_of_range THEN
            RETURN FALSE;
        END;
        IF v_content_length < 1 OR v_content_length > 5242880 THEN
            RETURN FALSE;
        END IF;
        IF v_actual_size IS NOT NULL AND v_content_length <> v_actual_size THEN
            RETURN FALSE;
        END IF;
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

    -- Global lock order: expenses -> expense_attachment_upload_intents
    SELECT id, organization_id, lifecycle_status
    INTO v_exp
    FROM public.expenses e
    WHERE e.id = v_exp_id
      AND e.organization_id = v_org_id
    FOR UPDATE;

    IF NOT FOUND OR v_exp.lifecycle_status <> 'active' THEN
        RETURN FALSE;
    END IF;

    SELECT id, organization_id, expense_id, storage_path, uploaded_by, status, mime_type, file_size
    INTO v_intent
    FROM public.expense_attachment_upload_intents i
    WHERE i.storage_path = p_storage_path
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF v_intent.organization_id <> v_org_id
       OR v_intent.expense_id <> v_exp_id
       OR v_intent.storage_path <> p_storage_path
       OR v_intent.uploaded_by <> auth.uid()
       OR v_intent.status <> 'pending_upload'
       OR v_intent.mime_type <> p_mime_type THEN
        RETURN FALSE;
    END IF;

    -- Actual backend object size (completeUpload / final commit / explicit size metadata)
    -- MUST strictly equal the intent's persisted file_size.
    IF v_actual_size IS NOT NULL THEN
        RETURN v_actual_size = v_intent.file_size;
    END IF;

    -- Preflight probe (prepareUpload before disk staging): reject undersized contentLength early.
    RETURN v_content_length >= v_intent.file_size;
END;
$$;

-- Replace Storage INSERT policy to pass actual size and contentLength separately,
-- then drop the legacy 5-arg overload cleanly.
DROP POLICY IF EXISTS "expense_attachments_insert" ON storage.objects;
CREATE POLICY "expense_attachments_insert" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (
        bucket_id = 'expense-attachments'
        AND public.can_insert_expense_storage_object(
            name,
            metadata->>'mimetype',
            metadata->>'size',
            metadata->>'contentLength',
            owner,
            owner_id
        )
    );

DROP FUNCTION IF EXISTS public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, UUID, TEXT);

-- ============================================================================
-- 2. Harden Privileged Commit Trigger with Exact Intent Size Equality
-- ============================================================================
CREATE OR REPLACE FUNCTION public.enforce_expense_storage_object_insert_intent()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_parts          TEXT[];
    v_org_id         UUID;
    v_exp_id         UUID;
    v_actor_id       UUID;
    v_mime_type      TEXT;
    v_size_text      TEXT;
    v_cl_text        TEXT;
    v_size           BIGINT;
    v_content_length BIGINT;
    v_exp            RECORD;
    v_intent         RECORD;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD.bucket_id = 'expense-attachments' OR NEW.bucket_id = 'expense-attachments' THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Updating expense-attachments objects is prohibited';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.bucket_id <> 'expense-attachments' THEN
        RETURN NEW;
    END IF;

    -- Authenticated probe path (testPermission) or direct authenticated SQL:
    -- enforce owner check here, evaluate RLS WITH CHECK next, and reject direct SQL commits
    -- via the DEFERRED SECURITY INVOKER constraint trigger on storage.objects.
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

    -- Privileged Storage backend commit path (supabase_storage_admin upsertObject):
    -- MUST provide exact actual object size (metadata->>'size'), never fallback contentLength.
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
    v_size_text := NEW.metadata->>'size';
    v_cl_text := NEW.metadata->>'contentLength';

    IF v_mime_type IS NULL
       OR v_mime_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Disallowed attachment MIME type';
    END IF;

    IF NULLIF(trim(COALESCE(v_size_text, '')), '') IS NULL OR v_size_text !~ '^[0-9]+$' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Missing or malformed actual attachment size metadata';
    END IF;

    BEGIN
        v_size := v_size_text::BIGINT;
    EXCEPTION WHEN numeric_value_out_of_range THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Attachment size out of range';
    END;

    IF v_size < 1 OR v_size > 5242880 THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Attachment exceeds allowed size bounds';
    END IF;

    IF NULLIF(trim(COALESCE(v_cl_text, '')), '') IS NOT NULL THEN
        IF v_cl_text !~ '^[0-9]+$' THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Malformed contentLength metadata';
        END IF;
        BEGIN
            v_content_length := v_cl_text::BIGINT;
        EXCEPTION WHEN numeric_value_out_of_range THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: contentLength out of range';
        END;
        IF v_content_length <> v_size THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Storage size mismatch against contentLength';
        END IF;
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

    SELECT id, organization_id, expense_id, storage_path, uploaded_by, status, mime_type, file_size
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
       OR v_intent.mime_type <> v_mime_type
       OR v_size <> v_intent.file_size THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Upload intent invalid, cancelled, or file_size mismatch';
    END IF;

    RETURN NEW;
END;
$$;

-- ============================================================================
-- 3. Block Authenticated Direct-SQL INSERT Commits & Prevent Ghost 'uploaded'
-- ============================================================================
CREATE OR REPLACE FUNCTION public.mark_expense_storage_object_uploaded()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    -- Never transition intent to 'uploaded' inside an authenticated probe or direct SQL session.
    IF auth.uid() IS NOT NULL
       OR COALESCE(current_setting('role', true), '') = 'authenticated' THEN
        RETURN NULL;
    END IF;

    UPDATE public.expense_attachment_upload_intents
    SET status = 'uploaded',
        updated_at = now()
    WHERE storage_path = NEW.name
      AND status = 'pending_upload';

    RETURN NULL;
END;
$$;

-- SECURITY INVOKER DEFERRABLE INITIALLY DEFERRED constraint trigger:
--   - Storage API testPermission probes (prepareUpload / authorizeUpload) run as authenticated and
--     always rollback (transaction / SAVEPOINT) before reaching COMMIT, so this never fires.
--   - Storage API completeUpload upsertObject commits from session_user='supabase_storage_admin'
--     under role 'service_role' (via asSuperUser() set_config('role', 'service_role', true)) or 'supabase_storage_admin'.
--   - Any direct SQL INSERT attempt by authenticated / anon / authenticator (or any non-storage session)
--     attempting to commit a ghost row into storage.objects raises 42501 at statement end / COMMIT.
CREATE OR REPLACE FUNCTION public.reject_direct_auth_expense_storage_commit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF current_user IN ('authenticated', 'anon', 'authenticator')
       OR session_user <> 'supabase_storage_admin'
       OR current_user NOT IN ('supabase_storage_admin', 'service_role') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Direct SQL INSERT commit into storage.objects for expense-attachments is prohibited; upload through Storage API';
    END IF;

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_reject_direct_auth_expense_storage_commit ON storage.objects;
CREATE CONSTRAINT TRIGGER trg_reject_direct_auth_expense_storage_commit
    AFTER INSERT ON storage.objects
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    WHEN (NEW.bucket_id = 'expense-attachments')
    EXECUTE FUNCTION public.reject_direct_auth_expense_storage_commit();

-- ============================================================================
-- 4. Bound Unresolved Upload Intents & Enforce Exact Size on Registration
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_expense_attachment_upload_intent(
    p_org_id       UUID,
    p_expense_id   UUID,
    p_storage_path TEXT,
    p_file_name    TEXT,
    p_mime_type    TEXT,
    p_file_size    BIGINT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_exp                RECORD;
    v_clean_name         TEXT;
    v_expected_pfx       TEXT;
    v_intent_id          UUID;
    v_expires_at         TIMESTAMPTZ;
    v_exp_open_count     INTEGER;
    v_org_open_count     INTEGER;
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

    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = p_expense_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    IF v_exp.lifecycle_status = 'voided' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0083', MESSAGE = 'EXPENSE_VOIDED';
    END IF;

    IF v_exp.lifecycle_status = 'corrected' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0088', MESSAGE = 'EXPENSE_NOT_ACTIVE';
    END IF;

    SELECT count(*)::integer INTO v_exp_open_count
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id
      AND expense_id = p_expense_id
      AND status IN ('pending_upload', 'uploaded', 'cleanup_authorized');

    IF v_exp_open_count >= 10 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'UPLOAD_INTENT_LIMIT_EXCEEDED';
    END IF;

    SELECT count(*)::integer INTO v_org_open_count
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id
      AND status IN ('pending_upload', 'uploaded', 'cleanup_authorized');

    IF v_org_open_count >= 30 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'UPLOAD_INTENT_LIMIT_EXCEEDED';
    END IF;

    v_clean_name := trim(COALESCE(p_file_name, ''));
    IF length(v_clean_name) < 1 OR length(v_clean_name) > 255 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF p_mime_type IS NULL OR p_mime_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF p_file_size IS NULL OR p_file_size < 1 OR p_file_size > 5242880 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    v_expected_pfx := p_org_id::text || '/' || p_expense_id::text || '/';
    IF p_storage_path IS NULL
       OR NOT starts_with(p_storage_path, v_expected_pfx)
       OR p_storage_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    INSERT INTO public.expense_attachment_upload_intents (
        organization_id, expense_id, storage_path, file_name, mime_type, file_size, uploaded_by, status
    ) VALUES (
        p_org_id, p_expense_id, p_storage_path, v_clean_name, p_mime_type, p_file_size, auth.uid(), 'pending_upload'
    )
    RETURNING id, upload_expires_at INTO v_intent_id, v_expires_at;

    RETURN jsonb_build_object(
        'success', true,
        'intent_id', v_intent_id,
        'expense_id', p_expense_id,
        'storage_path', p_storage_path,
        'status', 'pending_upload',
        'upload_expires_at', v_expires_at
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.register_expense_attachment_with_intent(
    p_org_id       UUID,
    p_intent_id    UUID,
    p_expense_id   UUID,
    p_storage_path TEXT,
    p_file_name    TEXT,
    p_mime_type    TEXT,
    p_file_size    BIGINT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_intent         RECORD;
    v_exp            RECORD;
    v_att_id         UUID;
    v_clean_name     TEXT;
    v_storage_meta   JSONB;
    v_size_text      TEXT;
    v_storage_size   BIGINT;
    v_storage_mime   TEXT;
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

    -- Global lock order: expenses -> intents -> attachments
    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = p_expense_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id AND id = p_intent_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF v_intent.uploaded_by <> auth.uid() THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    v_clean_name := trim(COALESCE(p_file_name, ''));
    IF v_intent.expense_id <> p_expense_id
       OR v_intent.storage_path <> COALESCE(p_storage_path, '')
       OR v_intent.file_name <> v_clean_name
       OR v_intent.mime_type <> COALESCE(p_mime_type, '')
       OR v_intent.file_size <> COALESCE(p_file_size, -1) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0024', MESSAGE = 'IDEMPOTENCY_CONFLICT';
    END IF;

    IF v_intent.status = 'registered' THEN
        RETURN jsonb_build_object(
            'success', true,
            'is_replay', true,
            'intent_id', v_intent.id,
            'attachment_id', v_intent.attachment_id,
            'expense_id', v_intent.expense_id,
            'storage_path', v_intent.storage_path
        );
    END IF;

    IF v_intent.status IN ('cleanup_authorized', 'cleaned_up') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_INTENT_CANCELLED';
    END IF;

    IF v_exp.lifecycle_status = 'voided' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0083', MESSAGE = 'EXPENSE_VOIDED';
    END IF;

    IF v_exp.lifecycle_status = 'corrected' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0088', MESSAGE = 'EXPENSE_NOT_ACTIVE';
    END IF;

    SELECT o.metadata
    INTO v_storage_meta
    FROM storage.objects o
    WHERE o.bucket_id = 'expense-attachments'
      AND o.name = v_intent.storage_path;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_STORAGE_OBJECT_MISSING';
    END IF;

    v_size_text := v_storage_meta->>'size';
    v_storage_mime := v_storage_meta->>'mimetype';

    IF NULLIF(trim(COALESCE(v_size_text, '')), '') IS NULL OR v_size_text !~ '^[0-9]+$' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    BEGIN
        v_storage_size := v_size_text::BIGINT;
    EXCEPTION WHEN numeric_value_out_of_range THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END;

    IF v_storage_size < 1
       OR v_storage_size > 5242880
       OR v_storage_size <> v_intent.file_size
       OR v_storage_size <> p_file_size
       OR v_storage_mime IS DISTINCT FROM v_intent.mime_type THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    v_att_id := gen_random_uuid();
    INSERT INTO public.expense_attachments (
        id, organization_id, expense_id, storage_path, file_name, mime_type, file_size, uploaded_by
    ) VALUES (
        v_att_id, p_org_id, p_expense_id, v_intent.storage_path, v_intent.file_name, v_storage_mime, v_storage_size, auth.uid()
    );

    UPDATE public.expense_attachment_upload_intents
    SET status = 'registered',
        attachment_id = v_att_id,
        updated_at = now()
    WHERE organization_id = p_org_id AND id = p_intent_id;

    INSERT INTO public.organization_audit_events (organization_id, actor_id, event_type, metadata)
    VALUES (
        p_org_id, auth.uid(), 'expense_attachment.added',
        jsonb_build_object(
            'expense_id', p_expense_id,
            'attachment_id', v_att_id,
            'intent_id', p_intent_id,
            'file_name', v_intent.file_name,
            'mime_type', v_storage_mime,
            'file_size', v_storage_size
        )
    );

    RETURN jsonb_build_object(
        'success', true,
        'is_replay', false,
        'intent_id', p_intent_id,
        'attachment_id', v_att_id,
        'expense_id', p_expense_id,
        'storage_path', v_intent.storage_path
    );
END;
$$;

-- ============================================================================
-- 5. Ownership, Search Paths, and Strict Least-Privilege Grants
-- ============================================================================
ALTER FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, TEXT, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, TEXT, UUID, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, TEXT, UUID, TEXT) TO authenticated;

ALTER FUNCTION public.enforce_expense_storage_object_insert_intent() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_expense_storage_object_insert_intent() FROM PUBLIC, anon, authenticated, service_role;

ALTER FUNCTION public.mark_expense_storage_object_uploaded() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.mark_expense_storage_object_uploaded() FROM PUBLIC, anon, authenticated, service_role;

ALTER FUNCTION public.reject_direct_auth_expense_storage_commit() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.reject_direct_auth_expense_storage_commit() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.reject_direct_auth_expense_storage_commit() TO authenticated;

ALTER FUNCTION public.create_expense_attachment_upload_intent(UUID, UUID, TEXT, TEXT, TEXT, BIGINT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_expense_attachment_upload_intent(UUID, UUID, TEXT, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_expense_attachment_upload_intent(UUID, UUID, TEXT, TEXT, TEXT, BIGINT) TO authenticated;

ALTER FUNCTION public.register_expense_attachment_with_intent(UUID, UUID, UUID, TEXT, TEXT, TEXT, BIGINT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.register_expense_attachment_with_intent(UUID, UUID, UUID, TEXT, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.register_expense_attachment_with_intent(UUID, UUID, UUID, TEXT, TEXT, TEXT, BIGINT) TO authenticated;

COMMIT;
