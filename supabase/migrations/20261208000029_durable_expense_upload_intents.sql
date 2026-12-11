-- Feature 006 Phase 7 Final Attachment Lifecycle Remediation (F006-P7-01, F006-P7-02, F006-P7-03A, F006-P7-03B):
-- Establishes a durable upload-intent state machine as the concurrency serialization point between
-- attachment registration and resolution/cleanup authorization, handles ambiguous Storage uploads
-- safely with TTL-gated recovery, and closes all legacy registration/deletion bypasses.
-- Never modifies historical migration 20261128000026, 20261208000027, or 20261208000028.

BEGIN;

-- ============================================================================
-- 1. Durable Upload Intent Table & State Machine Invariants
-- ============================================================================
-- Allowed state transitions (enforced under SELECT ... FOR UPDATE):
--   pending_upload     -> uploaded           (confirm_expense_attachment_uploaded)
--   pending_upload     -> registered         (register_expense_attachment_with_intent)
--   pending_upload     -> cleanup_authorized (resolve 'authorize_cleanup_uploaded' or expired 'authorize_cleanup_expired')
--   pending_upload     -> cleaned_up         (resolve when object absent from storage.objects)
--   uploaded           -> registered         (register_expense_attachment_with_intent)
--   uploaded           -> cleanup_authorized (resolve 'authorize_cleanup_uploaded' or 'authorize_cleanup_expired')
--   uploaded           -> cleaned_up         (resolve when object absent from storage.objects)
--   cleanup_authorized -> cleaned_up         (complete_expense_attachment_upload_cleanup)
--   registered         -> cleaned_up         (only when finalize_expense_attachment_delete deletes attachment)
-- Terminal states: registered (cannot cleanup), cleaned_up (cannot revive or register).

