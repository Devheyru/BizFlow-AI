-- Feature 006 Phase 7 Final Remediation:
-- 1. Option 2 (Operational TUS Resolution): Completely disables resumable TUS uploads
--    (POST creation, PATCH/PUT chunks, signed TUS) for `expense-attachments` at BOTH
--    Storage RLS preflight/authorize (`can_insert_expense_storage_object`) and the
--    privileged commit trigger (`enforce_expense_storage_object_insert_intent`), while
--    preserving ordinary non-resumable Storage API uploads (`POST /object/expense-attachments/...`).
-- 2. Race-safe System Cleanup Protocol: Provides lock-ordered SECURITY DEFINER RPCs
--    (`expenses -> expense_attachment_upload_intents -> expense_attachments`) for
--    `scripts/purge-abandoned-expense-uploads.ts` so background/operator cleanup can
--    never act on stale snapshots or delete registered/active attachments.

BEGIN;

-- ============================================================================
-- 1. Disable Resumable TUS Protocol for `expense-attachments`
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_tus_storage_request()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_op          TEXT;
    v_path        TEXT;
    v_headers_raw TEXT;
    v_headers     JSONB;
BEGIN
    v_op := lower(COALESCE(current_setting('storage.operation', true), ''));
    IF v_op LIKE 'storage.tus.%' THEN
        RETURN TRUE;
    END IF;

    v_path := lower(COALESCE(current_setting('request.path', true), ''));
    IF v_path LIKE '%/upload/resumable%' THEN
        RETURN TRUE;
    END IF;

    v_headers_raw := NULLIF(trim(COALESCE(current_setting('request.headers', true), '')), '');
    IF v_headers_raw IS NOT NULL THEN
        BEGIN
            v_headers := v_headers_raw::jsonb;
            IF jsonb_typeof(v_headers) = 'object'
               AND v_headers ?| ARRAY[
                   'tus-resumable',
                   'upload-offset',
                   'upload-defer-length',
                   'upload-length',
                   'upload-metadata'
               ] THEN
                RETURN TRUE;
            END IF;
        EXCEPTION WHEN invalid_text_representation THEN
            IF lower(v_headers_raw) LIKE '%tus-resumable%'
               OR lower(v_headers_raw) LIKE '%upload-defer-length%'
               OR lower(v_headers_raw) LIKE '%upload-offset%' THEN
                RETURN TRUE;
            END IF;
        END;
    END IF;

    RETURN FALSE;
END;
$$;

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
    IF public.is_tus_storage_request() THEN
        RETURN FALSE;
    END IF;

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

    -- Reject when both actual object size and preflight contentLength are absent
    -- (also blocks createSignedUploadUrl preflight on expense-attachments).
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

    IF v_actual_size IS NOT NULL THEN
        RETURN v_actual_size = v_intent.file_size;
    END IF;

    RETURN v_content_length >= v_intent.file_size;
END;
$$;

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

    IF public.is_tus_storage_request() THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS: Resumable TUS uploads are disabled for expense-attachments';
    END IF;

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
-- 2. Race-Safe System Cleanup State Machine RPCs
--    Strict global lock order:
--      expenses -> expense_attachment_upload_intents -> expense_attachments
-- ============================================================================

