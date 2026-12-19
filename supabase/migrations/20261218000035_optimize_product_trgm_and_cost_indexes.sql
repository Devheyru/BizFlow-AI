-- Forward-only migration: Composite tenant-scoped trigram GIN indexes on
-- public.products (name, sku) and covering composite index on public.product_costs
-- to guarantee < 100ms DB p95 for substring and prefix catalog searches at 10k+ scale.

CREATE EXTENSION IF NOT EXISTS btree_gin;

CREATE INDEX IF NOT EXISTS idx_products_org_name_trgm
  ON public.products
  USING gin (organization_id, name gin_trgm_ops)
  WHERE status IN ('active', 'inactive');

CREATE INDEX IF NOT EXISTS idx_products_org_sku_trgm
  ON public.products
  USING gin (organization_id, sku gin_trgm_ops)
  WHERE status IN ('active', 'inactive');

CREATE INDEX IF NOT EXISTS idx_product_costs_org_product
  ON public.product_costs (organization_id, product_id)
  INCLUDE (cost_price);
