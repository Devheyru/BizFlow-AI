-- ============================================================================
-- Migration: 20261220000039_optimize_analytics_rpcs_and_indexes.sql
-- Feature: 007 — Targeted Analytics Performance Remediation (NFR-001, NFR-002)
-- Description:
--   - Forward migration preserving 20261219000038 and all historical migrations untouched
--   - Adds 7 justified covering/partial B-tree indexes evidenced by EXPLAIN (ANALYZE, BUFFERS)
--   - Consolidates multi-pass table scans and replaces nested-loop range-bucket joins
--     with single-pass organization-timezone bucket aggregations across the 6 RPCs:
--       1. get_dashboard_overview
--       2. get_sales_analytics_report
--       3. get_revenue_receivables_report
--       4. get_pos_profitability_report
--       5. get_inventory_analytics_report
--       6. get_customer_analytics_report
--   - Preserves 100% of permission gates, NULL omission, NUMERIC precision, C1-C3 semantics,
--     SECURITY DEFINER ownership, pinned search_path, and revocations/grants.
-- ============================================================================

BEGIN;

-- ============================================================================
-- Part 1: Justified Covering & Partial B-Tree Indexes
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_sales_org_created_cover
    ON public.sales (organization_id, created_at DESC, id DESC)
    INCLUDE (status, total_amount, customer_id, created_by, sale_number);

CREATE INDEX IF NOT EXISTS idx_sales_org_voided_cover
    ON public.sales (organization_id, voided_at DESC)
    INCLUDE (total_amount, created_by)
    WHERE status = 'voided';

CREATE INDEX IF NOT EXISTS idx_sales_org_voided_created
    ON public.sales (organization_id, created_at DESC)
    WHERE status = 'voided';

CREATE INDEX IF NOT EXISTS idx_sale_items_org_sale_cover
    ON public.sale_items (organization_id, sale_id)
    INCLUDE (id, product_id, quantity, unit_cost, taxable_amount, total_price);

CREATE INDEX IF NOT EXISTS idx_payments_org_created_cover
    ON public.payments (organization_id, created_at DESC)
    INCLUDE (sale_id, payment_method, amount);

CREATE INDEX IF NOT EXISTS idx_invoices_org_open_due_cover
    ON public.invoices (organization_id, due_date ASC, id ASC)
    INCLUDE (invoice_number, customer_name_snapshot, status, currency, total_amount, paid_amount, outstanding_balance)
    WHERE status IN ('issued', 'partially_paid');

CREATE INDEX IF NOT EXISTS idx_invoices_org_qual_due_cover
    ON public.invoices (organization_id, due_date ASC, id ASC)
    INCLUDE (invoice_number, customer_name_snapshot, issue_date, status, total_amount, tax_amount, paid_amount, outstanding_balance)
    WHERE status IN ('issued', 'partially_paid', 'paid');

CREATE INDEX IF NOT EXISTS idx_invoices_org_issued_date_cover
    ON public.invoices (organization_id, issue_date)
    INCLUDE (status, total_amount, tax_amount, paid_amount, outstanding_balance, due_date, customer_id, invoice_number, customer_name_snapshot)
    WHERE status IN ('issued', 'partially_paid', 'paid');

CREATE INDEX IF NOT EXISTS idx_stock_movements_org_created_cover
    ON public.stock_movements (organization_id, created_at DESC)
    INCLUDE (movement_type, quantity_delta);

CREATE INDEX IF NOT EXISTS idx_expenses_org_active_date_cover
    ON public.expenses (organization_id, expense_date DESC, id DESC)
    INCLUDE (category_id, payment_status, net_amount, tax_amount, total_amount, expense_number, title, payee_name, payment_method, supersedes_expense_id)
    WHERE lifecycle_status = 'active';