CREATE OR REPLACE FUNCTION public.list_abandoned_expense_upload_candidates(
    p_org_id             UUID DEFAULT NULL,
    p_older_than_minutes INTEGER DEFAULT 10,
    p_now                TIMESTAMPTZ DEFAULT now()
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_cutoff         TIMESTAMPTZ;
    v_intent_ids     JSONB;
    v_orphan_paths   JSONB;
BEGIN
    IF auth.uid() IS NOT NULL
       OR current_user NOT IN ('postgres', 'service_role') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    v_cutoff := COALESCE(p_now, now()) - make_interval(mins => GREATEST(1, COALESCE(p_older_than_minutes, 10)));

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object('id', i.id, 'storage_path', i.storage_path)
            ORDER BY i.created_at ASC
        ),
        '[]'::jsonb
    )
    INTO v_intent_ids
    FROM public.expense_attachment_upload_intents i
    WHERE (p_org_id IS NULL OR i.organization_id = p_org_id)
      AND (
          i.status = 'cleanup_authorized'
          OR (
              i.status IN ('pending_upload', 'uploaded')
              AND i.upload_expires_at < COALESCE(p_now, now())
          )
      );

    SELECT COALESCE(jsonb_agg(o.name ORDER BY o.created_at ASC), '[]'::jsonb)
    INTO v_orphan_paths
    FROM storage.objects o
    WHERE o.bucket_id = 'expense-attachments'
      AND (p_org_id IS NULL OR starts_with(o.name, p_org_id::text || '/'))
      AND o.created_at < v_cutoff
      AND NOT EXISTS (
          SELECT 1 FROM public.expense_attachments a WHERE a.storage_path = o.name
      )
      AND NOT EXISTS (
          SELECT 1 FROM public.expense_attachment_upload_intents i WHERE i.storage_path = o.name
      );

    RETURN jsonb_build_object(
        'intent_ids', v_intent_ids,
        'orphan_paths', v_orphan_paths
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.authorize_system_expense_upload_cleanup(
    p_intent_id          UUID DEFAULT NULL,
    p_storage_path       TEXT DEFAULT NULL,
    p_older_than_minutes INTEGER DEFAULT 10,
    p_tus_files_present  BOOLEAN DEFAULT FALSE,
    p_dry_run            BOOLEAN DEFAULT FALSE,
    p_now                TIMESTAMPTZ DEFAULT now()
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now            TIMESTAMPTZ := COALESCE(p_now, now());
    v_cutoff         TIMESTAMPTZ;
    v_lookup         RECORD;
    v_parts          TEXT[];
    v_org_id         UUID;
    v_exp_id         UUID;
    v_target_path    TEXT;
    v_exp            RECORD;
    v_intent         RECORD;
    v_att            RECORD;
    v_obj_created    TIMESTAMPTZ;
    v_storage_exists BOOLEAN;
BEGIN
    IF auth.uid() IS NOT NULL
       OR current_user NOT IN ('postgres', 'service_role') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_intent_id IS NULL AND NULLIF(trim(COALESCE(p_storage_path, '')), '') IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    v_cutoff := v_now - make_interval(mins => GREATEST(1, COALESCE(p_older_than_minutes, 10)));

    -- Resolve organization/expense identifiers cleanly without holding locks yet
    IF p_intent_id IS NOT NULL THEN
        SELECT id, organization_id, expense_id, storage_path
        INTO v_lookup
        FROM public.expense_attachment_upload_intents
        WHERE id = p_intent_id;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'action', 'not_found',
                'cleanup_authorized', false,
                'storage_exists', false
            );
        END IF;
        v_org_id := v_lookup.organization_id;
        v_exp_id := v_lookup.expense_id;
        v_target_path := v_lookup.storage_path;
    ELSE
        v_target_path := p_storage_path;
        SELECT id, organization_id, expense_id
        INTO v_lookup
        FROM public.expense_attachment_upload_intents
        WHERE storage_path = v_target_path;

        IF FOUND THEN
            p_intent_id := v_lookup.id;
            v_org_id := v_lookup.organization_id;
            v_exp_id := v_lookup.expense_id;
        ELSE
            SELECT organization_id, expense_id
            INTO v_lookup
            FROM public.expense_attachments
            WHERE storage_path = v_target_path
            LIMIT 1;
            IF FOUND THEN
                v_org_id := v_lookup.organization_id;
                v_exp_id := v_lookup.expense_id;
            ELSIF v_target_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$' THEN
                v_parts := regexp_split_to_array(v_target_path, '/');
                BEGIN
                    v_org_id := v_parts[1]::UUID;
                    v_exp_id := v_parts[2]::UUID;
                EXCEPTION WHEN invalid_text_representation THEN
                    v_org_id := NULL;
                    v_exp_id := NULL;
                END;
            END IF;
        END IF;
    END IF;

    -- GLOBAL LOCK ORDER:
    --   1. expenses -> 2. expense_attachment_upload_intents -> 3. expense_attachments
    IF v_org_id IS NOT NULL AND v_exp_id IS NOT NULL THEN
        SELECT * INTO v_exp
        FROM public.expenses
        WHERE organization_id = v_org_id AND id = v_exp_id
        FOR UPDATE;
    END IF;

    IF p_intent_id IS NOT NULL THEN
        SELECT * INTO v_intent
        FROM public.expense_attachment_upload_intents
        WHERE id = p_intent_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'action', 'not_found',
                'cleanup_authorized', false,
                'storage_exists', false
            );
        END IF;
        v_target_path := v_intent.storage_path;
    ELSE
        SELECT * INTO v_intent
        FROM public.expense_attachment_upload_intents
        WHERE storage_path = v_target_path
        FOR UPDATE;
        IF FOUND THEN
            p_intent_id := v_intent.id;
        END IF;
    END IF;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE storage_path = v_target_path
       OR (v_intent.id IS NOT NULL AND v_intent.attachment_id IS NOT NULL AND id = v_intent.attachment_id)
    FOR UPDATE;

    IF FOUND OR (v_intent.id IS NOT NULL AND (v_intent.status = 'registered' OR v_intent.attachment_id IS NOT NULL)) THEN
        RETURN jsonb_build_object(
            'action', 'skip_registered',
            'status', COALESCE(v_intent.status, 'registered'),
            'cleanup_authorized', false,
            'storage_exists', true,
            'intent_id', v_intent.id,
            'attachment_id', COALESCE(v_att.id, v_intent.attachment_id),
            'storage_path', v_target_path
        );
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments' AND o.name = v_target_path
    ) INTO v_storage_exists;

    -- Case A: Intent-backed cleanup
    IF v_intent.id IS NOT NULL THEN
        IF v_intent.status IN ('pending_upload', 'uploaded') AND v_now < v_intent.upload_expires_at THEN
            RETURN jsonb_build_object(
                'action', 'skip_not_expired',
                'status', v_intent.status,
                'cleanup_authorized', false,
                'storage_exists', v_storage_exists,
                'intent_id', v_intent.id,
                'storage_path', v_target_path
            );
        END IF;

        IF v_intent.status = 'cleaned_up' THEN
            IF NOT v_storage_exists AND NOT COALESCE(p_tus_files_present, false) THEN
                RETURN jsonb_build_object(
                    'action', 'already_cleaned',
                    'status', 'cleaned_up',
                    'cleanup_authorized', false,
                    'storage_exists', false,
                    'intent_id', v_intent.id,
                    'storage_path', v_target_path
                );
            END IF;

            IF NOT COALESCE(p_dry_run, false) THEN
                UPDATE public.expense_attachment_upload_intents
                SET status = 'cleanup_authorized', updated_at = now()
                WHERE id = v_intent.id;
            END IF;

            RETURN jsonb_build_object(
                'action', 'authorize_cleanup',
                'status', CASE WHEN COALESCE(p_dry_run, false) THEN v_intent.status ELSE 'cleanup_authorized' END,
                'cleanup_authorized', true,
                'storage_exists', v_storage_exists,
                'intent_id', v_intent.id,
                'storage_path', v_target_path
            );
        END IF;

        IF NOT v_storage_exists AND NOT COALESCE(p_tus_files_present, false) THEN
            IF NOT COALESCE(p_dry_run, false) THEN
                UPDATE public.expense_attachment_upload_intents
                SET status = 'cleaned_up', updated_at = now()
                WHERE id = v_intent.id;
            END IF;

            RETURN jsonb_build_object(
                'action', CASE WHEN COALESCE(p_dry_run, false) THEN 'would_clean_empty' ELSE 'cleaned_empty' END,
                'status', CASE WHEN COALESCE(p_dry_run, false) THEN v_intent.status ELSE 'cleaned_up' END,
                'cleanup_authorized', false,
                'storage_exists', false,
                'intent_id', v_intent.id,
                'storage_path', v_target_path
            );
        END IF;

        IF NOT COALESCE(p_dry_run, false) AND v_intent.status <> 'cleanup_authorized' THEN
            UPDATE public.expense_attachment_upload_intents
            SET status = 'cleanup_authorized', updated_at = now()
            WHERE id = v_intent.id;
        END IF;

        RETURN jsonb_build_object(
            'action', 'authorize_cleanup',
            'status', CASE WHEN COALESCE(p_dry_run, false) THEN v_intent.status ELSE 'cleanup_authorized' END,
            'cleanup_authorized', true,
            'storage_exists', v_storage_exists,
            'intent_id', v_intent.id,
            'storage_path', v_target_path
        );
    END IF;

    -- Case B: Orphaned storage.objects / TUS staging without an intent row
    IF v_storage_exists THEN
        SELECT o.created_at INTO v_obj_created
        FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments' AND o.name = v_target_path
        LIMIT 1;

        IF v_obj_created IS NOT NULL AND v_obj_created >= v_cutoff THEN
            RETURN jsonb_build_object(
                'action', 'skip_not_expired',
                'cleanup_authorized', false,
                'storage_exists', true,
                'storage_path', v_target_path
            );
        END IF;

        RETURN jsonb_build_object(
            'action', 'authorize_orphan_storage',
            'cleanup_authorized', true,
            'storage_exists', true,
            'storage_path', v_target_path
        );
    END IF;

    IF COALESCE(p_tus_files_present, false) THEN
        RETURN jsonb_build_object(
            'action', 'authorize_orphan_tus',
            'cleanup_authorized', true,
            'storage_exists', false,
            'storage_path', v_target_path
        );
    END IF;

    RETURN jsonb_build_object(
        'action', 'already_cleaned',
        'cleanup_authorized', false,
        'storage_exists', false,
        'storage_path', v_target_path
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_system_expense_upload_cleanup(
    p_intent_id           UUID,
    p_tus_files_remaining BOOLEAN DEFAULT FALSE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_lookup         RECORD;
    v_exp            RECORD;
    v_intent         RECORD;
    v_att            RECORD;
    v_storage_exists BOOLEAN;
BEGIN
    IF auth.uid() IS NOT NULL
       OR current_user NOT IN ('postgres', 'service_role') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    SELECT id, organization_id, expense_id, storage_path
    INTO v_lookup
    FROM public.expense_attachment_upload_intents
    WHERE id = p_intent_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'finalized', false,
            'already_cleaned', false,
            'reason', 'not_found'
        );
    END IF;

    -- Global lock order: expenses -> expense_attachment_upload_intents -> expense_attachments
    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = v_lookup.organization_id AND id = v_lookup.expense_id
    FOR UPDATE;

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE id = p_intent_id
    FOR UPDATE;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE storage_path = v_intent.storage_path
       OR (v_intent.attachment_id IS NOT NULL AND id = v_intent.attachment_id)
    FOR UPDATE;

    IF FOUND OR v_intent.status = 'registered' OR v_intent.attachment_id IS NOT NULL THEN
        RETURN jsonb_build_object(
            'finalized', false,
            'already_cleaned', false,
            'status', COALESCE(v_intent.status, 'registered'),
            'reason', 'ATTACHMENT_ALREADY_REGISTERED'
        );
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments' AND o.name = v_intent.storage_path
    ) INTO v_storage_exists;

    IF v_storage_exists OR COALESCE(p_tus_files_remaining, false) THEN
        IF v_intent.status = 'cleaned_up' THEN
            UPDATE public.expense_attachment_upload_intents
            SET status = 'cleanup_authorized', updated_at = now()
            WHERE id = p_intent_id;
        END IF;

        RETURN jsonb_build_object(
            'finalized', false,
            'already_cleaned', false,
            'status', 'cleanup_authorized',
            'reason', 'ATTACHMENT_STORAGE_DELETE_INCOMPLETE'
        );
    END IF;

    IF v_intent.status = 'cleaned_up' THEN
        RETURN jsonb_build_object(
            'finalized', true,
            'already_cleaned', true,
            'status', 'cleaned_up',
            'intent_id', v_intent.id
        );
    END IF;

    IF v_intent.status <> 'cleanup_authorized' THEN
        RETURN jsonb_build_object(
            'finalized', false,
            'already_cleaned', false,
            'status', v_intent.status,
            'reason', 'ATTACHMENT_CLEANUP_NOT_AUTHORIZED'
        );
    END IF;

    UPDATE public.expense_attachment_upload_intents
    SET status = 'cleaned_up', updated_at = now()
    WHERE id = p_intent_id;

    RETURN jsonb_build_object(
        'finalized', true,
        'already_cleaned', false,
        'status', 'cleaned_up',
        'intent_id', v_intent.id
    );
