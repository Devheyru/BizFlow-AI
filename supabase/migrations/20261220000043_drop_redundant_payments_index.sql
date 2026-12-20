-- ============================================================================
-- Migration: 20261220000043_drop_redundant_payments_index.sql
-- Feature: 007 — Pre-Commit Remediation (Defect A)
-- Description:
--   - Forward-only migration preserving migrations 1-42 untouched.
--   - Drops redundant non-covering index public.idx_payments_org_created
--     (created in migration 20261219000038), whose leading key columns
--     (organization_id, created_at DESC) are strictly superseded by the
--     covering index public.idx_payments_org_created_cover created in
--     migration 20261220000039.
--   - Preserves public.idx_payments_org_created_cover and all other indexes.
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS public.idx_payments_org_created;

COMMIT;
