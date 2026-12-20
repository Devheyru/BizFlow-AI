-- ============================================================================
-- Migration: 20261220000041_optimize_prof_and_parallel_dashboard.sql
-- Feature: 007 — Performance Remediation & NFR Compliance (Pass 2)
-- Description:
--   - Forward-only migration preserving migrations 1-40 untouched.
--   - Remediates Workstream B (get_pos_profitability_report) tail latency:
--       * Zero-return unfiltered fast path eliminating sri_gs & Hash Full Join
--         when no sale_returns exist in period, deferring pr_cat join cleanly,
--         and tuning min_parallel_table_scan_size = '512kB' / parallel_tuple_cost = 0.01
--         so 4 parallel workers eliminate serial bottlenecks cleanly.
--   - Remediates Workstream D (4-way Parallel Dashboard Card Groups):
--       * Splits CardGrp1 (sales_stats + si_bucket_agg serial scan) into:
--           - public.get_dashboard_pos_sales_card_group (salesSummary, recentSales, posNetSales trend)
--           - public.get_dashboard_pos_prof_card_group (profitabilitySummary, posNetRevenueExTax)
--       * Keeps public.get_dashboard_pos_card_group updated & operational for callers.
--   - Strictly read-only SECURITY DEFINER RPCs owned by postgres with pinned search_path,
--     zero dynamic SQL, zero service_role bypass, and authenticated-only EXECUTE grants.
-- ============================================================================

BEGIN;

