-- ============================================================================
-- Migration: 20261220000040_remediate_analytics_performance.sql
-- Feature: 007 — Complete Performance Remediation & NFR Compliance
-- Description:
--   - Forward migration preserving historical migrations 1-39 untouched
--   - Adds narrow covering indexes:
--       * idx_products_org_id_cat (supports fast category lookups / avoids NestLoop probes)
--       * idx_sales_org_nonvoid_created_amt (narrow partial index for active POS sales)
--   - Remediates Workstreams A, B, C, and D:
--       A. get_inventory_analytics_report: width_bucket movement aggregation + deferred lookups
--       B. get_pos_profitability_report: Hash Join pr_cat eliminating 10k Nested Loop probes,
--          deferred presentation lookups, preserved v_has_returns & cross-period return disclosure
--       C. get_sales_analytics_report: Hash Join pr_cat, zero-return unfiltered fast path,
--          conditional tender anti-join skip when payments:read is absent
--       D. get_dashboard_overview (merged inventory/alerts pass) + 3 parallel read-only
--          card-group RPCs (get_dashboard_pos_card_group, get_dashboard_financial_card_group,
--          get_dashboard_operations_card_group) preserving exact SEC-004/005 gating and
--          bit-for-bit decimal parity.
--   - All read RPCs remain strictly read-only, SECURITY DEFINER, owned by postgres,
--     with pinned search_path, zero dynamic SQL, and authenticated-only EXECUTE grants.
-- ============================================================================

BEGIN;

-- ============================================================================
-- Part 1: Narrow Covering & Partial Indexes
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_products_org_id_cat
    ON public.products (organization_id, id)
    INCLUDE (category_id, status);

CREATE INDEX IF NOT EXISTS idx_sales_org_nonvoid_created_amt
    ON public.sales (organization_id, created_at)
    INCLUDE (id, total_amount)
    WHERE status IN ('completed', 'partially_returned', 'returned');

-- ============================================================================
-- Part 2 (1/7): public.get_inventory_analytics_report (Workstream A)
-- Replaces to_char(date_trunc(...)) with width_bucket(sm.created_at, v_ts_bounds)
-- and defers presentation/category joins until after LIMIT 20 / LIMIT 25.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_inventory_analytics_report(
    p_org_id           UUID,
    p_from_date        DATE,
    p_to_date          DATE,
    p_granularity      TEXT DEFAULT 'daily',
    p_include_archived BOOLEAN DEFAULT FALSE,
    p_filters          JSONB DEFAULT '{}'::jsonb,
    p_sort_by          TEXT DEFAULT 'quantity',
    p_sort_dir         TEXT DEFAULT 'asc',
    p_page             INTEGER DEFAULT 1,
    p_page_size        INTEGER DEFAULT 20
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 4
SET parallel_setup_cost = 10
SET parallel_tuple_cost = 0.001
SET min_parallel_table_scan_size = '4MB'
SET min_parallel_index_scan_size = '4MB'
SET jit = off
AS $$
DECLARE
    v_uid                   UUID := auth.uid();
    v_org                   RECORD;
    v_tz                    TEXT;
    v_org_today             DATE;
    v_decimals              INTEGER;
    v_days                  INTEGER;
    v_granularity           TEXT := COALESCE(NULLIF(lower(trim(p_granularity)), ''), 'daily');
    v_sort_by               TEXT := COALESCE(NULLIF(lower(trim(p_sort_by)), ''), 'quantity');
    v_sort_dir              TEXT := CASE WHEN lower(trim(COALESCE(p_sort_dir, 'asc'))) = 'desc' THEN 'desc' ELSE 'asc' END;
    v_page                  INTEGER := GREATEST(COALESCE(p_page, 1), 1);
    v_page_size             INTEGER := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
    v_offset                INTEGER;
    v_from_ts               TIMESTAMPTZ;
    v_to_ts_excl            TIMESTAMPTZ;

    v_has_history           BOOLEAN;
    v_has_valuation         BOOLEAN;

    v_filter_stock_status   TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'stockStatus', ''))), '');
    v_filter_cat_raw        TEXT := NULLIF(trim(COALESCE(p_filters->>'categoryId', '')), '');
    v_filter_cat_uuid       UUID := NULL;
    v_filter_uncat          BOOLEAN := FALSE;

    v_b_dates               DATE[];
    v_b_keys                TEXT[];
    v_b_labels              TEXT[];
    v_ts_bounds             TIMESTAMPTZ[];

    v_snapshot_json         JSONB;
    v_movement_json         JSONB := NULL;
    v_low_stock_json        JSONB := '[]'::jsonb;
    v_rows_json             JSONB := '[]'::jsonb;
    v_total_count           INTEGER := 0;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, currency, timezone INTO v_org
    FROM public.organizations
    WHERE id = p_org_id AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = p_org_id AND user_id = v_uid AND status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT (
        public.check_user_permission(p_org_id, v_uid, 'reports:read')
        AND public.check_user_permission(p_org_id, v_uid, 'inventory:read')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731
       OR v_granularity NOT IN ('daily', 'weekly', 'monthly') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_days := (p_to_date - p_from_date) + 1;
    IF v_granularity = 'daily' AND v_days > 366 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    IF v_filter_stock_status NOT IN ('in_stock', 'low_stock', 'out_of_stock') THEN
        v_filter_stock_status := NULL;
    END IF;
    IF v_filter_cat_raw IS NOT NULL THEN
        IF lower(v_filter_cat_raw) = 'uncategorized' THEN
            v_filter_uncat := TRUE;
        ELSIF v_filter_cat_raw ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
            v_filter_cat_uuid := v_filter_cat_raw::uuid;
        END IF;
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_org_today := (now() AT TIME ZONE v_tz)::DATE;
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_offset := (v_page - 1) * v_page_size;

    v_has_history := public.check_user_permission(p_org_id, v_uid, 'inventory:history');
    v_has_valuation := public.check_user_permission(p_org_id, v_uid, 'inventory:read')
                       AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
                       AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost');

    -- Inventory base avoids category join and string formatting across 10k rows;
    -- only fetches p.name when sorting by name, else looks up presentation columns for top-20 / top-25 rows only.
    WITH inv_base AS MATERIALIZED (
        SELECT
            inv.id AS inventory_id,
            inv.product_id,
            p.category_id,
            inv.quantity,
            inv.reorder_point,
            CASE
                WHEN inv.quantity <= 0 THEN 'out_of_stock'
                WHEN inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point THEN 'low_stock'
                ELSE 'in_stock'
            END AS stock_status,
            pc.cost_price,
            CASE WHEN v_has_valuation AND pc.cost_price IS NOT NULL
                 THEN ROUND(GREATEST(inv.quantity, 0) * pc.cost_price, v_decimals)
                 ELSE NULL
            END AS line_valuation
        FROM public.inventory inv
        JOIN public.products p
          ON p.organization_id = inv.organization_id
         AND p.id = inv.product_id
        LEFT JOIN public.product_costs pc
          ON v_has_valuation
         AND pc.organization_id = inv.organization_id
         AND pc.product_id = inv.product_id
        WHERE inv.organization_id = p_org_id
          AND (COALESCE(p_include_archived, FALSE) OR p.status <> 'archived')
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND p.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND p.category_id = v_filter_cat_uuid))
    ),
    snap AS (
        SELECT
            COUNT(*)::integer AS total_tracked,
            COUNT(*) FILTER (WHERE stock_status = 'in_stock')::integer AS in_stock_cnt,
            COUNT(*) FILTER (WHERE stock_status = 'low_stock')::integer AS low_stock_cnt,
            COUNT(*) FILTER (WHERE stock_status = 'out_of_stock')::integer AS out_of_stock_cnt,
            COALESCE(SUM(GREATEST(quantity, 0)), 0.0000) AS total_units,
            CASE WHEN v_has_valuation THEN
                jsonb_build_object(
                    'totalValuation', to_char(ROUND(COALESCE(SUM(line_valuation) FILTER (WHERE cost_price IS NOT NULL), 0.0000), v_decimals), 'FM9999999990.0000'),
                    'valuedProductsCount', COUNT(*) FILTER (WHERE cost_price IS NOT NULL)::integer,
                    'unvaluedProductsCount', COUNT(*) FILTER (WHERE cost_price IS NULL)::integer
                )
            ELSE NULL
            END AS val_obj
        FROM inv_base
    ),
    low_prio AS (
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'productId', lp.product_id,
                'name', lp.name,
                'sku', lp.sku,
                'unitOfMeasure', lp.unit_of_measure,
                'quantity', to_char(lp.quantity, 'FM9999999990.0000'),
                'reorderPoint', CASE WHEN lp.reorder_point IS NULL THEN NULL ELSE to_char(lp.reorder_point, 'FM9999999990.0000') END,
                'stockStatus', lp.stock_status
            ) ORDER BY lp.seq ASC
        ), '[]'::jsonb) AS rows_json
        FROM (
            SELECT
                sub.*,
                row_number() OVER () AS seq
            FROM (
                SELECT b.inventory_id, b.product_id, p.name, p.sku, p.unit_of_measure, b.quantity, b.reorder_point, b.stock_status
                FROM inv_base b
                JOIN public.products p
                  ON p.organization_id = p_org_id
                 AND p.id = b.product_id
                WHERE b.stock_status IN ('out_of_stock', 'low_stock')
                ORDER BY CASE WHEN b.stock_status = 'out_of_stock' THEN 0 ELSE 1 END ASC, b.quantity ASC, p.name ASC, b.inventory_id ASC
                LIMIT 25
            ) sub
        ) lp
    )
    SELECT
        jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'totalTrackedProducts', s.total_tracked,
            'inStockCount', s.in_stock_cnt,
            'lowStockCount', s.low_stock_cnt,
            'outOfStockCount', s.out_of_stock_cnt,
            'totalOnHandUnits', to_char(s.total_units, 'FM9999999990.0000'),
            'valuation', s.val_obj
        ),
        lp.rows_json,
        (SELECT COUNT(*)::integer FROM inv_base WHERE v_filter_stock_status IS NULL OR stock_status = v_filter_stock_status),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'productId', r.product_id,
                    'name', pr.name,
                    'sku', pr.sku,
                    'productStatus', pr.status,
                    'categoryName', COALESCE(cat.name, 'Uncategorized'),
                    'unitOfMeasure', pr.unit_of_measure,
                    'quantity', to_char(r.quantity, 'FM9999999990.0000'),
                    'reorderPoint', CASE WHEN r.reorder_point IS NULL THEN NULL ELSE to_char(r.reorder_point, 'FM9999999990.0000') END,
                    'stockStatus', r.stock_status,
                    'costPrice', CASE WHEN v_has_valuation AND r.cost_price IS NOT NULL THEN to_char(ROUND(r.cost_price, v_decimals), 'FM9999999990.0000') ELSE NULL END,
                    'lineValuation', CASE WHEN v_has_valuation AND r.line_valuation IS NOT NULL THEN to_char(r.line_valuation, 'FM9999999990.0000') ELSE NULL END
                ) ORDER BY r.seq ASC
            )
            FROM (
                SELECT sub.*, row_number() OVER () AS seq
                FROM (
                    SELECT b.*
                    FROM inv_base b
                    LEFT JOIN public.products pr_sort
                      ON v_sort_by = 'name'
                     AND pr_sort.organization_id = p_org_id
                     AND pr_sort.id = b.product_id
                    WHERE v_filter_stock_status IS NULL OR b.stock_status = v_filter_stock_status
                    ORDER BY
                        CASE WHEN v_sort_by = 'quantity' AND v_sort_dir = 'asc' THEN b.quantity END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'quantity' AND v_sort_dir = 'desc' THEN b.quantity END DESC NULLS LAST,
                        CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'asc' THEN pr_sort.name END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'desc' THEN pr_sort.name END DESC NULLS LAST,
                        CASE WHEN v_sort_by = 'line_valuation' AND v_sort_dir = 'asc' THEN b.line_valuation END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'line_valuation' AND v_sort_dir = 'desc' THEN b.line_valuation END DESC NULLS LAST,
                        CASE WHEN v_sort_by = 'stock_status' AND v_sort_dir = 'asc' THEN b.stock_status END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'stock_status' AND v_sort_dir = 'desc' THEN b.stock_status END DESC NULLS LAST,
                        b.quantity ASC,
                        b.inventory_id ASC
                    LIMIT v_page_size OFFSET v_offset
                ) sub
            ) r
            JOIN public.products pr
              ON pr.organization_id = p_org_id
             AND pr.id = r.product_id
            LEFT JOIN public.product_categories cat
              ON cat.organization_id = p_org_id
             AND cat.id = r.category_id
        ), '[]'::jsonb)
    INTO v_snapshot_json, v_low_stock_json, v_total_count, v_rows_json
    FROM snap s, low_prio lp;

    -- Single-Pass Stock Movements Summary & Trend using O(log K) width_bucket(sm.created_at, v_ts_bounds)
    IF v_has_history THEN
        SELECT
            array_agg(d::date ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END ORDER BY d),
            array_agg((d::date::timestamp AT TIME ZONE v_tz) ORDER BY d) || v_to_ts_excl
        INTO v_b_dates, v_b_keys, v_b_labels, v_ts_bounds
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d;

        WITH mvt_agg AS MATERIALIZED (
            SELECT
                sm.movement_type,
                width_bucket(sm.created_at, v_ts_bounds) AS b_idx,
                COUNT(*)::integer AS cnt,
                COALESCE(SUM(sm.quantity_delta) FILTER (WHERE sm.quantity_delta > 0), 0.0000) AS in_units,
                COALESCE(SUM(ABS(sm.quantity_delta)) FILTER (WHERE sm.quantity_delta < 0), 0.0000) AS out_units
            FROM public.stock_movements sm
            WHERE sm.organization_id = p_org_id
              AND sm.created_at >= v_from_ts
              AND sm.created_at < v_to_ts_excl
            GROUP BY 1, 2
        ),
        mvt_defs AS (
            SELECT * FROM (VALUES
                (1, 'initial'), (2, 'restock'), (3, 'adjustment'), (4, 'damage'),
                (5, 'loss'), (6, 'internal_use'), (7, 'sale'), (8, 'return')
            ) AS t(ord, mtype)
        ),
        mvt_by_type AS (
            SELECT
                md.ord,
                md.mtype,
                COALESCE(SUM(ma.cnt), 0)::integer AS cnt,
                COALESCE(SUM(ma.in_units), 0.0000) AS in_units,
                COALESCE(SUM(ma.out_units), 0.0000) AS out_units
            FROM mvt_defs md
            LEFT JOIN mvt_agg ma ON ma.movement_type = md.mtype
            GROUP BY md.ord, md.mtype
        ),
        mvt_by_bucket AS (
            SELECT
                b_idx,
                SUM(cnt)::integer AS cnt,
                SUM(in_units) AS in_units,
                SUM(out_units) AS out_units
            FROM mvt_agg
            GROUP BY b_idx
        )
        SELECT jsonb_build_object(
            'movementCount', COALESCE((SELECT SUM(cnt)::integer FROM mvt_by_type), 0),
            'stockInUnits', to_char(COALESCE((SELECT SUM(in_units) FROM mvt_by_type), 0.0000), 'FM9999999990.0000'),
            'stockOutUnits', to_char(COALESCE((SELECT SUM(out_units) FROM mvt_by_type), 0.0000), 'FM9999999990.0000'),
            'byType', COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'movementType', m.mtype,
                        'movementCount', m.cnt,
                        'stockInUnits', to_char(m.in_units, 'FM9999999990.0000'),
                        'stockOutUnits', to_char(m.out_units, 'FM9999999990.0000')
                    ) ORDER BY m.ord ASC
                ) FROM mvt_by_type m
            ), '[]'::jsonb),
            'trendSeries', COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'bucketKey', rb.b_key,
                        'bucketLabel', rb.b_label,
                        'movementCount', COALESCE(mb.cnt, 0),
                        'stockInUnits', to_char(COALESCE(mb.in_units, 0.0000), 'FM9999999990.0000'),
                        'stockOutUnits', to_char(COALESCE(mb.out_units, 0.0000), 'FM9999999990.0000')
                    ) ORDER BY rb.b_idx ASC
                )
                FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx)
                LEFT JOIN mvt_by_bucket mb ON mb.b_idx = rb.b_idx
            ), '[]'::jsonb)
        )
        INTO v_movement_json;
    END IF;

    RETURN jsonb_build_object(
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'granularity', v_granularity,
        'snapshot', v_snapshot_json,
        'movementSummary', v_movement_json,
        'lowStockPriorityRows', v_low_stock_json,
        'valuationRows', v_rows_json,
        'totalCount', v_total_count,
        'page', v_page,
        'pageSize', v_page_size
    );
END;
$$;