END;
$$;

-- ============================================================================
-- 3. Ownership & Strict Least-Privilege Grants
-- ============================================================================
ALTER FUNCTION public.is_tus_storage_request() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_tus_storage_request() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.is_tus_storage_request() TO authenticated;

ALTER FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, TEXT, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, TEXT, UUID, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.can_insert_expense_storage_object(TEXT, TEXT, TEXT, TEXT, UUID, TEXT) TO authenticated;

ALTER FUNCTION public.enforce_expense_storage_object_insert_intent() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_expense_storage_object_insert_intent() FROM PUBLIC, anon, authenticated, service_role;

ALTER FUNCTION public.list_abandoned_expense_upload_candidates(UUID, INTEGER, TIMESTAMPTZ) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.list_abandoned_expense_upload_candidates(UUID, INTEGER, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_abandoned_expense_upload_candidates(UUID, INTEGER, TIMESTAMPTZ) TO service_role;

ALTER FUNCTION public.authorize_system_expense_upload_cleanup(UUID, TEXT, INTEGER, BOOLEAN, BOOLEAN, TIMESTAMPTZ) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.authorize_system_expense_upload_cleanup(UUID, TEXT, INTEGER, BOOLEAN, BOOLEAN, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authorize_system_expense_upload_cleanup(UUID, TEXT, INTEGER, BOOLEAN, BOOLEAN, TIMESTAMPTZ) TO service_role;

ALTER FUNCTION public.finalize_system_expense_upload_cleanup(UUID, BOOLEAN) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.finalize_system_expense_upload_cleanup(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_system_expense_upload_cleanup(UUID, BOOLEAN) TO service_role;

COMMIT;