-- ============================================================================
-- Part 1: public.get_pos_profitability_report (Workstream B remediation)
-- Adds zero-return unfiltered fast path + 4-worker parallel tuning.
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
SET parallel_tuple_cost = 0.01
SET min_parallel_table_scan_size = '512kB'
SET min_parallel_index_scan_size = '512kB'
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

    IF NOT v_has_returns AND v_filter_cat_uuid IS NULL AND NOT v_filter_uncat THEN
        -- Zero-return unfiltered fast path: single si_gs GROUPING SETS pass without sri_gs or FULL OUTER JOIN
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
        pr_cat AS MATERIALIZED (
            SELECT pr.id, pr.category_id
            FROM public.products pr
            WHERE pr.organization_id = p_org_id
        ),
        cat_agg AS (
            SELECT
                pr.category_id,
                ROUND(SUM(s.costed_rev), v_decimals) AS c_rev,
                ROUND(SUM(s.out_cogs), v_decimals) AS c_cogs
            FROM si_gs s
            JOIN pr_cat pr ON pr.id = s.product_id
            WHERE s.g_prod = 0
            GROUP BY pr.category_id
        )
        SELECT
            ROUND(COALESCE((SELECT SUM(all_rev) FROM si_gs WHERE g_prod = 1), 0.0000), v_decimals),
            ROUND(COALESCE((SELECT SUM(costed_rev) FROM si_gs WHERE g_prod = 1), 0.0000), v_decimals),
            ROUND(COALESCE((SELECT SUM(out_cogs) FROM si_gs WHERE g_prod = 1), 0.0000), v_decimals),
            COALESCE((SELECT SUM(uncosted_lines) FROM si_gs WHERE g_prod = 1), 0)::integer,
            0,
            COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'bucketKey', rb.b_key,
                        'bucketLabel', rb.b_label,
                        'costedRevenueExTax', to_char(ROUND(COALESCE(sbt.costed_rev, 0.0000), v_decimals), 'FM9999999990.0000'),
                        'posCogs', to_char(ROUND(COALESCE(sbt.out_cogs, 0.0000), v_decimals), 'FM9999999990.0000'),
                        'posGrossProfit', to_char(ROUND(COALESCE(sbt.costed_rev, 0.0000) - COALESCE(sbt.out_cogs, 0.0000), v_decimals), 'FM9999999990.0000')
                    ) ORDER BY rb.b_idx ASC
                )
                FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx)
                LEFT JOIN (SELECT wb, costed_rev, out_cogs FROM si_gs WHERE g_prod = 1) sbt ON sbt.wb = rb.b_idx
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
            COALESCE((SELECT COUNT(*)::integer FROM si_gs WHERE g_prod = 0), 0),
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
                        SELECT
                            s.product_id,
                            COALESCE(s.costed_qty, 0.0000) AS net_qty,
                            ROUND(COALESCE(s.costed_rev, 0.0000), v_decimals) AS costed_rev,
                            ROUND(COALESCE(s.out_cogs, 0.0000), v_decimals) AS pos_cogs,
                            ROUND(COALESCE(s.costed_rev, 0.0000) - COALESCE(s.out_cogs, 0.0000), v_decimals) AS gross_profit,
                            COALESCE(s.uncosted_lines, 0)::integer AS uncosted_line_count
                        FROM si_gs s
                        LEFT JOIN public.products pr_sort
                          ON v_sort_by = 'name'
                         AND pr_sort.organization_id = p_org_id
                         AND pr_sort.id = s.product_id
                        WHERE s.g_prod = 0
                        ORDER BY
                            CASE WHEN v_sort_by = 'gross_profit' AND v_sort_dir = 'asc' THEN ROUND(COALESCE(s.costed_rev, 0.0000) - COALESCE(s.out_cogs, 0.0000), v_decimals) END ASC NULLS LAST,
                            CASE WHEN v_sort_by = 'gross_profit' AND v_sort_dir = 'desc' THEN ROUND(COALESCE(s.costed_rev, 0.0000) - COALESCE(s.out_cogs, 0.0000), v_decimals) END DESC NULLS LAST,
                            CASE WHEN v_sort_by = 'costed_revenue' AND v_sort_dir = 'asc' THEN ROUND(COALESCE(s.costed_rev, 0.0000), v_decimals) END ASC NULLS LAST,
                            CASE WHEN v_sort_by = 'costed_revenue' AND v_sort_dir = 'desc' THEN ROUND(COALESCE(s.costed_rev, 0.0000), v_decimals) END DESC NULLS LAST,
                            CASE WHEN v_sort_by = 'pos_cogs' AND v_sort_dir = 'asc' THEN ROUND(COALESCE(s.out_cogs, 0.0000), v_decimals) END ASC NULLS LAST,
                            CASE WHEN v_sort_by = 'pos_cogs' AND v_sort_dir = 'desc' THEN ROUND(COALESCE(s.out_cogs, 0.0000), v_decimals) END DESC NULLS LAST,
                            CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'asc' THEN pr_sort.name END ASC NULLS LAST,
                            CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'desc' THEN pr_sort.name END DESC NULLS LAST,
                            ROUND(COALESCE(s.costed_rev, 0.0000) - COALESCE(s.out_cogs, 0.0000), v_decimals) DESC,
                            s.product_id ASC
                        LIMIT v_page_size OFFSET v_offset
                    ) numbered
                ) r
                JOIN public.products pr
                  ON pr.organization_id = p_org_id
                 AND pr.id = r.product_id
                LEFT JOIN public.product_categories pc
                  ON pc.organization_id = p_org_id
                 AND pc.id = pr.category_id
            ), '[]'::jsonb)
        INTO
            v_all_pos_net_rev, v_costed_rev, v_pos_cogs,
            v_uncosted_lines_total, v_uncosted_ret_lines_total,
            v_trend_json, v_cat_json, v_total_count, v_rows_json;
    ELSE
        -- General path with sale_returns and/or category filter support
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
    END IF;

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

    IF v_has_returns AND v_uncosted_ret_lines_total > 0 THEN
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
-- Part 2 (A): public.get_dashboard_pos_sales_card_group (Workstream D2 4-way)
-- Strictly read-only RPC returning metadata, salesSummary, posSalesTrendBuckets,
-- and recentSales. Scans sales only (zero sale_items joins).
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_dashboard_pos_sales_card_group(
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
SET parallel_tuple_cost = 0.01
SET min_parallel_table_scan_size = '512kB'
SET min_parallel_index_scan_size = '512kB'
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
    v_need_sales_kpis   BOOLEAN;
    v_need_trend        BOOLEAN;

    v_pos_gross_curr    NUMERIC := 0;
    v_pos_gross_prev    NUMERIC := 0;
    v_pos_ret_curr      NUMERIC := 0;
    v_pos_ret_prev      NUMERIC := 0;
    v_pos_net_curr      NUMERIC := 0;
    v_pos_net_prev      NUMERIC := 0;
    v_tx_count_curr     INTEGER := 0;
    v_tx_count_prev     INTEGER := 0;
    v_atv_curr          NUMERIC := 0;
    v_atv_prev          NUMERIC := 0;
    v_void_count_curr   INTEGER := 0;
    v_void_count_prev   INTEGER := 0;
    v_void_amt_curr     NUMERIC := 0;
    v_void_amt_prev     NUMERIC := 0;

    v_b_dates           DATE[];
    v_b_keys            TEXT[];
    v_b_labels          TEXT[];
    v_ts_bounds         TIMESTAMPTZ[];

    v_pos_gross_b       JSONB := '{}'::jsonb;
    v_pos_ret_b         JSONB := '{}'::jsonb;

    v_sales_json        JSONB := NULL;
    v_trend_json        JSONB := NULL;
    v_recent_sales_json JSONB := NULL;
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

    v_need_sales_kpis := v_has_reports AND v_has_sales;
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

    IF v_need_sales_kpis THEN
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
        )
        SELECT
            ROUND(COALESCE(SUM(gross_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(gross_amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
            COALESCE(SUM(tx_cnt) FILTER (WHERE is_curr)::integer, 0),
            COALESCE(SUM(tx_cnt) FILTER (WHERE NOT is_curr)::integer, 0),
            COALESCE((
                SELECT jsonb_object_agg(b_idx::text, b_amt)
                FROM (SELECT b_idx, SUM(gross_amt) AS b_amt FROM sales_stats WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub
            ), '{}'::jsonb)
        INTO v_pos_gross_curr, v_pos_gross_prev, v_tx_count_curr, v_tx_count_prev, v_pos_gross_b
        FROM sales_stats;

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
            WITH ret_stats AS (
                SELECT
                    (sr.created_at >= v_from_ts) AS is_curr,
                    CASE WHEN v_need_trend AND sr.created_at >= v_from_ts
                         THEN width_bucket(sr.created_at, v_ts_bounds)
                         ELSE 0
                    END AS b_idx,
                    SUM(sr.total_refund_amount) AS ret_amt
                FROM public.sale_returns sr
                JOIN public.sales s
                  ON s.organization_id = sr.organization_id
                 AND s.id = sr.sale_id
                WHERE sr.organization_id = p_org_id
                  AND s.status <> 'voided'
                  AND sr.created_at >= v_prev_from_ts
                  AND sr.created_at < v_to_ts_excl
                GROUP BY 1, 2
            )
            SELECT
                ROUND(COALESCE(SUM(ret_amt) FILTER (WHERE is_curr), 0.0000), v_decimals),
                ROUND(COALESCE(SUM(ret_amt) FILTER (WHERE NOT is_curr), 0.0000), v_decimals),
                COALESCE((
                    SELECT jsonb_object_agg(b_idx::text, b_amt)
                    FROM (SELECT b_idx, SUM(ret_amt) AS b_amt FROM ret_stats WHERE v_need_trend AND b_idx > 0 GROUP BY b_idx) sub
                ), '{}'::jsonb)
            INTO v_pos_ret_curr, v_pos_ret_prev, v_pos_ret_b
            FROM ret_stats;
        ELSE
            v_pos_ret_curr := ROUND(0.0000, v_decimals);
            v_pos_ret_prev := ROUND(0.0000, v_decimals);
            v_pos_ret_b := '{}'::jsonb;
        END IF;

        v_pos_net_curr := ROUND(v_pos_gross_curr - v_pos_ret_curr, v_decimals);
        v_pos_net_prev := ROUND(v_pos_gross_prev - v_pos_ret_prev, v_decimals);
        v_atv_curr := CASE WHEN v_tx_count_curr > 0 THEN ROUND(v_pos_gross_curr / v_tx_count_curr, v_decimals) ELSE ROUND(0.0000, v_decimals) END;
        v_atv_prev := CASE WHEN v_tx_count_prev > 0 THEN ROUND(v_pos_gross_prev / v_tx_count_prev, v_decimals) ELSE ROUND(0.0000, v_decimals) END;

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
        'posSalesTrendBuckets', v_trend_json,
        'recentSales', v_recent_sales_json
    );
END;
$$;

-- ============================================================================
-- Part 2 (B): public.get_dashboard_pos_prof_card_group (Workstream D2 4-way)
-- Strictly read-only RPC returning profitabilitySummary, posFinanceParts
-- (posNetRevenueExTax), and posExTrendBuckets. Short-circuits with zero scans
-- when caller holds neither financial_summaries:read nor full profitability perms.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_dashboard_pos_prof_card_group(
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
SET parallel_tuple_cost = 0.01
SET min_parallel_table_scan_size = '512kB'
SET min_parallel_index_scan_size = '512kB'
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_org               RECORD;
    v_tz                TEXT;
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
    v_has_sales         BOOLEAN;
    v_has_prof          BOOLEAN;
    v_need_trend        BOOLEAN;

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

    v_pos_ex_sales_b        JSONB := '{}'::jsonb;
    v_pos_ex_ret_b          JSONB := '{}'::jsonb;

    v_profitability_json    JSONB := NULL;
    v_pos_finance_json      JSONB := NULL;
    v_trend_json            JSONB := NULL;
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
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = p_org_id AND user_id = v_uid AND status = 'active'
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
    v_has_sales := public.check_user_permission(p_org_id, v_uid, 'sales:read');
    v_has_prof := public.check_user_permission(p_org_id, v_uid, 'analytics:profitability')
                  AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
                  AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost')
                  AND v_has_sales;

    IF NOT (v_has_fin OR v_has_prof) THEN
        RETURN jsonb_build_object(
            'profitabilitySummary', NULL,
            'posFinanceParts', NULL,
            'posExTrendBuckets', NULL
        );
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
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
    v_need_trend := v_has_reports AND v_has_fin;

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

    WITH si_bucket_agg AS (
        SELECT
            (s.created_at >= v_from_ts) AS is_curr,
            CASE WHEN v_need_trend AND s.created_at >= v_from_ts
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
        WHERE s.organization_id = p_org_id
          AND s.status IN ('completed', 'partially_returned', 'returned')
          AND s.created_at >= v_prev_from_ts
          AND s.created_at < v_to_ts_excl
        GROUP BY 1, 2
    )
    SELECT
        COALESCE(SUM(taxable_amt) FILTER (WHERE is_curr), 0.0000),
        COALESCE(SUM(taxable_amt) FILTER (WHERE NOT is_curr), 0.0000),
        COALESCE(SUM(costed_rev) FILTER (WHERE is_curr), 0.0000),
        COALESCE(SUM(costed_rev) FILTER (WHERE NOT is_curr), 0.0000),
        COALESCE(SUM(out_cogs) FILTER (WHERE is_curr), 0.0000),
        COALESCE(SUM(out_cogs) FILTER (WHERE NOT is_curr), 0.0000),
        COALESCE(SUM(uncosted_line_cnt), 0)::integer,
        COALESCE((SELECT jsonb_object_agg(b_idx::text, ex_amt) FROM (
            SELECT b_idx, SUM(taxable_amt) AS ex_amt
            FROM si_bucket_agg WHERE v_need_trend AND b_idx > 0
            GROUP BY b_idx
        ) sub), '{}'::jsonb)
    INTO
        v_pos_taxable_curr, v_pos_taxable_prev,
        v_costed_sale_rev_curr, v_costed_sale_rev_prev,
        v_out_cogs_curr, v_out_cogs_prev, v_uncosted_s_lines,
        v_pos_ex_sales_b
    FROM si_bucket_agg;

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

    IF EXISTS (
        SELECT 1 FROM public.sale_returns sr
        WHERE sr.organization_id = p_org_id
          AND sr.created_at >= v_prev_from_ts
          AND sr.created_at < v_to_ts_excl
    ) THEN
        WITH sri_bucket_agg AS (
            SELECT
                (sr.created_at >= v_from_ts) AS is_curr,
                CASE WHEN v_need_trend AND sr.created_at >= v_from_ts
                     THEN width_bucket(sr.created_at, v_ts_bounds)
                     ELSE 0
                END AS b_idx,
                COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END), 0.0000) AS ret_ex,
                COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS costed_ret_ex,
                COALESCE(SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE), 0.0000) AS restock_cogs,
                COUNT(*) FILTER (WHERE si.unit_cost IS NULL AND sr.created_at >= v_from_ts)::integer AS uncosted_ret_lines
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
              AND sr.created_at >= v_prev_from_ts
              AND sr.created_at < v_to_ts_excl
            GROUP BY 1, 2
        )
        SELECT
            COALESCE(SUM(ret_ex) FILTER (WHERE is_curr), 0.0000),
            COALESCE(SUM(ret_ex) FILTER (WHERE NOT is_curr), 0.0000),
            COALESCE(SUM(costed_ret_ex) FILTER (WHERE is_curr), 0.0000),
            COALESCE(SUM(costed_ret_ex) FILTER (WHERE NOT is_curr), 0.0000),
            COALESCE(SUM(restock_cogs) FILTER (WHERE is_curr), 0.0000),
            COALESCE(SUM(restock_cogs) FILTER (WHERE NOT is_curr), 0.0000),
            COALESCE(SUM(uncosted_ret_lines), 0)::integer,
            COALESCE((SELECT jsonb_object_agg(b_idx::text, ex_amt) FROM (
                SELECT b_idx, SUM(ret_ex) AS ex_amt
                FROM sri_bucket_agg WHERE v_need_trend AND b_idx > 0
                GROUP BY b_idx
            ) sub), '{}'::jsonb)
        INTO
            v_pos_ret_ex_curr, v_pos_ret_ex_prev,
            v_costed_ret_rev_curr, v_costed_ret_rev_prev,
            v_restock_cogs_curr, v_restock_cogs_prev,
            v_uncosted_r_lines,
            v_pos_ex_ret_b
        FROM sri_bucket_agg;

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
        v_pos_ret_ex_curr := 0;
        v_pos_ret_ex_prev := 0;
        v_costed_ret_rev_curr := 0;
        v_costed_ret_rev_prev := 0;
        v_restock_cogs_curr := 0;
        v_restock_cogs_prev := 0;
        v_uncosted_ret_curr := 0;
        v_pos_ex_ret_b := '{}'::jsonb;
    END IF;

    v_pos_net_rev_curr := ROUND(v_pos_taxable_curr - v_pos_ret_ex_curr, v_decimals);
    v_pos_net_rev_prev := ROUND(v_pos_taxable_prev - v_pos_ret_ex_prev, v_decimals);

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

    IF v_need_trend THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'bucketKey', rb.b_key,
                'posNetRevenueExTax', to_char(ROUND(
                    COALESCE((v_pos_ex_sales_b ->> rb.b_idx::text)::numeric, 0.0000)
                    - COALESCE((v_pos_ex_ret_b ->> rb.b_idx::text)::numeric, 0.0000),
                    v_decimals
                ), 'FM9999999990.0000'),
                'rawPosNetRev', to_char(
                    COALESCE((v_pos_ex_sales_b ->> rb.b_idx::text)::numeric, 0.0000)
                    - COALESCE((v_pos_ex_ret_b ->> rb.b_idx::text)::numeric, 0.0000),
                    'FM9999999990.0000000000'
                )
            )
            ORDER BY rb.b_idx ASC
        ), '[]'::jsonb)
        INTO v_trend_json
        FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx);
    END IF;

    RETURN jsonb_build_object(
        'profitabilitySummary', v_profitability_json,
        'posFinanceParts', v_pos_finance_json,
        'posExTrendBuckets', v_trend_json
    );
END;
$$;

-- ============================================================================
-- Part 3: Explicit Ownership, Search-Path Hardening & Privilege Grants
-- ============================================================================
ALTER FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_dashboard_pos_sales_card_group(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_dashboard_pos_sales_card_group(UUID, DATE, DATE) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_pos_sales_card_group(UUID, DATE, DATE) TO authenticated;

ALTER FUNCTION public.get_dashboard_pos_prof_card_group(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_dashboard_pos_prof_card_group(UUID, DATE, DATE) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_pos_prof_card_group(UUID, DATE, DATE) TO authenticated;

COMMIT;
