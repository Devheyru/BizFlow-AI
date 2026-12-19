-- Forward-only migration: Drop redundant composite GIN trigram indexes that
-- disproportionately slow down 10k-row bulk inserts while preserving the
-- covering B-tree index on public.product_costs.

DROP INDEX IF EXISTS public.idx_products_org_name_trgm;
DROP INDEX IF EXISTS public.idx_products_org_sku_trgm;