-- ============================================================================
-- Part 2 (2/7): public.get_pos_profitability_report (Workstream B)
-- Replaces 10k-loop Nested Loop index probes on public.products (30k buffer hits)
-- with single Hash Join against pr_cat CTE backed by idx_products_org_id_cat,
-- while preserving parallel execution, v_has_returns, and return/cost semantics.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_pos_profitability_report(
    p_org_id      UUID,
    p_from_date   DATE,
    p_to_date     DATE,
    p_granularity TEXT DEFAULT 'daily',
    p_filters     JSONB DEFAULT '{}'::jsonb,
    p_sort_by     TEXT DEFAULT 'gross_profit',
    p_sort_dir    TEXT DEFAULT 'desc',
    p_page        INTEGER DEFAULT 1,
    p_page_size   INTEGER DEFAULT 20
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 4
SET parallel_setup_cost = 10
SET parallel_tuple_cost = 0.001
SET min_parallel_table_scan_size = '4MB'
SET min_parallel_index_scan_size = '4MB'
SET jit = off
AS $$
DECLARE
    v_uid                   UUID := auth.uid();
    v_org                   RECORD;
    v_tz                    TEXT;
    v_decimals              INTEGER;
    v_days                  INTEGER;
    v_granularity           TEXT := COALESCE(NULLIF(lower(trim(p_granularity)), ''), 'daily');
    v_sort_by               TEXT := COALESCE(NULLIF(lower(trim(p_sort_by)), ''), 'gross_profit');
    v_sort_dir              TEXT := CASE WHEN lower(trim(COALESCE(p_sort_dir, 'desc'))) = 'asc' THEN 'asc' ELSE 'desc' END;
    v_page                  INTEGER := GREATEST(COALESCE(p_page, 1), 1);
    v_page_size             INTEGER := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
    v_offset                INTEGER;
    v_from_ts               TIMESTAMPTZ;
    v_to_ts_excl            TIMESTAMPTZ;

    v_has_fin               BOOLEAN;
    v_has_returns           BOOLEAN;
    v_filter_cat_raw        TEXT := NULLIF(trim(COALESCE(p_filters->>'categoryId', '')), '');
    v_filter_cat_uuid       UUID := NULL;
    v_filter_uncat          BOOLEAN := FALSE;

    v_all_pos_net_rev       NUMERIC := 0;
    v_costed_rev            NUMERIC := 0;
    v_pos_cogs              NUMERIC := 0;
    v_gross_profit          NUMERIC := 0;
    v_margin_pct            NUMERIC := NULL;
    v_uncosted_rev          NUMERIC := 0;
    v_uncosted_sales_cnt    INTEGER := 0;
    v_uncosted_ret_cnt      INTEGER := 0;
    v_uncosted_lines_total  INTEGER := 0;
    v_uncosted_ret_lines_total INTEGER := 0;
    v_sep_expenses_total    NUMERIC := NULL;

    v_b_dates               DATE[];
    v_b_keys                TEXT[];
    v_b_labels              TEXT[];
    v_ts_bounds             TIMESTAMPTZ[];

    v_trend_json            JSONB := '[]'::jsonb;
    v_cat_json              JSONB := '[]'::jsonb;
    v_rows_json             JSONB := '[]'::jsonb;
    v_total_count           INTEGER := 0;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, currency, timezone INTO v_org
    FROM public.organizations
    WHERE id = p_org_id AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = p_org_id AND user_id = v_uid AND status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT (
        public.check_user_permission(p_org_id, v_uid, 'reports:read')
        AND public.check_user_permission(p_org_id, v_uid, 'analytics:profitability')
        AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
        AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost')
        AND public.check_user_permission(p_org_id, v_uid, 'sales:read')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731
       OR v_granularity NOT IN ('daily', 'weekly', 'monthly') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_days := (p_to_date - p_from_date) + 1;
    IF v_granularity = 'daily' AND v_days > 366 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    IF v_filter_cat_raw IS NOT NULL THEN
        IF lower(v_filter_cat_raw) = 'uncategorized' THEN
            v_filter_uncat := TRUE;
        ELSIF v_filter_cat_raw ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
            v_filter_cat_uuid := v_filter_cat_raw::uuid;
        END IF;
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_offset := (v_page - 1) * v_page_size;
    v_has_fin := public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read');
    v_has_returns := EXISTS (
        SELECT 1 FROM public.sale_returns sr
        WHERE sr.organization_id = p_org_id
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
    );

    SELECT
        array_agg(d::date ORDER BY d),
        array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END ORDER BY d),
        array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END ORDER BY d),
        array_agg((d::date::timestamp AT TIME ZONE v_tz) ORDER BY d) || v_to_ts_excl
    INTO v_b_dates, v_b_keys, v_b_labels, v_ts_bounds
    FROM generate_series(
        CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
        CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
        CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
    ) AS d;

    -- Single-Pass GROUPING SETS over Sales & Returns; materialized pr_cat forces single Hash Join (eliminates 30k-buffer Nested Loop!)
    WITH si_gs AS MATERIALIZED (
        SELECT
            GROUPING(sub.product_id) AS g_prod,
            sub.wb,
            sub.product_id,
            SUM(sub.taxable_amount) AS all_rev,
            SUM(sub.quantity) FILTER (WHERE sub.unit_cost IS NOT NULL) AS costed_qty,
            SUM(sub.taxable_amount) FILTER (WHERE sub.unit_cost IS NOT NULL) AS costed_rev,
            SUM(sub.quantity * sub.unit_cost) FILTER (WHERE sub.unit_cost IS NOT NULL) AS out_cogs,
            COUNT(*) FILTER (WHERE sub.unit_cost IS NULL)::integer AS uncosted_lines
        FROM (
            SELECT
                width_bucket(s.created_at, v_ts_bounds) AS wb,
                si.product_id,
                si.quantity,
                si.unit_cost,
                si.taxable_amount
            FROM public.sales s
            JOIN public.sale_items si
              ON si.organization_id = s.organization_id
             AND si.sale_id = s.id
            WHERE s.organization_id = p_org_id
              AND s.status <> 'voided'
              AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
        ) sub
        GROUP BY GROUPING SETS ((sub.wb), (sub.product_id))
    ),
    sri_gs AS MATERIALIZED (
        SELECT
            GROUPING(sub.product_id) AS g_prod,
            sub.wb,
            sub.product_id,
            SUM(CASE WHEN sub.si_total_price > 0 THEN sub.refund_amount * (sub.si_taxable_amount / sub.si_total_price) ELSE 0.0000 END) AS all_ret_rev,
            SUM(sub.quantity) FILTER (WHERE sub.unit_cost IS NOT NULL) AS ret_qty,
            SUM(CASE WHEN sub.si_total_price > 0 THEN sub.refund_amount * (sub.si_taxable_amount / sub.si_total_price) ELSE 0.0000 END) FILTER (WHERE sub.unit_cost IS NOT NULL) AS ret_rev,
            SUM(sub.quantity * sub.unit_cost) FILTER (WHERE sub.unit_cost IS NOT NULL AND sub.restock_to_inventory = TRUE) AS restock_cogs,
            COUNT(*) FILTER (WHERE sub.unit_cost IS NULL)::integer AS uncosted_ret_lines
        FROM (
            SELECT
                width_bucket(sr.created_at, v_ts_bounds) AS wb,
                sri.product_id,
                sri.quantity,
                sri.refund_amount,
                sri.restock_to_inventory,
                si.unit_cost,
                si.taxable_amount AS si_taxable_amount,
                si.total_price AS si_total_price
            FROM public.sale_returns sr
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            JOIN public.sale_return_items sri ON sri.organization_id = sr.organization_id AND sri.return_id = sr.id
            JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
            WHERE v_has_returns
              AND sr.organization_id = p_org_id
              AND s.status <> 'voided'
              AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
        ) sub
        GROUP BY GROUPING SETS ((sub.wb), (sub.product_id))
    ),
    pr_cat AS MATERIALIZED (
        SELECT pr.id, pr.category_id
        FROM public.products pr
        WHERE pr.organization_id = p_org_id
    ),
    prod_num AS MATERIALIZED (
        SELECT
            COALESCE(ps.product_id, prt.product_id) AS product_id,
            pr.category_id,
            COALESCE(ps.all_rev, 0.0000) AS raw_all_rev,
            COALESCE(prt.all_ret_rev, 0.0000) AS raw_all_ret_rev,
            COALESCE(ps.costed_rev, 0.0000) AS raw_costed_rev,
            COALESCE(prt.ret_rev, 0.0000) AS raw_ret_rev,
            COALESCE(ps.out_cogs, 0.0000) AS raw_out_cogs,
            COALESCE(prt.restock_cogs, 0.0000) AS raw_restock_cogs,
            COALESCE(ps.costed_qty, 0.0000) - COALESCE(prt.ret_qty, 0.0000) AS net_qty,
            ROUND(COALESCE(ps.costed_rev, 0.0000) - COALESCE(prt.ret_rev, 0.0000), v_decimals) AS costed_rev,
            ROUND(COALESCE(ps.out_cogs, 0.0000) - COALESCE(prt.restock_cogs, 0.0000), v_decimals) AS pos_cogs,
            ROUND((COALESCE(ps.costed_rev, 0.0000) - COALESCE(prt.ret_rev, 0.0000)) - (COALESCE(ps.out_cogs, 0.0000) - COALESCE(prt.restock_cogs, 0.0000)), v_decimals) AS gross_profit,
            COALESCE(ps.uncosted_lines, 0)::integer AS uncosted_s_lines,
            COALESCE(prt.uncosted_ret_lines, 0)::integer AS uncosted_r_lines,
            (COALESCE(ps.uncosted_lines, 0) + COALESCE(prt.uncosted_ret_lines, 0))::integer AS uncosted_line_count,
            ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
             OR (v_filter_uncat AND pr.category_id IS NULL)
             OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid)) AS matches_cat_filter
        FROM (SELECT * FROM si_gs WHERE g_prod = 0) ps
        FULL OUTER JOIN (SELECT * FROM sri_gs WHERE g_prod = 0) prt ON prt.product_id = ps.product_id
        JOIN pr_cat pr ON pr.id = COALESCE(ps.product_id, prt.product_id)
    ),
    cat_agg AS MATERIALIZED (
        SELECT
            category_id,
            ROUND(SUM(raw_costed_rev) - SUM(raw_ret_rev), v_decimals) AS c_rev,
            ROUND(SUM(raw_out_cogs) - SUM(raw_restock_cogs), v_decimals) AS c_cogs
        FROM prod_num
        GROUP BY category_id
    )
    SELECT
        CASE WHEN NOT v_filter_uncat AND v_filter_cat_uuid IS NULL THEN
            ROUND(COALESCE((SELECT SUM(all_rev) FROM si_gs WHERE g_prod = 1), 0.0000) - COALESCE((SELECT SUM(all_ret_rev) FROM sri_gs WHERE g_prod = 1), 0.0000), v_decimals)
        ELSE
            ROUND(COALESCE(SUM(raw_all_rev) FILTER (WHERE matches_cat_filter), 0.0000) - COALESCE(SUM(raw_all_ret_rev) FILTER (WHERE matches_cat_filter), 0.0000), v_decimals)
        END,
        CASE WHEN NOT v_filter_uncat AND v_filter_cat_uuid IS NULL THEN
            ROUND(COALESCE((SELECT SUM(costed_rev) FROM si_gs WHERE g_prod = 1), 0.0000) - COALESCE((SELECT SUM(ret_rev) FROM sri_gs WHERE g_prod = 1), 0.0000), v_decimals)
        ELSE
            ROUND(COALESCE(SUM(raw_costed_rev) FILTER (WHERE matches_cat_filter), 0.0000) - COALESCE(SUM(raw_ret_rev) FILTER (WHERE matches_cat_filter), 0.0000), v_decimals)
        END,
        CASE WHEN NOT v_filter_uncat AND v_filter_cat_uuid IS NULL THEN
            ROUND(COALESCE((SELECT SUM(out_cogs) FROM si_gs WHERE g_prod = 1), 0.0000) - COALESCE((SELECT SUM(restock_cogs) FROM sri_gs WHERE g_prod = 1), 0.0000), v_decimals)
        ELSE
            ROUND(COALESCE(SUM(raw_out_cogs) FILTER (WHERE matches_cat_filter), 0.0000) - COALESCE(SUM(raw_restock_cogs) FILTER (WHERE matches_cat_filter), 0.0000), v_decimals)
        END,
        CASE WHEN NOT v_filter_uncat AND v_filter_cat_uuid IS NULL THEN
            COALESCE((SELECT SUM(uncosted_lines) FROM si_gs WHERE g_prod = 1), 0)::integer
        ELSE
            COALESCE(SUM(uncosted_s_lines) FILTER (WHERE matches_cat_filter), 0)::integer
        END,
        CASE WHEN NOT v_filter_uncat AND v_filter_cat_uuid IS NULL THEN
            COALESCE((SELECT SUM(uncosted_ret_lines) FROM sri_gs WHERE g_prod = 1), 0)::integer
        ELSE
            COALESCE(SUM(uncosted_r_lines) FILTER (WHERE matches_cat_filter), 0)::integer
        END,
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'bucketKey', rb.b_key,
                    'bucketLabel', rb.b_label,
                    'costedRevenueExTax', to_char(ROUND(COALESCE(sbt.costed_rev, 0.0000) - COALESCE(rbt.ret_rev, 0.0000), v_decimals), 'FM9999999990.0000'),
                    'posCogs', to_char(ROUND(COALESCE(sbt.out_cogs, 0.0000) - COALESCE(rbt.restock_cogs, 0.0000), v_decimals), 'FM9999999990.0000'),
                    'posGrossProfit', to_char(ROUND((COALESCE(sbt.costed_rev, 0.0000) - COALESCE(rbt.ret_rev, 0.0000)) - (COALESCE(sbt.out_cogs, 0.0000) - COALESCE(rbt.restock_cogs, 0.0000)), v_decimals), 'FM9999999990.0000')
                ) ORDER BY rb.b_idx ASC
            )
            FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx)
            LEFT JOIN (SELECT wb, costed_rev, out_cogs FROM si_gs WHERE g_prod = 1) sbt ON sbt.wb = rb.b_idx
            LEFT JOIN (SELECT wb, ret_rev, restock_cogs FROM sri_gs WHERE g_prod = 1) rbt ON rbt.wb = rb.b_idx
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'categoryId', COALESCE(ca.category_id::text, 'uncategorized'),
                    'categoryName', COALESCE(pc.name, 'Uncategorized'),
                    'categoryStatus', COALESCE(pc.status, 'active'),
                    'costedRevenueExTax', to_char(ca.c_rev, 'FM9999999990.0000'),
                    'posCogs', to_char(ca.c_cogs, 'FM9999999990.0000'),
                    'posGrossProfit', to_char(ROUND(ca.c_rev - ca.c_cogs, v_decimals), 'FM9999999990.0000'),
                    'grossMarginPct', CASE WHEN ca.c_rev > 0 THEN ROUND(((ca.c_rev - ca.c_cogs) / ca.c_rev) * 100, 1) ELSE NULL END
                ) ORDER BY ROUND(ca.c_rev - ca.c_cogs, v_decimals) DESC, COALESCE(ca.category_id::text, 'uncategorized') ASC
            )
            FROM cat_agg ca
            LEFT JOIN public.product_categories pc
              ON pc.organization_id = p_org_id
             AND pc.id = ca.category_id
        ), '[]'::jsonb),
        COUNT(*) FILTER (WHERE matches_cat_filter)::integer,
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'productId', r.product_id,
                    'name', pr.name,
                    'sku', pr.sku,
                    'productStatus', pr.status,
                    'categoryName', COALESCE(pc.name, 'Uncategorized'),
                    'costedNetQuantity', to_char(r.net_qty, 'FM9999999990.0000'),
                    'costedRevenueExTax', to_char(r.costed_rev, 'FM9999999990.0000'),
                    'posCogs', to_char(r.pos_cogs, 'FM9999999990.0000'),
                    'posGrossProfit', to_char(r.gross_profit, 'FM9999999990.0000'),
                    'grossMarginPct', CASE WHEN r.costed_rev > 0 THEN ROUND((r.gross_profit / r.costed_rev) * 100, 1) ELSE NULL END,
                    'uncostedLineCount', r.uncosted_line_count
                ) ORDER BY r.seq ASC
            )
            FROM (
                SELECT numbered.*, row_number() OVER () AS seq
                FROM (
                    SELECT pn.*
                    FROM prod_num pn
                    LEFT JOIN public.products pr_sort
                      ON v_sort_by = 'name'
                     AND pr_sort.organization_id = p_org_id
                     AND pr_sort.id = pn.product_id
                    WHERE pn.matches_cat_filter
                    ORDER BY
                        CASE WHEN v_sort_by = 'gross_profit' AND v_sort_dir = 'asc' THEN pn.gross_profit END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'gross_profit' AND v_sort_dir = 'desc' THEN pn.gross_profit END DESC NULLS LAST,
                        CASE WHEN v_sort_by = 'costed_revenue' AND v_sort_dir = 'asc' THEN pn.costed_rev END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'costed_revenue' AND v_sort_dir = 'desc' THEN pn.costed_rev END DESC NULLS LAST,
                        CASE WHEN v_sort_by = 'pos_cogs' AND v_sort_dir = 'asc' THEN pn.pos_cogs END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'pos_cogs' AND v_sort_dir = 'desc' THEN pn.pos_cogs END DESC NULLS LAST,
                        CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'asc' THEN pr_sort.name END ASC NULLS LAST,
                        CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'desc' THEN pr_sort.name END DESC NULLS LAST,
                        pn.gross_profit DESC,
                        pn.product_id ASC
                    LIMIT v_page_size OFFSET v_offset
                ) numbered
            ) r
            JOIN public.products pr
              ON pr.organization_id = p_org_id
             AND pr.id = r.product_id
            LEFT JOIN public.product_categories pc
              ON pc.organization_id = p_org_id
             AND pc.id = r.category_id
        ), '[]'::jsonb)
    INTO
        v_all_pos_net_rev, v_costed_rev, v_pos_cogs,
        v_uncosted_lines_total, v_uncosted_ret_lines_total,
        v_trend_json, v_cat_json, v_total_count, v_rows_json
    FROM prod_num;

    IF v_uncosted_lines_total > 0 THEN
        SELECT COUNT(DISTINCT s.id)::integer
        INTO v_uncosted_sales_cnt
        FROM public.sales s
        JOIN public.sale_items si ON si.organization_id = s.organization_id AND si.sale_id = s.id
        JOIN public.products pr ON pr.organization_id = si.organization_id AND pr.id = si.product_id
        WHERE s.organization_id = p_org_id
          AND s.status <> 'voided'
          AND si.unit_cost IS NULL
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid));
    ELSE
        v_uncosted_sales_cnt := 0;
    END IF;

    IF v_uncosted_ret_lines_total > 0 THEN
        SELECT COUNT(DISTINCT sr.id)::integer
        INTO v_uncosted_ret_cnt
        FROM public.sale_returns sr
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_return_items sri ON sri.organization_id = sr.organization_id AND sri.return_id = sr.id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        JOIN public.products pr ON pr.organization_id = sri.organization_id AND pr.id = sri.product_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND si.unit_cost IS NULL
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid));
    ELSE
        v_uncosted_ret_cnt := 0;
    END IF;

    v_gross_profit := ROUND(v_costed_rev - v_pos_cogs, v_decimals);
    v_margin_pct := CASE WHEN v_costed_rev > 0 THEN ROUND((v_gross_profit / v_costed_rev) * 100, 1) ELSE NULL END;
    v_uncosted_rev := ROUND(v_all_pos_net_rev - v_costed_rev, v_decimals);

    IF v_has_fin THEN
        SELECT ROUND(COALESCE(SUM(e.total_amount), 0.0000), v_decimals)
        INTO v_sep_expenses_total
        FROM public.expenses e
        WHERE e.organization_id = p_org_id
          AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN p_from_date AND p_to_date;
    END IF;

    RETURN jsonb_build_object(
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'granularity', v_granularity,
        'summary', jsonb_build_object(
            'costedPosNetRevenueExTax', to_char(v_costed_rev, 'FM9999999990.0000'),
            'posCogs', to_char(v_pos_cogs, 'FM9999999990.0000'),
            'posGrossProfit', to_char(v_gross_profit, 'FM9999999990.0000'),
            'posGrossMarginPct', v_margin_pct,
            'uncostedSalesCount', v_uncosted_sales_cnt,
            'uncostedReturnsCount', v_uncosted_ret_cnt,
            'uncostedRevenue', to_char(v_uncosted_rev, 'FM9999999990.0000')
        ),
        'separateOperatingExpensesTotal', CASE WHEN v_sep_expenses_total IS NULL THEN NULL ELSE to_char(v_sep_expenses_total, 'FM9999999990.0000') END,
        'trendSeries', v_trend_json,
        'categoryBreakdown', v_cat_json,
        'rows', v_rows_json,
        'totalCount', v_total_count,
        'page', v_page,
        'pageSize', v_page_size
    );
END;
$$;