CREATE TABLE public.expense_attachment_upload_intents (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id   UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    expense_id        UUID NOT NULL,
    storage_path      TEXT NOT NULL UNIQUE
                      CHECK (storage_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$'),
    file_name         TEXT NOT NULL CHECK (length(trim(file_name)) BETWEEN 1 AND 255),
    mime_type         TEXT NOT NULL CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')),
    file_size         BIGINT NOT NULL CHECK (file_size BETWEEN 1 AND 5242880),
    uploaded_by       UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    status            TEXT NOT NULL DEFAULT 'pending_upload'
                      CHECK (status IN (
                          'pending_upload',
                          'uploaded',
                          'registered',
                          'cleanup_authorized',
                          'cleaned_up'
                      )),
    attachment_id     UUID NULL REFERENCES public.expense_attachments(id) ON DELETE CASCADE,
    upload_expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '5 minutes'),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT fk_upload_intents_org_expense FOREIGN KEY (organization_id, expense_id)
        REFERENCES public.expenses(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT chk_upload_intent_registered_att CHECK (
        status <> 'registered' OR attachment_id IS NOT NULL
    ),
    CONSTRAINT chk_upload_intent_nonreg_att CHECK (
        status = 'registered' OR attachment_id IS NULL
    )
);

CREATE UNIQUE INDEX uq_expense_attachment_upload_intents_att
    ON public.expense_attachment_upload_intents (attachment_id)
    WHERE attachment_id IS NOT NULL;

CREATE INDEX idx_expense_attachment_upload_intents_recovery
    ON public.expense_attachment_upload_intents (organization_id, expense_id, status, upload_expires_at)
    WHERE status IN ('pending_upload', 'uploaded', 'cleanup_authorized');

CREATE INDEX idx_expense_attachment_upload_intents_purge
    ON public.expense_attachment_upload_intents (organization_id, updated_at)
    WHERE status = 'cleaned_up';

CREATE TRIGGER trg_expense_attachment_upload_intents_updated_at
    BEFORE UPDATE ON public.expense_attachment_upload_intents
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_updated_at();

ALTER TABLE public.expense_attachment_upload_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_attachment_upload_intents FORCE ROW LEVEL SECURITY;

CREATE POLICY deny_all_expense_attachment_upload_intents
    ON public.expense_attachment_upload_intents
    FOR ALL TO authenticated
    USING (false)
    WITH CHECK (false);

REVOKE ALL ON TABLE public.expense_attachment_upload_intents FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 2. Revoke legacy non-intent RPCs to eliminate state-machine bypasses
-- ============================================================================
REVOKE ALL ON FUNCTION public.register_expense_attachment(UUID, UUID, TEXT, TEXT, TEXT, BIGINT)
    FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.resolve_expense_attachment_upload(UUID, UUID, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.delete_expense_attachment(UUID, UUID)
    FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 3. Storage DELETE Predicate: requires explicit deletion marker OR cleanup intent
-- ============================================================================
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
    v_intent RECORD;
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

    -- Case 1: Registered attachment -> must have deletion_requested_at, active parent, and expenses:update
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

    -- Case 2: Unregistered object -> strictly requires an explicit cleanup_authorized intent row!
    -- Prevents deleting active/pending/ambiguous uploads or probing unregistered paths.
    SELECT id, organization_id, expense_id, uploaded_by, status
    INTO v_intent
    FROM public.expense_attachment_upload_intents i
    WHERE i.storage_path = p_storage_path;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    RETURN v_intent.organization_id = v_org_id
       AND v_intent.expense_id = v_exp_id
       AND v_intent.status = 'cleanup_authorized'
       AND (
           (
               v_intent.uploaded_by = auth.uid()
               AND (
                   public.check_user_permission(v_org_id, auth.uid(), 'expenses:create')
                   OR public.check_user_permission(v_org_id, auth.uid(), 'expenses:update')
               )
           )
           OR public.check_user_permission(v_org_id, auth.uid(), 'expenses:update')
       );
END;
$$;

-- ============================================================================
-- 4. Upload Intent Lifecycle RPCs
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
    v_exp          RECORD;
    v_expected_pfx TEXT;
    v_clean_name   TEXT;
    v_intent_id    UUID;
    v_expires_at   TIMESTAMPTZ;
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

    v_expected_pfx := p_org_id::text || '/' || p_expense_id::text || '/';
    IF p_storage_path IS NULL
       OR left(p_storage_path, length(v_expected_pfx)) <> v_expected_pfx
       OR p_storage_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF p_mime_type IS NULL OR p_mime_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF p_file_size IS NULL OR p_file_size < 1 OR p_file_size > 5242880 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    v_clean_name := trim(COALESCE(p_file_name, ''));
    IF length(v_clean_name) < 1 OR length(v_clean_name) > 255 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    v_intent_id := gen_random_uuid();
    v_expires_at := now() + interval '5 minutes';

    INSERT INTO public.expense_attachment_upload_intents (
        id, organization_id, expense_id, storage_path, file_name, mime_type, file_size,
        uploaded_by, status, upload_expires_at
    ) VALUES (
        v_intent_id, p_org_id, p_expense_id, p_storage_path, v_clean_name, p_mime_type, p_file_size,
        auth.uid(), 'pending_upload', v_expires_at
    );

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

CREATE OR REPLACE FUNCTION public.confirm_expense_attachment_uploaded(
    p_org_id    UUID,
    p_intent_id UUID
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

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id AND id = p_intent_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF v_intent.uploaded_by <> auth.uid() THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = v_intent.expense_id
    FOR UPDATE;

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id AND id = p_intent_id
    FOR UPDATE;

    IF v_intent.status IN ('cleanup_authorized', 'cleaned_up') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_INTENT_CANCELLED';
    END IF;

    IF v_intent.status IN ('uploaded', 'registered') THEN
        RETURN jsonb_build_object(
            'success', true,
            'intent_id', v_intent.id,
            'status', v_intent.status
        );
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_intent.storage_path
    ) INTO v_storage_exists;

    IF NOT v_storage_exists THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_STORAGE_OBJECT_MISSING';
    END IF;

    UPDATE public.expense_attachment_upload_intents
    SET status = 'uploaded', updated_at = now()
    WHERE organization_id = p_org_id AND id = p_intent_id;

    RETURN jsonb_build_object(
        'success', true,
        'intent_id', v_intent.id,
        'status', 'uploaded'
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

    -- Verify parent expense first (enforces global lock order: expenses -> intents -> attachments)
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

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_intent.storage_path
    ) INTO v_storage_exists;

    IF NOT v_storage_exists THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_STORAGE_OBJECT_MISSING';
    END IF;

    v_att_id := gen_random_uuid();
    INSERT INTO public.expense_attachments (
        id, organization_id, expense_id, storage_path, file_name, mime_type, file_size, uploaded_by
    ) VALUES (
        v_att_id, p_org_id, p_expense_id, v_intent.storage_path, v_intent.file_name, v_intent.mime_type, v_intent.file_size, auth.uid()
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
            'mime_type', v_intent.mime_type,
            'file_size', v_intent.file_size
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

    IF v_intent.status = 'cleaned_up' THEN
        RETURN jsonb_build_object(
            'resolved', true,
            'status', 'cleaned_up',
            'registered', false,
            'cleanup_authorized', false,
            'intent_id', v_intent.id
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

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_intent.storage_path
    ) INTO v_storage_exists;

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
       AND v_intent.status = 'pending_upload'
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

CREATE OR REPLACE FUNCTION public.complete_expense_attachment_upload_cleanup(
    p_org_id    UUID,
    p_intent_id UUID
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

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id AND id = p_intent_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF v_intent.uploaded_by <> auth.uid()
       AND NOT public.check_user_permission(p_org_id, auth.uid(), 'expenses:update') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    SELECT * INTO v_exp
    FROM public.expenses
    WHERE organization_id = p_org_id AND id = v_intent.expense_id
    FOR UPDATE;

    SELECT * INTO v_intent
    FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id AND id = p_intent_id
    FOR UPDATE;

    IF v_intent.status = 'registered' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_ALREADY_REGISTERED';
    END IF;

    IF v_intent.status = 'cleaned_up' THEN
        RETURN jsonb_build_object(
            'success', true,
            'intent_id', v_intent.id,
            'status', 'cleaned_up'
        );
    END IF;

    IF v_intent.status <> 'cleanup_authorized' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_CLEANUP_NOT_AUTHORIZED';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_intent.storage_path
    ) INTO v_storage_exists;

    IF v_storage_exists THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_STORAGE_DELETE_INCOMPLETE';
    END IF;

    UPDATE public.expense_attachment_upload_intents
    SET status = 'cleaned_up', updated_at = now()
    WHERE organization_id = p_org_id AND id = p_intent_id;

    RETURN jsonb_build_object(
        'success', true,
        'intent_id', v_intent.id,
        'status', 'cleaned_up'
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_expense_recoverable_upload_intents(
    p_org_id     UUID,
    p_expense_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_items JSONB;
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

    -- Intentionally omits storage_path from UI-bound payload
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', i.id,
                'expense_id', i.expense_id,
                'file_name', i.file_name,
                'mime_type', i.mime_type,
                'file_size', i.file_size,
                'status', i.status,
                'upload_expires_at', i.upload_expires_at,
                'created_at', i.created_at
            )
            ORDER BY i.created_at ASC
        ),
        '[]'::jsonb
    ) INTO v_items
    FROM public.expense_attachment_upload_intents i
    WHERE i.organization_id = p_org_id
      AND i.expense_id = p_expense_id
      AND i.status IN ('pending_upload', 'uploaded', 'cleanup_authorized')
      AND (
          i.uploaded_by = auth.uid()
          OR public.check_user_permission(p_org_id, auth.uid(), 'expenses:update')
      );

    RETURN v_items;
END;
$$;

-- Retention cleanup for terminal 'cleaned_up' intents older than 7 days
CREATE OR REPLACE FUNCTION public.purge_expired_expense_upload_intents(
    p_org_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_deleted INTEGER := 0;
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

    DELETE FROM public.expense_attachment_upload_intents
    WHERE organization_id = p_org_id
      AND status = 'cleaned_up'
      AND updated_at < (now() - interval '7 days');

    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    RETURN jsonb_build_object('success', true, 'purged_count', v_deleted);
END;
$$;

-- ============================================================================
-- 5. Enforce Uniform Lock Ordering (expenses -> intents -> attachments) Across Deletion RPCs
-- ============================================================================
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

    -- Lock order: expenses FIRST, then expense_attachments
    SELECT * INTO v_exp
    FROM public.expenses e
    WHERE e.organization_id = p_org_id
      AND e.id = (
          SELECT a.expense_id FROM public.expense_attachments a
          WHERE a.organization_id = p_org_id AND a.id = p_attachment_id
      )
    FOR UPDATE;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE organization_id = p_org_id AND id = p_attachment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF v_exp.id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_att.storage_path
    ) INTO v_storage_exists;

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

    -- Lock order: expenses FIRST, then expense_attachments
    SELECT * INTO v_exp
    FROM public.expenses e
    WHERE e.organization_id = p_org_id
      AND e.id = (
          SELECT a.expense_id FROM public.expense_attachments a
          WHERE a.organization_id = p_org_id AND a.id = p_attachment_id
      )
    FOR UPDATE;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE organization_id = p_org_id AND id = p_attachment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF v_exp.id IS NULL THEN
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

    SELECT * INTO v_exp
    FROM public.expenses e
    WHERE e.organization_id = p_org_id
      AND e.id = (
          SELECT a.expense_id FROM public.expense_attachments a
          WHERE a.organization_id = p_org_id AND a.id = p_attachment_id
      )
    FOR UPDATE;

    SELECT * INTO v_att
    FROM public.expense_attachments
    WHERE organization_id = p_org_id AND id = p_attachment_id
    FOR UPDATE;

    IF NOT FOUND OR v_att.deletion_requested_at IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'INVALID_ATTACHMENT';
    END IF;

    IF v_exp.id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0081', MESSAGE = 'EXPENSE_NOT_FOUND';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM storage.objects o
        WHERE o.bucket_id = 'expense-attachments'
          AND o.name = v_att.storage_path
    ) INTO v_storage_exists;

    IF v_storage_exists THEN
        IF v_exp.lifecycle_status = 'voided' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0083', MESSAGE = 'EXPENSE_VOIDED';
        END IF;

        IF v_exp.lifecycle_status = 'corrected' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0088', MESSAGE = 'EXPENSE_NOT_ACTIVE';
        END IF;

        RAISE EXCEPTION USING ERRCODE = 'P0085', MESSAGE = 'ATTACHMENT_STORAGE_DELETE_INCOMPLETE';
    END IF;

    -- Transition any linked upload intent before deleting expense_attachments row
    -- so chk_upload_intent_registered_att stays satisfied cleanly.
    UPDATE public.expense_attachment_upload_intents
    SET status = 'cleaned_up',
        attachment_id = NULL,
        updated_at = now()
    WHERE organization_id = p_org_id
      AND attachment_id = p_attachment_id;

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

ALTER FUNCTION public.create_expense_attachment_upload_intent(UUID, UUID, TEXT, TEXT, TEXT, BIGINT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_expense_attachment_upload_intent(UUID, UUID, TEXT, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_expense_attachment_upload_intent(UUID, UUID, TEXT, TEXT, TEXT, BIGINT) TO authenticated;

ALTER FUNCTION public.confirm_expense_attachment_uploaded(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.confirm_expense_attachment_uploaded(UUID, UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.confirm_expense_attachment_uploaded(UUID, UUID) TO authenticated;

ALTER FUNCTION public.register_expense_attachment_with_intent(UUID, UUID, UUID, TEXT, TEXT, TEXT, BIGINT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.register_expense_attachment_with_intent(UUID, UUID, UUID, TEXT, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.register_expense_attachment_with_intent(UUID, UUID, UUID, TEXT, TEXT, TEXT, BIGINT) TO authenticated;

ALTER FUNCTION public.resolve_expense_attachment_upload_intent(UUID, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.resolve_expense_attachment_upload_intent(UUID, UUID, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_expense_attachment_upload_intent(UUID, UUID, TEXT) TO authenticated;

ALTER FUNCTION public.complete_expense_attachment_upload_cleanup(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.complete_expense_attachment_upload_cleanup(UUID, UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.complete_expense_attachment_upload_cleanup(UUID, UUID) TO authenticated;

ALTER FUNCTION public.get_expense_recoverable_upload_intents(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_expense_recoverable_upload_intents(UUID, UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_expense_recoverable_upload_intents(UUID, UUID) TO authenticated;

ALTER FUNCTION public.purge_expired_expense_upload_intents(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.purge_expired_expense_upload_intents(UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.purge_expired_expense_upload_intents(UUID) TO authenticated;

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
