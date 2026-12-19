-- Feature 003/004 catalog search optimization (T072 performance remediation)
-- 1. Recreate idx_products_name_trgm with fastupdate = off (pending-list disabled) so
--    substring ILIKE queries immediately use the GIN bitmap index even after bulk inserts
--    instead of falling back to sequential scans over 10k+ product catalogs.
DROP INDEX IF EXISTS public.idx_products_name_trgm;
CREATE INDEX idx_products_name_trgm
  ON public.products USING gin (name gin_trgm_ops)
  WITH (fastupdate = off);

-- 2. Partial covering sort index for active/inactive organization catalog pagination
--    (ORDER BY name ASC, id ASC LIMIT N), allowing short-circuit index scans on prefix/filter
--    searches without interfering with category-filtered idx_products_org_status_cat plans.
CREATE INDEX IF NOT EXISTS idx_products_org_active_name_id
  ON public.products (organization_id, name ASC, id ASC)
  WHERE status IN ('active', 'inactive');