-- ============================================================================
-- Part 2 (3/7): public.get_sales_analytics_report (Workstream C)
-- Adds zero-return unfiltered fast path (eliminates FULL OUTER JOIN + Hash Full Join),
-- uses pr_cat CTE backed by idx_products_org_id_cat, and skips voided_sales
-- anti-join when payments:read is absent.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_sales_analytics_report(
    p_org_id      UUID,
    p_from_date   DATE,
    p_to_date     DATE,
    p_granularity TEXT DEFAULT 'daily',
    p_filters     JSONB DEFAULT '{}'::jsonb,
    p_sort_by     TEXT DEFAULT 'created_at',
    p_sort_dir    TEXT DEFAULT 'desc',
    p_page        INTEGER DEFAULT 1,
    p_page_size   INTEGER DEFAULT 20
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 4
SET parallel_setup_cost = 10
SET parallel_tuple_cost = 0.001
SET min_parallel_table_scan_size = '4MB'
SET min_parallel_index_scan_size = '4MB'
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_org               RECORD;
    v_tz                TEXT;
    v_decimals          INTEGER;
    v_days              INTEGER;
    v_granularity       TEXT := COALESCE(NULLIF(lower(trim(p_granularity)), ''), 'daily');
    v_sort_by           TEXT := COALESCE(NULLIF(lower(trim(p_sort_by)), ''), 'created_at');
    v_sort_dir          TEXT := CASE WHEN lower(trim(COALESCE(p_sort_dir, 'desc'))) = 'asc' THEN 'asc' ELSE 'desc' END;
    v_page              INTEGER := GREATEST(COALESCE(p_page, 1), 1);
    v_page_size         INTEGER := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
    v_offset            INTEGER;
    v_top_k             INTEGER;

    v_from_ts           TIMESTAMPTZ;
    v_to_ts_excl        TIMESTAMPTZ;

    v_has_payments      BOOLEAN;
    v_has_refunds       BOOLEAN;
    v_has_returns       BOOLEAN;

    v_filter_cat_raw    TEXT := NULLIF(trim(COALESCE(p_filters->>'categoryId', '')), '');
    v_filter_cat_uuid   UUID := NULL;
    v_filter_uncat      BOOLEAN := FALSE;
    v_filter_method     TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'paymentMethod', ''))), '');
    v_filter_cashier    UUID := NULL;
    v_filter_status     TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'status', ''))), '');

    v_gross_sales       NUMERIC := 0;
    v_returns_amt       NUMERIC := 0;
    v_net_sales         NUMERIC := 0;
    v_net_rev_ex_tax    NUMERIC := 0;
    v_sales_ex_amt      NUMERIC := 0;
    v_ret_ex_amt        NUMERIC := 0;
    v_void_count        INTEGER := 0;
    v_void_total        NUMERIC := 0;
    v_tx_count          INTEGER := 0;
    v_atv               NUMERIC := 0;
    v_pos_tenders_all   NUMERIC := 0;
    v_comp_refunds      NUMERIC := 0;
    v_pend_refunds      NUMERIC := 0;
    v_pos_net_coll      NUMERIC := 0;

    v_b_dates           DATE[];
    v_b_keys            TEXT[];
    v_b_labels          TEXT[];
    v_ts_bounds         TIMESTAMPTZ[];

    v_sales_b           JSONB := '{}'::jsonb;
    v_rets_b            JSONB := '{}'::jsonb;
    v_ret_match_cnt     INTEGER := 0;
    v_void_created_cnt  INTEGER := 0;
    v_trend_json        JSONB := '[]'::jsonb;
    v_tender_json       JSONB := NULL;
    v_refund_json       JSONB := NULL;
    v_top_products_json JSONB := '[]'::jsonb;
    v_cat_json          JSONB := '[]'::jsonb;
    v_rows_json         JSONB := '[]'::jsonb;
    v_total_count       INTEGER := 0;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, currency, timezone INTO v_org
    FROM public.organizations
    WHERE id = p_org_id AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = p_org_id AND user_id = v_uid AND status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT (
        public.check_user_permission(p_org_id, v_uid, 'reports:read')
        AND public.check_user_permission(p_org_id, v_uid, 'sales:read')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731
       OR v_granularity NOT IN ('daily', 'weekly', 'monthly') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_days := (p_to_date - p_from_date) + 1;
    IF v_granularity = 'daily' AND v_days > 366 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    IF v_filter_cat_raw IS NOT NULL THEN
        IF lower(v_filter_cat_raw) = 'uncategorized' THEN
            v_filter_uncat := TRUE;
        ELSIF v_filter_cat_raw ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
            v_filter_cat_uuid := v_filter_cat_raw::uuid;
        END IF;
    END IF;
    IF NULLIF(trim(COALESCE(p_filters->>'cashierId', '')), '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        v_filter_cashier := (p_filters->>'cashierId')::uuid;
    END IF;
    IF v_filter_method NOT IN ('cash', 'card', 'bank_transfer', 'other') THEN
        v_filter_method := NULL;
    END IF;
    IF v_filter_status NOT IN ('completed', 'partially_returned', 'returned', 'voided') THEN
        v_filter_status := NULL;
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_offset := (v_page - 1) * v_page_size;
    v_top_k := v_offset + v_page_size;

    v_has_payments := public.check_user_permission(p_org_id, v_uid, 'payments:read');
    v_has_refunds := public.check_user_permission(p_org_id, v_uid, 'refunds:read');
    v_has_returns := EXISTS (
        SELECT 1 FROM public.sale_returns sr
        WHERE sr.organization_id = p_org_id
          AND sr.created_at >= v_from_ts
          AND sr.created_at < v_to_ts_excl
    );

    SELECT
        array_agg(d::date ORDER BY d),
        array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END ORDER BY d),
        array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END ORDER BY d),
        array_agg((d::date::timestamp AT TIME ZONE v_tz) ORDER BY d) || v_to_ts_excl
    INTO v_b_dates, v_b_keys, v_b_labels, v_ts_bounds
    FROM generate_series(
        CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
        CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
        CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
    ) AS d;

    -- Unfiltered parallel fast path (short-circuits return joins cleanly when zero returns exist in period)
    IF v_filter_cashier IS NULL AND v_filter_status IS NULL AND v_filter_method IS NULL AND v_filter_cat_uuid IS NULL AND NOT v_filter_uncat THEN
        IF NOT v_has_returns THEN
            WITH sales_bucket_agg AS (
                SELECT
                    width_bucket(s.created_at, v_ts_bounds) AS b_idx,
                    COALESCE(SUM(s.total_amount), 0.0000) AS gross_amt,
                    COUNT(*)::integer AS tx_cnt
                FROM public.sales s
                WHERE s.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND s.created_at >= v_from_ts
                  AND s.created_at < v_to_ts_excl
                GROUP BY 1
            ),
            prod_sales AS (
                SELECT
                    si.product_id,
                    SUM(si.quantity) AS net_qty,
                    SUM(si.total_price) AS gross_sales,
                    SUM(si.taxable_amount) AS net_rev_ex
                FROM public.sales s
                JOIN public.sale_items si
                  ON si.organization_id = s.organization_id
                 AND si.sale_id = s.id
                WHERE s.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND s.created_at >= v_from_ts
                  AND s.created_at < v_to_ts_excl
                GROUP BY si.product_id
            ),
            pr_cat AS MATERIALIZED (
                SELECT pr.id, pr.category_id
                FROM public.products pr
                WHERE pr.organization_id = p_org_id
            ),
            prod_num AS MATERIALIZED (
                SELECT
                    ps.product_id,
                    pr.category_id,
                    ps.net_qty,
                    ps.gross_sales,
                    ps.net_rev_ex
                FROM prod_sales ps
                JOIN pr_cat pr ON pr.id = ps.product_id
            ),
            cat_agg AS MATERIALIZED (
                SELECT
                    category_id,
                    SUM(net_qty) AS net_qty,
                    SUM(gross_sales) AS gross_sales,
                    SUM(net_rev_ex) AS net_rev_ex
                FROM prod_num
                GROUP BY category_id
            )
            SELECT
                ROUND(COALESCE((SELECT SUM(gross_amt) FROM sales_bucket_agg), 0.0000), v_decimals),
                COALESCE((SELECT SUM(tx_cnt)::integer FROM sales_bucket_agg), 0),
                ROUND(0.0000, v_decimals),
                0,
                COALESCE((SELECT SUM(net_rev_ex) FROM cat_agg), 0.0000),
                0.0000,
                COALESCE((SELECT jsonb_object_agg(b_idx::text, jsonb_build_object('g', gross_amt, 'c', tx_cnt)) FROM sales_bucket_agg), '{}'::jsonb),
                '{}'::jsonb,
                COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'productId', sub.product_id,
                            'name', pr.name,
                            'sku', pr.sku,
                            'productStatus', pr.status,
                            'categoryName', COALESCE(pc.name, 'Uncategorized'),
                            'netQuantity', to_char(sub.net_qty, 'FM9999999990.0000'),
                            'grossSales', to_char(ROUND(sub.gross_sales, v_decimals), 'FM9999999990.0000'),
                            'returnsAmount', to_char(ROUND(0.0000, v_decimals), 'FM9999999990.0000'),
                            'netSales', to_char(ROUND(sub.gross_sales, v_decimals), 'FM9999999990.0000'),
                            'netRevenueExTax', to_char(ROUND(sub.net_rev_ex, v_decimals), 'FM9999999990.0000')
                        ) ORDER BY sub.gross_sales DESC, sub.net_qty DESC, sub.product_id ASC
                    )
                    FROM (
                        SELECT product_id, category_id, net_qty, gross_sales, net_rev_ex
                        FROM prod_num
                        ORDER BY gross_sales DESC, net_qty DESC, product_id ASC
                        LIMIT 25
                    ) sub
                    JOIN public.products pr
                      ON pr.organization_id = p_org_id
                     AND pr.id = sub.product_id
                    LEFT JOIN public.product_categories pc
                      ON pc.organization_id = p_org_id
                     AND pc.id = sub.category_id
                ), '[]'::jsonb),
                COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'categoryId', COALESCE(ca.category_id::text, 'uncategorized'),
                            'categoryName', COALESCE(pc.name, 'Uncategorized'),
                            'categoryStatus', COALESCE(pc.status, 'active'),
                            'netQuantity', to_char(ca.net_qty, 'FM9999999990.0000'),
                            'grossSales', to_char(ROUND(ca.gross_sales, v_decimals), 'FM9999999990.0000'),
                            'returnsAmount', to_char(ROUND(0.0000, v_decimals), 'FM9999999990.0000'),
                            'netSales', to_char(ROUND(ca.gross_sales, v_decimals), 'FM9999999990.0000'),
                            'netRevenueExTax', to_char(ROUND(ca.net_rev_ex, v_decimals), 'FM9999999990.0000')
                        ) ORDER BY ca.gross_sales DESC, COALESCE(ca.category_id::text, 'uncategorized') ASC
                    )
                    FROM cat_agg ca
                    LEFT JOIN public.product_categories pc
                      ON pc.organization_id = p_org_id
                     AND pc.id = ca.category_id
                ), '[]'::jsonb)
            INTO
                v_gross_sales, v_tx_count, v_returns_amt, v_ret_match_cnt,
                v_sales_ex_amt, v_ret_ex_amt,
                v_sales_b, v_rets_b,
                v_top_products_json, v_cat_json;
        ELSE
            WITH sales_bucket_agg AS (
                SELECT
                    width_bucket(s.created_at, v_ts_bounds) AS b_idx,
                    COALESCE(SUM(s.total_amount), 0.0000) AS gross_amt,
                    COUNT(*)::integer AS tx_cnt
                FROM public.sales s
                WHERE s.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND s.created_at >= v_from_ts
                  AND s.created_at < v_to_ts_excl
                GROUP BY 1
            ),
            rets_bucket_agg AS (
                SELECT
                    width_bucket(sr.created_at, v_ts_bounds) AS b_idx,
                    COALESCE(SUM(sr.total_refund_amount), 0.0000) AS ret_amt,
                    COUNT(*)::integer AS ret_cnt
                FROM public.sale_returns sr
                JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_from_ts
                  AND sr.created_at < v_to_ts_excl
                GROUP BY 1
            ),
            prod_sales AS (
                SELECT
                    si.product_id,
                    SUM(si.quantity) AS qty,
                    SUM(si.total_price) AS gross_amt,
                    SUM(si.taxable_amount) AS ex_tax_amt
                FROM public.sales s
                JOIN public.sale_items si
                  ON si.organization_id = s.organization_id
                 AND si.sale_id = s.id
                WHERE s.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND s.created_at >= v_from_ts
                  AND s.created_at < v_to_ts_excl
                GROUP BY si.product_id
            ),
            prod_rets AS (
                SELECT
                    sri.product_id,
                    SUM(sri.quantity) AS qty,
                    SUM(sri.refund_amount) AS ret_amt,
                    SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) AS ret_ex_tax
                FROM public.sale_returns sr
                JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
                JOIN public.sale_return_items sri ON sri.organization_id = sr.organization_id AND sri.return_id = sr.id
                JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_from_ts
                  AND sr.created_at < v_to_ts_excl
                GROUP BY sri.product_id
            ),
            pr_cat AS MATERIALIZED (
                SELECT pr.id, pr.category_id
                FROM public.products pr
                WHERE pr.organization_id = p_org_id
            ),
            prod_num AS MATERIALIZED (
                SELECT
                    COALESCE(ps.product_id, prt.product_id) AS product_id,
                    pr.category_id,
                    COALESCE(ps.qty, 0.0000) - COALESCE(prt.qty, 0.0000) AS net_qty,
                    COALESCE(ps.gross_amt, 0.0000) AS gross_sales,
                    COALESCE(prt.ret_amt, 0.0000) AS returns_amt,
                    COALESCE(ps.gross_amt, 0.0000) - COALESCE(prt.ret_amt, 0.0000) AS net_sales,
                    COALESCE(ps.ex_tax_amt, 0.0000) - COALESCE(prt.ret_ex_tax, 0.0000) AS net_rev_ex,
                    COALESCE(ps.ex_tax_amt, 0.0000) AS raw_ex_tax_sales,
                    COALESCE(prt.ret_ex_tax, 0.0000) AS raw_ex_tax_rets
                FROM prod_sales ps
                FULL OUTER JOIN prod_rets prt ON prt.product_id = ps.product_id
                JOIN pr_cat pr ON pr.id = COALESCE(ps.product_id, prt.product_id)
            ),
            cat_agg AS MATERIALIZED (
                SELECT
                    category_id,
                    SUM(net_qty) AS net_qty,
                    SUM(gross_sales) AS gross_sales,
                    SUM(returns_amt) AS returns_amt,
                    SUM(net_sales) AS net_sales,
                    SUM(net_rev_ex) AS net_rev_ex,
                    SUM(raw_ex_tax_sales) AS raw_ex_tax_sales,
                    SUM(raw_ex_tax_rets) AS raw_ex_tax_rets
                FROM prod_num
                GROUP BY category_id
            )
            SELECT
                ROUND(COALESCE((SELECT SUM(gross_amt) FROM sales_bucket_agg), 0.0000), v_decimals),
                COALESCE((SELECT SUM(tx_cnt)::integer FROM sales_bucket_agg), 0),
                ROUND(COALESCE((SELECT SUM(ret_amt) FROM rets_bucket_agg), 0.0000), v_decimals),
                COALESCE((SELECT SUM(ret_cnt)::integer FROM rets_bucket_agg), 0),
                COALESCE((SELECT SUM(raw_ex_tax_sales) FROM cat_agg), 0.0000),
                COALESCE((SELECT SUM(raw_ex_tax_rets) FROM cat_agg), 0.0000),
                COALESCE((SELECT jsonb_object_agg(b_idx::text, jsonb_build_object('g', gross_amt, 'c', tx_cnt)) FROM sales_bucket_agg), '{}'::jsonb),
                COALESCE((SELECT jsonb_object_agg(b_idx::text, ret_amt) FROM rets_bucket_agg), '{}'::jsonb),
                COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'productId', sub.product_id,
                            'name', pr.name,
                            'sku', pr.sku,
                            'productStatus', pr.status,
                            'categoryName', COALESCE(pc.name, 'Uncategorized'),
                            'netQuantity', to_char(sub.net_qty, 'FM9999999990.0000'),
                            'grossSales', to_char(ROUND(sub.gross_sales, v_decimals), 'FM9999999990.0000'),
                            'returnsAmount', to_char(ROUND(sub.returns_amt, v_decimals), 'FM9999999990.0000'),
                            'netSales', to_char(ROUND(sub.net_sales, v_decimals), 'FM9999999990.0000'),
                            'netRevenueExTax', to_char(ROUND(sub.net_rev_ex, v_decimals), 'FM9999999990.0000')
                        ) ORDER BY sub.net_sales DESC, sub.net_qty DESC, sub.product_id ASC
                    )
                    FROM (
                        SELECT product_id, category_id, net_qty, gross_sales, returns_amt, net_sales, net_rev_ex
                        FROM prod_num
                        ORDER BY net_sales DESC, net_qty DESC, product_id ASC
                        LIMIT 25
                    ) sub
                    JOIN public.products pr
                      ON pr.organization_id = p_org_id
                     AND pr.id = sub.product_id
                    LEFT JOIN public.product_categories pc
                      ON pc.organization_id = p_org_id
                     AND pc.id = sub.category_id
                ), '[]'::jsonb),
                COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'categoryId', COALESCE(ca.category_id::text, 'uncategorized'),
                            'categoryName', COALESCE(pc.name, 'Uncategorized'),
                            'categoryStatus', COALESCE(pc.status, 'active'),
                            'netQuantity', to_char(ca.net_qty, 'FM9999999990.0000'),
                            'grossSales', to_char(ROUND(ca.gross_sales, v_decimals), 'FM9999999990.0000'),
                            'returnsAmount', to_char(ROUND(ca.returns_amt, v_decimals), 'FM9999999990.0000'),
                            'netSales', to_char(ROUND(ca.net_sales, v_decimals), 'FM9999999990.0000'),
                            'netRevenueExTax', to_char(ROUND(ca.net_rev_ex, v_decimals), 'FM9999999990.0000')
                        ) ORDER BY ca.net_sales DESC, COALESCE(ca.category_id::text, 'uncategorized') ASC
                    )
                    FROM cat_agg ca
                    LEFT JOIN public.product_categories pc
                      ON pc.organization_id = p_org_id
                     AND pc.id = ca.category_id
                ), '[]'::jsonb)
            INTO
                v_gross_sales, v_tx_count, v_returns_amt, v_ret_match_cnt,
                v_sales_ex_amt, v_ret_ex_amt,
                v_sales_b, v_rets_b,
                v_top_products_json, v_cat_json;
        END IF;
    ELSE
    WITH non_voided_sales AS MATERIALIZED (
        SELECT
            s.id,
            s.total_amount,
            width_bucket(s.created_at, v_ts_bounds) AS b_idx
        FROM public.sales s
        WHERE s.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.created_at >= v_from_ts
          AND s.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p
              WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
          AND (v_filter_cat_uuid IS NULL AND NOT v_filter_uncat OR EXISTS (
              SELECT 1
              FROM public.sale_items si
              JOIN public.products pr ON pr.organization_id = si.organization_id AND pr.id = si.product_id
              WHERE si.organization_id = s.organization_id AND si.sale_id = s.id
                AND ((v_filter_uncat AND pr.category_id IS NULL) OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
          ))
    ),
    sales_bucket_agg AS (
        SELECT b_idx, COALESCE(SUM(total_amount), 0.0000) AS gross_amt, COUNT(*)::integer AS tx_cnt
        FROM non_voided_sales
        GROUP BY b_idx
    ),
    matching_returns AS MATERIALIZED (
        SELECT
            sr.id,
            sr.total_refund_amount,
            width_bucket(sr.created_at, v_ts_bounds) AS b_idx
        FROM public.sale_returns sr
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts
          AND sr.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p
              WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
          AND (v_filter_cat_uuid IS NULL AND NOT v_filter_uncat OR EXISTS (
              SELECT 1
              FROM public.sale_return_items sri
              JOIN public.products pr ON pr.organization_id = sri.organization_id AND pr.id = sri.product_id
              WHERE sri.organization_id = sr.organization_id AND sri.return_id = sr.id
                AND ((v_filter_uncat AND pr.category_id IS NULL) OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
          ))
    ),
    rets_bucket_agg AS (
        SELECT b_idx, COALESCE(SUM(total_refund_amount), 0.0000) AS ret_amt
        FROM matching_returns
        GROUP BY b_idx
    ),
    prod_sales AS (
        SELECT
            si.product_id,
            SUM(si.quantity) AS qty,
            SUM(si.total_price) AS gross_amt,
            SUM(si.taxable_amount) AS ex_tax_amt
        FROM non_voided_sales nvs
        JOIN public.sale_items si
          ON si.organization_id = p_org_id
         AND si.sale_id = nvs.id
        GROUP BY si.product_id
    ),
    prod_rets AS (
        SELECT
            sri.product_id,
            SUM(sri.quantity) AS qty,
            SUM(sri.refund_amount) AS ret_amt,
            SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) AS ret_ex_tax
        FROM matching_returns mr
        JOIN public.sale_return_items sri
          ON sri.organization_id = p_org_id
         AND sri.return_id = mr.id
        JOIN public.sale_items si
          ON si.organization_id = p_org_id
         AND si.id = sri.sale_item_id
        GROUP BY sri.product_id
    ),
    pr_cat AS MATERIALIZED (
        SELECT pr.id, pr.category_id
        FROM public.products pr
        WHERE pr.organization_id = p_org_id
    ),
    prod_num AS MATERIALIZED (
        SELECT
            COALESCE(ps.product_id, prt.product_id) AS product_id,
            pr.category_id,
            COALESCE(ps.qty, 0.0000) - COALESCE(prt.qty, 0.0000) AS net_qty,
            COALESCE(ps.gross_amt, 0.0000) AS gross_sales,
            COALESCE(prt.ret_amt, 0.0000) AS returns_amt,
            COALESCE(ps.gross_amt, 0.0000) - COALESCE(prt.ret_amt, 0.0000) AS net_sales,
            COALESCE(ps.ex_tax_amt, 0.0000) - COALESCE(prt.ret_ex_tax, 0.0000) AS net_rev_ex,
            COALESCE(ps.ex_tax_amt, 0.0000) AS raw_ex_tax_sales,
            COALESCE(prt.ret_ex_tax, 0.0000) AS raw_ex_tax_rets
        FROM prod_sales ps
        FULL OUTER JOIN prod_rets prt ON prt.product_id = ps.product_id
        JOIN pr_cat pr ON pr.id = COALESCE(ps.product_id, prt.product_id)
        WHERE (NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
           OR (v_filter_uncat AND pr.category_id IS NULL)
           OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid)
    ),
    cat_agg AS (
        SELECT
            category_id,
            SUM(net_qty) AS net_qty,
            SUM(gross_sales) AS gross_sales,
            SUM(returns_amt) AS returns_amt,
            SUM(net_sales) AS net_sales,
            SUM(net_rev_ex) AS net_rev_ex
        FROM prod_num
        GROUP BY category_id
    )
    SELECT
        ROUND(COALESCE((SELECT SUM(gross_amt) FROM sales_bucket_agg), 0.0000), v_decimals),
        COALESCE((SELECT SUM(tx_cnt)::integer FROM sales_bucket_agg), 0),
        ROUND(COALESCE((SELECT SUM(ret_amt) FROM rets_bucket_agg), 0.0000), v_decimals),
        COALESCE((SELECT COUNT(*)::integer FROM matching_returns), 0),
        COALESCE((SELECT SUM(raw_ex_tax_sales) FROM prod_num), 0.0000),
        COALESCE((SELECT SUM(raw_ex_tax_rets) FROM prod_num), 0.0000),
        COALESCE((SELECT jsonb_object_agg(b_idx::text, jsonb_build_object('g', gross_amt, 'c', tx_cnt)) FROM sales_bucket_agg), '{}'::jsonb),
        COALESCE((SELECT jsonb_object_agg(b_idx::text, ret_amt) FROM rets_bucket_agg), '{}'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'productId', sub.product_id,
                    'name', pr.name,
                    'sku', pr.sku,
                    'productStatus', pr.status,
                    'categoryName', COALESCE(pc.name, 'Uncategorized'),
                    'netQuantity', to_char(sub.net_qty, 'FM9999999990.0000'),
                    'grossSales', to_char(ROUND(sub.gross_sales, v_decimals), 'FM9999999990.0000'),
                    'returnsAmount', to_char(ROUND(sub.returns_amt, v_decimals), 'FM9999999990.0000'),
                    'netSales', to_char(ROUND(sub.net_sales, v_decimals), 'FM9999999990.0000'),
                    'netRevenueExTax', to_char(ROUND(sub.net_rev_ex, v_decimals), 'FM9999999990.0000')
                ) ORDER BY sub.net_sales DESC, sub.net_qty DESC, sub.product_id ASC
            )
            FROM (
                SELECT product_id, category_id, net_qty, gross_sales, returns_amt, net_sales, net_rev_ex
                FROM prod_num
                ORDER BY net_sales DESC, net_qty DESC, product_id ASC
                LIMIT 25
            ) sub
            JOIN public.products pr
              ON pr.organization_id = p_org_id
             AND pr.id = sub.product_id
            LEFT JOIN public.product_categories pc
              ON pc.organization_id = p_org_id
             AND pc.id = sub.category_id
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'categoryId', COALESCE(ca.category_id::text, 'uncategorized'),
                    'categoryName', COALESCE(pc.name, 'Uncategorized'),
                    'categoryStatus', COALESCE(pc.status, 'active'),
                    'netQuantity', to_char(ca.net_qty, 'FM9999999990.0000'),
                    'grossSales', to_char(ROUND(ca.gross_sales, v_decimals), 'FM9999999990.0000'),
                    'returnsAmount', to_char(ROUND(ca.returns_amt, v_decimals), 'FM9999999990.0000'),
                    'netSales', to_char(ROUND(ca.net_sales, v_decimals), 'FM9999999990.0000'),
                    'netRevenueExTax', to_char(ROUND(ca.net_rev_ex, v_decimals), 'FM9999999990.0000')
                ) ORDER BY ca.net_sales DESC, COALESCE(ca.category_id::text, 'uncategorized') ASC
            )
            FROM cat_agg ca
            LEFT JOIN public.product_categories pc
              ON pc.organization_id = p_org_id
             AND pc.id = ca.category_id
        ), '[]'::jsonb)
    INTO
        v_gross_sales, v_tx_count, v_returns_amt, v_ret_match_cnt,
        v_sales_ex_amt, v_ret_ex_amt,
        v_sales_b, v_rets_b,
        v_top_products_json, v_cat_json;
    END IF;

    v_net_sales := ROUND(v_gross_sales - v_returns_amt, v_decimals);
    v_net_rev_ex_tax := ROUND(v_sales_ex_amt - v_ret_ex_amt, v_decimals);
    v_atv := CASE WHEN v_tx_count > 0 THEN ROUND(v_gross_sales / v_tx_count, v_decimals) ELSE ROUND(0.0000, v_decimals) END;

    -- FM-05 Voided Sales in Period (partial voided index)
    SELECT
        COUNT(*)::integer,
        ROUND(COALESCE(SUM(s.total_amount), 0.0000), v_decimals)
    INTO v_void_count, v_void_total
    FROM public.sales s
    WHERE s.organization_id = p_org_id
      AND s.status = 'voided'
      AND s.voided_at >= v_from_ts
      AND s.voided_at < v_to_ts_excl
      AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier);

    -- FM-07 Payments + Active Sales Tender Mix (skips voided_sales anti-join when payments:read absent)
    IF v_has_payments THEN
        WITH voided_sales AS (
            SELECT s.id
            FROM public.sales s
            WHERE s.organization_id = p_org_id
              AND s.status = 'voided'
        ),
        pay_agg AS (
            SELECT
                p.payment_method,
                (vs.id IS NULL) AS is_non_voided,
                COUNT(*)::integer AS cnt,
                SUM(p.amount) AS amt
            FROM public.payments p
            LEFT JOIN voided_sales vs
              ON vs.id = p.sale_id
            WHERE p.organization_id = p_org_id
              AND p.created_at >= v_from_ts
              AND p.created_at < v_to_ts_excl
            GROUP BY p.payment_method, (vs.id IS NULL)
        )
        SELECT
            ROUND(COALESCE(SUM(amt), 0.0000), v_decimals),
            COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'method', pa.payment_method,
                        'paymentCount', pa.cnt,
                        'amount', to_char(ROUND(pa.amt, v_decimals), 'FM9999999990.0000')
                    ) ORDER BY pa.amt DESC, pa.payment_method ASC
                )
                FROM pay_agg pa
                WHERE pa.is_non_voided
            ), '[]'::jsonb)
        INTO v_pos_tenders_all, v_tender_json
        FROM pay_agg;
    ELSE
        SELECT ROUND(COALESCE(SUM(p.amount), 0.0000), v_decimals)
        INTO v_pos_tenders_all
        FROM public.payments p
        WHERE p.organization_id = p_org_id
          AND p.created_at >= v_from_ts
          AND p.created_at < v_to_ts_excl;
        v_tender_json := NULL;
    END IF;

    -- FM-08 Refunds & Breakdown
    WITH ref_agg AS (
        SELECT
            r.refund_method,
            COUNT(*) FILTER (WHERE r.status = 'completed' AND r.updated_at >= v_from_ts AND r.updated_at < v_to_ts_excl)::integer AS comp_cnt,
            COALESCE(SUM(r.amount) FILTER (WHERE r.status = 'completed' AND r.updated_at >= v_from_ts AND r.updated_at < v_to_ts_excl), 0.0000) AS comp_amt,
            COUNT(*) FILTER (WHERE r.status = 'pending')::integer AS pend_cnt,
            COALESCE(SUM(r.amount) FILTER (WHERE r.status = 'pending'), 0.0000) AS pend_amt
        FROM public.refunds r
        WHERE r.organization_id = p_org_id
          AND r.status IN ('completed', 'pending')
        GROUP BY r.refund_method
    )
    SELECT
        ROUND(COALESCE(SUM(comp_amt), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(pend_amt), 0.0000), v_decimals),
        CASE WHEN v_has_refunds THEN
            COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'method', ra.refund_method,
                        'completedCount', ra.comp_cnt,
                        'completedAmount', to_char(ROUND(ra.comp_amt, v_decimals), 'FM9999999990.0000'),
                        'pendingCount', ra.pend_cnt,
                        'pendingAmount', to_char(ROUND(ra.pend_amt, v_decimals), 'FM9999999990.0000')
                    ) ORDER BY ra.comp_amt DESC, ra.refund_method ASC
                )
                FROM ref_agg ra
            ), '[]'::jsonb)
        ELSE NULL END
    INTO v_comp_refunds, v_pend_refunds, v_refund_json
    FROM ref_agg;

    v_pos_net_coll := ROUND(v_pos_tenders_all - v_comp_refunds, v_decimals);

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'bucketKey', rb.b_key,
            'bucketLabel', rb.b_label,
            'grossSales', to_char(ROUND(COALESCE(((v_sales_b -> rb.b_idx::text)->>'g')::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
            'returns', to_char(ROUND(COALESCE((v_rets_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
            'netSales', to_char(ROUND(
                COALESCE(((v_sales_b -> rb.b_idx::text)->>'g')::numeric, 0.0000)
                - COALESCE((v_rets_b ->> rb.b_idx::text)::numeric, 0.0000),
                v_decimals
            ), 'FM9999999990.0000'),
            'transactionCount', COALESCE(((v_sales_b -> rb.b_idx::text)->>'c')::integer, 0)
        )
        ORDER BY rb.b_idx ASC
    ), '[]'::jsonb)
    INTO v_trend_json
    FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx);

    IF v_filter_cashier IS NULL AND v_filter_status IS NULL AND v_filter_method IS NULL THEN
        IF v_filter_cat_uuid IS NULL AND NOT v_filter_uncat THEN
            SELECT COUNT(*)::integer INTO v_void_created_cnt
            FROM public.sales s
            WHERE s.organization_id = p_org_id
              AND s.status = 'voided'
              AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl;
            v_total_count := v_tx_count + v_void_created_cnt + v_ret_match_cnt;
        ELSE
            v_total_count := (
                SELECT COUNT(*)::integer
                FROM public.sales s
                WHERE s.organization_id = p_org_id
                  AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
            ) + (
                SELECT COUNT(*)::integer
                FROM public.sale_returns sr
                JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
            );
        END IF;

        IF v_sort_by = 'created_at' AND v_sort_dir = 'desc' THEN
            WITH top_sales AS (
                SELECT s.id, 'sale'::text AS row_type, s.sale_number AS doc_number, s.created_at, s.customer_id, s.status, s.total_amount AS amount
                FROM public.sales s
                WHERE s.organization_id = p_org_id AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
                ORDER BY s.created_at DESC, s.id DESC
                LIMIT v_top_k
            ),
            top_returns AS (
                SELECT sr.id, 'return'::text AS row_type, sr.return_number AS doc_number, sr.created_at, s.customer_id, 'returned'::text AS status, -sr.total_refund_amount AS amount
                FROM public.sale_returns sr
                JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
                WHERE v_has_returns AND sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
                ORDER BY sr.created_at DESC, sr.id DESC
                LIMIT v_top_k
            ),
            merged_page AS (
                SELECT * FROM (SELECT * FROM top_sales UNION ALL SELECT * FROM top_returns) u
                ORDER BY created_at DESC, id DESC
                LIMIT v_page_size OFFSET v_offset
            ),
            merged_ordered AS (SELECT mp.*, row_number() OVER () AS seq FROM merged_page mp)
            SELECT COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', mo.id, 'rowType', mo.row_type, 'documentNumber', mo.doc_number,
                        'createdAt', to_char(mo.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                        'customerName', COALESCE(c.name, 'Walk-in Customer'), 'status', mo.status,
                        'amount', to_char(ROUND(mo.amount, v_decimals), 'FM9999999990.0000')
                    ) ORDER BY mo.seq ASC
                )
                FROM merged_ordered mo
                LEFT JOIN public.customers c ON c.organization_id = p_org_id AND c.id = mo.customer_id
            ), '[]'::jsonb)
            INTO v_rows_json;
        ELSIF v_sort_by = 'created_at' AND v_sort_dir = 'asc' THEN
            WITH top_sales AS (
                SELECT s.id, 'sale'::text AS row_type, s.sale_number AS doc_number, s.created_at, s.customer_id, s.status, s.total_amount AS amount
                FROM public.sales s
                WHERE s.organization_id = p_org_id AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
                ORDER BY s.created_at ASC, s.id DESC
                LIMIT v_top_k
            ),
            top_returns AS (
                SELECT sr.id, 'return'::text AS row_type, sr.return_number AS doc_number, sr.created_at, s.customer_id, 'returned'::text AS status, -sr.total_refund_amount AS amount
                FROM public.sale_returns sr
                JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
                WHERE v_has_returns AND sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
                ORDER BY sr.created_at ASC, sr.id DESC
                LIMIT v_top_k
            ),
            merged_page AS (
                SELECT * FROM (SELECT * FROM top_sales UNION ALL SELECT * FROM top_returns) u
                ORDER BY created_at ASC, id DESC
                LIMIT v_page_size OFFSET v_offset
            ),
            merged_ordered AS (SELECT mp.*, row_number() OVER () AS seq FROM merged_page mp)
            SELECT COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', mo.id, 'rowType', mo.row_type, 'documentNumber', mo.doc_number,
                        'createdAt', to_char(mo.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                        'customerName', COALESCE(c.name, 'Walk-in Customer'), 'status', mo.status,
                        'amount', to_char(ROUND(mo.amount, v_decimals), 'FM9999999990.0000')
                    ) ORDER BY mo.seq ASC
                )
                FROM merged_ordered mo
                LEFT JOIN public.customers c ON c.organization_id = p_org_id AND c.id = mo.customer_id
            ), '[]'::jsonb)
            INTO v_rows_json;
        ELSE
            WITH top_sales AS (
                SELECT s.id, 'sale'::text AS row_type, s.sale_number AS doc_number, s.created_at, s.customer_id, s.status, s.total_amount AS amount
                FROM public.sales s
                WHERE s.organization_id = p_org_id AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
                ORDER BY
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN s.total_amount END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN s.total_amount END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN s.sale_number END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN s.sale_number END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'asc' THEN s.status END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'desc' THEN s.status END DESC NULLS LAST,
                    s.created_at DESC, s.id DESC
                LIMIT v_top_k
            ),
            top_returns AS (
                SELECT sr.id, 'return'::text AS row_type, sr.return_number AS doc_number, sr.created_at, s.customer_id, 'returned'::text AS status, -sr.total_refund_amount AS amount
                FROM public.sale_returns sr
                JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
                WHERE v_has_returns AND sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
                ORDER BY
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN -sr.total_refund_amount END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN -sr.total_refund_amount END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN sr.return_number END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN sr.return_number END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'asc' THEN 'returned'::text END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'desc' THEN 'returned'::text END DESC NULLS LAST,
                    sr.created_at DESC, sr.id DESC
                LIMIT v_top_k
            ),
            merged_page AS (
                SELECT * FROM (SELECT * FROM top_sales UNION ALL SELECT * FROM top_returns) u
                ORDER BY
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN amount END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN amount END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN doc_number END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN doc_number END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'asc' THEN status END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'desc' THEN status END DESC NULLS LAST,
                    created_at DESC, id DESC
                LIMIT v_page_size OFFSET v_offset
            ),
            merged_ordered AS (SELECT mp.*, row_number() OVER () AS seq FROM merged_page mp)
            SELECT COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', mo.id, 'rowType', mo.row_type, 'documentNumber', mo.doc_number,
                        'createdAt', to_char(mo.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                        'customerName', COALESCE(c.name, 'Walk-in Customer'), 'status', mo.status,
                        'amount', to_char(ROUND(mo.amount, v_decimals), 'FM9999999990.0000')
                    ) ORDER BY mo.seq ASC
                )
                FROM merged_ordered mo
                LEFT JOIN public.customers c ON c.organization_id = p_org_id AND c.id = mo.customer_id
            ), '[]'::jsonb)
            INTO v_rows_json;
        END IF;
    ELSE
        WITH ledger_cnt AS (
            SELECT
                (
                    SELECT COUNT(*)::integer
                    FROM public.sales s
                    WHERE s.organization_id = p_org_id
                      AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
                      AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
                      AND (v_filter_status IS NULL OR s.status = v_filter_status)
                      AND (v_filter_method IS NULL OR EXISTS (
                          SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
                      ))
                ) + (
                    SELECT COUNT(*)::integer
                    FROM public.sale_returns sr
                    JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
                    WHERE sr.organization_id = p_org_id
                      AND s.status <> 'voided'
                      AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
                      AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
                      AND (v_filter_status IS NULL OR s.status = v_filter_status)
                ) AS total_cnt
        ),
        top_sales AS (
            SELECT s.id, 'sale'::text AS row_type, s.sale_number AS doc_number, s.created_at, s.customer_id, s.status, s.total_amount AS amount
            FROM public.sales s
            WHERE s.organization_id = p_org_id
              AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
              AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
              AND (v_filter_status IS NULL OR s.status = v_filter_status)
              AND (v_filter_method IS NULL OR EXISTS (
                  SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
              ))
            ORDER BY
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'asc' THEN s.created_at END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'desc' THEN s.created_at END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN s.total_amount END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN s.total_amount END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN s.sale_number END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN s.sale_number END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'asc' THEN s.status END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'desc' THEN s.status END DESC NULLS LAST,
                s.created_at DESC, s.id DESC
            LIMIT v_top_k
        ),
        top_returns AS (
            SELECT sr.id, 'return'::text AS row_type, sr.return_number AS doc_number, sr.created_at, s.customer_id, 'returned'::text AS status, -sr.total_refund_amount AS amount
            FROM public.sale_returns sr
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            WHERE sr.organization_id = p_org_id
              AND s.status <> 'voided'
              AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
              AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
              AND (v_filter_status IS NULL OR s.status = v_filter_status)
            ORDER BY
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'asc' THEN sr.created_at END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'desc' THEN sr.created_at END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN -sr.total_refund_amount END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN -sr.total_refund_amount END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN sr.return_number END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN sr.return_number END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'asc' THEN 'returned'::text END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'desc' THEN 'returned'::text END DESC NULLS LAST,
                sr.created_at DESC, sr.id DESC
            LIMIT v_top_k
        ),
        merged_page AS (
            SELECT * FROM (SELECT * FROM top_sales UNION ALL SELECT * FROM top_returns) u
            ORDER BY
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'asc' THEN created_at END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'desc' THEN created_at END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN amount END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN amount END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN doc_number END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN doc_number END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'asc' THEN status END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'desc' THEN status END DESC NULLS LAST,
                created_at DESC, id DESC
            LIMIT v_page_size OFFSET v_offset
        ),
        merged_ordered AS (SELECT mp.*, row_number() OVER () AS seq FROM merged_page mp)
        SELECT
            lc.total_cnt,
            COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', mo.id, 'rowType', mo.row_type, 'documentNumber', mo.doc_number,
                        'createdAt', to_char(mo.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                        'customerName', COALESCE(c.name, 'Walk-in Customer'), 'status', mo.status,
                        'amount', to_char(ROUND(mo.amount, v_decimals), 'FM9999999990.0000')
                    ) ORDER BY mo.seq ASC
                )
                FROM merged_ordered mo
                LEFT JOIN public.customers c ON c.organization_id = p_org_id AND c.id = mo.customer_id
            ), '[]'::jsonb)
        INTO v_total_count, v_rows_json
        FROM ledger_cnt lc;
    END IF;

    RETURN jsonb_build_object(
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'granularity', v_granularity,
        'summary', jsonb_build_object(
            'posGrossSales', to_char(v_gross_sales, 'FM9999999990.0000'),
            'posReturns', to_char(v_returns_amt, 'FM9999999990.0000'),
            'posNetSales', to_char(v_net_sales, 'FM9999999990.0000'),
            'posNetRevenueExTax', to_char(v_net_rev_ex_tax, 'FM9999999990.0000'),
            'voidedCount', v_void_count,
            'voidedAmount', to_char(v_void_total, 'FM9999999990.0000'),
            'transactionCount', v_tx_count,
            'averageTransactionValue', to_char(v_atv, 'FM9999999990.0000'),
            'posNetCollections', to_char(v_pos_net_coll, 'FM9999999990.0000'),
            'pendingRefundObligations', to_char(v_pend_refunds, 'FM9999999990.0000')
        ),
        'trendSeries', v_trend_json,
        'tenderMix', v_tender_json,
        'refundsByMethod', v_refund_json,
        'topProducts', v_top_products_json,
        'categoryBreakdown', v_cat_json,
        'rows', v_rows_json,
        'totalCount', v_total_count,
        'page', v_page,
        'pageSize', v_page_size
    );