-- ============================================================================
-- Part 2 (1/6): public.get_dashboard_overview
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

    -- Independent per-section permission flags (SEC-004, SEC-005)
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

    -- Current & previous POS/Finance/Expense scalars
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

    -- ========================================================================
    -- Single-Pass Sales + Sale Items + Returns Consolidation
    -- Uses O(log K) width_bucket(created_at, v_ts_bounds) and HashAggregate
    -- (no COUNT(DISTINCT) sort penalty in common costed paths)
    -- ========================================================================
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

        -- Single-pass Voided Sales (FM-05)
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

        -- Single-pass Returns & Return Items (short-circuit when zero returns exist in window)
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

    -- ========================================================================
    -- Block 1: salesSummary (reports:read AND sales:read)
    -- ========================================================================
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

    -- ========================================================================
    -- Block 2: financialSummary (financial_summaries:read — Owner & Admin only)
    -- ========================================================================
    IF v_has_fin THEN
        -- Separate statements allow independent parallel worker planning per heavy table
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

    -- ========================================================================
    -- Overdue Alerts (index LIMIT 10; open_invs aggregates already computed above)
    -- ========================================================================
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

    -- ========================================================================
    -- Block 3: profitabilitySummary (derived from single-pass si_totals/sri_totals)
    -- ========================================================================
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

    -- ========================================================================
    -- Block 4: inventorySnapshot (10k products single pass, zero string materialization)
    -- ========================================================================
    IF v_has_inv THEN
        WITH inv_agg AS (
            SELECT
                COUNT(*)::integer AS total_tracked,
                COUNT(*) FILTER (WHERE inv.quantity > 0 AND NOT (inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point))::integer AS in_stock_cnt,
                COUNT(*) FILTER (WHERE inv.quantity > 0 AND inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point)::integer AS low_stock_cnt,
                COUNT(*) FILTER (WHERE inv.quantity <= 0)::integer AS out_of_stock_cnt,
                CASE WHEN v_has_inv_val THEN
                    jsonb_build_object(
                        'totalValuation', to_char(ROUND(COALESCE(SUM(GREATEST(inv.quantity, 0) * pc.cost_price) FILTER (WHERE pc.cost_price IS NOT NULL), 0.0000), v_decimals), 'FM9999999990.0000'),
                        'valuedProductsCount', COUNT(*) FILTER (WHERE pc.cost_price IS NOT NULL)::integer,
                        'unvaluedProductsCount', COUNT(*) FILTER (WHERE pc.cost_price IS NULL)::integer
                    )
                ELSE NULL
                END AS valuation_obj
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
                ) ORDER BY sub.sort_bucket ASC, sub.quantity ASC, sub.product_name ASC, sub.inventory_id ASC
            ), '[]'::jsonb) AS rows_json
            FROM (
                SELECT
                    inv.id AS inventory_id,
                    inv.product_id,
                    p.name AS product_name,
                    p.sku,
                    p.unit_of_measure,
                    inv.quantity,
                    inv.reorder_point,
                    CASE WHEN inv.quantity <= 0 THEN 'out_of_stock' ELSE 'low_stock' END AS stock_status,
                    CASE WHEN inv.quantity <= 0 THEN 0 ELSE 1 END AS sort_bucket
                FROM public.inventory inv
                JOIN public.products p
                  ON p.organization_id = inv.organization_id
                 AND p.id = inv.product_id
                WHERE inv.organization_id = p_org_id
                  AND p.status <> 'archived'
                  AND (
                      inv.quantity <= 0
                      OR (inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point)
                  )
                ORDER BY
                    CASE WHEN inv.quantity <= 0 THEN 0 ELSE 1 END ASC,
                    inv.quantity ASC,
                    p.name ASC,
                    inv.id ASC
                LIMIT 10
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

    -- ========================================================================
    -- Block 5: customersSnapshot (customers:read)
    -- ========================================================================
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

    -- ========================================================================
    -- Block 6: pendingRefundsSnapshot (reports:read AND refunds:read)
    -- ========================================================================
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

    -- ========================================================================
    -- Block 8: recentSales (sales:read; covering index LIMIT 10)
    -- ========================================================================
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
            SELECT
                s.id,
                s.sale_number,
                s.created_at,
                s.customer_id,
                s.total_amount,
                s.status
            FROM public.sales s
            WHERE s.organization_id = p_org_id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT 10
        ) sub
        LEFT JOIN public.customers c
          ON c.organization_id = p_org_id
         AND c.id = sub.customer_id;
    END IF;

    -- ========================================================================
    -- Block 9: trendSeries (zero-scan lookup from pre-aggregated b_idx maps!)
    -- ========================================================================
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
-- Part 2 (2/6): public.get_sales_analytics_report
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

    -- Single-Pass Sales + Product + Category Aggregation (unfiltered parallel fast path without 50k CTE copy)
    IF v_filter_cashier IS NULL AND v_filter_status IS NULL AND v_filter_method IS NULL AND v_filter_cat_uuid IS NULL AND NOT v_filter_uncat THEN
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
            JOIN public.products pr
              ON pr.organization_id = p_org_id
             AND pr.id = COALESCE(ps.product_id, prt.product_id)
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
        JOIN public.products pr
          ON pr.organization_id = p_org_id
         AND pr.id = COALESCE(ps.product_id, prt.product_id)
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

    -- FM-07 Payments + Active Sales Tender Mix via partial voided-sales anti-join (avoids 50k sales Hash Join!)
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
        CASE WHEN v_has_payments THEN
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
        ELSE NULL END
    INTO v_pos_tenders_all, v_tender_json
    FROM pay_agg;

    -- FM-08 Refunds & Breakdown in ONE HashAggregate pass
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

    -- Zero-filled Trend Series (zero table scans; integer b_idx lookup)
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

    -- Paginated ledger: fast index-ordered path when unfiltered created_at sort, else generic top-K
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
                WHERE sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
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
                WHERE sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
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
                WHERE sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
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
-- Part 2 (3/6): public.get_revenue_receivables_report
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_revenue_receivables_report(
    p_org_id      UUID,
    p_from_date   DATE,
    p_to_date     DATE,
    p_granularity TEXT DEFAULT 'daily',
    p_sort_by     TEXT DEFAULT 'due_date',
    p_sort_dir    TEXT DEFAULT 'asc',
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
    v_org_today             DATE;
    v_decimals              INTEGER;
    v_days                  INTEGER;
    v_granularity           TEXT := COALESCE(NULLIF(lower(trim(p_granularity)), ''), 'daily');
    v_sort_by               TEXT := COALESCE(NULLIF(lower(trim(p_sort_by)), ''), 'due_date');
    v_sort_dir              TEXT := CASE WHEN lower(trim(COALESCE(p_sort_dir, 'asc'))) = 'desc' THEN 'desc' ELSE 'asc' END;
    v_page                  INTEGER := GREATEST(COALESCE(p_page, 1), 1);
    v_page_size             INTEGER := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
    v_offset                INTEGER;
    v_from_ts               TIMESTAMPTZ;
    v_to_ts_excl            TIMESTAMPTZ;

    v_pos_net_rev_ex        NUMERIC := 0;
    v_inv_rev_ex            NUMERIC := 0;
    v_inv_gross_total       NUMERIC := 0;
    v_issued_cnt            INTEGER := 0;
    v_paid_cnt              INTEGER := 0;
    v_part_paid_cnt         INTEGER := 0;
    v_combined_rev_ex       NUMERIC := 0;
    v_pos_tenders           NUMERIC := 0;
    v_pos_comp_refunds      NUMERIC := 0;
    v_pos_net_coll          NUMERIC := 0;
    v_inv_pay_coll          NUMERIC := 0;
    v_inv_pay_cnt           INTEGER := 0;
    v_total_cash_coll       NUMERIC := 0;

    v_open_cnt              INTEGER := 0;
    v_open_bal              NUMERIC := 0;
    v_overdue_cnt           INTEGER := 0;
    v_overdue_bal           NUMERIC := 0;

    v_b_dates               DATE[];
    v_b_keys                TEXT[];
    v_b_labels              TEXT[];
    v_ts_bounds             TIMESTAMPTZ[];
    v_date_bounds           DATE[];

    v_pos_ex_s_b            JSONB := '{}'::jsonb;
    v_pos_ex_r_b            JSONB := '{}'::jsonb;
    v_inv_b                 JSONB := '{}'::jsonb;
    v_pt_b                  JSONB := '{}'::jsonb;
    v_pr_b                  JSONB := '{}'::jsonb;
    v_ip_b                  JSONB := '{}'::jsonb;

    v_trend_json            JSONB := '[]'::jsonb;
    v_inv_pay_methods_json  JSONB := '[]'::jsonb;
    v_aging_json            JSONB := '[]'::jsonb;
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
        AND public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read')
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

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_org_today := (now() AT TIME ZONE v_tz)::DATE;
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_offset := (v_page - 1) * v_page_size;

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

    -- Single-Pass FM-04 POS Net Revenue (Ex-Tax) + Trend Map via width_bucket
    WITH pos_s_b AS (
        SELECT
            width_bucket(s.created_at, v_ts_bounds) AS b_idx,
            SUM(si.taxable_amount) AS amt
        FROM public.sales s
        JOIN public.sale_items si
          ON si.organization_id = s.organization_id
         AND si.sale_id = s.id
        WHERE s.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.created_at >= v_from_ts
          AND s.created_at < v_to_ts_excl
        GROUP BY 1
    ),
    pos_r_b AS (
        SELECT
            width_bucket(sr.created_at, v_ts_bounds) AS b_idx,
            SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) AS amt
        FROM public.sale_returns sr
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_return_items sri ON sri.organization_id = sr.organization_id AND sri.return_id = sr.id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts
          AND sr.created_at < v_to_ts_excl
        GROUP BY 1
    )
    SELECT
        ROUND(COALESCE((SELECT SUM(amt) FROM pos_s_b), 0.0000) - COALESCE((SELECT SUM(amt) FROM pos_r_b), 0.0000), v_decimals),
        COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM pos_s_b), '{}'::jsonb),
        COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM pos_r_b), '{}'::jsonb)
    INTO v_pos_net_rev_ex, v_pos_ex_s_b, v_pos_ex_r_b;

    -- Single-Pass Invoices Consolidation: Period Revenue + Open/Aging Receivables + Qual Total Count
    WITH inv_period_buckets AS (
        SELECT
            CASE WHEN i.issue_date BETWEEN p_from_date AND p_to_date
                 THEN width_bucket(i.issue_date, v_date_bounds)
                 ELSE 0
            END AS b_idx,
            SUM(i.total_amount - i.tax_amount) FILTER (WHERE i.issue_date BETWEEN p_from_date AND p_to_date) AS ex_amt,
            SUM(i.total_amount) FILTER (WHERE i.issue_date BETWEEN p_from_date AND p_to_date) AS gross_amt,
            COUNT(*) FILTER (WHERE i.issue_date BETWEEN p_from_date AND p_to_date)::integer AS issued_cnt,
            COUNT(*) FILTER (WHERE i.issue_date BETWEEN p_from_date AND p_to_date AND i.status = 'paid')::integer AS paid_cnt,
            COUNT(*) FILTER (WHERE i.issue_date BETWEEN p_from_date AND p_to_date AND i.status = 'partially_paid')::integer AS part_cnt,
            COUNT(*)::integer AS qual_cnt,
            COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid'))::integer AS open_cnt,
            COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid')), 0.0000) AS open_bal,
            COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today)::integer AS ov_cnt,
            COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today), 0.0000) AS ov_bal,
            COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) BETWEEN 1 AND 30)::integer AS c_1_30,
            COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) BETWEEN 1 AND 30), 0.0000) AS b_1_30,
            COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) BETWEEN 31 AND 60)::integer AS c_31_60,
            COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) BETWEEN 31 AND 60), 0.0000) AS b_31_60,
            COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) BETWEEN 61 AND 90)::integer AS c_61_90,
            COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) BETWEEN 61 AND 90), 0.0000) AS b_61_90,
            COUNT(*) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) >= 91)::integer AS c_90p,
            COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today AND (v_org_today - i.due_date) >= 91), 0.0000) AS b_90p
        FROM public.invoices i
        WHERE i.organization_id = p_org_id
          AND i.status IN ('issued', 'partially_paid', 'paid')
          AND (i.issue_date BETWEEN p_from_date AND p_to_date OR i.status IN ('issued', 'partially_paid'))
        GROUP BY 1
    )
    SELECT
        ROUND(COALESCE(SUM(ex_amt), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(gross_amt), 0.0000), v_decimals),
        COALESCE(SUM(issued_cnt)::integer, 0),
        COALESCE(SUM(paid_cnt)::integer, 0),
        COALESCE(SUM(part_cnt)::integer, 0),
        COALESCE(SUM(qual_cnt)::integer, 0),
        COALESCE(SUM(open_cnt)::integer, 0),
        ROUND(COALESCE(SUM(open_bal), 0.0000), v_decimals),
        COALESCE(SUM(ov_cnt)::integer, 0),
        ROUND(COALESCE(SUM(ov_bal), 0.0000), v_decimals),
        COALESCE((SELECT jsonb_object_agg(b_idx::text, COALESCE(ex_amt, 0.0000)) FROM inv_period_buckets WHERE b_idx > 0), '{}'::jsonb),
        jsonb_build_array(
            jsonb_build_object('bucket', '1_30', 'label', '1–30 Days', 'invoiceCount', COALESCE(SUM(c_1_30), 0)::integer, 'outstandingBalance', to_char(ROUND(COALESCE(SUM(b_1_30), 0.0000), v_decimals), 'FM9999999990.0000')),
            jsonb_build_object('bucket', '31_60', 'label', '31–60 Days', 'invoiceCount', COALESCE(SUM(c_31_60), 0)::integer, 'outstandingBalance', to_char(ROUND(COALESCE(SUM(b_31_60), 0.0000), v_decimals), 'FM9999999990.0000')),
            jsonb_build_object('bucket', '61_90', 'label', '61–90 Days', 'invoiceCount', COALESCE(SUM(c_61_90), 0)::integer, 'outstandingBalance', to_char(ROUND(COALESCE(SUM(b_61_90), 0.0000), v_decimals), 'FM9999999990.0000')),
            jsonb_build_object('bucket', '90_plus', 'label', '90+ Days', 'invoiceCount', COALESCE(SUM(c_90p), 0)::integer, 'outstandingBalance', to_char(ROUND(COALESCE(SUM(b_90p), 0.0000), v_decimals), 'FM9999999990.0000'))
        )
    INTO
        v_inv_rev_ex, v_inv_gross_total, v_issued_cnt, v_paid_cnt, v_part_paid_cnt,
        v_total_count, v_open_cnt, v_open_bal, v_overdue_cnt, v_overdue_bal,
        v_inv_b, v_aging_json
    FROM inv_period_buckets;

    v_combined_rev_ex := ROUND(v_pos_net_rev_ex + v_inv_rev_ex, v_decimals);

    -- Single-Pass FM-07 POS Tenders & Completed Refunds + Trend Maps via width_bucket
    WITH pt_agg AS (
        SELECT
            width_bucket(p.created_at, v_ts_bounds) AS b_idx,
            SUM(p.amount) AS amt
        FROM public.payments p
        WHERE p.organization_id = p_org_id
          AND p.created_at >= v_from_ts AND p.created_at < v_to_ts_excl
        GROUP BY 1
    )
    SELECT
        ROUND(COALESCE(SUM(amt), 0.0000), v_decimals),
        COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM pt_agg), '{}'::jsonb)
    INTO v_pos_tenders, v_pt_b
    FROM pt_agg;

    WITH pr_agg AS (
        SELECT
            width_bucket(r.updated_at, v_ts_bounds) AS b_idx,
            SUM(r.amount) AS amt
        FROM public.refunds r
        WHERE r.organization_id = p_org_id
          AND r.status = 'completed'
          AND r.updated_at >= v_from_ts AND r.updated_at < v_to_ts_excl
        GROUP BY 1
    )
    SELECT
        ROUND(COALESCE(SUM(amt), 0.0000), v_decimals),
        COALESCE((SELECT jsonb_object_agg(b_idx::text, amt) FROM pr_agg), '{}'::jsonb)
    INTO v_pos_comp_refunds, v_pr_b
    FROM pr_agg;

    v_pos_net_coll := ROUND(v_pos_tenders - v_pos_comp_refunds, v_decimals);

    -- Single-Pass FM-11 Invoice Payments Collected + Methods + Trend Map via width_bucket
    WITH ip_agg AS (
        SELECT
            width_bucket(ip.payment_date, v_date_bounds) AS b_idx,
            ip.payment_method,
            COUNT(*)::integer AS cnt,
            SUM(ip.amount) AS amt
        FROM public.invoice_payments ip
        WHERE ip.organization_id = p_org_id
          AND ip.status = 'recorded'
          AND ip.payment_date BETWEEN p_from_date AND p_to_date
        GROUP BY 1, 2
    )
    SELECT
        COALESCE(SUM(cnt)::integer, 0),
        ROUND(COALESCE(SUM(amt), 0.0000), v_decimals),
        COALESCE((
            SELECT jsonb_object_agg(b_idx::text, b_amt)
            FROM (SELECT b_idx, SUM(amt) AS b_amt FROM ip_agg GROUP BY b_idx) sub_b
        ), '{}'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'method', sub_m.payment_method,
                    'paymentCount', sub_m.m_cnt,
                    'amount', to_char(ROUND(sub_m.m_amt, v_decimals), 'FM9999999990.0000')
                ) ORDER BY sub_m.m_amt DESC, sub_m.payment_method ASC
            )
            FROM (
                SELECT payment_method, SUM(cnt)::integer AS m_cnt, SUM(amt) AS m_amt
                FROM ip_agg
                GROUP BY payment_method
            ) sub_m
        ), '[]'::jsonb)
    INTO v_inv_pay_cnt, v_inv_pay_coll, v_ip_b, v_inv_pay_methods_json
    FROM ip_agg;

    v_total_cash_coll := ROUND(v_pos_net_coll + v_inv_pay_coll, v_decimals);

    -- Zero-filled Revenue vs Cash Trend Series (zero table scans)
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'bucketKey', rb.b_key,
            'bucketLabel', rb.b_label,
            'posNetRevenueExTax', to_char(ROUND(COALESCE((v_pos_ex_s_b ->> rb.b_idx::text)::numeric, 0.0000) - COALESCE((v_pos_ex_r_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
            'invoicedRevenueExTax', to_char(ROUND(COALESCE((v_inv_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
            'combinedRevenueExTax', to_char(ROUND((COALESCE((v_pos_ex_s_b ->> rb.b_idx::text)::numeric, 0.0000) - COALESCE((v_pos_ex_r_b ->> rb.b_idx::text)::numeric, 0.0000)) + COALESCE((v_inv_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
            'posNetCollections', to_char(ROUND(COALESCE((v_pt_b ->> rb.b_idx::text)::numeric, 0.0000) - COALESCE((v_pr_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
            'invoicePaymentsCollected', to_char(ROUND(COALESCE((v_ip_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000'),
            'totalCashCollected', to_char(ROUND((COALESCE((v_pt_b ->> rb.b_idx::text)::numeric, 0.0000) - COALESCE((v_pr_b ->> rb.b_idx::text)::numeric, 0.0000)) + COALESCE((v_ip_b ->> rb.b_idx::text)::numeric, 0.0000), v_decimals), 'FM9999999990.0000')
        ) ORDER BY rb.b_idx ASC
    ), '[]'::jsonb)
    INTO v_trend_json
    FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx);

    -- Paginated qualifying issued/open invoices (static index-ordered fast paths!)
    IF v_sort_by = 'due_date' AND v_sort_dir = 'asc' THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', q.id,
                'invoiceNumber', COALESCE(q.invoice_number, 'Draft'),
                'customerName', q.customer_name_snapshot,
                'issueDate', to_char(q.issue_date, 'YYYY-MM-DD'),
                'dueDate', to_char(q.due_date, 'YYYY-MM-DD'),
                'status', q.status,
                'isOverdue', (q.status IN ('issued', 'partially_paid') AND q.due_date < v_org_today),
                'daysOverdue', CASE WHEN q.status IN ('issued', 'partially_paid') AND q.due_date < v_org_today THEN (v_org_today - q.due_date)::integer ELSE 0 END,
                'exTaxTotal', to_char(ROUND(q.total_amount - q.tax_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(q.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(q.total_amount, v_decimals), 'FM9999999990.0000'),
                'paidAmount', to_char(ROUND(q.paid_amount, v_decimals), 'FM9999999990.0000'),
                'outstandingBalance', to_char(ROUND(q.outstanding_balance, v_decimals), 'FM9999999990.0000')
            ) ORDER BY q.due_date ASC, q.id ASC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM (
            SELECT i.id, i.invoice_number, i.customer_name_snapshot, i.issue_date, i.due_date, i.status, i.tax_amount, i.total_amount, i.paid_amount, i.outstanding_balance
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid', 'paid')
              AND (i.issue_date BETWEEN p_from_date AND p_to_date OR i.status IN ('issued', 'partially_paid'))
            ORDER BY i.due_date ASC, i.id ASC
            LIMIT v_page_size OFFSET v_offset
        ) q;
    ELSIF v_sort_by = 'due_date' AND v_sort_dir = 'desc' THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', q.id,
                'invoiceNumber', COALESCE(q.invoice_number, 'Draft'),
                'customerName', q.customer_name_snapshot,
                'issueDate', to_char(q.issue_date, 'YYYY-MM-DD'),
                'dueDate', to_char(q.due_date, 'YYYY-MM-DD'),
                'status', q.status,
                'isOverdue', (q.status IN ('issued', 'partially_paid') AND q.due_date < v_org_today),
                'daysOverdue', CASE WHEN q.status IN ('issued', 'partially_paid') AND q.due_date < v_org_today THEN (v_org_today - q.due_date)::integer ELSE 0 END,
                'exTaxTotal', to_char(ROUND(q.total_amount - q.tax_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(q.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(q.total_amount, v_decimals), 'FM9999999990.0000'),
                'paidAmount', to_char(ROUND(q.paid_amount, v_decimals), 'FM9999999990.0000'),
                'outstandingBalance', to_char(ROUND(q.outstanding_balance, v_decimals), 'FM9999999990.0000')
            ) ORDER BY q.due_date DESC, q.id ASC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM (
            SELECT i.id, i.invoice_number, i.customer_name_snapshot, i.issue_date, i.due_date, i.status, i.tax_amount, i.total_amount, i.paid_amount, i.outstanding_balance
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid', 'paid')
              AND (i.issue_date BETWEEN p_from_date AND p_to_date OR i.status IN ('issued', 'partially_paid'))
            ORDER BY i.due_date DESC, i.id ASC
            LIMIT v_page_size OFFSET v_offset
        ) q;
    ELSE
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', q.id,
                'invoiceNumber', COALESCE(q.invoice_number, 'Draft'),
                'customerName', q.customer_name_snapshot,
                'issueDate', to_char(q.issue_date, 'YYYY-MM-DD'),
                'dueDate', to_char(q.due_date, 'YYYY-MM-DD'),
                'status', q.status,
                'isOverdue', (q.status IN ('issued', 'partially_paid') AND q.due_date < v_org_today),
                'daysOverdue', CASE WHEN q.status IN ('issued', 'partially_paid') AND q.due_date < v_org_today THEN (v_org_today - q.due_date)::integer ELSE 0 END,
                'exTaxTotal', to_char(ROUND(q.total_amount - q.tax_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(q.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(q.total_amount, v_decimals), 'FM9999999990.0000'),
                'paidAmount', to_char(ROUND(q.paid_amount, v_decimals), 'FM9999999990.0000'),
                'outstandingBalance', to_char(ROUND(q.outstanding_balance, v_decimals), 'FM9999999990.0000')
            )
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM (
            SELECT i.id, i.invoice_number, i.customer_name_snapshot, i.issue_date, i.due_date, i.status, i.tax_amount, i.total_amount, i.paid_amount, i.outstanding_balance
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid', 'paid')
              AND (i.issue_date BETWEEN p_from_date AND p_to_date OR i.status IN ('issued', 'partially_paid'))
            ORDER BY
                CASE WHEN v_sort_by = 'issue_date' AND v_sort_dir = 'asc' THEN i.issue_date END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'issue_date' AND v_sort_dir = 'desc' THEN i.issue_date END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'outstanding_balance' AND v_sort_dir = 'asc' THEN i.outstanding_balance END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'outstanding_balance' AND v_sort_dir = 'desc' THEN i.outstanding_balance END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'asc' THEN i.total_amount END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'desc' THEN i.total_amount END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'invoice_number' AND v_sort_dir = 'asc' THEN COALESCE(i.invoice_number, 'Draft') END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'invoice_number' AND v_sort_dir = 'desc' THEN COALESCE(i.invoice_number, 'Draft') END DESC NULLS LAST,
                i.due_date ASC,
                i.id ASC
            LIMIT v_page_size OFFSET v_offset
        ) q;
    END IF;

    RETURN jsonb_build_object(
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
        'granularity', v_granularity,
        'summary', jsonb_build_object(
            'posNetRevenueExTax', to_char(v_pos_net_rev_ex, 'FM9999999990.0000'),
            'invoicedRevenueExTax', to_char(v_inv_rev_ex, 'FM9999999990.0000'),
            'invoicedGrossTotal', to_char(v_inv_gross_total, 'FM9999999990.0000'),
            'issuedInvoiceCount', v_issued_cnt,
            'paidInvoiceCount', v_paid_cnt,
            'partiallyPaidInvoiceCount', v_part_paid_cnt,
            'combinedRevenueExTax', to_char(v_combined_rev_ex, 'FM9999999990.0000'),
            'posNetCollections', to_char(v_pos_net_coll, 'FM9999999990.0000'),
            'invoicePaymentsCollected', to_char(v_inv_pay_coll, 'FM9999999990.0000'),
            'invoicePaymentsCount', v_inv_pay_cnt,
            'totalCashCollected', to_char(v_total_cash_coll, 'FM9999999990.0000'),
            'openInvoiceCount', v_open_cnt,
            'openBalanceTotal', to_char(v_open_bal, 'FM9999999990.0000'),
            'overdueInvoiceCount', v_overdue_cnt,
            'overdueBalanceTotal', to_char(v_overdue_bal, 'FM9999999990.0000')
        ),
        'trendSeries', v_trend_json,
        'invoicePaymentMethods', v_inv_pay_methods_json,
        'overdueAgingBuckets', v_aging_json,
        'rows', v_rows_json,
        'totalCount', v_total_count,
        'page', v_page,
        'pageSize', v_page_size
    );
END;
$$;

-- ============================================================================
-- Part 2 (4/6): public.get_pos_profitability_report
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

    -- Single-Pass GROUPING SETS over Sales & Returns (zero 50k materialization; deferred product names!)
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
        JOIN public.products pr
          ON pr.organization_id = p_org_id
         AND pr.id = COALESCE(ps.product_id, prt.product_id)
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
-- Part 2 (5/6): public.get_inventory_analytics_report
-- Single-pass stock_movements aggregation using idx_stock_movements_org_created_cover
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

    WITH inv_rows AS MATERIALIZED (
        SELECT
            inv.id AS inventory_id,
            inv.product_id,
            p.name,
            p.sku,
            p.status AS product_status,
            p.unit_of_measure,
            COALESCE(cat.name, 'Uncategorized') AS category_name,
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
        JOIN public.products p ON p.organization_id = inv.organization_id AND p.id = inv.product_id
        LEFT JOIN public.product_categories cat ON cat.organization_id = p.organization_id AND cat.id = p.category_id
        LEFT JOIN public.product_costs pc ON v_has_valuation AND pc.organization_id = inv.organization_id AND pc.product_id = inv.product_id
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
        FROM inv_rows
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
            )
        ), '[]'::jsonb) AS rows_json
        FROM (
            SELECT product_id, name, sku, unit_of_measure, quantity, reorder_point, stock_status
            FROM inv_rows
            WHERE stock_status IN ('out_of_stock', 'low_stock')
            ORDER BY CASE WHEN stock_status = 'out_of_stock' THEN 0 ELSE 1 END ASC, quantity ASC, name ASC, inventory_id ASC
            LIMIT 25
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
        (SELECT COUNT(*)::integer FROM inv_rows WHERE v_filter_stock_status IS NULL OR stock_status = v_filter_stock_status),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'productId', r.product_id,
                    'name', r.name,
                    'sku', r.sku,
                    'productStatus', r.product_status,
                    'categoryName', r.category_name,
                    'unitOfMeasure', r.unit_of_measure,
                    'quantity', to_char(r.quantity, 'FM9999999990.0000'),
                    'reorderPoint', CASE WHEN r.reorder_point IS NULL THEN NULL ELSE to_char(r.reorder_point, 'FM9999999990.0000') END,
                    'stockStatus', r.stock_status,
                    'costPrice', CASE WHEN v_has_valuation AND r.cost_price IS NOT NULL THEN to_char(ROUND(r.cost_price, v_decimals), 'FM9999999990.0000') ELSE NULL END,
                    'lineValuation', CASE WHEN v_has_valuation AND r.line_valuation IS NOT NULL THEN to_char(r.line_valuation, 'FM9999999990.0000') ELSE NULL END
                )
            )
            FROM (
                SELECT *
                FROM inv_rows
                WHERE v_filter_stock_status IS NULL OR stock_status = v_filter_stock_status
                ORDER BY
                    CASE WHEN v_sort_by = 'quantity' AND v_sort_dir = 'asc' THEN quantity END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'quantity' AND v_sort_dir = 'desc' THEN quantity END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'asc' THEN name END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'desc' THEN name END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'line_valuation' AND v_sort_dir = 'asc' THEN line_valuation END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'line_valuation' AND v_sort_dir = 'desc' THEN line_valuation END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'stock_status' AND v_sort_dir = 'asc' THEN stock_status END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'stock_status' AND v_sort_dir = 'desc' THEN stock_status END DESC NULLS LAST,
                    quantity ASC,
                    inventory_id ASC
                LIMIT v_page_size OFFSET v_offset
            ) r
        ), '[]'::jsonb)
    INTO v_snapshot_json, v_low_stock_json, v_total_count, v_rows_json
    FROM snap s, low_prio lp;

    -- Single-Pass Stock Movements Summary & Trend via idx_stock_movements_org_created_cover
    IF v_has_history THEN
        WITH mvt_agg AS MATERIALIZED (
            SELECT
                sm.movement_type,
                CASE v_granularity
                    WHEN 'daily' THEN to_char((sm.created_at AT TIME ZONE v_tz)::date, 'YYYY-MM-DD')
                    WHEN 'weekly' THEN to_char(date_trunc('week', sm.created_at AT TIME ZONE v_tz)::date, 'IYYY-"W"IW')
                    ELSE to_char(date_trunc('month', sm.created_at AT TIME ZONE v_tz)::date, 'YYYY-MM')
                END AS b_key,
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
                b_key,
                SUM(cnt)::integer AS cnt,
                SUM(in_units) AS in_units,
                SUM(out_units) AS out_units
            FROM mvt_agg
            GROUP BY b_key
        ),
        raw_buckets AS (
            SELECT
                d::date AS b_date,
                CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END AS b_key,
                CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END AS b_label
            FROM generate_series(
                CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
                CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
                CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
            ) AS d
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
                    ) ORDER BY rb.b_date ASC
                )
                FROM raw_buckets rb
                LEFT JOIN mvt_by_bucket mb ON mb.b_key = rb.b_key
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
-- Part 2 (6/6): public.get_customer_analytics_report
-- Single-pass sales & returns consolidation (eliminates 3x 50k scans)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_customer_analytics_report(
    p_org_id    UUID,
    p_from_date DATE,
    p_to_date   DATE,
    p_sort_by   TEXT DEFAULT 'net_spend',
    p_sort_dir  TEXT DEFAULT 'desc',
    p_page      INTEGER DEFAULT 1,
    p_page_size INTEGER DEFAULT 20
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 0
SET jit = off
AS $$
DECLARE
    v_uid                   UUID := auth.uid();
    v_org                   RECORD;
    v_tz                    TEXT;
    v_decimals              INTEGER;
    v_sort_by               TEXT := COALESCE(NULLIF(lower(trim(p_sort_by)), ''), 'net_spend');
    v_sort_dir              TEXT := CASE WHEN lower(trim(COALESCE(p_sort_dir, 'desc'))) = 'asc' THEN 'asc' ELSE 'desc' END;
    v_page                  INTEGER := GREATEST(COALESCE(p_page, 1), 1);
    v_page_size             INTEGER := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
    v_offset                INTEGER;
    v_from_ts               TIMESTAMPTZ;
    v_to_ts_excl            TIMESTAMPTZ;
    v_has_fin               BOOLEAN;

    v_total_active_cust     INTEGER := 0;
    v_new_cust              INTEGER := 0;
    v_active_buyers         INTEGER := 0;
    v_cust_tx_cnt           INTEGER := 0;
    v_avg_orders            NUMERIC := 0;

    v_walk_tx_cnt           INTEGER := 0;
    v_walk_gross            NUMERIC := 0;
    v_walk_ret              NUMERIC := 0;
    v_walk_net              NUMERIC := 0;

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
        AND public.check_user_permission(p_org_id, v_uid, 'customers:read')
        AND public.check_user_permission(p_org_id, v_uid, 'sales:read')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_offset := (v_page - 1) * v_page_size;
    v_has_fin := public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read');

    SELECT
        COUNT(*) FILTER (WHERE c.status = 'active')::integer,
        COUNT(*) FILTER (WHERE c.created_at >= v_from_ts AND c.created_at < v_to_ts_excl)::integer
    INTO v_total_active_cust, v_new_cust
    FROM public.customers c
    WHERE c.organization_id = p_org_id;

    -- Single-Pass Sales & Returns Grouped by customer_id (NULL = Walk-In)
    WITH sales_by_cust AS MATERIALIZED (
        SELECT
            s.customer_id,
            COUNT(*)::integer AS order_cnt,
            SUM(s.total_amount) AS gross_spend,
            MAX(s.created_at) AS last_purchase_at
        FROM public.sales s
        WHERE s.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
        GROUP BY s.customer_id
    ),
    rets_by_cust AS MATERIALIZED (
        SELECT
            s.customer_id,
            SUM(sr.total_refund_amount) AS ret_amt
        FROM public.sale_returns sr
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
        GROUP BY s.customer_id
    ),
    cust_inv AS (
        SELECT
            i.customer_id,
            SUM(i.total_amount - i.tax_amount) AS billed_ex_tax
        FROM public.invoices i
        WHERE v_has_fin
          AND i.organization_id = p_org_id
          AND i.status IN ('issued', 'partially_paid', 'paid')
          AND i.issue_date BETWEEN p_from_date AND p_to_date
        GROUP BY i.customer_id
    ),
    joined AS MATERIALIZED (
        SELECT
            c.id AS customer_id,
            c.name,
            c.email,
            c.phone,
            c.status,
            COALESCE(cs.order_cnt, 0) AS order_count,
            ROUND(COALESCE(cs.gross_spend, 0.0000), v_decimals) AS gross_spend,
            ROUND(COALESCE(cr.ret_amt, 0.0000), v_decimals) AS returns_amt,
            ROUND(COALESCE(cs.gross_spend, 0.0000) - COALESCE(cr.ret_amt, 0.0000), v_decimals) AS net_spend,
            CASE WHEN COALESCE(cs.order_cnt, 0) > 0
                 THEN ROUND(COALESCE(cs.gross_spend, 0.0000) / cs.order_cnt, v_decimals)
                 ELSE ROUND(0.0000, v_decimals)
            END AS atv,
            cs.last_purchase_at,
            CASE WHEN v_has_fin THEN ROUND(COALESCE(ci.billed_ex_tax, 0.0000), v_decimals) ELSE NULL END AS invoiced_billed_total
        FROM public.customers c
        LEFT JOIN sales_by_cust cs ON cs.customer_id = c.id
        LEFT JOIN rets_by_cust cr ON cr.customer_id = c.id
        LEFT JOIN cust_inv ci ON v_has_fin AND ci.customer_id = c.id
        WHERE c.organization_id = p_org_id
          AND (cs.customer_id IS NOT NULL OR cr.customer_id IS NOT NULL OR (v_has_fin AND ci.customer_id IS NOT NULL))
    )
    SELECT
        COALESCE((SELECT COUNT(*)::integer FROM sales_by_cust WHERE customer_id IS NOT NULL), 0),
        COALESCE((SELECT SUM(order_cnt)::integer FROM sales_by_cust WHERE customer_id IS NOT NULL), 0),
        COALESCE((SELECT order_cnt FROM sales_by_cust WHERE customer_id IS NULL), 0),
        ROUND(COALESCE((SELECT gross_spend FROM sales_by_cust WHERE customer_id IS NULL), 0.0000), v_decimals),
        ROUND(COALESCE((SELECT ret_amt FROM rets_by_cust WHERE customer_id IS NULL), 0.0000), v_decimals),
        COALESCE((SELECT COUNT(*)::integer FROM joined), 0),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'customerId', r.customer_id,
                    'name', r.name,
                    'email', r.email,
                    'phone', r.phone,
                    'status', r.status,
                    'orderCount', r.order_count,
                    'grossSpend', to_char(r.gross_spend, 'FM9999999990.0000'),
                    'returnsAmount', to_char(r.returns_amt, 'FM9999999990.0000'),
                    'netPosSpend', to_char(r.net_spend, 'FM9999999990.0000'),
                    'averageOrderValue', to_char(r.atv, 'FM9999999990.0000'),
                    'lastPurchaseAt', CASE WHEN r.last_purchase_at IS NULL THEN NULL ELSE to_char(r.last_purchase_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
                    'invoicedBilledTotal', CASE WHEN r.invoiced_billed_total IS NULL THEN NULL ELSE to_char(r.invoiced_billed_total, 'FM9999999990.0000') END
                )
            )
            FROM (
                SELECT *
                FROM joined
                ORDER BY
                    CASE WHEN v_sort_by = 'net_spend' AND v_sort_dir = 'asc' THEN net_spend END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'net_spend' AND v_sort_dir = 'desc' THEN net_spend END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'order_count' AND v_sort_dir = 'asc' THEN order_count END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'order_count' AND v_sort_dir = 'desc' THEN order_count END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'last_purchase_at' AND v_sort_dir = 'asc' THEN last_purchase_at END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'last_purchase_at' AND v_sort_dir = 'desc' THEN last_purchase_at END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'asc' THEN name END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'desc' THEN name END DESC NULLS LAST,
                    net_spend DESC,
                    order_count DESC,
                    customer_id ASC
                LIMIT v_page_size OFFSET v_offset
            ) r
        ), '[]'::jsonb)
    INTO
        v_active_buyers, v_cust_tx_cnt,
        v_walk_tx_cnt, v_walk_gross, v_walk_ret,
        v_total_count, v_rows_json;

    v_avg_orders := CASE WHEN v_active_buyers > 0 THEN ROUND(v_cust_tx_cnt::numeric / v_active_buyers, 2) ELSE 0.00 END;
    v_walk_net := ROUND(v_walk_gross - v_walk_ret, v_decimals);

    RETURN jsonb_build_object(
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'summary', jsonb_build_object(
            'totalActiveCustomers', v_total_active_cust,
            'newCustomers', v_new_cust,
            'activeBuyingCustomers', v_active_buyers,
            'customerTransactionCount', v_cust_tx_cnt,
            'avgOrdersPerBuyingCustomer', v_avg_orders,
            'walkInSummary', jsonb_build_object(
                'transactionCount', v_walk_tx_cnt,
                'grossSales', to_char(v_walk_gross, 'FM9999999990.0000'),
                'returnsAmount', to_char(v_walk_ret, 'FM9999999990.0000'),
                'netPosSpend', to_char(v_walk_net, 'FM9999999990.0000')
            )
        ),
        'rows', v_rows_json,
        'totalCount', v_total_count,
        'page', v_page,
        'pageSize', v_page_size
    );
END;
$$;

-- ============================================================================
-- Part 2 (7/7): public.get_expense_analytics_report
-- Single-pass GROUPING SETS + width_bucket(expense_date) + index-ordered ledger
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_expense_analytics_report(
    p_org_id      UUID,
    p_from_date   DATE,
    p_to_date     DATE,
    p_granularity TEXT DEFAULT 'daily',
    p_filters     JSONB DEFAULT '{}'::jsonb,
    p_sort_by     TEXT DEFAULT 'expense_date',
    p_sort_dir    TEXT DEFAULT 'desc',
    p_page        INTEGER DEFAULT 1,
    p_page_size   INTEGER DEFAULT 20
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan
SET work_mem = '32MB'
SET max_parallel_workers_per_gather = 0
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
    v_granularity       TEXT := COALESCE(NULLIF(lower(trim(p_granularity)), ''), 'daily');
    v_sort_by           TEXT := COALESCE(NULLIF(lower(trim(p_sort_by)), ''), 'expense_date');
    v_sort_dir          TEXT := CASE WHEN lower(trim(COALESCE(p_sort_dir, 'desc'))) = 'asc' THEN 'asc' ELSE 'desc' END;
    v_page              INTEGER := GREATEST(COALESCE(p_page, 1), 1);
    v_page_size         INTEGER := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
    v_offset            INTEGER;

    v_filter_cat_id     UUID := NULL;
    v_filter_pay_stat   TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'paymentStatus', ''))), '');

    v_b_dates           DATE[];
    v_b_keys            TEXT[];
    v_b_labels          TEXT[];
    v_date_bounds       DATE[];

    v_active_cnt        INTEGER := 0;
    v_paid_cnt          INTEGER := 0;
    v_unpaid_cnt        INTEGER := 0;
    v_net_total         NUMERIC := 0;
    v_tax_total         NUMERIC := 0;
    v_curr_active_tot   NUMERIC := 0;
    v_curr_paid_tot     NUMERIC := 0;
    v_curr_unpaid_tot   NUMERIC := 0;
    v_prev_active_tot   NUMERIC := 0;
    v_prev_paid_tot     NUMERIC := 0;
    v_prev_unpaid_tot   NUMERIC := 0;

    v_trend_json        JSONB := '[]'::jsonb;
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
        AND public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read')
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

    IF NULLIF(trim(COALESCE(p_filters->>'categoryId', '')), '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        v_filter_cat_id := (p_filters->>'categoryId')::uuid;
    END IF;
    IF v_filter_pay_stat NOT IN ('paid', 'unpaid') THEN
        v_filter_pay_stat := NULL;
    END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_prev_from := p_from_date - v_days;
    v_prev_to := p_from_date - 1;
    v_offset := (v_page - 1) * v_page_size;

    SELECT
        array_agg(d::date ORDER BY d),
        array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END ORDER BY d),
        array_agg(CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END ORDER BY d),
        array_agg(d::date ORDER BY d) || (p_to_date + 1)
    INTO v_b_dates, v_b_keys, v_b_labels, v_date_bounds
    FROM generate_series(
        CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
        CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
        CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
    ) AS d;

    -- Single-Pass GROUPING SETS over active expenses [v_prev_from .. p_to_date]
    WITH exp_gs AS MATERIALIZED (
        SELECT
            GROUPING(sub.category_id) AS g_cat,
            sub.is_curr,
            sub.b_idx,
            sub.category_id,
            COUNT(*)::integer AS cnt,
            COUNT(*) FILTER (WHERE sub.payment_status = 'paid')::integer AS paid_cnt,
            COUNT(*) FILTER (WHERE sub.payment_status = 'unpaid')::integer AS unpaid_cnt,
            COALESCE(SUM(sub.net_amount), 0.0000) AS net_amt,
            COALESCE(SUM(sub.tax_amount), 0.0000) AS tax_amt,
            COALESCE(SUM(sub.total_amount), 0.0000) AS tot_amt,
            COALESCE(SUM(sub.total_amount) FILTER (WHERE sub.payment_status = 'paid'), 0.0000) AS paid_amt,
            COALESCE(SUM(sub.total_amount) FILTER (WHERE sub.payment_status = 'unpaid'), 0.0000) AS unpaid_amt,
            COUNT(*) FILTER (WHERE sub.is_curr)::integer AS curr_cnt,
            COALESCE(SUM(sub.net_amount) FILTER (WHERE sub.is_curr), 0.0000) AS curr_net_amt,
            COALESCE(SUM(sub.tax_amount) FILTER (WHERE sub.is_curr), 0.0000) AS curr_tax_amt,
            COALESCE(SUM(sub.total_amount) FILTER (WHERE sub.is_curr), 0.0000) AS curr_tot_amt,
            COALESCE(SUM(sub.total_amount) FILTER (WHERE sub.is_curr AND sub.payment_status = 'paid'), 0.0000) AS curr_paid_amt,
            COALESCE(SUM(sub.total_amount) FILTER (WHERE sub.is_curr AND sub.payment_status = 'unpaid'), 0.0000) AS curr_unpaid_amt
        FROM (
            SELECT
                (e.expense_date >= p_from_date) AS is_curr,
                CASE WHEN e.expense_date >= p_from_date THEN width_bucket(e.expense_date, v_date_bounds) ELSE 0 END AS b_idx,
                e.category_id,
                e.payment_status,
                e.net_amount,
                e.tax_amount,
                e.total_amount
            FROM public.expenses e
            WHERE e.organization_id = p_org_id
              AND e.lifecycle_status = 'active'
              AND e.expense_date BETWEEN v_prev_from AND p_to_date
              AND (v_filter_cat_id IS NULL OR e.category_id = v_filter_cat_id)
              AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat)
        ) sub
        GROUP BY GROUPING SETS ((sub.is_curr, sub.b_idx), (sub.category_id))
    )
    SELECT
        COALESCE(SUM(cnt) FILTER (WHERE g_cat = 1 AND is_curr), 0)::integer,
        COALESCE(SUM(paid_cnt) FILTER (WHERE g_cat = 1 AND is_curr), 0)::integer,
        COALESCE(SUM(unpaid_cnt) FILTER (WHERE g_cat = 1 AND is_curr), 0)::integer,
        ROUND(COALESCE(SUM(net_amt) FILTER (WHERE g_cat = 1 AND is_curr), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(tax_amt) FILTER (WHERE g_cat = 1 AND is_curr), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(tot_amt) FILTER (WHERE g_cat = 1 AND is_curr), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(paid_amt) FILTER (WHERE g_cat = 1 AND is_curr), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(unpaid_amt) FILTER (WHERE g_cat = 1 AND is_curr), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(tot_amt) FILTER (WHERE g_cat = 1 AND NOT is_curr), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(paid_amt) FILTER (WHERE g_cat = 1 AND NOT is_curr), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(unpaid_amt) FILTER (WHERE g_cat = 1 AND NOT is_curr), 0.0000), v_decimals),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'bucketKey', rb.b_key,
                    'bucketLabel', rb.b_label,
                    'activeTotal', to_char(ROUND(COALESCE(eg.tot_amt, 0.0000), v_decimals), 'FM9999999990.0000'),
                    'paidTotal', to_char(ROUND(COALESCE(eg.paid_amt, 0.0000), v_decimals), 'FM9999999990.0000'),
                    'unpaidTotal', to_char(ROUND(COALESCE(eg.unpaid_amt, 0.0000), v_decimals), 'FM9999999990.0000'),
                    'expenseCount', COALESCE(eg.cnt, 0)
                ) ORDER BY rb.b_idx ASC
            )
            FROM unnest(v_b_dates, v_b_keys, v_b_labels) WITH ORDINALITY AS rb(b_date, b_key, b_label, b_idx)
            LEFT JOIN (SELECT b_idx, tot_amt, paid_amt, unpaid_amt, cnt FROM exp_gs WHERE g_cat = 1 AND is_curr) eg ON eg.b_idx = rb.b_idx
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'categoryId', ec.id,
                    'categoryName', ec.name,
                    'categoryStatus', ec.status,
                    'expenseCount', sub_c.curr_cnt,
                    'netTotal', to_char(ROUND(sub_c.curr_net_amt, v_decimals), 'FM9999999990.0000'),
                    'taxTotal', to_char(ROUND(sub_c.curr_tax_amt, v_decimals), 'FM9999999990.0000'),
                    'totalAmount', to_char(ROUND(sub_c.curr_tot_amt, v_decimals), 'FM9999999990.0000'),
                    'paidAmount', to_char(ROUND(sub_c.curr_paid_amt, v_decimals), 'FM9999999990.0000'),
                    'unpaidAmount', to_char(ROUND(sub_c.curr_unpaid_amt, v_decimals), 'FM9999999990.0000')
                ) ORDER BY sub_c.curr_tot_amt DESC, ec.name ASC, ec.id ASC
            )
            FROM (SELECT category_id, curr_cnt, curr_net_amt, curr_tax_amt, curr_tot_amt, curr_paid_amt, curr_unpaid_amt FROM exp_gs WHERE g_cat = 0 AND curr_cnt > 0) sub_c
            JOIN public.expense_categories ec
              ON ec.organization_id = p_org_id
             AND ec.id = sub_c.category_id
        ), '[]'::jsonb)
    INTO
        v_active_cnt, v_paid_cnt, v_unpaid_cnt, v_net_total, v_tax_total,
        v_curr_active_tot, v_curr_paid_tot, v_curr_unpaid_tot,
        v_prev_active_tot, v_prev_paid_tot, v_prev_unpaid_tot,
        v_trend_json, v_cat_json
    FROM exp_gs;

    v_total_count := v_active_cnt;

    -- Index-ordered paginated expenses (deferred category name join!)
    IF v_filter_cat_id IS NULL AND v_filter_pay_stat IS NULL AND v_sort_by = 'expense_date' AND v_sort_dir = 'desc' THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', r.id, 'expenseNumber', r.expense_number,
                'expenseDate', to_char(r.expense_date, 'YYYY-MM-DD'),
                'title', r.title, 'payeeName', r.payee_name,
                'categoryId', ec.id, 'categoryName', ec.name, 'categoryStatus', ec.status,
                'paymentStatus', r.payment_status, 'paymentMethod', r.payment_method,
                'netAmount', to_char(ROUND(r.net_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(r.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(r.total_amount, v_decimals), 'FM9999999990.0000'),
                'isReplacementCorrection', (r.supersedes_expense_id IS NOT NULL)
            ) ORDER BY r.expense_date DESC, r.id DESC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM (
            SELECT e.id, e.expense_number, e.expense_date, e.title, e.payee_name, e.category_id, e.payment_status, e.payment_method, e.net_amount, e.tax_amount, e.total_amount, e.supersedes_expense_id
            FROM public.expenses e
            WHERE e.organization_id = p_org_id
              AND e.lifecycle_status = 'active'
              AND e.expense_date BETWEEN p_from_date AND p_to_date
            ORDER BY e.expense_date DESC, e.id DESC
            LIMIT v_page_size OFFSET v_offset
        ) r
        JOIN public.expense_categories ec ON ec.organization_id = p_org_id AND ec.id = r.category_id;
    ELSIF v_filter_cat_id IS NULL AND v_filter_pay_stat IS NULL AND v_sort_by = 'expense_date' AND v_sort_dir = 'asc' THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', r.id, 'expenseNumber', r.expense_number,
                'expenseDate', to_char(r.expense_date, 'YYYY-MM-DD'),
                'title', r.title, 'payeeName', r.payee_name,
                'categoryId', ec.id, 'categoryName', ec.name, 'categoryStatus', ec.status,
                'paymentStatus', r.payment_status, 'paymentMethod', r.payment_method,
                'netAmount', to_char(ROUND(r.net_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(r.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(r.total_amount, v_decimals), 'FM9999999990.0000'),
                'isReplacementCorrection', (r.supersedes_expense_id IS NOT NULL)
            ) ORDER BY r.expense_date ASC, r.id DESC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM (
            SELECT e.id, e.expense_number, e.expense_date, e.title, e.payee_name, e.category_id, e.payment_status, e.payment_method, e.net_amount, e.tax_amount, e.total_amount, e.supersedes_expense_id
            FROM public.expenses e
            WHERE e.organization_id = p_org_id
              AND e.lifecycle_status = 'active'
              AND e.expense_date BETWEEN p_from_date AND p_to_date
            ORDER BY e.expense_date ASC, e.id DESC
            LIMIT v_page_size OFFSET v_offset
        ) r
        JOIN public.expense_categories ec ON ec.organization_id = p_org_id AND ec.id = r.category_id;
    ELSE
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', r.id, 'expenseNumber', r.expense_number,
                'expenseDate', to_char(r.expense_date, 'YYYY-MM-DD'),
                'title', r.title, 'payeeName', r.payee_name,
                'categoryId', ec.id, 'categoryName', ec.name, 'categoryStatus', ec.status,
                'paymentStatus', r.payment_status, 'paymentMethod', r.payment_method,
                'netAmount', to_char(ROUND(r.net_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(r.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(r.total_amount, v_decimals), 'FM9999999990.0000'),
                'isReplacementCorrection', (r.supersedes_expense_id IS NOT NULL)
            ) ORDER BY r.seq ASC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM (
            SELECT sub.*, row_number() OVER () AS seq
            FROM (
                SELECT e.id, e.expense_number, e.expense_date, e.title, e.payee_name, e.category_id, e.payment_status, e.payment_method, e.net_amount, e.tax_amount, e.total_amount, e.supersedes_expense_id
                FROM public.expenses e
                WHERE e.organization_id = p_org_id
                  AND e.lifecycle_status = 'active'
                  AND e.expense_date BETWEEN p_from_date AND p_to_date
                  AND (v_filter_cat_id IS NULL OR e.category_id = v_filter_cat_id)
                  AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat)
                ORDER BY
                    CASE WHEN v_sort_by = 'expense_date' AND v_sort_dir = 'asc' THEN e.expense_date END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'expense_date' AND v_sort_dir = 'desc' THEN e.expense_date END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'asc' THEN e.total_amount END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'desc' THEN e.total_amount END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'expense_number' AND v_sort_dir = 'asc' THEN e.expense_number END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'expense_number' AND v_sort_dir = 'desc' THEN e.expense_number END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'payment_status' AND v_sort_dir = 'asc' THEN e.payment_status END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'payment_status' AND v_sort_dir = 'desc' THEN e.payment_status END DESC NULLS LAST,
                    e.expense_date DESC, e.id DESC
                LIMIT v_page_size OFFSET v_offset
            ) sub
        ) r
        JOIN public.expense_categories ec ON ec.organization_id = p_org_id AND ec.id = r.category_id;
    END IF;

    RETURN jsonb_build_object(
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'granularity', v_granularity,
        'summary', jsonb_build_object(
            'activeCount', v_active_cnt,
            'paidCount', v_paid_cnt,
            'unpaidCount', v_unpaid_cnt,
            'netTotal', to_char(v_net_total, 'FM9999999990.0000'),
            'taxTotal', to_char(v_tax_total, 'FM9999999990.0000'),
            'activeTotal', jsonb_build_object(
                'current', to_char(v_curr_active_tot, 'FM9999999990.0000'),
                'previous', to_char(v_prev_active_tot, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_curr_active_tot - v_prev_active_tot, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_prev_active_tot <> 0 THEN ROUND(((v_curr_active_tot - v_prev_active_tot) / ABS(v_prev_active_tot)) * 100, 1) ELSE NULL END
            ),
            'paidTotal', jsonb_build_object(
                'current', to_char(v_curr_paid_tot, 'FM9999999990.0000'),
                'previous', to_char(v_prev_paid_tot, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_curr_paid_tot - v_prev_paid_tot, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_prev_paid_tot <> 0 THEN ROUND(((v_curr_paid_tot - v_prev_paid_tot) / ABS(v_prev_paid_tot)) * 100, 1) ELSE NULL END
            ),
            'unpaidTotal', jsonb_build_object(
                'current', to_char(v_curr_unpaid_tot, 'FM9999999990.0000'),
                'previous', to_char(v_prev_unpaid_tot, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_curr_unpaid_tot - v_prev_unpaid_tot, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_prev_unpaid_tot <> 0 THEN ROUND(((v_curr_unpaid_tot - v_prev_unpaid_tot) / ABS(v_prev_unpaid_tot)) * 100, 1) ELSE NULL END
            )
        ),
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
-- Part 3: Re-Assert Explicit Ownership, Search Path & Revocations/Grants
-- ============================================================================
ALTER FUNCTION public.get_dashboard_overview(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_dashboard_overview(UUID, DATE, DATE) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_dashboard_overview(UUID, DATE, DATE) TO authenticated;

ALTER FUNCTION public.get_sales_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_sales_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_sales_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_revenue_receivables_report(UUID, DATE, DATE, TEXT, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_revenue_receivables_report(UUID, DATE, DATE, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_revenue_receivables_report(UUID, DATE, DATE, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_customer_analytics_report(UUID, DATE, DATE, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_customer_analytics_report(UUID, DATE, DATE, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_customer_analytics_report(UUID, DATE, DATE, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_expense_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_expense_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_expense_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

COMMIT;