END;
$$;

-- ============================================================================
-- Part 2 (4/7): public.get_dashboard_overview (Workstream D1)
-- Consolidates Block 4 inventory + low-stock alerts into a single inv_base
-- pass (eliminates duplicate inventory+products scan) while keeping full SQL
-- contract & permission gating intact.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_dashboard_overview(
    p_org_id    UUID,
    p_from_date DATE,
    p_to_date   DATE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 4
SET parallel_setup_cost = 10
SET parallel_tuple_cost = 0.001
SET min_parallel_table_scan_size = '4MB'
SET min_parallel_index_scan_size = '4MB'
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_org               RECORD;
    v_role              public.app_role;
    v_tz                TEXT;
    v_org_today         DATE;
    v_decimals          INTEGER;
    v_days              INTEGER;
    v_prev_from         DATE;
    v_prev_to           DATE;
    v_from_ts           TIMESTAMPTZ;
    v_to_ts_excl        TIMESTAMPTZ;
    v_prev_from_ts      TIMESTAMPTZ;
    v_prev_to_ts_excl   TIMESTAMPTZ;
    v_granularity       TEXT;

    v_has_fin           BOOLEAN;
    v_has_reports       BOOLEAN;
    v_has_sales         BOOLEAN;
    v_has_prof          BOOLEAN;
    v_has_inv           BOOLEAN;
    v_has_inv_val       BOOLEAN;
    v_has_cust          BOOLEAN;
    v_has_refunds       BOOLEAN;
    v_has_inv_alerts    BOOLEAN;
    v_need_pos          BOOLEAN;
    v_need_trend        BOOLEAN;

    v_pos_gross_curr        NUMERIC := 0;
    v_pos_gross_prev        NUMERIC := 0;
    v_pos_ret_curr          NUMERIC := 0;
    v_pos_ret_prev          NUMERIC := 0;
    v_pos_net_curr          NUMERIC := 0;
    v_pos_net_prev          NUMERIC := 0;
    v_tx_count_curr         INTEGER := 0;
    v_tx_count_prev         INTEGER := 0;
    v_atv_curr              NUMERIC := 0;
    v_atv_prev              NUMERIC := 0;
    v_void_count_curr       INTEGER := 0;
    v_void_count_prev       INTEGER := 0;
    v_void_amt_curr         NUMERIC := 0;
    v_void_amt_prev         NUMERIC := 0;

    v_pos_taxable_curr      NUMERIC := 0;
    v_pos_taxable_prev      NUMERIC := 0;
    v_pos_ret_ex_curr       NUMERIC := 0;
    v_pos_ret_ex_prev       NUMERIC := 0;
    v_pos_net_rev_curr      NUMERIC := 0;
    v_pos_net_rev_prev      NUMERIC := 0;
    v_inv_rev_ex_curr       NUMERIC := 0;
    v_inv_rev_ex_prev       NUMERIC := 0;
    v_inv_gross_curr        NUMERIC := 0;
    v_inv_gross_prev        NUMERIC := 0;
    v_comb_rev_curr         NUMERIC := 0;
    v_comb_rev_prev         NUMERIC := 0;
    v_pos_tenders_curr      NUMERIC := 0;
    v_pos_tenders_prev      NUMERIC := 0;
    v_pos_comp_ref_curr     NUMERIC := 0;
    v_pos_comp_ref_prev     NUMERIC := 0;
    v_pos_coll_curr         NUMERIC := 0;
    v_pos_coll_prev         NUMERIC := 0;
    v_inv_pay_curr          NUMERIC := 0;
    v_inv_pay_prev          NUMERIC := 0;
    v_cash_coll_curr        NUMERIC := 0;
    v_cash_coll_prev        NUMERIC := 0;

    v_exp_curr_total        NUMERIC := 0;
    v_exp_curr_paid         NUMERIC := 0;
    v_exp_curr_unpaid       NUMERIC := 0;
    v_exp_curr_net          NUMERIC := 0;
    v_exp_curr_tax          NUMERIC := 0;
    v_exp_prev_total        NUMERIC := 0;

    v_open_cnt              INTEGER := 0;
    v_open_bal              NUMERIC := 0;
    v_overdue_cnt           INTEGER := 0;
    v_overdue_bal           NUMERIC := 0;

    v_costed_sale_rev_curr  NUMERIC := 0;
    v_costed_sale_rev_prev  NUMERIC := 0;
    v_costed_ret_rev_curr   NUMERIC := 0;
    v_costed_ret_rev_prev   NUMERIC := 0;
    v_out_cogs_curr         NUMERIC := 0;
    v_out_cogs_prev         NUMERIC := 0;
    v_restock_cogs_curr     NUMERIC := 0;
    v_restock_cogs_prev     NUMERIC := 0;
    v_costed_rev_curr       NUMERIC := 0;
    v_costed_rev_prev       NUMERIC := 0;
    v_pos_cogs_curr         NUMERIC := 0;
    v_pos_cogs_prev         NUMERIC := 0;
    v_pos_gp_curr           NUMERIC := 0;
    v_pos_gp_prev           NUMERIC := 0;
    v_pos_gp_margin_curr    NUMERIC := NULL;
    v_uncosted_rev_curr     NUMERIC := 0;
    v_uncosted_sales_curr   INTEGER := 0;
    v_uncosted_ret_curr     INTEGER := 0;
    v_uncosted_s_lines      INTEGER := 0;
    v_uncosted_r_lines      INTEGER := 0;

    v_b_dates               DATE[];
    v_b_keys                TEXT[];
    v_b_labels              TEXT[];
    v_ts_bounds             TIMESTAMPTZ[];
    v_date_bounds           DATE[];

    v_pos_gross_b           JSONB := '{}'::jsonb;
    v_pos_ret_b             JSONB := '{}'::jsonb;
    v_pos_ex_sales_b        JSONB := '{}'::jsonb;
    v_pos_ex_ret_b          JSONB := '{}'::jsonb;
    v_inv_ex_b              JSONB := '{}'::jsonb;
    v_pos_tenders_b         JSONB := '{}'::jsonb;
    v_pos_refunds_b         JSONB := '{}'::jsonb;
    v_inv_pay_b             JSONB := '{}'::jsonb;
    v_exp_b                 JSONB := '{}'::jsonb;

    v_financial_json        JSONB := NULL;
    v_sales_json            JSONB := NULL;
    v_profitability_json    JSONB := NULL;
    v_inventory_json        JSONB := NULL;
    v_customers_json        JSONB := NULL;
    v_pending_ref_json      JSONB := NULL;
    v_trend_json            JSONB := NULL;
    v_overdue_alerts_json   JSONB := NULL;
    v_recent_sales_json     JSONB := NULL;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, name, slug, business_type, country, currency, timezone
    INTO v_org
    FROM public.organizations
    WHERE id = p_org_id
      AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    SELECT m.role
    INTO v_role
    FROM public.organization_memberships m
    WHERE m.organization_id = p_org_id
      AND m.user_id = v_uid
      AND m.status = 'active';
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT public.check_user_permission(p_org_id, v_uid, 'dashboard:read') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_org_today := (now() AT TIME ZONE v_tz)::DATE;
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_days := (p_to_date - p_from_date) + 1;
    v_prev_from := p_from_date - v_days;
    v_prev_to := p_from_date - 1;

    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_prev_from_ts := (v_prev_from::timestamp AT TIME ZONE v_tz);
    v_prev_to_ts_excl := ((v_prev_to + 1)::timestamp AT TIME ZONE v_tz);

    v_granularity := CASE
        WHEN v_days <= 31 THEN 'daily'
        WHEN v_days <= 180 THEN 'weekly'
        ELSE 'monthly'
    END;

    v_has_fin := public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read');
    v_has_reports := public.check_user_permission(p_org_id, v_uid, 'reports:read');
    v_has_sales := public.check_user_permission(p_org_id, v_uid, 'sales:read');
    v_has_prof := public.check_user_permission(p_org_id, v_uid, 'analytics:profitability')
                  AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
                  AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost')
                  AND v_has_sales;
    v_has_inv := public.check_user_permission(p_org_id, v_uid, 'inventory:read');
    v_has_inv_val := v_has_inv
                     AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
                     AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost');
    v_has_cust := public.check_user_permission(p_org_id, v_uid, 'customers:read');
    v_has_refunds := v_has_reports AND public.check_user_permission(p_org_id, v_uid, 'refunds:read');
    v_has_inv_alerts := public.check_user_permission(p_org_id, v_uid, 'invoices:read');

    v_need_pos := v_has_fin OR (v_has_reports AND v_has_sales) OR v_has_prof;
    v_need_trend := v_has_reports AND (v_has_sales OR v_has_fin);

    IF v_need_trend THEN
        SELECT
            array_agg(d::date ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END ORDER BY d),
            array_agg((d::date::timestamp AT TIME ZONE v_tz) ORDER BY d) || v_to_ts_excl,
            array_agg(d::date ORDER BY d) || (p_to_date + 1)
        INTO v_b_dates, v_b_keys, v_b_labels, v_ts_bounds, v_date_bounds
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d;
    END IF;

    IF v_need_pos THEN
        WITH sales_stats AS (
            SELECT
                (s.created_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND s.created_at >= v_from_ts
                     THEN width_bucket(s.created_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(s.total_amount) AS gross_amt,
                COUNT(*)::integer AS tx_cnt
            FROM public.sales s
            WHERE s.organization_id = p_org_id
              AND s.status IN ('completed', 'partially_returned', 'returned')
              AND s.created_at >= v_prev_from_ts
              AND s.created_at < v_to_ts_excl
            GROUP BY 1, 2
        ),
        sale_agg AS (
            SELECT
                SUM(gross_amt) FILTER (WHERE is_curr) AS gross_curr,
                SUM(gross_amt) FILTER (WHERE NOT is_curr) AS gross_prev,
                SUM(tx_cnt) FILTER (WHERE is_curr)::integer AS tx_curr,
                SUM(tx_cnt) FILTER (WHERE NOT is_curr)::integer AS tx_prev
            FROM sales_stats
        ),
        sale_bucket_agg AS (
            SELECT b_idx, COALESCE(SUM(gross_amt), 0.0000) AS amt
            FROM sales_stats
            WHERE v_need_trend AND b_idx > 0
            GROUP BY b_idx
        ),
        si_bucket_agg AS (
            SELECT
                (s.created_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND v_has_fin AND s.created_at >= v_from_ts
                     THEN width_bucket(s.created_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                COALESCE(SUM(si.taxable_amount), 0.0000) AS taxable_amt,
                COALESCE(SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS costed_rev,
                COALESCE(SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS out_cogs,
                COUNT(*) FILTER (WHERE si.unit_cost IS NULL AND s.created_at >= v_from_ts)::integer AS uncosted_line_cnt
            FROM public.sales s
            JOIN public.sale_items si
              ON si.organization_id = s.organization_id
             AND si.sale_id = s.id
            WHERE (v_has_fin OR v_has_prof)
              AND s.organization_id = p_org_id
              AND s.status IN ('completed', 'partially_returned', 'returned')
              AND s.created_at >= v_prev_from_ts
              AND s.created_at < v_to_ts_excl
            GROUP BY 1, 2
        ),
        si_totals AS (
            SELECT
                COALESCE(SUM(taxable_amt) FILTER (WHERE is_curr), 0.0000) AS curr_taxable,
                COALESCE(SUM(taxable_amt) FILTER (WHERE NOT is_curr), 0.0000) AS prev_taxable,
                COALESCE(SUM(costed_rev) FILTER (WHERE is_curr), 0.0000) AS curr_costed_rev,
                COALESCE(SUM(costed_rev) FILTER (WHERE NOT is_curr), 0.0000) AS prev_costed_rev,
                COALESCE(SUM(out_cogs) FILTER (WHERE is_curr), 0.0000) AS curr_out_cogs,
                COALESCE(SUM(out_cogs) FILTER (WHERE NOT is_curr), 0.0000) AS prev_out_cogs,
                COALESCE(SUM(uncosted_line_cnt), 0)::integer AS uncosted_lines
            FROM si_bucket_agg
        )
        SELECT
            ROUND(COALESCE(sa.gross_curr, 0.0000), v_decimals),
            ROUND(COALESCE(sa.gross_prev, 0.0000), v_decimals),
            COALESCE(sa.tx_curr, 0),
            COALESCE(sa.tx_prev, 0),
            st.curr_taxable,
            st.prev_taxable,
            st.curr_costed_rev,
            st.prev_costed_rev,
            st.curr_out_cogs,
            st.prev_out_cogs,
            st.uncosted_lines,
            COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM sale_bucket_agg), '{}'::jsonb),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, ex_amt) FROM (
                SELECT b_idx, SUM(taxable_amt) AS ex_amt
                FROM si_bucket_agg WHERE v_need_trend AND v_has_fin AND b_idx > 0
                GROUP BY b_idx
            ) sub), '{}'::jsonb)
        INTO
            v_pos_gross_curr, v_pos_gross_prev, v_tx_count_curr, v_tx_count_prev,
            v_pos_taxable_curr, v_pos_taxable_prev,
            v_costed_sale_rev_curr, v_costed_sale_rev_prev,
            v_out_cogs_curr, v_out_cogs_prev, v_uncosted_s_lines,
            v_pos_gross_b, v_pos_ex_sales_b
        FROM sale_agg sa, si_totals st;

        IF v_has_prof AND v_uncosted_s_lines > 0 THEN
            SELECT COUNT(DISTINCT si.sale_id)::integer
            INTO v_uncosted_sales_curr
            FROM public.sales s
            JOIN public.sale_items si
              ON si.organization_id = s.organization_id
             AND si.sale_id = s.id
            WHERE s.organization_id = p_org_id
              AND s.status IN ('completed', 'partially_returned', 'returned')
              AND s.created_at >= v_from_ts
              AND s.created_at < v_to_ts_excl
              AND si.unit_cost IS NULL;
        ELSE
            v_uncosted_sales_curr := 0;
        END IF;

        SELECT
            COUNT(*) FILTER (WHERE s.voided_at >= v_from_ts AND s.voided_at < v_to_ts_excl)::integer,
            COUNT(*) FILTER (WHERE s.voided_at >= v_prev_from_ts AND s.voided_at < v_prev_to_ts_excl)::integer,
            ROUND(COALESCE(SUM(s.total_amount) FILTER (WHERE s.voided_at >= v_from_ts AND s.voided_at < v_to_ts_excl), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(s.total_amount) FILTER (WHERE s.voided_at >= v_prev_from_ts AND s.voided_at < v_prev_to_ts_excl), 0.0000), v_decimals)
        INTO v_void_count_curr, v_void_count_prev, v_void_amt_curr, v_void_amt_prev
        FROM public.sales s
        WHERE s.organization_id = p_org_id
          AND s.status = 'voided'
          AND s.voided_at >= v_prev_from_ts
          AND s.voided_at < v_to_ts_excl;

        IF EXISTS (
            SELECT 1 FROM public.sale_returns sr
            WHERE sr.organization_id = p_org_id
              AND sr.created_at >= v_prev_from_ts
              AND sr.created_at < v_to_ts_excl
        ) THEN
            WITH base_rets AS MATERIALIZED (
                SELECT
                    sr.id,
                    sr.total_refund_amount,
                    (sr.created_at >= v_from_ts) AS is_curr,
                    CASE WHEN v_need_trend AND sr.created_at >= v_from_ts
                         THEN width_bucket(sr.created_at, v_ts_bounds)
                         ELSE 0
                    END AS b_idx
                FROM public.sale_returns sr
                JOIN public.sales s
                  ON s.organization_id = sr.organization_id
                 AND s.id = sr.sale_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_prev_from_ts
                  AND sr.created_at < v_to_ts_excl
            ),
            ret_agg AS (
                SELECT
                    SUM(total_refund_amount) FILTER (WHERE is_curr) AS ret_curr,
                    SUM(total_refund_amount) FILTER (WHERE NOT is_curr) AS ret_prev
                FROM base_rets
            ),
            ret_bucket_agg AS (
                SELECT b_idx, COALESCE(SUM(total_refund_amount), 0.0000) AS amt
                FROM base_rets
                WHERE v_need_trend AND b_idx > 0
                GROUP BY b_idx
            ),
            sri_bucket_agg AS (
                SELECT
                    br.is_curr,
                    br.b_idx,
                    COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END), 0.0000) AS ret_ex,
                    COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS costed_ret_ex,
                    COALESCE(SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE), 0.0000) AS restock_cogs,
                    COUNT(*) FILTER (WHERE si.unit_cost IS NULL AND br.is_curr)::integer AS uncosted_ret_lines
                FROM base_rets br
                JOIN public.sale_return_items sri
                  ON sri.organization_id = p_org_id
                 AND sri.return_id = br.id
                JOIN public.sale_items si
                  ON si.organization_id = p_org_id
                 AND si.id = sri.sale_item_id
                WHERE v_has_fin OR v_has_prof
                GROUP BY br.is_curr, br.b_idx
            ),
            sri_totals AS (
                SELECT
                    COALESCE(SUM(ret_ex) FILTER (WHERE is_curr), 0.0000) AS curr_ret_ex,
                    COALESCE(SUM(ret_ex) FILTER (WHERE NOT is_curr), 0.0000) AS prev_ret_ex,
                    COALESCE(SUM(costed_ret_ex) FILTER (WHERE is_curr), 0.0000) AS curr_costed_ret,
                    COALESCE(SUM(costed_ret_ex) FILTER (WHERE NOT is_curr), 0.0000) AS prev_costed_ret,
                    COALESCE(SUM(restock_cogs) FILTER (WHERE is_curr), 0.0000) AS curr_restock,
                    COALESCE(SUM(restock_cogs) FILTER (WHERE NOT is_curr), 0.0000) AS prev_restock,
                    COALESCE(SUM(uncosted_ret_lines), 0)::integer AS uncosted_lines
                FROM sri_bucket_agg
            )
            SELECT
                ROUND(COALESCE(ra.ret_curr, 0.0000), v_decimals),
                ROUND(COALESCE(ra.ret_prev, 0.0000), v_decimals),
                st.curr_ret_ex,
                st.prev_ret_ex,
                st.curr_costed_ret,
                st.prev_costed_ret,
                st.curr_restock,
                st.prev_restock,
                st.uncosted_lines,
                COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM ret_bucket_agg), '{}'::jsonb),
                COALESCE((SELECT jsonb_object_agg(b_idx::text, ex_amt) FROM (
                    SELECT b_idx, SUM(ret_ex) AS ex_amt
                    FROM sri_bucket_agg WHERE v_need_trend AND v_has_fin AND b_idx > 0
                    GROUP BY b_idx
                ) sub), '{}'::jsonb)
            INTO
                v_pos_ret_curr, v_pos_ret_prev,
                v_pos_ret_ex_curr, v_pos_ret_ex_prev,
                v_costed_ret_rev_curr, v_costed_ret_rev_prev,
                v_restock_cogs_curr, v_restock_cogs_prev,
                v_uncosted_r_lines,
                v_pos_ret_b, v_pos_ex_ret_b
            FROM ret_agg ra, sri_totals st;

            IF v_has_prof AND v_uncosted_r_lines > 0 THEN
                SELECT COUNT(DISTINCT sr.id)::integer
                INTO v_uncosted_ret_curr
                FROM public.sale_returns sr
                JOIN public.sales s
                  ON s.organization_id = sr.organization_id
                 AND s.id = sr.sale_id
                JOIN public.sale_return_items sri
                  ON sri.organization_id = sr.organization_id
                 AND sri.return_id = sr.id
                JOIN public.sale_items si
                  ON si.organization_id = sri.organization_id
                 AND si.id = sri.sale_item_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_from_ts
                  AND sr.created_at < v_to_ts_excl
                  AND si.unit_cost IS NULL;
            ELSE
                v_uncosted_ret_curr := 0;
            END IF;
        ELSE
            v_pos_ret_curr := ROUND(0.0000, v_decimals);
            v_pos_ret_prev := ROUND(0.0000, v_decimals);
            v_pos_ret_ex_curr := 0;
            v_pos_ret_ex_prev := 0;
            v_costed_ret_rev_curr := 0;
            v_costed_ret_rev_prev := 0;
            v_restock_cogs_curr := 0;
            v_restock_cogs_prev := 0;
            v_uncosted_ret_curr := 0;
            v_pos_ret_b := '{}'::jsonb;
            v_pos_ex_ret_b := '{}'::jsonb;
        END IF;

        v_pos_net_curr := ROUND(v_pos_gross_curr - v_pos_ret_curr, v_decimals);
        v_pos_net_prev := ROUND(v_pos_gross_prev - v_pos_ret_prev, v_decimals);
        v_atv_curr := CASE WHEN v_tx_count_curr > 0 THEN ROUND(v_pos_gross_curr / v_tx_count_curr, v_decimals) ELSE ROUND(0.0000, v_decimals) END;
        v_atv_prev := CASE WHEN v_tx_count_prev > 0 THEN ROUND(v_pos_gross_prev / v_tx_count_prev, v_decimals) ELSE ROUND(0.0000, v_decimals) END;
        v_pos_net_rev_curr := ROUND(v_pos_taxable_curr - v_pos_ret_ex_curr, v_decimals);
        v_pos_net_rev_prev := ROUND(v_pos_taxable_prev - v_pos_ret_ex_prev, v_decimals);
    END IF;

    IF v_has_reports AND v_has_sales THEN
        v_sales_json := jsonb_build_object(
            'posGrossSales', jsonb_build_object(
                'current', to_char(v_pos_gross_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_gross_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_gross_curr - v_pos_gross_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_gross_prev <> 0 THEN ROUND(((v_pos_gross_curr - v_pos_gross_prev) / ABS(v_pos_gross_prev)) * 100, 1) ELSE NULL END
            ),
            'posReturns', jsonb_build_object(
                'current', to_char(v_pos_ret_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_ret_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_ret_curr - v_pos_ret_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_ret_prev <> 0 THEN ROUND(((v_pos_ret_curr - v_pos_ret_prev) / ABS(v_pos_ret_prev)) * 100, 1) ELSE NULL END
            ),
            'posNetSales', jsonb_build_object(
                'current', to_char(v_pos_net_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_net_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_net_curr - v_pos_net_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_net_prev <> 0 THEN ROUND(((v_pos_net_curr - v_pos_net_prev) / ABS(v_pos_net_prev)) * 100, 1) ELSE NULL END
            ),
            'transactionCount', jsonb_build_object(
                'current', v_tx_count_curr,
                'previous', v_tx_count_prev,
                'delta', (v_tx_count_curr - v_tx_count_prev),
                'pctChange', CASE WHEN v_tx_count_prev <> 0 THEN ROUND(((v_tx_count_curr - v_tx_count_prev)::numeric / ABS(v_tx_count_prev)) * 100, 1) ELSE NULL END
            ),
            'averageTransactionValue', jsonb_build_object(
                'current', to_char(v_atv_curr, 'FM9999999990.0000'),
                'previous', to_char(v_atv_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_atv_curr - v_atv_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_atv_prev <> 0 THEN ROUND(((v_atv_curr - v_atv_prev) / ABS(v_atv_prev)) * 100, 1) ELSE NULL END
            ),
            'voidedCount', jsonb_build_object(
                'current', v_void_count_curr,
                'previous', v_void_count_prev,
                'delta', (v_void_count_curr - v_void_count_prev),
                'pctChange', CASE WHEN v_void_count_prev <> 0 THEN ROUND(((v_void_count_curr - v_void_count_prev)::numeric / ABS(v_void_count_prev)) * 100, 1) ELSE NULL END
            ),
            'voidedAmount', jsonb_build_object(
                'current', to_char(v_void_amt_curr, 'FM9999999990.0000'),
                'previous', to_char(v_void_amt_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_void_amt_curr - v_void_amt_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_void_amt_prev <> 0 THEN ROUND(((v_void_amt_curr - v_void_amt_prev) / ABS(v_void_amt_prev)) * 100, 1) ELSE NULL END
            )
        );
    END IF;

    IF v_has_fin THEN
        WITH inv_grouped AS (
            SELECT
                (i.issue_date >= p_from_date AND i.issue_date <= p_to_date) AS is_curr,
                (i.issue_date BETWEEN v_prev_from AND v_prev_to) AS is_prev,
                CASE WHEN v_need_trend AND i.issue_date BETWEEN p_from_date AND p_to_date
                     THEN width_bucket(i.issue_date, v_date_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(i.total_amount - i.tax_amount) FILTER (WHERE i.issue_date BETWEEN v_prev_from AND p_to_date) AS ex_amt,
                SUM(i.total_amount) FILTER (WHERE i.issue_date BETWEEN v_prev_from AND p_to_date) AS gross_amt,
                COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid'))::integer AS open_cnt,
                COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid')), 0.0000) AS open_bal,
                COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today)::integer AS ov_cnt,
                COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today), 0.0000) AS ov_bal
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid', 'paid')
              AND (i.issue_date BETWEEN v_prev_from AND p_to_date OR i.status IN ('issued', 'partially_paid'))
            GROUP BY 1, 2, 3
        )
        SELECT
            ROUND(COALESCE(SUM(ex_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(ex_amt) FILTER (WHERE is_prev), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(gross_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(gross_amt) FILTER (WHERE is_prev), 0.0000), v_decimals),
            COALESCE(SUM(open_cnt), 0)::integer,
            ROUND(COALESCE(SUM(open_bal), 0.0000), v_decimals),
            COALESCE(SUM(ov_cnt), 0)::integer,
            ROUND(COALESCE(SUM(ov_bal), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM (SELECT b_idx, SUM(ex_amt) AS amt FROM inv_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO
            v_inv_rev_ex_curr, v_inv_rev_ex_prev, v_inv_gross_curr, v_inv_gross_prev,
            v_open_cnt, v_open_bal, v_overdue_cnt, v_overdue_bal,
            v_inv_ex_b
        FROM inv_grouped;

        v_comb_rev_curr := ROUND(v_pos_net_rev_curr + v_inv_rev_ex_curr, v_decimals);
        v_comb_rev_prev := ROUND(v_pos_net_rev_prev + v_inv_rev_ex_prev, v_decimals);

        WITH pay_grouped AS (
            SELECT
                (p.created_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND p.created_at >= v_from_ts
                     THEN width_bucket(p.created_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(p.amount) AS amt
            FROM public.payments p
            WHERE p.organization_id = p_org_id
              AND p.created_at >= v_prev_from_ts
              AND p.created_at < v_to_ts_excl
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(amt) AS b_amt FROM pay_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_pos_tenders_curr, v_pos_tenders_prev, v_pos_tenders_b
        FROM pay_grouped;

        WITH ref_grouped AS (
            SELECT
                (r.updated_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND r.updated_at >= v_from_ts
                     THEN width_bucket(r.updated_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(r.amount) AS amt
            FROM public.refunds r
            WHERE r.organization_id = p_org_id
              AND r.status = 'completed'
              AND r.updated_at >= v_prev_from_ts
              AND r.updated_at < v_to_ts_excl
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(amt) AS b_amt FROM ref_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_pos_comp_ref_curr, v_pos_comp_ref_prev, v_pos_refunds_b
        FROM ref_grouped;

        v_pos_coll_curr := ROUND(v_pos_tenders_curr - v_pos_comp_ref_curr, v_decimals);
        v_pos_coll_prev := ROUND(v_pos_tenders_prev - v_pos_comp_ref_prev, v_decimals);

        WITH ip_grouped AS (
            SELECT
                (ip.payment_date >= p_from_date) AS is_curr,
                CASE WHEN v_need_trend AND ip.payment_date >= p_from_date
                     THEN width_bucket(ip.payment_date, v_date_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(ip.amount) AS amt
            FROM public.invoice_payments ip
            WHERE ip.organization_id = p_org_id
              AND ip.status = 'recorded'
              AND ip.payment_date BETWEEN v_prev_from AND p_to_date
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(amt) AS b_amt FROM ip_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_inv_pay_curr, v_inv_pay_prev, v_inv_pay_b
        FROM ip_grouped;

        v_cash_coll_curr := ROUND(v_pos_coll_curr + v_inv_pay_curr, v_decimals);
        v_cash_coll_prev := ROUND(v_pos_coll_prev + v_inv_pay_prev, v_decimals);

        WITH exp_grouped AS (
            SELECT
                (e.expense_date >= p_from_date) AS is_curr,
                CASE WHEN v_need_trend AND e.expense_date >= p_from_date
                     THEN width_bucket(e.expense_date, v_date_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(e.total_amount) AS total_amt,
                SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid') AS paid_amt,
                SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid') AS unpaid_amt,
                SUM(e.net_amount) AS net_amt,
                SUM(e.tax_amount) AS tax_amt
            FROM public.expenses e
            WHERE e.organization_id = p_org_id
              AND e.lifecycle_status = 'active'
              AND e.expense_date BETWEEN v_prev_from AND p_to_date
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(total_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(paid_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(unpaid_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(net_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(tax_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(total_amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(total_amt) AS b_amt FROM exp_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_exp_curr_total, v_exp_curr_paid, v_exp_curr_unpaid, v_exp_curr_net, v_exp_curr_tax, v_exp_prev_total, v_exp_b
        FROM exp_grouped;
    END IF;

    IF v_has_inv_alerts THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', sub.id,
                'invoiceNumber', COALESCE(sub.invoice_number, 'Draft'),
                'customerName', sub.customer_name_snapshot,
                'dueDate', to_char(sub.due_date, 'YYYY-MM-DD'),
                'daysOverdue', (v_org_today - sub.due_date)::integer,
                'status', sub.status,
                'currency', sub.currency,
                'totalAmount', to_char(ROUND(sub.total_amount, v_decimals), 'FM9999999990.0000'),
                'paidAmount', to_char(ROUND(sub.paid_amount, v_decimals), 'FM9999999990.0000'),
                'outstandingBalance', to_char(ROUND(sub.outstanding_balance, v_decimals), 'FM9999999990.0000')
            ) ORDER BY sub.due_date ASC, sub.id ASC
        ), '[]'::jsonb)
        INTO v_overdue_alerts_json
        FROM (
            SELECT i.id, i.invoice_number, i.customer_name_snapshot, i.due_date, i.status, i.currency, i.total_amount, i.paid_amount, i.outstanding_balance
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid')
              AND i.due_date < v_org_today
            ORDER BY i.due_date ASC, i.id ASC
            LIMIT 10
        ) sub;
    END IF;

    IF v_has_fin THEN
        v_financial_json := jsonb_build_object(
            'combinedRevenueExTax', jsonb_build_object(
                'current', to_char(v_comb_rev_curr, 'FM9999999990.0000'),
                'previous', to_char(v_comb_rev_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_comb_rev_curr - v_comb_rev_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_comb_rev_prev <> 0 THEN ROUND(((v_comb_rev_curr - v_comb_rev_prev) / ABS(v_comb_rev_prev)) * 100, 1) ELSE NULL END
            ),
            'posNetRevenueExTax', jsonb_build_object(
                'current', to_char(v_pos_net_rev_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_net_rev_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_net_rev_curr - v_pos_net_rev_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_net_rev_prev <> 0 THEN ROUND(((v_pos_net_rev_curr - v_pos_net_rev_prev) / ABS(v_pos_net_rev_prev)) * 100, 1) ELSE NULL END
            ),
            'invoicedRevenueExTax', jsonb_build_object(
                'current', to_char(v_inv_rev_ex_curr, 'FM9999999990.0000'),
                'previous', to_char(v_inv_rev_ex_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_inv_rev_ex_curr - v_inv_rev_ex_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_inv_rev_ex_prev <> 0 THEN ROUND(((v_inv_rev_ex_curr - v_inv_rev_ex_prev) / ABS(v_inv_rev_ex_prev)) * 100, 1) ELSE NULL END
            ),
            'invoicedGrossTotal', jsonb_build_object(
                'current', to_char(v_inv_gross_curr, 'FM9999999990.0000'),
                'previous', to_char(v_inv_gross_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_inv_gross_curr - v_inv_gross_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_inv_gross_prev <> 0 THEN ROUND(((v_inv_gross_curr - v_inv_gross_prev) / ABS(v_inv_gross_prev)) * 100, 1) ELSE NULL END
            ),
            'totalCashCollected', jsonb_build_object(
                'current', to_char(v_cash_coll_curr, 'FM9999999990.0000'),
                'previous', to_char(v_cash_coll_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_cash_coll_curr - v_cash_coll_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_cash_coll_prev <> 0 THEN ROUND(((v_cash_coll_curr - v_cash_coll_prev) / ABS(v_cash_coll_prev)) * 100, 1) ELSE NULL END
            ),
            'posNetCollections', jsonb_build_object(
                'current', to_char(v_pos_coll_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_coll_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_coll_curr - v_pos_coll_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_coll_prev <> 0 THEN ROUND(((v_pos_coll_curr - v_pos_coll_prev) / ABS(v_pos_coll_prev)) * 100, 1) ELSE NULL END
            ),
            'invoicePaymentsCollected', jsonb_build_object(
                'current', to_char(v_inv_pay_curr, 'FM9999999990.0000'),
                'previous', to_char(v_inv_pay_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_inv_pay_curr - v_inv_pay_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_inv_pay_prev <> 0 THEN ROUND(((v_inv_pay_curr - v_inv_pay_prev) / ABS(v_inv_pay_prev)) * 100, 1) ELSE NULL END
            ),
            'activeExpenses', jsonb_build_object(
                'total', jsonb_build_object(
                    'current', to_char(v_exp_curr_total, 'FM9999999990.0000'),
                    'previous', to_char(v_exp_prev_total, 'FM9999999990.0000'),
                    'delta', to_char(ROUND(v_exp_curr_total - v_exp_prev_total, v_decimals), 'FM9999999990.0000'),
                    'pctChange', CASE WHEN v_exp_prev_total <> 0 THEN ROUND(((v_exp_curr_total - v_exp_prev_total) / ABS(v_exp_prev_total)) * 100, 1) ELSE NULL END
                ),
                'paid', to_char(v_exp_curr_paid, 'FM9999999990.0000'),
                'unpaid', to_char(v_exp_curr_unpaid, 'FM9999999990.0000'),
                'net', to_char(v_exp_curr_net, 'FM9999999990.0000'),
                'tax', to_char(v_exp_curr_tax, 'FM9999999990.0000')
            ),
            'receivablesSnapshot', jsonb_build_object(
                'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
                'openInvoiceCount', v_open_cnt,
                'openBalanceTotal', to_char(v_open_bal, 'FM9999999990.0000'),
                'overdueInvoiceCount', v_overdue_cnt,
                'overdueBalanceTotal', to_char(v_overdue_bal, 'FM9999999990.0000')
            )
        );
    END IF;

    IF v_has_prof THEN
        v_costed_rev_curr := ROUND(v_costed_sale_rev_curr - v_costed_ret_rev_curr, v_decimals);
        v_costed_rev_prev := ROUND(v_costed_sale_rev_prev - v_costed_ret_rev_prev, v_decimals);
        v_pos_cogs_curr := ROUND(v_out_cogs_curr - v_restock_cogs_curr, v_decimals);
        v_pos_cogs_prev := ROUND(v_out_cogs_prev - v_restock_cogs_prev, v_decimals);
        v_pos_gp_curr := ROUND(v_costed_rev_curr - v_pos_cogs_curr, v_decimals);
        v_pos_gp_prev := ROUND(v_costed_rev_prev - v_pos_cogs_prev, v_decimals);
        v_pos_gp_margin_curr := CASE WHEN v_costed_rev_curr > 0 THEN ROUND((v_pos_gp_curr / v_costed_rev_curr) * 100, 1) ELSE NULL END;
        v_uncosted_rev_curr := ROUND(v_pos_net_rev_curr - v_costed_rev_curr, v_decimals);

        v_profitability_json := jsonb_build_object(
            'costedPosNetRevenueExTax', jsonb_build_object(
                'current', to_char(v_costed_rev_curr, 'FM9999999990.0000'),
                'previous', to_char(v_costed_rev_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_costed_rev_curr - v_costed_rev_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_costed_rev_prev <> 0 THEN ROUND(((v_costed_rev_curr - v_costed_rev_prev) / ABS(v_costed_rev_prev)) * 100, 1) ELSE NULL END
            ),
            'posCogs', jsonb_build_object(
                'current', to_char(v_pos_cogs_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_cogs_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_cogs_curr - v_pos_cogs_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_cogs_prev <> 0 THEN ROUND(((v_pos_cogs_curr - v_pos_cogs_prev) / ABS(v_pos_cogs_prev)) * 100, 1) ELSE NULL END
            ),
            'posGrossProfit', jsonb_build_object(
                'current', to_char(v_pos_gp_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_gp_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_gp_curr - v_pos_gp_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_gp_prev <> 0 THEN ROUND(((v_pos_gp_curr - v_pos_gp_prev) / ABS(v_pos_gp_prev)) * 100, 1) ELSE NULL END
            ),
            'posGrossMarginPct', v_pos_gp_margin_curr,
            'uncostedSalesCount', v_uncosted_sales_curr,
            'uncostedReturnsCount', v_uncosted_ret_curr,
            'uncostedRevenue', to_char(v_uncosted_rev_curr, 'FM9999999990.0000')
        );
    END IF;

    -- Consolidated single-pass inventorySnapshot + deferred low-stock product name lookup
    IF v_has_inv THEN
        WITH inv_base AS MATERIALIZED (
            SELECT
                inv.id AS inventory_id,
                inv.product_id,
                inv.quantity,
                inv.reorder_point,
                CASE
                    WHEN inv.quantity <= 0 THEN 'out_of_stock'
                    WHEN inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point THEN 'low_stock'
                    ELSE 'in_stock'
                END AS stock_status,
                pc.cost_price
            FROM public.inventory inv
            JOIN public.products p
              ON p.organization_id = inv.organization_id
             AND p.id = inv.product_id
            LEFT JOIN public.product_costs pc
              ON v_has_inv_val
             AND pc.organization_id = inv.organization_id
             AND pc.product_id = inv.product_id
            WHERE inv.organization_id = p_org_id
              AND p.status <> 'archived'
        ),
        inv_agg AS (
            SELECT
                COUNT(*)::integer AS total_tracked,
                COUNT(*) FILTER (WHERE stock_status = 'in_stock')::integer AS in_stock_cnt,
                COUNT(*) FILTER (WHERE stock_status = 'low_stock')::integer AS low_stock_cnt,
                COUNT(*) FILTER (WHERE stock_status = 'out_of_stock')::integer AS out_of_stock_cnt,
                CASE WHEN v_has_inv_val THEN
                    jsonb_build_object(
                        'totalValuation', to_char(ROUND(COALESCE(SUM(GREATEST(quantity, 0) * cost_price) FILTER (WHERE cost_price IS NOT NULL), 0.0000), v_decimals), 'FM9999999990.0000'),
                        'valuedProductsCount', COUNT(*) FILTER (WHERE cost_price IS NOT NULL)::integer,
                        'unvaluedProductsCount', COUNT(*) FILTER (WHERE cost_price IS NULL)::integer
                    )
                ELSE NULL
                END AS valuation_obj
            FROM inv_base
        ),
        alerts AS (
            SELECT COALESCE(jsonb_agg(
                jsonb_build_object(
                    'productId', sub.product_id,
                    'name', sub.product_name,
                    'sku', sub.sku,
                    'unitOfMeasure', sub.unit_of_measure,
                    'quantity', to_char(sub.quantity, 'FM9999999990.0000'),
                    'reorderPoint', CASE WHEN sub.reorder_point IS NULL THEN NULL ELSE to_char(sub.reorder_point, 'FM9999999990.0000') END,
                    'stockStatus', sub.stock_status
                ) ORDER BY sub.seq ASC
            ), '[]'::jsonb) AS rows_json
            FROM (
                SELECT lp.*, row_number() OVER () AS seq
                FROM (
                    SELECT
                        b.inventory_id,
                        b.product_id,
                        p.name AS product_name,
                        p.sku,
                        p.unit_of_measure,
                        b.quantity,
                        b.reorder_point,
                        b.stock_status
                    FROM inv_base b
                    JOIN public.products p
                      ON p.organization_id = p_org_id
                     AND p.id = b.product_id
                    WHERE b.stock_status IN ('out_of_stock', 'low_stock')
                    ORDER BY CASE WHEN b.stock_status = 'out_of_stock' THEN 0 ELSE 1 END ASC, b.quantity ASC, p.name ASC, b.inventory_id ASC
                    LIMIT 10
                ) lp
            ) sub
        )
        SELECT jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'totalTrackedProducts', inv_agg.total_tracked,
            'inStockCount', inv_agg.in_stock_cnt,
            'lowStockCount', inv_agg.low_stock_cnt,
            'outOfStockCount', inv_agg.out_of_stock_cnt,
            'valuation', inv_agg.valuation_obj,
            'lowStockAlerts', alerts.rows_json
        )
        INTO v_inventory_json
        FROM inv_agg, alerts;
    END IF;

    IF v_has_cust THEN
        SELECT jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'totalActiveCustomers', COUNT(*) FILTER (WHERE c.status = 'active')::integer,
            'newCustomersInPeriod', COUNT(*) FILTER (WHERE c.created_at >= v_from_ts AND c.created_at < v_to_ts_excl)::integer
        )
        INTO v_customers_json
        FROM public.customers c
        WHERE c.organization_id = p_org_id;
    END IF;

    IF v_has_refunds THEN
        SELECT jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'pendingRefundCount', COUNT(*)::integer,
            'pendingRefundAmount', to_char(ROUND(COALESCE(SUM(r.amount), 0.0000), v_decimals), 'FM9999999990.0000')
        )
        INTO v_pending_ref_json
        FROM public.refunds r
        WHERE r.organization_id = p_org_id
          AND r.status = 'pending';
    END IF;

    IF v_has_sales THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', sub.id,
                'saleNumber', sub.sale_number,
                'createdAt', to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                'customerName', COALESCE(c.name, 'Walk-in Customer'),
                'totalAmount', to_char(ROUND(sub.total_amount, v_decimals), 'FM9999999990.0000'),
                'status', sub.status
            ) ORDER BY sub.created_at DESC, sub.id DESC
        ), '[]'::jsonb)
        INTO v_recent_sales_json
        FROM (
            SELECT s.id, s.sale_number, s.created_at, s.customer_id, s.total_amount, s.status
            FROM public.sales s
            WHERE s.organization_id = p_org_id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT 10
        ) sub
        LEFT JOIN public.customers c
          ON c.organization_id = p_org_id
         AND c.id = sub.customer_id;
    END IF;

    IF v_need_trend THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'bucketKey', rb.b_key,
                'bucketLabel', rb.b_label,
                'posNetSales', CASE WHEN v_has_sales THEN
                    to_char(ROUND(
                        COALESCE((v_pos_gross_b ->> rb.b_idx::text)::numeric, 0.0000)
                        - COALESCE((v_pos_ret_b ->> rb.b_idx::text)::numeric, 0.0000),
                        v_decimals
                    ), 'FM9999999990.0000')
                ELSE NULL END,
                'posNetRevenueExTax', CASE WHEN v_has_fin THEN
                    to_char(ROUND(
                        COALESCE((v_pos_ex_sales_b ->> rb.b_idx::text)::numeric, 0.0000)
                        - COALESCE((v_pos_ex_ret_b ->> rb.b_idx::text)::numeric, 0.0000),
                        v_decimals
                    ), 'FM9999999990.0000')
                ELSE NULL END,
                'invoicedRevenueExTax', CASE WHEN v_has_fin THEN
                    to_char(ROUND(COALESCE((v_inv_ex_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000')
                ELSE NULL END,
                'combinedRevenueExTax', CASE WHEN v_has_fin THEN
                    to_char(ROUND(
                        (COALESCE((v_pos_ex_sales_b ->> rb.b_idx::text)::numeric, 0.0000) - COALESCE((v_pos_ex_ret_b ->> rb.b_idx::text)::numeric, 0.0000))
                        + COALESCE((v_inv_ex_b ->> rb.b_idx::text)::numeric, 0.0000),
                        v_decimals
                    ), 'FM9999999990.0000')
                ELSE NULL END,
                'cashCollected', CASE WHEN v_has_fin THEN
                    to_char(ROUND(
                        (COALESCE((v_pos_tenders_b ->> rb.b_idx::text)::numeric, 0.0000) - COALESCE((v_pos_refunds_b ->> rb.b_idx::text)::numeric, 0.0000))
                        + COALESCE((v_inv_pay_b ->> rb.b_idx::text)::numeric, 0.0000),
                        v_decimals
                    ), 'FM9999999990.0000')
                ELSE NULL END,
                'activeExpenses', CASE WHEN v_has_fin THEN
                    to_char(ROUND(COALESCE((v_exp_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000')
                ELSE NULL END
            )
            ORDER BY rb.b_idx ASC
        ), '[]'::jsonb)
        INTO v_trend_json
        FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx);
    END IF;

    RETURN jsonb_build_object(
        'metadata', jsonb_build_object(
            'organizationName', v_org.name,
            'slug', v_org.slug,
            'businessType', v_org.business_type,
            'country', v_org.country,
            'currency', v_org.currency,
            'timezone', v_tz,
            'role', v_role::text,
            'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
            'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
            'prevFromDate', to_char(v_prev_from, 'YYYY-MM-DD'),
            'prevToDate', to_char(v_prev_to, 'YYYY-MM-DD'),
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'granularity', v_granularity
        ),
        'financialSummary', v_financial_json,
        'salesSummary', v_sales_json,
        'profitabilitySummary', v_profitability_json,
        'inventorySnapshot', v_inventory_json,
        'customersSnapshot', v_customers_json,
        'pendingRefundsSnapshot', v_pending_ref_json,
        'trendSeries', v_trend_json,
        'overdueInvoicesAlerts', v_overdue_alerts_json,
        'recentSales', v_recent_sales_json
    );
END;
$$;

-- ============================================================================
-- Part 2 (5/7): public.get_dashboard_pos_card_group (Workstream D2)
-- Strictly read-only parallel card-group RPC returning metadata, salesSummary,
-- profitabilitySummary, recentSales, and POS trend/revenue fragments.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_dashboard_pos_card_group(
    p_org_id    UUID,
    p_from_date DATE,
    p_to_date   DATE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 2
SET parallel_setup_cost = 10
SET parallel_tuple_cost = 0.001
SET min_parallel_table_scan_size = '4MB'
SET min_parallel_index_scan_size = '4MB'
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_org               RECORD;
    v_role              public.app_role;
    v_tz                TEXT;
    v_org_today         DATE;
    v_decimals          INTEGER;
    v_days              INTEGER;
    v_prev_from         DATE;
    v_prev_to           DATE;
    v_from_ts           TIMESTAMPTZ;
    v_to_ts_excl        TIMESTAMPTZ;
    v_prev_from_ts      TIMESTAMPTZ;
    v_prev_to_ts_excl   TIMESTAMPTZ;
    v_granularity       TEXT;

    v_has_fin           BOOLEAN;
    v_has_reports       BOOLEAN;
    v_has_sales         BOOLEAN;
    v_has_prof          BOOLEAN;
    v_need_pos          BOOLEAN;
    v_need_trend        BOOLEAN;

    v_pos_gross_curr        NUMERIC := 0;
    v_pos_gross_prev        NUMERIC := 0;
    v_pos_ret_curr          NUMERIC := 0;
    v_pos_ret_prev          NUMERIC := 0;
    v_pos_net_curr          NUMERIC := 0;
    v_pos_net_prev          NUMERIC := 0;
    v_tx_count_curr         INTEGER := 0;
    v_tx_count_prev         INTEGER := 0;
    v_atv_curr              NUMERIC := 0;
    v_atv_prev              NUMERIC := 0;
    v_void_count_curr       INTEGER := 0;
    v_void_count_prev       INTEGER := 0;
    v_void_amt_curr         NUMERIC := 0;
    v_void_amt_prev         NUMERIC := 0;

    v_pos_taxable_curr      NUMERIC := 0;
    v_pos_taxable_prev      NUMERIC := 0;
    v_pos_ret_ex_curr       NUMERIC := 0;
    v_pos_ret_ex_prev       NUMERIC := 0;
    v_pos_net_rev_curr      NUMERIC := 0;
    v_pos_net_rev_prev      NUMERIC := 0;

    v_costed_sale_rev_curr  NUMERIC := 0;
    v_costed_sale_rev_prev  NUMERIC := 0;
    v_costed_ret_rev_curr   NUMERIC := 0;
    v_costed_ret_rev_prev   NUMERIC := 0;
    v_out_cogs_curr         NUMERIC := 0;
    v_out_cogs_prev         NUMERIC := 0;
    v_restock_cogs_curr     NUMERIC := 0;
    v_restock_cogs_prev     NUMERIC := 0;
    v_costed_rev_curr       NUMERIC := 0;
    v_costed_rev_prev       NUMERIC := 0;
    v_pos_cogs_curr         NUMERIC := 0;
    v_pos_cogs_prev         NUMERIC := 0;
    v_pos_gp_curr           NUMERIC := 0;
    v_pos_gp_prev           NUMERIC := 0;
    v_pos_gp_margin_curr    NUMERIC := NULL;
    v_uncosted_rev_curr     NUMERIC := 0;
    v_uncosted_sales_curr   INTEGER := 0;
    v_uncosted_ret_curr     INTEGER := 0;
    v_uncosted_s_lines      INTEGER := 0;
    v_uncosted_r_lines      INTEGER := 0;

    v_b_dates               DATE[];
    v_b_keys                TEXT[];
    v_b_labels              TEXT[];
    v_ts_bounds             TIMESTAMPTZ[];

    v_pos_gross_b           JSONB := '{}'::jsonb;
    v_pos_ret_b             JSONB := '{}'::jsonb;
    v_pos_ex_sales_b        JSONB := '{}'::jsonb;
    v_pos_ex_ret_b          JSONB := '{}'::jsonb;

    v_sales_json            JSONB := NULL;
    v_profitability_json    JSONB := NULL;
    v_pos_finance_json      JSONB := NULL;
    v_trend_json            JSONB := NULL;
    v_recent_sales_json     JSONB := NULL;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, name, slug, business_type, country, currency, timezone
    INTO v_org
    FROM public.organizations
    WHERE id = p_org_id
      AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    SELECT m.role
    INTO v_role
    FROM public.organization_memberships m
    WHERE m.organization_id = p_org_id
      AND m.user_id = v_uid
      AND m.status = 'active';
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT public.check_user_permission(p_org_id, v_uid, 'dashboard:read') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_org_today := (now() AT TIME ZONE v_tz)::DATE;
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_days := (p_to_date - p_from_date) + 1;
    v_prev_from := p_from_date - v_days;
    v_prev_to := p_from_date - 1;

    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_prev_from_ts := (v_prev_from::timestamp AT TIME ZONE v_tz);
    v_prev_to_ts_excl := ((v_prev_to + 1)::timestamp AT TIME ZONE v_tz);

    v_granularity := CASE
        WHEN v_days <= 31 THEN 'daily'
        WHEN v_days <= 180 THEN 'weekly'
        ELSE 'monthly'
    END;

    v_has_fin := public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read');
    v_has_reports := public.check_user_permission(p_org_id, v_uid, 'reports:read');
    v_has_sales := public.check_user_permission(p_org_id, v_uid, 'sales:read');
    v_has_prof := public.check_user_permission(p_org_id, v_uid, 'analytics:profitability')
                  AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
                  AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost')
                  AND v_has_sales;

    v_need_pos := v_has_fin OR (v_has_reports AND v_has_sales) OR v_has_prof;
    v_need_trend := v_has_reports AND (v_has_sales OR v_has_fin);

    IF v_need_trend THEN
        SELECT
            array_agg(d::date ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END ORDER BY d),
            array_agg((d::date::timestamp AT TIME ZONE v_tz) ORDER BY d) || v_to_ts_excl
        INTO v_b_dates, v_b_keys, v_b_labels, v_ts_bounds
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d;
    END IF;

    IF v_need_pos THEN
        WITH sales_stats AS (
            SELECT
                (s.created_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND s.created_at >= v_from_ts
                     THEN width_bucket(s.created_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(s.total_amount) AS gross_amt,
                COUNT(*)::integer AS tx_cnt
            FROM public.sales s
            WHERE s.organization_id = p_org_id
              AND s.status IN ('completed', 'partially_returned', 'returned')
              AND s.created_at >= v_prev_from_ts
              AND s.created_at < v_to_ts_excl
            GROUP BY 1, 2
        ),
        sale_agg AS (
            SELECT
                SUM(gross_amt) FILTER (WHERE is_curr) AS gross_curr,
                SUM(gross_amt) FILTER (WHERE NOT is_curr) AS gross_prev,
                SUM(tx_cnt) FILTER (WHERE is_curr)::integer AS tx_curr,
                SUM(tx_cnt) FILTER (WHERE NOT is_curr)::integer AS tx_prev
            FROM sales_stats
        ),
        sale_bucket_agg AS (
            SELECT b_idx, COALESCE(SUM(gross_amt), 0.0000) AS amt
            FROM sales_stats
            WHERE v_need_trend AND b_idx > 0
            GROUP BY b_idx
        ),
        si_bucket_agg AS (
            SELECT
                (s.created_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND v_has_fin AND s.created_at >= v_from_ts
                     THEN width_bucket(s.created_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                COALESCE(SUM(si.taxable_amount), 0.0000) AS taxable_amt,
                COALESCE(SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS costed_rev,
                COALESCE(SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS out_cogs,
                COUNT(*) FILTER (WHERE si.unit_cost IS NULL AND s.created_at >= v_from_ts)::integer AS uncosted_line_cnt
            FROM public.sales s
            JOIN public.sale_items si
              ON si.organization_id = s.organization_id
             AND si.sale_id = s.id
            WHERE (v_has_fin OR v_has_prof)
              AND s.organization_id = p_org_id
              AND s.status IN ('completed', 'partially_returned', 'returned')
              AND s.created_at >= v_prev_from_ts
              AND s.created_at < v_to_ts_excl
            GROUP BY 1, 2
        ),
        si_totals AS (
            SELECT
                COALESCE(SUM(taxable_amt) FILTER (WHERE is_curr), 0.0000) AS curr_taxable,
                COALESCE(SUM(taxable_amt) FILTER (WHERE NOT is_curr), 0.0000) AS prev_taxable,
                COALESCE(SUM(costed_rev) FILTER (WHERE is_curr), 0.0000) AS curr_costed_rev,
                COALESCE(SUM(costed_rev) FILTER (WHERE NOT is_curr), 0.0000) AS prev_costed_rev,
                COALESCE(SUM(out_cogs) FILTER (WHERE is_curr), 0.0000) AS curr_out_cogs,
                COALESCE(SUM(out_cogs) FILTER (WHERE NOT is_curr), 0.0000) AS prev_out_cogs,
                COALESCE(SUM(uncosted_line_cnt), 0)::integer AS uncosted_lines
            FROM si_bucket_agg
        )
        SELECT
            ROUND(COALESCE(sa.gross_curr, 0.0000), v_decimals),
            ROUND(COALESCE(sa.gross_prev, 0.0000), v_decimals),
            COALESCE(sa.tx_curr, 0),
            COALESCE(sa.tx_prev, 0),
            st.curr_taxable,
            st.prev_taxable,
            st.curr_costed_rev,
            st.prev_costed_rev,
            st.curr_out_cogs,
            st.prev_out_cogs,
            st.uncosted_lines,
            COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM sale_bucket_agg), '{}'::jsonb),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, ex_amt) FROM (
                SELECT b_idx, SUM(taxable_amt) AS ex_amt
                FROM si_bucket_agg WHERE v_need_trend AND v_has_fin AND b_idx > 0
                GROUP BY b_idx
            ) sub), '{}'::jsonb)
        INTO
            v_pos_gross_curr, v_pos_gross_prev, v_tx_count_curr, v_tx_count_prev,
            v_pos_taxable_curr, v_pos_taxable_prev,
            v_costed_sale_rev_curr, v_costed_sale_rev_prev,
            v_out_cogs_curr, v_out_cogs_prev, v_uncosted_s_lines,
            v_pos_gross_b, v_pos_ex_sales_b
        FROM sale_agg sa, si_totals st;

        IF v_has_prof AND v_uncosted_s_lines > 0 THEN
            SELECT COUNT(DISTINCT si.sale_id)::integer
            INTO v_uncosted_sales_curr
            FROM public.sales s
            JOIN public.sale_items si
              ON si.organization_id = s.organization_id
             AND si.sale_id = s.id
            WHERE s.organization_id = p_org_id
              AND s.status IN ('completed', 'partially_returned', 'returned')
              AND s.created_at >= v_from_ts
              AND s.created_at < v_to_ts_excl
              AND si.unit_cost IS NULL;
        ELSE
            v_uncosted_sales_curr := 0;
        END IF;

        SELECT
            COUNT(*) FILTER (WHERE s.voided_at >= v_from_ts AND s.voided_at < v_to_ts_excl)::integer,
            COUNT(*) FILTER (WHERE s.voided_at >= v_prev_from_ts AND s.voided_at < v_prev_to_ts_excl)::integer,
            ROUND(COALESCE(SUM(s.total_amount) FILTER (WHERE s.voided_at >= v_from_ts AND s.voided_at < v_to_ts_excl), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(s.total_amount) FILTER (WHERE s.voided_at >= v_prev_from_ts AND s.voided_at < v_prev_to_ts_excl), 0.0000), v_decimals)
        INTO v_void_count_curr, v_void_count_prev, v_void_amt_curr, v_void_amt_prev
        FROM public.sales s
        WHERE s.organization_id = p_org_id
          AND s.status = 'voided'
          AND s.voided_at >= v_prev_from_ts
          AND s.voided_at < v_to_ts_excl;

        IF EXISTS (
            SELECT 1 FROM public.sale_returns sr
            WHERE sr.organization_id = p_org_id
              AND sr.created_at >= v_prev_from_ts
              AND sr.created_at < v_to_ts_excl
        ) THEN
            WITH base_rets AS MATERIALIZED (
                SELECT
                    sr.id,
                    sr.total_refund_amount,
                    (sr.created_at >= v_from_ts) AS is_curr,
                    CASE WHEN v_need_trend AND sr.created_at >= v_from_ts
                         THEN width_bucket(sr.created_at, v_ts_bounds)
                         ELSE 0
                    END AS b_idx
                FROM public.sale_returns sr
                JOIN public.sales s
                  ON s.organization_id = sr.organization_id
                 AND s.id = sr.sale_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_prev_from_ts
                  AND sr.created_at < v_to_ts_excl
            ),
            ret_agg AS (
                SELECT
                    SUM(total_refund_amount) FILTER (WHERE is_curr) AS ret_curr,
                    SUM(total_refund_amount) FILTER (WHERE NOT is_curr) AS ret_prev
                FROM base_rets
            ),
            ret_bucket_agg AS (
                SELECT b_idx, COALESCE(SUM(total_refund_amount), 0.0000) AS amt
                FROM base_rets
                WHERE v_need_trend AND b_idx > 0
                GROUP BY b_idx
            ),
            sri_bucket_agg AS (
                SELECT
                    br.is_curr,
                    br.b_idx,
                    COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END), 0.0000) AS ret_ex,
                    COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS costed_ret_ex,
                    COALESCE(SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE), 0.0000) AS restock_cogs,
                    COUNT(*) FILTER (WHERE si.unit_cost IS NULL AND br.is_curr)::integer AS uncosted_ret_lines
                FROM base_rets br
                JOIN public.sale_return_items sri
                  ON sri.organization_id = p_org_id
                 AND sri.return_id = br.id
                JOIN public.sale_items si
                  ON si.organization_id = p_org_id
                 AND si.id = sri.sale_item_id
                WHERE v_has_fin OR v_has_prof
                GROUP BY br.is_curr, br.b_idx
            ),
            sri_totals AS (
                SELECT
                    COALESCE(SUM(ret_ex) FILTER (WHERE is_curr), 0.0000) AS curr_ret_ex,
                    COALESCE(SUM(ret_ex) FILTER (WHERE NOT is_curr), 0.0000) AS prev_ret_ex,
                    COALESCE(SUM(costed_ret_ex) FILTER (WHERE is_curr), 0.0000) AS curr_costed_ret,
                    COALESCE(SUM(costed_ret_ex) FILTER (WHERE NOT is_curr), 0.0000) AS prev_costed_ret,
                    COALESCE(SUM(restock_cogs) FILTER (WHERE is_curr), 0.0000) AS curr_restock,
                    COALESCE(SUM(restock_cogs) FILTER (WHERE NOT is_curr), 0.0000) AS prev_restock,
                    COALESCE(SUM(uncosted_ret_lines), 0)::integer AS uncosted_lines
                FROM sri_bucket_agg
            )
            SELECT
                ROUND(COALESCE(ra.ret_curr, 0.0000), v_decimals),
                ROUND(COALESCE(ra.ret_prev, 0.0000), v_decimals),
                st.curr_ret_ex,
                st.prev_ret_ex,
                st.curr_costed_ret,
                st.prev_costed_ret,
                st.curr_restock,
                st.prev_restock,
                st.uncosted_lines,
                COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM ret_bucket_agg), '{}'::jsonb),
                COALESCE((SELECT jsonb_object_agg(b_idx::text, ex_amt) FROM (
                    SELECT b_idx, SUM(ret_ex) AS ex_amt
                    FROM sri_bucket_agg WHERE v_need_trend AND v_has_fin AND b_idx > 0
                    GROUP BY b_idx
                ) sub), '{}'::jsonb)
            INTO
                v_pos_ret_curr, v_pos_ret_prev,
                v_pos_ret_ex_curr, v_pos_ret_ex_prev,
                v_costed_ret_rev_curr, v_costed_ret_rev_prev,
                v_restock_cogs_curr, v_restock_cogs_prev,
                v_uncosted_r_lines,
                v_pos_ret_b, v_pos_ex_ret_b
            FROM ret_agg ra, sri_totals st;

            IF v_has_prof AND v_uncosted_r_lines > 0 THEN
                SELECT COUNT(DISTINCT sr.id)::integer
                INTO v_uncosted_ret_curr
                FROM public.sale_returns sr
                JOIN public.sales s
                  ON s.organization_id = sr.organization_id
                 AND s.id = sr.sale_id
                JOIN public.sale_return_items sri
                  ON sri.organization_id = sr.organization_id
                 AND sri.return_id = sr.id
                JOIN public.sale_items si
                  ON si.organization_id = sri.organization_id
                 AND si.id = sri.sale_item_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_from_ts
                  AND sr.created_at < v_to_ts_excl
                  AND si.unit_cost IS NULL;
            ELSE
                v_uncosted_ret_curr := 0;
            END IF;
        ELSE
            v_pos_ret_curr := ROUND(0.0000, v_decimals);
            v_pos_ret_prev := ROUND(0.0000, v_decimals);
            v_pos_ret_ex_curr := 0;
            v_pos_ret_ex_prev := 0;
            v_costed_ret_rev_curr := 0;
            v_costed_ret_rev_prev := 0;
            v_restock_cogs_curr := 0;
            v_restock_cogs_prev := 0;
            v_uncosted_ret_curr := 0;
            v_pos_ret_b := '{}'::jsonb;
            v_pos_ex_ret_b := '{}'::jsonb;
        END IF;

        v_pos_net_curr := ROUND(v_pos_gross_curr - v_pos_ret_curr, v_decimals);
        v_pos_net_prev := ROUND(v_pos_gross_prev - v_pos_ret_prev, v_decimals);
        v_atv_curr := CASE WHEN v_tx_count_curr > 0 THEN ROUND(v_pos_gross_curr / v_tx_count_curr, v_decimals) ELSE ROUND(0.0000, v_decimals) END;
        v_atv_prev := CASE WHEN v_tx_count_prev > 0 THEN ROUND(v_pos_gross_prev / v_tx_count_prev, v_decimals) ELSE ROUND(0.0000, v_decimals) END;
        v_pos_net_rev_curr := ROUND(v_pos_taxable_curr - v_pos_ret_ex_curr, v_decimals);
        v_pos_net_rev_prev := ROUND(v_pos_taxable_prev - v_pos_ret_ex_prev, v_decimals);
    END IF;

    IF v_has_reports AND v_has_sales THEN
        v_sales_json := jsonb_build_object(
            'posGrossSales', jsonb_build_object(
                'current', to_char(v_pos_gross_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_gross_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_gross_curr - v_pos_gross_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_gross_prev <> 0 THEN ROUND(((v_pos_gross_curr - v_pos_gross_prev) / ABS(v_pos_gross_prev)) * 100, 1) ELSE NULL END
            ),
            'posReturns', jsonb_build_object(
                'current', to_char(v_pos_ret_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_ret_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_ret_curr - v_pos_ret_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_ret_prev <> 0 THEN ROUND(((v_pos_ret_curr - v_pos_ret_prev) / ABS(v_pos_ret_prev)) * 100, 1) ELSE NULL END
            ),
            'posNetSales', jsonb_build_object(
                'current', to_char(v_pos_net_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_net_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_net_curr - v_pos_net_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_net_prev <> 0 THEN ROUND(((v_pos_net_curr - v_pos_net_prev) / ABS(v_pos_net_prev)) * 100, 1) ELSE NULL END
            ),
            'transactionCount', jsonb_build_object(
                'current', v_tx_count_curr,
                'previous', v_tx_count_prev,
                'delta', (v_tx_count_curr - v_tx_count_prev),
                'pctChange', CASE WHEN v_tx_count_prev <> 0 THEN ROUND(((v_tx_count_curr - v_tx_count_prev)::numeric / ABS(v_tx_count_prev)) * 100, 1) ELSE NULL END
            ),
            'averageTransactionValue', jsonb_build_object(
                'current', to_char(v_atv_curr, 'FM9999999990.0000'),
                'previous', to_char(v_atv_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_atv_curr - v_atv_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_atv_prev <> 0 THEN ROUND(((v_atv_curr - v_atv_prev) / ABS(v_atv_prev)) * 100, 1) ELSE NULL END
            ),
            'voidedCount', jsonb_build_object(
                'current', v_void_count_curr,
                'previous', v_void_count_prev,
                'delta', (v_void_count_curr - v_void_count_prev),
                'pctChange', CASE WHEN v_void_count_prev <> 0 THEN ROUND(((v_void_count_curr - v_void_count_prev)::numeric / ABS(v_void_count_prev)) * 100, 1) ELSE NULL END
            ),
            'voidedAmount', jsonb_build_object(
                'current', to_char(v_void_amt_curr, 'FM9999999990.0000'),
                'previous', to_char(v_void_amt_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_void_amt_curr - v_void_amt_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_void_amt_prev <> 0 THEN ROUND(((v_void_amt_curr - v_void_amt_prev) / ABS(v_void_amt_prev)) * 100, 1) ELSE NULL END
            )
        );
    END IF;

    IF v_has_fin THEN
        v_pos_finance_json := jsonb_build_object(
            'posNetRevenueExTax', jsonb_build_object(
                'current', to_char(v_pos_net_rev_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_net_rev_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_net_rev_curr - v_pos_net_rev_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_net_rev_prev <> 0 THEN ROUND(((v_pos_net_rev_curr - v_pos_net_rev_prev) / ABS(v_pos_net_rev_prev)) * 100, 1) ELSE NULL END
            )
        );
    END IF;

    IF v_has_prof THEN
        v_costed_rev_curr := ROUND(v_costed_sale_rev_curr - v_costed_ret_rev_curr, v_decimals);
        v_costed_rev_prev := ROUND(v_costed_sale_rev_prev - v_costed_ret_rev_prev, v_decimals);
        v_pos_cogs_curr := ROUND(v_out_cogs_curr - v_restock_cogs_curr, v_decimals);
        v_pos_cogs_prev := ROUND(v_out_cogs_prev - v_restock_cogs_prev, v_decimals);
        v_pos_gp_curr := ROUND(v_costed_rev_curr - v_pos_cogs_curr, v_decimals);
        v_pos_gp_prev := ROUND(v_costed_rev_prev - v_pos_cogs_prev, v_decimals);
        v_pos_gp_margin_curr := CASE WHEN v_costed_rev_curr > 0 THEN ROUND((v_pos_gp_curr / v_costed_rev_curr) * 100, 1) ELSE NULL END;
        v_uncosted_rev_curr := ROUND(v_pos_net_rev_curr - v_costed_rev_curr, v_decimals);

        v_profitability_json := jsonb_build_object(
            'costedPosNetRevenueExTax', jsonb_build_object(
                'current', to_char(v_costed_rev_curr, 'FM9999999990.0000'),
                'previous', to_char(v_costed_rev_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_costed_rev_curr - v_costed_rev_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_costed_rev_prev <> 0 THEN ROUND(((v_costed_rev_curr - v_costed_rev_prev) / ABS(v_costed_rev_prev)) * 100, 1) ELSE NULL END
            ),
            'posCogs', jsonb_build_object(
                'current', to_char(v_pos_cogs_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_cogs_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_cogs_curr - v_pos_cogs_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_cogs_prev <> 0 THEN ROUND(((v_pos_cogs_curr - v_pos_cogs_prev) / ABS(v_pos_cogs_prev)) * 100, 1) ELSE NULL END
            ),
            'posGrossProfit', jsonb_build_object(
                'current', to_char(v_pos_gp_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_gp_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_gp_curr - v_pos_gp_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_gp_prev <> 0 THEN ROUND(((v_pos_gp_curr - v_pos_gp_prev) / ABS(v_pos_gp_prev)) * 100, 1) ELSE NULL END
            ),
            'posGrossMarginPct', v_pos_gp_margin_curr,
            'uncostedSalesCount', v_uncosted_sales_curr,
            'uncostedReturnsCount', v_uncosted_ret_curr,
            'uncostedRevenue', to_char(v_uncosted_rev_curr, 'FM9999999990.0000')
        );
    END IF;

    IF v_has_sales THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', sub.id,
                'saleNumber', sub.sale_number,
                'createdAt', to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                'customerName', COALESCE(c.name, 'Walk-in Customer'),
                'totalAmount', to_char(ROUND(sub.total_amount, v_decimals), 'FM9999999990.0000'),
                'status', sub.status
            ) ORDER BY sub.created_at DESC, sub.id DESC
        ), '[]'::jsonb)
        INTO v_recent_sales_json
        FROM (
            SELECT s.id, s.sale_number, s.created_at, s.customer_id, s.total_amount, s.status
            FROM public.sales s
            WHERE s.organization_id = p_org_id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT 10
        ) sub
        LEFT JOIN public.customers c
          ON c.organization_id = p_org_id
         AND c.id = sub.customer_id;
    END IF;

    IF v_need_trend THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'bucketKey', rb.b_key,
                'bucketLabel', rb.b_label,
                'posNetSales', CASE WHEN v_has_sales THEN
                    to_char(ROUND(
                        COALESCE((v_pos_gross_b ->> rb.b_idx::text)::numeric, 0.0000)
                        - COALESCE((v_pos_ret_b ->> rb.b_idx::text)::numeric, 0.0000),
                        v_decimals
                    ), 'FM9999999990.0000')
                ELSE NULL END,
                'posNetRevenueExTax', CASE WHEN v_has_fin THEN
                    to_char(ROUND(
                        COALESCE((v_pos_ex_sales_b ->> rb.b_idx::text)::numeric, 0.0000)
                        - COALESCE((v_pos_ex_ret_b ->> rb.b_idx::text)::numeric, 0.0000),
                        v_decimals
                    ), 'FM9999999990.0000')
                ELSE NULL END,
                'rawPosNetRev', CASE WHEN v_has_fin THEN
                    to_char(
                        COALESCE((v_pos_ex_sales_b ->> rb.b_idx::text)::numeric, 0.0000)
                        - COALESCE((v_pos_ex_ret_b ->> rb.b_idx::text)::numeric, 0.0000),
                        'FM9999999990.0000000000'
                    )
                ELSE NULL END
            )
            ORDER BY rb.b_idx ASC
        ), '[]'::jsonb)
        INTO v_trend_json
        FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx);
    END IF;

    RETURN jsonb_build_object(
        'metadata', jsonb_build_object(
            'organizationName', v_org.name,
            'slug', v_org.slug,
            'businessType', v_org.business_type,
            'country', v_org.country,
            'currency', v_org.currency,
            'timezone', v_tz,
            'role', v_role::text,
            'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
            'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
            'prevFromDate', to_char(v_prev_from, 'YYYY-MM-DD'),
            'prevToDate', to_char(v_prev_to, 'YYYY-MM-DD'),
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'granularity', v_granularity
        ),
        'salesSummary', v_sales_json,
        'profitabilitySummary', v_profitability_json,
        'posFinanceParts', v_pos_finance_json,
        'posTrendBuckets', v_trend_json,
        'recentSales', v_recent_sales_json
    );
END;
$$;

-- ============================================================================
-- Part 2 (6/7): public.get_dashboard_financial_card_group (Workstream D2)
-- Strictly read-only parallel card-group RPC returning financialParts,
-- financeTrendBuckets, and overdueInvoicesAlerts.
-- Short-circuits with zero table scans when caller holds neither
-- financial_summaries:read nor invoices:read.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_dashboard_financial_card_group(
    p_org_id    UUID,
    p_from_date DATE,
    p_to_date   DATE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 2
SET parallel_setup_cost = 10
SET parallel_tuple_cost = 0.001
SET min_parallel_table_scan_size = '4MB'
SET min_parallel_index_scan_size = '4MB'
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_org               RECORD;
    v_tz                TEXT;
    v_org_today         DATE;
    v_decimals          INTEGER;
    v_days              INTEGER;
    v_prev_from         DATE;
    v_prev_to           DATE;
    v_from_ts           TIMESTAMPTZ;
    v_to_ts_excl        TIMESTAMPTZ;
    v_prev_from_ts      TIMESTAMPTZ;
    v_granularity       TEXT;

    v_has_fin           BOOLEAN;
    v_has_reports       BOOLEAN;
    v_has_inv_alerts    BOOLEAN;
    v_need_trend        BOOLEAN;

    v_inv_rev_ex_curr       NUMERIC := 0;
    v_inv_rev_ex_prev       NUMERIC := 0;
    v_inv_gross_curr        NUMERIC := 0;
    v_inv_gross_prev        NUMERIC := 0;
    v_pos_tenders_curr      NUMERIC := 0;
    v_pos_tenders_prev      NUMERIC := 0;
    v_pos_comp_ref_curr     NUMERIC := 0;
    v_pos_comp_ref_prev     NUMERIC := 0;
    v_pos_coll_curr         NUMERIC := 0;
    v_pos_coll_prev         NUMERIC := 0;
    v_inv_pay_curr          NUMERIC := 0;
    v_inv_pay_prev          NUMERIC := 0;

    v_exp_curr_total        NUMERIC := 0;
    v_exp_curr_paid         NUMERIC := 0;
    v_exp_curr_unpaid       NUMERIC := 0;
    v_exp_curr_net          NUMERIC := 0;
    v_exp_curr_tax          NUMERIC := 0;
    v_exp_prev_total        NUMERIC := 0;

    v_open_cnt              INTEGER := 0;
    v_open_bal              NUMERIC := 0;
    v_overdue_cnt           INTEGER := 0;
    v_overdue_bal           NUMERIC := 0;

    v_b_dates               DATE[];
    v_b_keys                TEXT[];
    v_b_labels              TEXT[];
    v_ts_bounds             TIMESTAMPTZ[];
    v_date_bounds           DATE[];

    v_inv_ex_b              JSONB := '{}'::jsonb;
    v_pos_tenders_b         JSONB := '{}'::jsonb;
    v_pos_refunds_b         JSONB := '{}'::jsonb;
    v_inv_pay_b             JSONB := '{}'::jsonb;
    v_exp_b                 JSONB := '{}'::jsonb;

    v_fin_parts_json        JSONB := NULL;
    v_fin_trend_json        JSONB := NULL;
    v_overdue_alerts_json   JSONB := NULL;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, currency, timezone
    INTO v_org
    FROM public.organizations
    WHERE id = p_org_id
      AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships m
        WHERE m.organization_id = p_org_id
          AND m.user_id = v_uid
          AND m.status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT public.check_user_permission(p_org_id, v_uid, 'dashboard:read') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_has_fin := public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read');
    v_has_reports := public.check_user_permission(p_org_id, v_uid, 'reports:read');
    v_has_inv_alerts := public.check_user_permission(p_org_id, v_uid, 'invoices:read');

    IF NOT v_has_fin AND NOT v_has_inv_alerts THEN
        RETURN jsonb_build_object(
            'financialParts', NULL,
            'financeTrendBuckets', NULL,
            'overdueInvoicesAlerts', NULL
        );
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_org_today := (now() AT TIME ZONE v_tz)::DATE;
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_days := (p_to_date - p_from_date) + 1;
    v_prev_from := p_from_date - v_days;
    v_prev_to := p_from_date - 1;

    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_prev_from_ts := (v_prev_from::timestamp AT TIME ZONE v_tz);

    v_granularity := CASE
        WHEN v_days <= 31 THEN 'daily'
        WHEN v_days <= 180 THEN 'weekly'
        ELSE 'monthly'
    END;

    v_need_trend := v_has_fin AND v_has_reports;

    IF v_need_trend THEN
        SELECT
            array_agg(d::date ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END ORDER BY d),
            array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END ORDER BY d),
            array_agg((d::date::timestamp AT TIME ZONE v_tz) ORDER BY d) || v_to_ts_excl,
            array_agg(d::date ORDER BY d) || (p_to_date + 1)
        INTO v_b_dates, v_b_keys, v_b_labels, v_ts_bounds, v_date_bounds
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d;
    END IF;

    IF v_has_fin THEN
        WITH inv_grouped AS (
            SELECT
                (i.issue_date >= p_from_date AND i.issue_date <= p_to_date) AS is_curr,
                (i.issue_date BETWEEN v_prev_from AND v_prev_to) AS is_prev,
                CASE WHEN v_need_trend AND i.issue_date BETWEEN p_from_date AND p_to_date
                     THEN width_bucket(i.issue_date, v_date_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(i.total_amount - i.tax_amount) FILTER (WHERE i.issue_date BETWEEN v_prev_from AND p_to_date) AS ex_amt,
                SUM(i.total_amount) FILTER (WHERE i.issue_date BETWEEN v_prev_from AND p_to_date) AS gross_amt,
                COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid'))::integer AS open_cnt,
                COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid')), 0.0000) AS open_bal,
                COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today)::integer AS ov_cnt,
                COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today), 0.0000) AS ov_bal
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid', 'paid')
              AND (i.issue_date BETWEEN v_prev_from AND p_to_date OR i.status IN ('issued', 'partially_paid'))
            GROUP BY 1, 2, 3
        )
        SELECT
            ROUND(COALESCE(SUM(ex_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(ex_amt) FILTER (WHERE is_prev), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(gross_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(gross_amt) FILTER (WHERE is_prev), 0.0000), v_decimals),
            COALESCE(SUM(open_cnt), 0)::integer,
            ROUND(COALESCE(SUM(open_bal), 0.0000), v_decimals),
            COALESCE(SUM(ov_cnt), 0)::integer,
            ROUND(COALESCE(SUM(ov_bal), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM (SELECT b_idx, SUM(ex_amt) AS amt FROM inv_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO
            v_inv_rev_ex_curr, v_inv_rev_ex_prev, v_inv_gross_curr, v_inv_gross_prev,
            v_open_cnt, v_open_bal, v_overdue_cnt, v_overdue_bal,
            v_inv_ex_b
        FROM inv_grouped;

        WITH pay_grouped AS (
            SELECT
                (p.created_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND p.created_at >= v_from_ts
                     THEN width_bucket(p.created_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(p.amount) AS amt
            FROM public.payments p
            WHERE p.organization_id = p_org_id
              AND p.created_at >= v_prev_from_ts
              AND p.created_at < v_to_ts_excl
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(amt) AS b_amt FROM pay_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_pos_tenders_curr, v_pos_tenders_prev, v_pos_tenders_b
        FROM pay_grouped;

        WITH ref_grouped AS (
            SELECT
                (r.updated_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND r.updated_at >= v_from_ts
                     THEN width_bucket(r.updated_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(r.amount) AS amt
            FROM public.refunds r
            WHERE r.organization_id = p_org_id
              AND r.status = 'completed'
              AND r.updated_at >= v_prev_from_ts
              AND r.updated_at < v_to_ts_excl
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(amt) AS b_amt FROM ref_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_pos_comp_ref_curr, v_pos_comp_ref_prev, v_pos_refunds_b
        FROM ref_grouped;

        v_pos_coll_curr := ROUND(v_pos_tenders_curr - v_pos_comp_ref_curr, v_decimals);
        v_pos_coll_prev := ROUND(v_pos_tenders_prev - v_pos_comp_ref_prev, v_decimals);

        WITH ip_grouped AS (
            SELECT
                (ip.payment_date >= p_from_date) AS is_curr,
                CASE WHEN v_need_trend AND ip.payment_date >= p_from_date
                     THEN width_bucket(ip.payment_date, v_date_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(ip.amount) AS amt
            FROM public.invoice_payments ip
            WHERE ip.organization_id = p_org_id
              AND ip.status = 'recorded'
              AND ip.payment_date BETWEEN v_prev_from AND p_to_date
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(amt) AS b_amt FROM ip_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_inv_pay_curr, v_inv_pay_prev, v_inv_pay_b
        FROM ip_grouped;

        WITH exp_grouped AS (
            SELECT
                (e.expense_date >= p_from_date) AS is_curr,
                CASE WHEN v_need_trend AND e.expense_date >= p_from_date
                     THEN width_bucket(e.expense_date, v_date_bounds)
                     ELSE 0
                END AS b_idx,
                SUM(e.total_amount) AS total_amt,
                SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid') AS paid_amt,
                SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid') AS unpaid_amt,
                SUM(e.net_amount) AS net_amt,
                SUM(e.tax_amount) AS tax_amt
            FROM public.expenses e
            WHERE e.organization_id = p_org_id
              AND e.lifecycle_status = 'active'
              AND e.expense_date BETWEEN v_prev_from AND p_to_date
            GROUP BY 1, 2
        )
        SELECT
            ROUND(COALESCE(SUM(total_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(paid_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(unpaid_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(net_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(tax_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(total_amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE((SELECT jsonb_object_agg(b_idx::text, b_amt) FROM (SELECT b_idx, SUM(total_amt) AS b_amt FROM exp_grouped WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub), '{}'::jsonb)
        INTO v_exp_curr_total, v_exp_curr_paid, v_exp_curr_unpaid, v_exp_curr_net, v_exp_curr_tax, v_exp_prev_total, v_exp_b
        FROM exp_grouped;

        v_fin_parts_json := jsonb_build_object(
            'invoicedRevenueExTax', jsonb_build_object(
                'current', to_char(v_inv_rev_ex_curr, 'FM9999999990.0000'),
                'previous', to_char(v_inv_rev_ex_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_inv_rev_ex_curr - v_inv_rev_ex_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_inv_rev_ex_prev <> 0 THEN ROUND(((v_inv_rev_ex_curr - v_inv_rev_ex_prev) / ABS(v_inv_rev_ex_prev)) * 100, 1) ELSE NULL END
            ),
            'invoicedGrossTotal', jsonb_build_object(
                'current', to_char(v_inv_gross_curr, 'FM9999999990.0000'),
                'previous', to_char(v_inv_gross_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_inv_gross_curr - v_inv_gross_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_inv_gross_prev <> 0 THEN ROUND(((v_inv_gross_curr - v_inv_gross_prev) / ABS(v_inv_gross_prev)) * 100, 1) ELSE NULL END
            ),
            'posNetCollections', jsonb_build_object(
                'current', to_char(v_pos_coll_curr, 'FM9999999990.0000'),
                'previous', to_char(v_pos_coll_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_pos_coll_curr - v_pos_coll_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_pos_coll_prev <> 0 THEN ROUND(((v_pos_coll_curr - v_pos_coll_prev) / ABS(v_pos_coll_prev)) * 100, 1) ELSE NULL END
            ),
            'invoicePaymentsCollected', jsonb_build_object(
                'current', to_char(v_inv_pay_curr, 'FM9999999990.0000'),
                'previous', to_char(v_inv_pay_prev, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_inv_pay_curr - v_inv_pay_prev, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_inv_pay_prev <> 0 THEN ROUND(((v_inv_pay_curr - v_inv_pay_prev) / ABS(v_inv_pay_prev)) * 100, 1) ELSE NULL END
            ),
            'activeExpenses', jsonb_build_object(
                'total', jsonb_build_object(
                    'current', to_char(v_exp_curr_total, 'FM9999999990.0000'),
                    'previous', to_char(v_exp_prev_total, 'FM9999999990.0000'),
                    'delta', to_char(ROUND(v_exp_curr_total - v_exp_prev_total, v_decimals), 'FM9999999990.0000'),
                    'pctChange', CASE WHEN v_exp_prev_total <> 0 THEN ROUND(((v_exp_curr_total - v_exp_prev_total) / ABS(v_exp_prev_total)) * 100, 1) ELSE NULL END
                ),
                'paid', to_char(v_exp_curr_paid, 'FM9999999990.0000'),
                'unpaid', to_char(v_exp_curr_unpaid, 'FM9999999990.0000'),
                'net', to_char(v_exp_curr_net, 'FM9999999990.0000'),
                'tax', to_char(v_exp_curr_tax, 'FM9999999990.0000')
            ),
            'receivablesSnapshot', jsonb_build_object(
                'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
                'openInvoiceCount', v_open_cnt,
                'openBalanceTotal', to_char(v_open_bal, 'FM9999999990.0000'),
                'overdueInvoiceCount', v_overdue_cnt,
                'overdueBalanceTotal', to_char(v_overdue_bal, 'FM9999999990.0000')
            )
        );

        IF v_need_trend THEN
            SELECT COALESCE(jsonb_agg(
                jsonb_build_object(
                    'bucketKey', rb.b_key,
                    'bucketLabel', rb.b_label,
                    'invoicedRevenueExTax', to_char(ROUND(COALESCE((v_inv_ex_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
                    'rawInvEx', to_char(COALESCE((v_inv_ex_b ->> rb.b_idx::text)::numeric, 0.0000), 'FM9999999990.0000000000'),
                    'cashCollected', to_char(ROUND(
                        (COALESCE((v_pos_tenders_b ->> rb.b_idx::text)::numeric, 0.0000) - COALESCE((v_pos_refunds_b ->> rb.b_idx::text)::numeric, 0.0000))
                        + COALESCE((v_inv_pay_b ->> rb.b_idx::text)::numeric, 0.0000),
                        v_decimals
                    ), 'FM9999999990.0000'),
                    'activeExpenses', to_char(ROUND(COALESCE((v_exp_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000')
                )
                ORDER BY rb.b_idx ASC
            ), '[]'::jsonb)
            INTO v_fin_trend_json
            FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx);
        END IF;
    END IF;

    IF v_has_inv_alerts THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', sub.id,
                'invoiceNumber', COALESCE(sub.invoice_number, 'Draft'),
                'customerName', sub.customer_name_snapshot,
                'dueDate', to_char(sub.due_date, 'YYYY-MM-DD'),
                'daysOverdue', (v_org_today - sub.due_date)::integer,
                'status', sub.status,
                'currency', sub.currency,
                'totalAmount', to_char(ROUND(sub.total_amount, v_decimals), 'FM9999999990.0000'),
                'paidAmount', to_char(ROUND(sub.paid_amount, v_decimals), 'FM9999999990.0000'),
                'outstandingBalance', to_char(ROUND(sub.outstanding_balance, v_decimals), 'FM9999999990.0000')
            ) ORDER BY sub.due_date ASC, sub.id ASC
        ), '[]'::jsonb)
        INTO v_overdue_alerts_json
        FROM (
            SELECT i.id, i.invoice_number, i.customer_name_snapshot, i.due_date, i.status, i.currency, i.total_amount, i.paid_amount, i.outstanding_balance
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid')
              AND i.due_date < v_org_today
            ORDER BY i.due_date ASC, i.id ASC
            LIMIT 10
        ) sub;
    END IF;

    RETURN jsonb_build_object(
        'financialParts', v_fin_parts_json,
        'financeTrendBuckets', v_fin_trend_json,
        'overdueInvoicesAlerts', v_overdue_alerts_json
    );
END;
$$;

-- ============================================================================
-- Part 2 (7/7): public.get_dashboard_operations_card_group (Workstream D2)
-- Strictly read-only parallel card-group RPC returning inventorySnapshot,
-- customersSnapshot, and pendingRefundsSnapshot.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_dashboard_operations_card_group(
    p_org_id    UUID,
    p_from_date DATE,
    p_to_date   DATE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 2
SET parallel_setup_cost = 10
SET parallel_tuple_cost = 0.001
SET min_parallel_table_scan_size = '4MB'
SET min_parallel_index_scan_size = '4MB'
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_org               RECORD;
    v_tz                TEXT;
    v_org_today         DATE;
    v_decimals          INTEGER;
    v_from_ts           TIMESTAMPTZ;
    v_to_ts_excl        TIMESTAMPTZ;

    v_has_reports       BOOLEAN;
    v_has_inv           BOOLEAN;
    v_has_inv_val       BOOLEAN;
    v_has_cust          BOOLEAN;
    v_has_refunds       BOOLEAN;

    v_inventory_json    JSONB := NULL;
    v_customers_json    JSONB := NULL;
    v_pending_ref_json  JSONB := NULL;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, currency, timezone
    INTO v_org
    FROM public.organizations
    WHERE id = p_org_id
      AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships m
        WHERE m.organization_id = p_org_id
          AND m.user_id = v_uid
          AND m.status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF NOT public.check_user_permission(p_org_id, v_uid, 'dashboard:read') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_org_today := (now() AT TIME ZONE v_tz)::DATE;
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);

    v_has_reports := public.check_user_permission(p_org_id, v_uid, 'reports:read');
    v_has_inv := public.check_user_permission(p_org_id, v_uid, 'inventory:read');
    v_has_inv_val := v_has_inv
                     AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
                     AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost');
    v_has_cust := public.check_user_permission(p_org_id, v_uid, 'customers:read');
    v_has_refunds := v_has_reports AND public.check_user_permission(p_org_id, v_uid, 'refunds:read');

    IF v_has_inv THEN
        WITH inv_base AS MATERIALIZED (
            SELECT
                inv.id AS inventory_id,
                inv.product_id,
                inv.quantity,
                inv.reorder_point,
                CASE
                    WHEN inv.quantity <= 0 THEN 'out_of_stock'
                    WHEN inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point THEN 'low_stock'
                    ELSE 'in_stock'
                END AS stock_status,
                pc.cost_price
            FROM public.inventory inv
            JOIN public.products p
              ON p.organization_id = inv.organization_id
             AND p.id = inv.product_id
            LEFT JOIN public.product_costs pc
              ON v_has_inv_val
             AND pc.organization_id = inv.organization_id
             AND pc.product_id = inv.product_id
            WHERE inv.organization_id = p_org_id
              AND p.status <> 'archived'
        ),
        inv_agg AS (
            SELECT
                COUNT(*)::integer AS total_tracked,
                COUNT(*) FILTER (WHERE stock_status = 'in_stock')::integer AS in_stock_cnt,
                COUNT(*) FILTER (WHERE stock_status = 'low_stock')::integer AS low_stock_cnt,
                COUNT(*) FILTER (WHERE stock_status = 'out_of_stock')::integer AS out_of_stock_cnt,
                CASE WHEN v_has_inv_val THEN
                    jsonb_build_object(
                        'totalValuation', to_char(ROUND(COALESCE(SUM(GREATEST(quantity, 0) * cost_price) FILTER (WHERE cost_price IS NOT NULL), 0.0000), v_decimals), 'FM9999999990.0000'),
                        'valuedProductsCount', COUNT(*) FILTER (WHERE cost_price IS NOT NULL)::integer,
                        'unvaluedProductsCount', COUNT(*) FILTER (WHERE cost_price IS NULL)::integer
                    )
                ELSE NULL
                END AS valuation_obj
            FROM inv_base
        ),
        alerts AS (
            SELECT COALESCE(jsonb_agg(
                jsonb_build_object(
                    'productId', sub.product_id,
                    'name', sub.product_name,
                    'sku', sub.sku,
                    'unitOfMeasure', sub.unit_of_measure,
                    'quantity', to_char(sub.quantity, 'FM9999999990.0000'),
                    'reorderPoint', CASE WHEN sub.reorder_point IS NULL THEN NULL ELSE to_char(sub.reorder_point, 'FM9999999990.0000') END,
                    'stockStatus', sub.stock_status
                ) ORDER BY sub.seq ASC
            ), '[]'::jsonb) AS rows_json
            FROM (
                SELECT lp.*, row_number() OVER () AS seq
                FROM (
                    SELECT
                        b.inventory_id,
                        b.product_id,
                        p.name AS product_name,
                        p.sku,
                        p.unit_of_measure,
                        b.quantity,
                        b.reorder_point,
                        b.stock_status
                    FROM inv_base b
                    JOIN public.products p
                      ON p.organization_id = p_org_id
                     AND p.id = b.product_id
                    WHERE b.stock_status IN ('out_of_stock', 'low_stock')
                    ORDER BY CASE WHEN b.stock_status = 'out_of_stock' THEN 0 ELSE 1 END ASC, b.quantity ASC, p.name ASC, b.inventory_id ASC
                    LIMIT 10
                ) lp
            ) sub
        )
        SELECT jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'totalTrackedProducts', inv_agg.total_tracked,
            'inStockCount', inv_agg.in_stock_cnt,
            'lowStockCount', inv_agg.low_stock_cnt,
            'outOfStockCount', inv_agg.out_of_stock_cnt,
            'valuation', inv_agg.valuation_obj,
            'lowStockAlerts', alerts.rows_json
        )
        INTO v_inventory_json
        FROM inv_agg, alerts;
    END IF;

    IF v_has_cust THEN
        SELECT jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'totalActiveCustomers', COUNT(*) FILTER (WHERE c.status = 'active')::integer,
            'newCustomersInPeriod', COUNT(*) FILTER (WHERE c.created_at >= v_from_ts AND c.created_at < v_to_ts_excl)::integer
        )
        INTO v_customers_json
        FROM public.customers c
        WHERE c.organization_id = p_org_id;
    END IF;

    IF v_has_refunds THEN
        SELECT jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'pendingRefundCount', COUNT(*)::integer,
            'pendingRefundAmount', to_char(ROUND(COALESCE(SUM(r.amount), 0.0000), v_decimals), 'FM9999999990.0000')
        )
        INTO v_pending_ref_json
        FROM public.refunds r
        WHERE r.organization_id = p_org_id
          AND r.status = 'pending';
    END IF;

    RETURN jsonb_build_object(
        'inventorySnapshot', v_inventory_json,
        'customersSnapshot', v_customers_json,
        'pendingRefundsSnapshot', v_pending_ref_json
    );
END;
$$;

-- ============================================================================
-- Part 3: Ownership, Fixed Search Path & Authenticated-Only Execution Grants
-- ============================================================================
ALTER FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_sales_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_sales_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_sales_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_dashboard_overview(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_dashboard_overview(UUID, DATE, DATE) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_overview(UUID, DATE, DATE) TO authenticated;

ALTER FUNCTION public.get_dashboard_pos_card_group(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_dashboard_pos_card_group(UUID, DATE, DATE) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_pos_card_group(UUID, DATE, DATE) TO authenticated;

ALTER FUNCTION public.get_dashboard_financial_card_group(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_dashboard_financial_card_group(UUID, DATE, DATE) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_financial_card_group(UUID, DATE, DATE) TO authenticated;

ALTER FUNCTION public.get_dashboard_operations_card_group(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_dashboard_operations_card_group(UUID, DATE, DATE) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_operations_card_group(UUID, DATE, DATE) TO authenticated;

COMMIT;
