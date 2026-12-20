-- ============================================================================
-- Migration: 20261219000038_dashboard_analytics_schema.sql
-- Feature: 007 — Dashboard & Analytics (Phase 1 & Phase 2: RBAC, Indexes & RPCs)
-- Tasks: T002–T007
-- Description:
--   - Zero new transactional tables or materialized views
--   - 4 new RBAC permissions & exact role grants (53 total catalog keys)
--   - 4 selective B-tree read indexes for date-range analytics
--   - 8 strictly read-only SECURITY DEFINER aggregation/export-read RPCs
--   - 1 fail-closed export audit RPC (public.log_report_export)
-- Compliance: BizFlow AI Constitution v1.1.0, Feature 007 Spec & RPC Contracts
-- ============================================================================

BEGIN;

-- ============================================================================
-- T002: Register Feature 007 RBAC Permissions & Exact Role Grants (C3: Option A)
-- Preserves all 49 pre-existing Feature 002–006 permissions & grants untouched.
-- ============================================================================
INSERT INTO public.permissions (id, category, description)
VALUES
    ('dashboard:read', 'dashboard', 'View organization workspace home and overview cards permitted by held domain permissions'),
    ('reports:read', 'reports', 'Access multi-domain analytics and tabular reports under /[slug]/reports'),
    ('analytics:profitability', 'analytics', 'View POS COGS and costed POS Gross Profit (requires inventory:read_valuation, products:read_cost, and sales:read)'),
    ('reports:export', 'reports', 'Export permitted reports in CSV and PDF summary formats')
ON CONFLICT (id) DO UPDATE
SET
    category = EXCLUDED.category,
    description = EXCLUDED.description;

INSERT INTO public.role_permissions (role, permission_id)
VALUES
    -- Owner: all 4 Feature 007 keys (dynamic owner catalog rule also preserved)
    ('owner', 'dashboard:read'),
    ('owner', 'reports:read'),
    ('owner', 'analytics:profitability'),
    ('owner', 'reports:export'),
    -- Admin: all 4 Feature 007 keys
    ('admin', 'dashboard:read'),
    ('admin', 'reports:read'),
    ('admin', 'analytics:profitability'),
    ('admin', 'reports:export'),
    -- Manager: dashboard:read, reports:read, analytics:profitability (NO reports:export, NO financial_summaries:read)
    ('manager', 'dashboard:read'),
    ('manager', 'reports:read'),
    ('manager', 'analytics:profitability'),
    -- Cashier: dashboard:read only (retains pre-existing Feature 002–005 domain permissions unchanged)
    ('cashier', 'dashboard:read')
ON CONFLICT (role, permission_id) DO NOTHING;

-- ============================================================================
-- T003: Selective B-Tree Read Indexes (No Transactional Table Modifications)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_sale_returns_org_created
    ON public.sale_returns (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payments_org_created
    ON public.payments (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_refunds_org_status_updated
    ON public.refunds (organization_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_customers_org_created
    ON public.customers (organization_id, created_at DESC);

-- ============================================================================
-- T004 (1/9): public.get_dashboard_overview
-- Read-only SECURITY DEFINER overview RPC enforcing per-section SQL gating.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_dashboard_overview(
    p_org_id    UUID,
    p_from_date DATE,
    p_to_date   DATE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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

    v_exp_curr              RECORD;
    v_exp_prev              RECORD;
    v_recv_open             RECORD;
    v_recv_overdue          RECORD;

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
    -- 1. Authentication Check
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    -- 2. Active Organization Validation
    SELECT id, name, slug, business_type, country, currency, timezone
    INTO v_org
    FROM public.organizations
    WHERE id = p_org_id
      AND is_active = TRUE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    -- 3. Active Membership Validation
    SELECT m.role
    INTO v_role
    FROM public.organization_memberships m
    WHERE m.organization_id = p_org_id
      AND m.user_id = v_uid
      AND m.status = 'active';
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    -- 4. Entry Permission Gate (unknown permissions fail closed)
    IF NOT public.check_user_permission(p_org_id, v_uid, 'dashboard:read') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    -- 5. Calendar Date Validation (<= 731 days)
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

    -- Evaluate independent domain permissions server-side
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

    -- ========================================================================
    -- Shared POS Sales / Ex-Tax Revenue / Return / Collection Metrics
    -- Computed only if caller holds financial_summaries:read, (reports:read + sales:read),
    -- or profitability gates. Never computed/exposed to Cashier.
    -- ========================================================================
    IF v_has_fin OR (v_has_reports AND v_has_sales) OR v_has_prof THEN
        -- POS Gross Sales (FM-01) & Tx Count (FM-06)
        SELECT
            ROUND(COALESCE(SUM(s.total_amount) FILTER (WHERE s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(s.total_amount) FILTER (WHERE s.created_at >= v_prev_from_ts AND s.created_at < v_prev_to_ts_excl), 0.0000), v_decimals),
            COUNT(*) FILTER (WHERE s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl)::integer,
            COUNT(*) FILTER (WHERE s.created_at >= v_prev_from_ts AND s.created_at < v_prev_to_ts_excl)::integer
        INTO v_pos_gross_curr, v_pos_gross_prev, v_tx_count_curr, v_tx_count_prev
        FROM public.sales s
        WHERE s.organization_id = p_org_id
          AND s.status IN ('completed', 'partially_returned', 'returned')
          AND s.created_at >= v_prev_from_ts
          AND s.created_at < v_to_ts_excl;

        -- POS Returns Tax-Inclusive (FM-02)
        SELECT
            ROUND(COALESCE(SUM(sr.total_refund_amount) FILTER (WHERE sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(sr.total_refund_amount) FILTER (WHERE sr.created_at >= v_prev_from_ts AND sr.created_at < v_prev_to_ts_excl), 0.0000), v_decimals)
        INTO v_pos_ret_curr, v_pos_ret_prev
        FROM public.sale_returns sr
        JOIN public.sales s
          ON s.organization_id = sr.organization_id
         AND s.id = sr.sale_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_prev_from_ts
          AND sr.created_at < v_to_ts_excl;

        v_pos_net_curr := ROUND(v_pos_gross_curr - v_pos_ret_curr, v_decimals);
        v_pos_net_prev := ROUND(v_pos_gross_prev - v_pos_ret_prev, v_decimals);
        v_atv_curr := CASE WHEN v_tx_count_curr > 0 THEN ROUND(v_pos_gross_curr / v_tx_count_curr, v_decimals) ELSE ROUND(0.0000, v_decimals) END;
        v_atv_prev := CASE WHEN v_tx_count_prev > 0 THEN ROUND(v_pos_gross_prev / v_tx_count_prev, v_decimals) ELSE ROUND(0.0000, v_decimals) END;

        -- POS Voided Sales (FM-05)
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

        -- POS Net Revenue Ex-Tax (FM-04) — needed for Financial Summary AND Profitability coverage
        WITH si_sums AS (
            SELECT
                COALESCE(SUM(si.taxable_amount) FILTER (WHERE s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl), 0.0000) AS curr_taxable,
                COALESCE(SUM(si.taxable_amount) FILTER (WHERE s.created_at >= v_prev_from_ts AND s.created_at < v_prev_to_ts_excl), 0.0000) AS prev_taxable
            FROM public.sale_items si
            JOIN public.sales s
              ON s.organization_id = si.organization_id
             AND s.id = si.sale_id
            WHERE si.organization_id = p_org_id
              AND s.status <> 'voided'
              AND s.created_at >= v_prev_from_ts
              AND s.created_at < v_to_ts_excl
        ),
        ret_sums AS (
            SELECT
                COALESCE(SUM(
                    CASE WHEN si.total_price > 0
                         THEN sri.refund_amount * (si.taxable_amount / si.total_price)
                         ELSE 0.0000
                    END
                ) FILTER (WHERE sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl), 0.0000) AS curr_ret_ex,
                COALESCE(SUM(
                    CASE WHEN si.total_price > 0
                         THEN sri.refund_amount * (si.taxable_amount / si.total_price)
                         ELSE 0.0000
                    END
                ) FILTER (WHERE sr.created_at >= v_prev_from_ts AND sr.created_at < v_prev_to_ts_excl), 0.0000) AS prev_ret_ex
            FROM public.sale_return_items sri
            JOIN public.sale_returns sr
              ON sr.organization_id = sri.organization_id
             AND sr.id = sri.return_id
            JOIN public.sales s
              ON s.organization_id = sr.organization_id
             AND s.id = sr.sale_id
            JOIN public.sale_items si
              ON si.organization_id = sri.organization_id
             AND si.id = sri.sale_item_id
            WHERE sri.organization_id = p_org_id
              AND s.status <> 'voided'
              AND sr.created_at >= v_prev_from_ts
              AND sr.created_at < v_to_ts_excl
        )
        SELECT
            ROUND(si_sums.curr_taxable - ret_sums.curr_ret_ex, v_decimals),
            ROUND(si_sums.prev_taxable - ret_sums.prev_ret_ex, v_decimals)
        INTO v_pos_net_rev_curr, v_pos_net_rev_prev
        FROM si_sums, ret_sums;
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
        -- Invoiced Revenue Ex-Tax & Gross Invoiced Total (FM-09)
        SELECT
            ROUND(COALESCE(SUM(i.total_amount - i.tax_amount) FILTER (WHERE i.issue_date BETWEEN p_from_date AND p_to_date), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(i.total_amount - i.tax_amount) FILTER (WHERE i.issue_date BETWEEN v_prev_from AND v_prev_to), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(i.total_amount) FILTER (WHERE i.issue_date BETWEEN p_from_date AND p_to_date), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(i.total_amount) FILTER (WHERE i.issue_date BETWEEN v_prev_from AND v_prev_to), 0.0000), v_decimals)
        INTO v_inv_rev_ex_curr, v_inv_rev_ex_prev, v_inv_gross_curr, v_inv_gross_prev
        FROM public.invoices i
        WHERE i.organization_id = p_org_id
          AND i.status IN ('issued', 'partially_paid', 'paid')
          AND i.issue_date BETWEEN v_prev_from AND p_to_date;

        v_comb_rev_curr := ROUND(v_pos_net_rev_curr + v_inv_rev_ex_curr, v_decimals);
        v_comb_rev_prev := ROUND(v_pos_net_rev_prev + v_inv_rev_ex_prev, v_decimals);

        -- Gross POS Tenders (all payments in period) & Completed Refunds (FM-07 / FM-08)
        SELECT
            ROUND(COALESCE(SUM(p.amount) FILTER (WHERE p.created_at >= v_from_ts AND p.created_at < v_to_ts_excl), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(p.amount) FILTER (WHERE p.created_at >= v_prev_from_ts AND p.created_at < v_prev_to_ts_excl), 0.0000), v_decimals)
        INTO v_pos_tenders_curr, v_pos_tenders_prev
        FROM public.payments p
        WHERE p.organization_id = p_org_id
          AND p.created_at >= v_prev_from_ts
          AND p.created_at < v_to_ts_excl;

        SELECT
            ROUND(COALESCE(SUM(r.amount) FILTER (WHERE r.updated_at >= v_from_ts AND r.updated_at < v_to_ts_excl), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(r.amount) FILTER (WHERE r.updated_at >= v_prev_from_ts AND r.updated_at < v_prev_to_ts_excl), 0.0000), v_decimals)
        INTO v_pos_comp_ref_curr, v_pos_comp_ref_prev
        FROM public.refunds r
        WHERE r.organization_id = p_org_id
          AND r.status = 'completed'
          AND r.updated_at >= v_prev_from_ts
          AND r.updated_at < v_to_ts_excl;

        v_pos_coll_curr := ROUND(v_pos_tenders_curr - v_pos_comp_ref_curr, v_decimals);
        v_pos_coll_prev := ROUND(v_pos_tenders_prev - v_pos_comp_ref_prev, v_decimals);

        -- Invoice Payments Collected (FM-11)
        SELECT
            ROUND(COALESCE(SUM(ip.amount) FILTER (WHERE ip.payment_date BETWEEN p_from_date AND p_to_date), 0.0000), v_decimals),
            ROUND(COALESCE(SUM(ip.amount) FILTER (WHERE ip.payment_date BETWEEN v_prev_from AND v_prev_to), 0.0000), v_decimals)
        INTO v_inv_pay_curr, v_inv_pay_prev
        FROM public.invoice_payments ip
        WHERE ip.organization_id = p_org_id
          AND ip.status = 'recorded'
          AND ip.payment_date BETWEEN v_prev_from AND p_to_date;

        -- Total Cash Collected (FM-12)
        v_cash_coll_curr := ROUND(v_pos_coll_curr + v_inv_pay_curr, v_decimals);
        v_cash_coll_prev := ROUND(v_pos_coll_prev + v_inv_pay_prev, v_decimals);

        -- Active Operating Expenses (FM-14)
        SELECT
            ROUND(COALESCE(SUM(e.total_amount), 0.0000), v_decimals) AS total_amt,
            ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid'), 0.0000), v_decimals) AS paid_amt,
            ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid'), 0.0000), v_decimals) AS unpaid_amt,
            ROUND(COALESCE(SUM(e.net_amount), 0.0000), v_decimals) AS net_amt,
            ROUND(COALESCE(SUM(e.tax_amount), 0.0000), v_decimals) AS tax_amt
        INTO v_exp_curr
        FROM public.expenses e
        WHERE e.organization_id = p_org_id
          AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN p_from_date AND p_to_date;

        SELECT
            ROUND(COALESCE(SUM(e.total_amount), 0.0000), v_decimals) AS total_amt,
            ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid'), 0.0000), v_decimals) AS paid_amt,
            ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid'), 0.0000), v_decimals) AS unpaid_amt,
            ROUND(COALESCE(SUM(e.net_amount), 0.0000), v_decimals) AS net_amt,
            ROUND(COALESCE(SUM(e.tax_amount), 0.0000), v_decimals) AS tax_amt
        INTO v_exp_prev
        FROM public.expenses e
        WHERE e.organization_id = p_org_id
          AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN v_prev_from AND v_prev_to;

        -- Point-in-time Open & Overdue Receivables As of Today (FM-13)
        SELECT
            COUNT(*)::integer AS open_cnt,
            ROUND(COALESCE(SUM(i.outstanding_balance), 0.0000), v_decimals) AS open_bal,
            COUNT(*) FILTER (WHERE i.due_date < v_org_today)::integer AS overdue_cnt,
            ROUND(COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.due_date < v_org_today), 0.0000), v_decimals) AS overdue_bal
        INTO v_recv_open
        FROM public.invoices i
        WHERE i.organization_id = p_org_id
          AND i.status IN ('issued', 'partially_paid');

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
                    'current', to_char(v_exp_curr.total_amt, 'FM9999999990.0000'),
                    'previous', to_char(v_exp_prev.total_amt, 'FM9999999990.0000'),
                    'delta', to_char(ROUND(v_exp_curr.total_amt - v_exp_prev.total_amt, v_decimals), 'FM9999999990.0000'),
                    'pctChange', CASE WHEN v_exp_prev.total_amt <> 0 THEN ROUND(((v_exp_curr.total_amt - v_exp_prev.total_amt) / ABS(v_exp_prev.total_amt)) * 100, 1) ELSE NULL END
                ),
                'paid', to_char(v_exp_curr.paid_amt, 'FM9999999990.0000'),
                'unpaid', to_char(v_exp_curr.unpaid_amt, 'FM9999999990.0000'),
                'net', to_char(v_exp_curr.net_amt, 'FM9999999990.0000'),
                'tax', to_char(v_exp_curr.tax_amt, 'FM9999999990.0000')
            ),
            'receivablesSnapshot', jsonb_build_object(
                'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
                'openInvoiceCount', v_recv_open.open_cnt,
                'openBalanceTotal', to_char(v_recv_open.open_bal, 'FM9999999990.0000'),
                'overdueInvoiceCount', v_recv_open.overdue_cnt,
                'overdueBalanceTotal', to_char(v_recv_open.overdue_bal, 'FM9999999990.0000')
            )
        );
    END IF;

    -- ========================================================================
    -- Block 3: profitabilitySummary (FM-15; requires all 4 gates, zero FM-16)
    -- ========================================================================
    IF v_has_prof THEN
        WITH costed_sales AS (
            SELECT
                COALESCE(SUM(si.taxable_amount) FILTER (WHERE s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl), 0.0000) AS curr_rev,
                COALESCE(SUM(si.taxable_amount) FILTER (WHERE s.created_at >= v_prev_from_ts AND s.created_at < v_prev_to_ts_excl), 0.0000) AS prev_rev,
                COALESCE(SUM(si.quantity * si.unit_cost) FILTER (WHERE s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl), 0.0000) AS curr_cogs,
                COALESCE(SUM(si.quantity * si.unit_cost) FILTER (WHERE s.created_at >= v_prev_from_ts AND s.created_at < v_prev_to_ts_excl), 0.0000) AS prev_cogs
            FROM public.sale_items si
            JOIN public.sales s
              ON s.organization_id = si.organization_id
             AND s.id = si.sale_id
            WHERE si.organization_id = p_org_id
              AND s.status <> 'voided'
              AND si.unit_cost IS NOT NULL
              AND s.created_at >= v_prev_from_ts
              AND s.created_at < v_to_ts_excl
        ),
        costed_returns AS (
            SELECT
                COALESCE(SUM(
                    CASE WHEN si.total_price > 0
                         THEN sri.refund_amount * (si.taxable_amount / si.total_price)
                         ELSE 0.0000
                    END
                ) FILTER (WHERE sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl), 0.0000) AS curr_ret_rev,
                COALESCE(SUM(
                    CASE WHEN si.total_price > 0
                         THEN sri.refund_amount * (si.taxable_amount / si.total_price)
                         ELSE 0.0000
                    END
                ) FILTER (WHERE sr.created_at >= v_prev_from_ts AND sr.created_at < v_prev_to_ts_excl), 0.0000) AS prev_ret_rev,
                COALESCE(SUM(sri.quantity * si.unit_cost) FILTER (WHERE sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl AND sri.restock_to_inventory = TRUE), 0.0000) AS curr_restock_cogs,
                COALESCE(SUM(sri.quantity * si.unit_cost) FILTER (WHERE sr.created_at >= v_prev_from_ts AND sr.created_at < v_prev_to_ts_excl AND sri.restock_to_inventory = TRUE), 0.0000) AS prev_restock_cogs
            FROM public.sale_return_items sri
            JOIN public.sale_returns sr
              ON sr.organization_id = sri.organization_id
             AND sr.id = sri.return_id
            JOIN public.sales s
              ON s.organization_id = sr.organization_id
             AND s.id = sr.sale_id
            JOIN public.sale_items si
              ON si.organization_id = sri.organization_id
             AND si.id = sri.sale_item_id
            WHERE sri.organization_id = p_org_id
              AND s.status <> 'voided'
              AND si.unit_cost IS NOT NULL
              AND sr.created_at >= v_prev_from_ts
              AND sr.created_at < v_to_ts_excl
        )
        SELECT
            ROUND(cs.curr_rev - cr.curr_ret_rev, v_decimals),
            ROUND(cs.prev_rev - cr.prev_ret_rev, v_decimals),
            ROUND(cs.curr_cogs - cr.curr_restock_cogs, v_decimals),
            ROUND(cs.prev_cogs - cr.prev_restock_cogs, v_decimals)
        INTO v_costed_rev_curr, v_costed_rev_prev, v_pos_cogs_curr, v_pos_cogs_prev
        FROM costed_sales cs, costed_returns cr;

        v_pos_gp_curr := ROUND(v_costed_rev_curr - v_pos_cogs_curr, v_decimals);
        v_pos_gp_prev := ROUND(v_costed_rev_prev - v_pos_cogs_prev, v_decimals);
        v_pos_gp_margin_curr := CASE WHEN v_costed_rev_curr > 0 THEN ROUND((v_pos_gp_curr / v_costed_rev_curr) * 100, 1) ELSE NULL END;
        v_uncosted_rev_curr := ROUND(v_pos_net_rev_curr - v_costed_rev_curr, v_decimals);

        SELECT COUNT(DISTINCT s.id)::integer
        INTO v_uncosted_sales_curr
        FROM public.sales s
        JOIN public.sale_items si
          ON si.organization_id = s.organization_id
         AND si.sale_id = s.id
        WHERE s.organization_id = p_org_id
          AND s.status <> 'voided'
          AND si.unit_cost IS NULL
          AND s.created_at >= v_from_ts
          AND s.created_at < v_to_ts_excl;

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
          AND si.unit_cost IS NULL
          AND sr.created_at >= v_from_ts
          AND sr.created_at < v_to_ts_excl;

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
    -- Block 4: inventorySnapshot (inventory:read; valuation requires triple gate)
    -- ========================================================================
    IF v_has_inv THEN
        WITH inv_base AS (
            SELECT
                inv.id AS inventory_id,
                inv.product_id,
                inv.quantity,
                inv.reorder_point,
                p.name AS product_name,
                p.sku,
                p.unit_of_measure,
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
        agg AS (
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
                )
            ), '[]'::jsonb) AS rows_json
            FROM (
                SELECT product_id, product_name, sku, unit_of_measure, quantity, reorder_point, stock_status
                FROM inv_base
                WHERE stock_status IN ('out_of_stock', 'low_stock')
                ORDER BY
                    CASE WHEN stock_status = 'out_of_stock' THEN 0 ELSE 1 END ASC,
                    quantity ASC,
                    product_name ASC,
                    inventory_id ASC
                LIMIT 10
            ) sub
        )
        SELECT jsonb_build_object(
            'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
            'totalTrackedProducts', agg.total_tracked,
            'inStockCount', agg.in_stock_cnt,
            'lowStockCount', agg.low_stock_cnt,
            'outOfStockCount', agg.out_of_stock_cnt,
            'valuation', agg.valuation_obj,
            'lowStockAlerts', alerts.rows_json
        )
        INTO v_inventory_json
        FROM agg, alerts;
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
    -- Block 7: overdueInvoicesAlerts (invoices:read; strictly individual rows)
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
            )
        ), '[]'::jsonb)
        INTO v_overdue_alerts_json
        FROM (
            SELECT
                i.id,
                i.invoice_number,
                i.customer_name_snapshot,
                i.due_date,
                i.status,
                i.currency,
                i.total_amount,
                i.paid_amount,
                i.outstanding_balance
            FROM public.invoices i
            WHERE i.organization_id = p_org_id
              AND i.status IN ('issued', 'partially_paid')
              AND i.due_date < v_org_today
            ORDER BY i.due_date ASC, i.id ASC
            LIMIT 10
        ) sub;
    END IF;

    -- ========================================================================
    -- Block 8: recentSales (sales:read; per-sale totalAmount only, zero costs)
    -- ========================================================================
    IF v_has_sales THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'id', sub.id,
                'saleNumber', sub.sale_number,
                'createdAt', to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                'customerName', sub.customer_name,
                'totalAmount', to_char(ROUND(sub.total_amount, v_decimals), 'FM9999999990.0000'),
                'status', sub.status
            )
        ), '[]'::jsonb)
        INTO v_recent_sales_json
        FROM (
            SELECT
                s.id,
                s.sale_number,
                s.created_at,
                COALESCE(c.name, 'Walk-in Customer') AS customer_name,
                s.total_amount,
                s.status
            FROM public.sales s
            LEFT JOIN public.customers c
              ON c.organization_id = s.organization_id
             AND c.id = s.customer_id
            WHERE s.organization_id = p_org_id
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT 10
        ) sub;
    END IF;

    -- ========================================================================
    -- Block 9: trendSeries (reports:read AND (sales:read OR financial_summaries:read))
    -- Zero-filled buckets anchored strictly to organization timezone
    -- ========================================================================
    IF v_has_reports AND (v_has_sales OR v_has_fin) THEN
        WITH raw_buckets AS (
            SELECT
                CASE v_granularity
                    WHEN 'daily' THEN d::date
                    WHEN 'weekly' THEN GREATEST(d::date, p_from_date)
                    ELSE GREATEST(d::date, p_from_date)
                END AS b_start,
                CASE v_granularity
                    WHEN 'daily' THEN d::date
                    WHEN 'weekly' THEN LEAST((d::date + 6), p_to_date)
                    ELSE LEAST(((d::date + INTERVAL '1 month' - INTERVAL '1 day')::date), p_to_date)
                END AS b_end,
                CASE v_granularity
                    WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD')
                    WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW')
                    ELSE to_char(d::date, 'YYYY-MM')
                END AS b_key,
                CASE v_granularity
                    WHEN 'daily' THEN to_char(d::date, 'Mon DD')
                    WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD')
                    ELSE to_char(d::date, 'Mon YYYY')
                END AS b_label
            FROM generate_series(
                CASE v_granularity
                    WHEN 'daily' THEN p_from_date::timestamp
                    WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp)
                    ELSE date_trunc('month', p_from_date::timestamp)
                END,
                CASE v_granularity
                    WHEN 'daily' THEN p_to_date::timestamp
                    WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp)
                    ELSE date_trunc('month', p_to_date::timestamp)
                END,
                CASE v_granularity
                    WHEN 'daily' THEN INTERVAL '1 day'
                    WHEN 'weekly' THEN INTERVAL '7 days'
                    ELSE INTERVAL '1 month'
                END
            ) AS d
        ),
        buckets AS (
            SELECT
                b_key,
                b_label,
                b_start,
                b_end,
                (b_start::timestamp AT TIME ZONE v_tz) AS ts_start,
                ((b_end + 1)::timestamp AT TIME ZONE v_tz) AS ts_end_excl
            FROM raw_buckets
        ),
        pos_gross_b AS (
            SELECT b.b_key, COALESCE(SUM(s.total_amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.sales s
              ON s.organization_id = p_org_id
             AND s.status IN ('completed', 'partially_returned', 'returned')
             AND s.created_at >= b.ts_start
             AND s.created_at < b.ts_end_excl
            GROUP BY b.b_key
        ),
        pos_ret_b AS (
            SELECT b.b_key, COALESCE(SUM(sr.total_refund_amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.sale_returns sr
              ON sr.organization_id = p_org_id
             AND sr.created_at >= b.ts_start
             AND sr.created_at < b.ts_end_excl
            LEFT JOIN public.sales s
              ON s.organization_id = sr.organization_id
             AND s.id = sr.sale_id
            WHERE sr.id IS NULL OR s.status <> 'voided'
            GROUP BY b.b_key
        ),
        pos_ex_tax_sales_b AS (
            SELECT b.b_key, COALESCE(SUM(si.taxable_amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.sales s
              ON v_has_fin
             AND s.organization_id = p_org_id
             AND s.status <> 'voided'
             AND s.created_at >= b.ts_start
             AND s.created_at < b.ts_end_excl
            LEFT JOIN public.sale_items si
              ON v_has_fin
             AND si.organization_id = s.organization_id
             AND si.sale_id = s.id
            GROUP BY b.b_key
        ),
        pos_ex_tax_ret_b AS (
            SELECT
                b.b_key,
                COALESCE(SUM(
                    CASE WHEN si.total_price > 0
                         THEN sri.refund_amount * (si.taxable_amount / si.total_price)
                         ELSE 0.0000
                    END
                ), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.sale_returns sr
              ON v_has_fin
             AND sr.organization_id = p_org_id
             AND sr.created_at >= b.ts_start
             AND sr.created_at < b.ts_end_excl
            LEFT JOIN public.sales s
              ON v_has_fin
             AND s.organization_id = sr.organization_id
             AND s.id = sr.sale_id
            LEFT JOIN public.sale_return_items sri
              ON v_has_fin
             AND s.status <> 'voided'
             AND sri.organization_id = sr.organization_id
             AND sri.return_id = sr.id
            LEFT JOIN public.sale_items si
              ON v_has_fin
             AND si.organization_id = sri.organization_id
             AND si.id = sri.sale_item_id
            GROUP BY b.b_key
        ),
        inv_ex_tax_b AS (
            SELECT b.b_key, COALESCE(SUM(i.total_amount - i.tax_amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.invoices i
              ON v_has_fin
             AND i.organization_id = p_org_id
             AND i.status IN ('issued', 'partially_paid', 'paid')
             AND i.issue_date BETWEEN b.b_start AND b.b_end
            GROUP BY b.b_key
        ),
        pos_tenders_b AS (
            SELECT b.b_key, COALESCE(SUM(p.amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.payments p
              ON v_has_fin
             AND p.organization_id = p_org_id
             AND p.created_at >= b.ts_start
             AND p.created_at < b.ts_end_excl
            GROUP BY b.b_key
        ),
        pos_refunds_b AS (
            SELECT b.b_key, COALESCE(SUM(r.amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.refunds r
              ON v_has_fin
             AND r.organization_id = p_org_id
             AND r.status = 'completed'
             AND r.updated_at >= b.ts_start
             AND r.updated_at < b.ts_end_excl
            GROUP BY b.b_key
        ),
        inv_pay_b AS (
            SELECT b.b_key, COALESCE(SUM(ip.amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.invoice_payments ip
              ON v_has_fin
             AND ip.organization_id = p_org_id
             AND ip.status = 'recorded'
             AND ip.payment_date BETWEEN b.b_start AND b.b_end
            GROUP BY b.b_key
        ),
        exp_b AS (
            SELECT b.b_key, COALESCE(SUM(e.total_amount), 0.0000) AS amt
            FROM buckets b
            LEFT JOIN public.expenses e
              ON v_has_fin
             AND e.organization_id = p_org_id
             AND e.lifecycle_status = 'active'
             AND e.expense_date BETWEEN b.b_start AND b.b_end
            GROUP BY b.b_key
        )
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'bucketKey', b.b_key,
                'bucketLabel', b.b_label,
                'posNetSales', CASE WHEN v_has_sales THEN to_char(ROUND(pg.amt - pr.amt, v_decimals), 'FM9999999990.0000') ELSE NULL END,
                'posNetRevenueExTax', CASE WHEN v_has_fin THEN to_char(ROUND(pexs.amt - pexr.amt, v_decimals), 'FM9999999990.0000') ELSE NULL END,
                'invoicedRevenueExTax', CASE WHEN v_has_fin THEN to_char(ROUND(ix.amt, v_decimals), 'FM9999999990.0000') ELSE NULL END,
                'combinedRevenueExTax', CASE WHEN v_has_fin THEN to_char(ROUND((pexs.amt - pexr.amt) + ix.amt, v_decimals), 'FM9999999990.0000') ELSE NULL END,
                'cashCollected', CASE WHEN v_has_fin THEN to_char(ROUND((pt.amt - prf.amt) + ipb.amt, v_decimals), 'FM9999999990.0000') ELSE NULL END,
                'activeExpenses', CASE WHEN v_has_fin THEN to_char(ROUND(eb.amt, v_decimals), 'FM9999999990.0000') ELSE NULL END
            )
            ORDER BY b.b_start ASC
        ), '[]'::jsonb)
        INTO v_trend_json
        FROM buckets b
        JOIN pos_gross_b pg ON pg.b_key = b.b_key
        JOIN pos_ret_b pr ON pr.b_key = b.b_key
        JOIN pos_ex_tax_sales_b pexs ON pexs.b_key = b.b_key
        JOIN pos_ex_tax_ret_b pexr ON pexr.b_key = b.b_key
        JOIN inv_ex_tax_b ix ON ix.b_key = b.b_key
        JOIN pos_tenders_b pt ON pt.b_key = b.b_key
        JOIN pos_refunds_b prf ON prf.b_key = b.b_key
        JOIN inv_pay_b ipb ON ipb.b_key = b.b_key
        JOIN exp_b eb ON eb.b_key = b.b_key;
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
-- T004 (2/9): public.get_sales_analytics_report
-- Read-only SECURITY DEFINER RPC for POS Sales Analytics (FM-01..FM-08).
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
    v_void_count        INTEGER := 0;
    v_void_total        NUMERIC := 0;
    v_tx_count          INTEGER := 0;
    v_atv               NUMERIC := 0;
    v_pos_tenders_all   NUMERIC := 0;
    v_comp_refunds      NUMERIC := 0;
    v_pend_refunds      NUMERIC := 0;
    v_pos_net_coll      NUMERIC := 0;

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

    -- Safely parse optional typed filter fields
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

    v_has_payments := public.check_user_permission(p_org_id, v_uid, 'payments:read');
    v_has_refunds := public.check_user_permission(p_org_id, v_uid, 'refunds:read');

    -- Summary KPIs (FM-01..FM-08) across filtered sales scope
    WITH matching_sales AS (
        SELECT s.*
        FROM public.sales s
        WHERE s.organization_id = p_org_id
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
    non_voided_sales AS (
        SELECT * FROM matching_sales WHERE status <> 'voided'
    ),
    matching_returns AS (
        SELECT sr.*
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
    )
    SELECT
        ROUND(COALESCE((SELECT SUM(total_amount) FROM non_voided_sales), 0.0000), v_decimals),
        COALESCE((SELECT COUNT(*)::integer FROM non_voided_sales), 0),
        ROUND(COALESCE((SELECT SUM(total_refund_amount) FROM matching_returns), 0.0000), v_decimals)
    INTO v_gross_sales, v_tx_count, v_returns_amt;

    v_net_sales := ROUND(v_gross_sales - v_returns_amt, v_decimals);
    v_atv := CASE WHEN v_tx_count > 0 THEN ROUND(v_gross_sales / v_tx_count, v_decimals) ELSE ROUND(0.0000, v_decimals) END;

    -- FM-04 Ex-Tax Net Revenue
    WITH sales_ex AS (
        SELECT COALESCE(SUM(si.taxable_amount), 0.0000) AS amt
        FROM public.sale_items si
        JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
        JOIN public.products pr ON pr.organization_id = si.organization_id AND pr.id = si.product_id
        WHERE si.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
    ),
    ret_ex AS (
        SELECT COALESCE(SUM(
            CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END
        ), 0.0000) AS amt
        FROM public.sale_return_items sri
        JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        JOIN public.products pr ON pr.organization_id = sri.organization_id AND pr.id = sri.product_id
        WHERE sri.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
    )
    SELECT ROUND(sales_ex.amt - ret_ex.amt, v_decimals)
    INTO v_net_rev_ex_tax
    FROM sales_ex, ret_ex;

    -- FM-05 Voided Sales in Period (by voided_at)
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

    -- FM-07 / FM-08 Collection Summary (independent of active status filter, org-wide for tenders)
    SELECT ROUND(COALESCE(SUM(p.amount), 0.0000), v_decimals)
    INTO v_pos_tenders_all
    FROM public.payments p
    WHERE p.organization_id = p_org_id
      AND p.created_at >= v_from_ts AND p.created_at < v_to_ts_excl;

    SELECT
        ROUND(COALESCE(SUM(r.amount) FILTER (WHERE r.status = 'completed' AND r.updated_at >= v_from_ts AND r.updated_at < v_to_ts_excl), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(r.amount) FILTER (WHERE r.status = 'pending'), 0.0000), v_decimals)
    INTO v_comp_refunds, v_pend_refunds
    FROM public.refunds r
    WHERE r.organization_id = p_org_id;

    v_pos_net_coll := ROUND(v_pos_tenders_all - v_comp_refunds, v_decimals);

    -- Zero-filled trend series
    WITH raw_buckets AS (
        SELECT
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN GREATEST(d::date, p_from_date) ELSE GREATEST(d::date, p_from_date) END AS b_start,
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN LEAST((d::date + 6), p_to_date) ELSE LEAST(((d::date + INTERVAL '1 month' - INTERVAL '1 day')::date), p_to_date) END AS b_end,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END AS b_key,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END AS b_label
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d
    ),
    buckets AS (
        SELECT b_key, b_label, b_start, (b_start::timestamp AT TIME ZONE v_tz) AS ts_start, ((b_end + 1)::timestamp AT TIME ZONE v_tz) AS ts_end_excl
        FROM raw_buckets
    ),
    s_b AS (
        SELECT b.b_key, COALESCE(SUM(s.total_amount), 0.0000) AS gross_amt, COUNT(s.id)::integer AS tx_cnt
        FROM buckets b
        LEFT JOIN public.sales s
          ON s.organization_id = p_org_id
         AND s.status <> 'voided'
         AND s.created_at >= b.ts_start AND s.created_at < b.ts_end_excl
         AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
         AND (v_filter_status IS NULL OR s.status = v_filter_status)
        GROUP BY b.b_key
    ),
    r_b AS (
        SELECT b.b_key, COALESCE(SUM(sr.total_refund_amount), 0.0000) AS ret_amt
        FROM buckets b
        LEFT JOIN public.sale_returns sr
          ON sr.organization_id = p_org_id
         AND sr.created_at >= b.ts_start AND sr.created_at < b.ts_end_excl
        LEFT JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        WHERE sr.id IS NULL OR (s.status <> 'voided' AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier))
        GROUP BY b.b_key
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'bucketKey', b.b_key,
            'bucketLabel', b.b_label,
            'grossSales', to_char(ROUND(sb.gross_amt, v_decimals), 'FM9999999990.0000'),
            'returns', to_char(ROUND(rb.ret_amt, v_decimals), 'FM9999999990.0000'),
            'netSales', to_char(ROUND(sb.gross_amt - rb.ret_amt, v_decimals), 'FM9999999990.0000'),
            'transactionCount', sb.tx_cnt
        )
        ORDER BY b.b_start ASC
    ), '[]'::jsonb)
    INTO v_trend_json
    FROM buckets b
    JOIN s_b sb ON sb.b_key = b.b_key
    JOIN r_b rb ON rb.b_key = b.b_key;

    -- Active Sales Tender Mix (payments:read only)
    IF v_has_payments THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'method', sub.payment_method,
                'paymentCount', sub.cnt,
                'amount', to_char(ROUND(sub.amt, v_decimals), 'FM9999999990.0000')
            ) ORDER BY sub.amt DESC, sub.payment_method ASC
        ), '[]'::jsonb)
        INTO v_tender_json
        FROM (
            SELECT p.payment_method, COUNT(*)::integer AS cnt, SUM(p.amount) AS amt
            FROM public.payments p
            JOIN public.sales s ON s.organization_id = p.organization_id AND s.id = p.sale_id
            WHERE p.organization_id = p_org_id
              AND s.status <> 'voided'
              AND p.created_at >= v_from_ts AND p.created_at < v_to_ts_excl
            GROUP BY p.payment_method
        ) sub;
    END IF;

    -- Refund Breakdown (refunds:read only)
    IF v_has_refunds THEN
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'method', sub.refund_method,
                'completedCount', sub.comp_cnt,
                'completedAmount', to_char(ROUND(sub.comp_amt, v_decimals), 'FM9999999990.0000'),
                'pendingCount', sub.pend_cnt,
                'pendingAmount', to_char(ROUND(sub.pend_amt, v_decimals), 'FM9999999990.0000')
            ) ORDER BY sub.comp_amt DESC, sub.refund_method ASC
        ), '[]'::jsonb)
        INTO v_refund_json
        FROM (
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
        ) sub;
    END IF;

    -- Top Products (net of returns, honoring active filters)
    WITH prod_sales AS (
        SELECT
            si.product_id,
            SUM(si.quantity) AS qty,
            SUM(si.total_price) AS gross_amt,
            SUM(si.taxable_amount) AS ex_tax_amt
        FROM public.sale_items si
        JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
        WHERE si.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
        GROUP BY si.product_id
    ),
    prod_rets AS (
        SELECT
            sri.product_id,
            SUM(sri.quantity) AS qty,
            SUM(sri.refund_amount) AS ret_amt,
            SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) AS ret_ex_tax
        FROM public.sale_return_items sri
        JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        WHERE sri.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
        GROUP BY sri.product_id
    ),
    prod_combined AS (
        SELECT
            pr.id AS product_id,
            pr.name AS product_name,
            pr.sku,
            pr.status AS product_status,
            COALESCE(pc.name, 'Uncategorized') AS category_name,
            COALESCE(ps.qty, 0.0000) AS gross_qty,
            COALESCE(prt.qty, 0.0000) AS ret_qty,
            COALESCE(ps.qty, 0.0000) - COALESCE(prt.qty, 0.0000) AS net_qty,
            COALESCE(ps.gross_amt, 0.0000) AS gross_sales,
            COALESCE(prt.ret_amt, 0.0000) AS returns_amt,
            COALESCE(ps.gross_amt, 0.0000) - COALESCE(prt.ret_amt, 0.0000) AS net_sales,
            COALESCE(ps.ex_tax_amt, 0.0000) - COALESCE(prt.ret_ex_tax, 0.0000) AS net_rev_ex
        FROM public.products pr
        LEFT JOIN public.product_categories pc ON pc.organization_id = pr.organization_id AND pc.id = pr.category_id
        LEFT JOIN prod_sales ps ON ps.product_id = pr.id
        LEFT JOIN prod_rets prt ON prt.product_id = pr.id
        WHERE pr.organization_id = p_org_id
          AND (ps.product_id IS NOT NULL OR prt.product_id IS NOT NULL)
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'productId', sub.product_id,
            'name', sub.product_name,
            'sku', sub.sku,
            'productStatus', sub.product_status,
            'categoryName', sub.category_name,
            'netQuantity', to_char(sub.net_qty, 'FM9999999990.0000'),
            'grossSales', to_char(ROUND(sub.gross_sales, v_decimals), 'FM9999999990.0000'),
            'returnsAmount', to_char(ROUND(sub.returns_amt, v_decimals), 'FM9999999990.0000'),
            'netSales', to_char(ROUND(sub.net_sales, v_decimals), 'FM9999999990.0000'),
            'netRevenueExTax', to_char(ROUND(sub.net_rev_ex, v_decimals), 'FM9999999990.0000')
        )
    ), '[]'::jsonb)
    INTO v_top_products_json
    FROM (
        SELECT * FROM prod_combined
        ORDER BY net_sales DESC, net_qty DESC, product_id ASC
        LIMIT 25
    ) sub;

    -- Category Breakdown (retains archived categories & "Uncategorized", honoring active filters)
    WITH cat_sales AS (
        SELECT
            COALESCE(pr.category_id::text, 'uncategorized') AS cat_key,
            COALESCE(pc.name, 'Uncategorized') AS cat_name,
            COALESCE(pc.status, 'active') AS cat_status,
            SUM(si.quantity) AS qty,
            SUM(si.total_price) AS gross_amt,
            SUM(si.taxable_amount) AS ex_tax_amt
        FROM public.sale_items si
        JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
        JOIN public.products pr ON pr.organization_id = si.organization_id AND pr.id = si.product_id
        LEFT JOIN public.product_categories pc ON pc.organization_id = pr.organization_id AND pc.id = pr.category_id
        WHERE si.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
        GROUP BY COALESCE(pr.category_id::text, 'uncategorized'), COALESCE(pc.name, 'Uncategorized'), COALESCE(pc.status, 'active')
    ),
    cat_rets AS (
        SELECT
            COALESCE(pr.category_id::text, 'uncategorized') AS cat_key,
            COALESCE(pc.name, 'Uncategorized') AS cat_name,
            COALESCE(pc.status, 'active') AS cat_status,
            SUM(sri.quantity) AS qty,
            SUM(sri.refund_amount) AS ret_amt,
            SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) AS ret_ex_tax
        FROM public.sale_return_items sri
        JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        JOIN public.products pr ON pr.organization_id = sri.organization_id AND pr.id = sri.product_id
        LEFT JOIN public.product_categories pc ON pc.organization_id = pr.organization_id AND pc.id = pr.category_id
        WHERE sri.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
        GROUP BY COALESCE(pr.category_id::text, 'uncategorized'), COALESCE(pc.name, 'Uncategorized'), COALESCE(pc.status, 'active')
    ),
    cat_union AS (
        SELECT
            COALESCE(cs.cat_key, cr.cat_key) AS cat_key,
            COALESCE(cs.cat_name, cr.cat_name) AS cat_name,
            COALESCE(cs.cat_status, cr.cat_status) AS cat_status,
            COALESCE(cs.qty, 0.0000) - COALESCE(cr.qty, 0.0000) AS net_qty,
            COALESCE(cs.gross_amt, 0.0000) AS gross_sales,
            COALESCE(cr.ret_amt, 0.0000) AS returns_amt,
            COALESCE(cs.gross_amt, 0.0000) - COALESCE(cr.ret_amt, 0.0000) AS net_sales,
            COALESCE(cs.ex_tax_amt, 0.0000) - COALESCE(cr.ret_ex_tax, 0.0000) AS net_rev_ex
        FROM cat_sales cs
        FULL OUTER JOIN cat_rets cr ON cr.cat_key = cs.cat_key
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'categoryId', cu.cat_key,
            'categoryName', cu.cat_name,
            'categoryStatus', cu.cat_status,
            'netQuantity', to_char(cu.net_qty, 'FM9999999990.0000'),
            'grossSales', to_char(ROUND(cu.gross_sales, v_decimals), 'FM9999999990.0000'),
            'returnsAmount', to_char(ROUND(cu.returns_amt, v_decimals), 'FM9999999990.0000'),
            'netSales', to_char(ROUND(cu.net_sales, v_decimals), 'FM9999999990.0000'),
            'netRevenueExTax', to_char(ROUND(cu.net_rev_ex, v_decimals), 'FM9999999990.0000')
        ) ORDER BY cu.net_sales DESC, cu.cat_key ASC
    ), '[]'::jsonb)
    INTO v_cat_json
    FROM cat_union cu;

    -- Paginated sales & returns rows with static typed CASE sort & id tie-breaker
    WITH ledger AS (
        SELECT
            s.id,
            'sale'::text AS row_type,
            s.sale_number AS doc_number,
            s.created_at,
            COALESCE(c.name, 'Walk-in Customer') AS customer_name,
            s.status,
            s.total_amount AS amount
        FROM public.sales s
        LEFT JOIN public.customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
        WHERE s.organization_id = p_org_id
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
          AND (v_filter_method IS NULL OR EXISTS (
              SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method
          ))
        UNION ALL
        SELECT
            sr.id,
            'return'::text AS row_type,
            sr.return_number AS doc_number,
            sr.created_at,
            COALESCE(c.name, 'Walk-in Customer') AS customer_name,
            'returned'::text AS status,
            -sr.total_refund_amount AS amount
        FROM public.sale_returns sr
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        LEFT JOIN public.customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
          AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
          AND (v_filter_status IS NULL OR s.status = v_filter_status)
    )
    SELECT
        COALESCE((SELECT COUNT(*)::integer FROM ledger), 0),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', psub.id,
                    'rowType', psub.row_type,
                    'documentNumber', psub.doc_number,
                    'createdAt', to_char(psub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                    'customerName', psub.customer_name,
                    'status', psub.status,
                    'amount', to_char(ROUND(psub.amount, v_decimals), 'FM9999999990.0000')
                )
            )
            FROM (
                SELECT *
                FROM ledger
                ORDER BY
                    CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'asc' THEN created_at END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'desc' THEN created_at END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN amount END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN amount END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN doc_number END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN doc_number END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'asc' THEN status END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'status' AND v_sort_dir = 'desc' THEN status END DESC NULLS LAST,
                    created_at DESC,
                    id DESC
                LIMIT v_page_size OFFSET v_offset
            ) psub
        ), '[]'::jsonb)
    INTO v_total_count, v_rows_json;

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
-- T005 (3/9): public.get_revenue_receivables_report
-- Read-only SECURITY DEFINER RPC strictly gated by reports:read + financial_summaries:read.
-- Never substitutes invoice_payments:read for financial_summaries:read.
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

    -- FM-04 POS Net Revenue (Ex-Tax)
    WITH sales_ex AS (
        SELECT COALESCE(SUM(si.taxable_amount), 0.0000) AS amt
        FROM public.sale_items si
        JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
        WHERE si.organization_id = p_org_id AND s.status <> 'voided'
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
    ),
    ret_ex AS (
        SELECT COALESCE(SUM(
            CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END
        ), 0.0000) AS amt
        FROM public.sale_return_items sri
        JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        WHERE sri.organization_id = p_org_id AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
    )
    SELECT ROUND(sales_ex.amt - ret_ex.amt, v_decimals)
    INTO v_pos_net_rev_ex
    FROM sales_ex, ret_ex;

    -- FM-09 Invoiced Revenue Ex-Tax & Gross Total matching Feature 006
    SELECT
        ROUND(COALESCE(SUM(i.total_amount - i.tax_amount), 0.0000), v_decimals),
        ROUND(COALESCE(SUM(i.total_amount), 0.0000), v_decimals),
        COUNT(*)::integer,
        COUNT(*) FILTER (WHERE i.status = 'paid')::integer,
        COUNT(*) FILTER (WHERE i.status = 'partially_paid')::integer
    INTO v_inv_rev_ex, v_inv_gross_total, v_issued_cnt, v_paid_cnt, v_part_paid_cnt
    FROM public.invoices i
    WHERE i.organization_id = p_org_id
      AND i.status IN ('issued', 'partially_paid', 'paid')
      AND i.issue_date BETWEEN p_from_date AND p_to_date;

    v_combined_rev_ex := ROUND(v_pos_net_rev_ex + v_inv_rev_ex, v_decimals);

    -- FM-07 POS Net Collections
    SELECT ROUND(COALESCE(SUM(p.amount), 0.0000), v_decimals)
    INTO v_pos_tenders
    FROM public.payments p
    WHERE p.organization_id = p_org_id
      AND p.created_at >= v_from_ts AND p.created_at < v_to_ts_excl;

    SELECT ROUND(COALESCE(SUM(r.amount), 0.0000), v_decimals)
    INTO v_pos_comp_refunds
    FROM public.refunds r
    WHERE r.organization_id = p_org_id
      AND r.status = 'completed'
      AND r.updated_at >= v_from_ts AND r.updated_at < v_to_ts_excl;

    v_pos_net_coll := ROUND(v_pos_tenders - v_pos_comp_refunds, v_decimals);

    -- FM-11 Recorded Invoice Payments Collected & Method Breakdown
    SELECT
        COUNT(*)::integer,
        ROUND(COALESCE(SUM(ip.amount), 0.0000), v_decimals)
    INTO v_inv_pay_cnt, v_inv_pay_coll
    FROM public.invoice_payments ip
    WHERE ip.organization_id = p_org_id
      AND ip.status = 'recorded'
      AND ip.payment_date BETWEEN p_from_date AND p_to_date;

    v_total_cash_coll := ROUND(v_pos_net_coll + v_inv_pay_coll, v_decimals);

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'method', sub.payment_method,
            'paymentCount', sub.cnt,
            'amount', to_char(ROUND(sub.amt, v_decimals), 'FM9999999990.0000')
        ) ORDER BY sub.amt DESC, sub.payment_method ASC
    ), '[]'::jsonb)
    INTO v_inv_pay_methods_json
    FROM (
        SELECT ip.payment_method, COUNT(*)::integer AS cnt, SUM(ip.amount) AS amt
        FROM public.invoice_payments ip
        WHERE ip.organization_id = p_org_id
          AND ip.status = 'recorded'
          AND ip.payment_date BETWEEN p_from_date AND p_to_date
        GROUP BY ip.payment_method
    ) sub;

    -- FM-13 Point-in-time Receivables & Overdue Aging Buckets (As of v_org_today)
    SELECT
        COUNT(*)::integer,
        ROUND(COALESCE(SUM(i.outstanding_balance), 0.0000), v_decimals),
        COUNT(*) FILTER (WHERE i.due_date < v_org_today)::integer,
        ROUND(COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.due_date < v_org_today), 0.0000), v_decimals)
    INTO v_open_cnt, v_open_bal, v_overdue_cnt, v_overdue_bal
    FROM public.invoices i
    WHERE i.organization_id = p_org_id
      AND i.status IN ('issued', 'partially_paid');

    WITH aging_defs AS (
        SELECT * FROM (VALUES
            (1, '1_30', '1–30 Days', 1, 30),
            (2, '31_60', '31–60 Days', 31, 60),
            (3, '61_90', '61–90 Days', 61, 90),
            (4, '90_plus', '90+ Days', 91, 999999)
        ) AS t(ord, bucket, label, min_d, max_d)
    ),
    aging_agg AS (
        SELECT
            ad.ord,
            ad.bucket,
            ad.label,
            COUNT(i.id)::integer AS cnt,
            ROUND(COALESCE(SUM(i.outstanding_balance), 0.0000), v_decimals) AS bal
        FROM aging_defs ad
        LEFT JOIN public.invoices i
          ON i.organization_id = p_org_id
         AND i.status IN ('issued', 'partially_paid')
         AND i.due_date < v_org_today
         AND (v_org_today - i.due_date) BETWEEN ad.min_d AND ad.max_d
        GROUP BY ad.ord, ad.bucket, ad.label
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'bucket', a.bucket,
            'label', a.label,
            'invoiceCount', a.cnt,
            'outstandingBalance', to_char(a.bal, 'FM9999999990.0000')
        ) ORDER BY a.ord ASC
    ), '[]'::jsonb)
    INTO v_aging_json
    FROM aging_agg a;

    -- Zero-filled Revenue vs Cash trend buckets
    WITH raw_buckets AS (
        SELECT
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN GREATEST(d::date, p_from_date) ELSE GREATEST(d::date, p_from_date) END AS b_start,
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN LEAST((d::date + 6), p_to_date) ELSE LEAST(((d::date + INTERVAL '1 month' - INTERVAL '1 day')::date), p_to_date) END AS b_end,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END AS b_key,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END AS b_label
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d
    ),
    buckets AS (
        SELECT b_key, b_label, b_start, b_end, (b_start::timestamp AT TIME ZONE v_tz) AS ts_start, ((b_end + 1)::timestamp AT TIME ZONE v_tz) AS ts_end_excl
        FROM raw_buckets
    ),
    pos_ex_s AS (
        SELECT b.b_key, COALESCE(SUM(si.taxable_amount), 0.0000) AS amt
        FROM buckets b
        LEFT JOIN public.sales s ON s.organization_id = p_org_id AND s.status <> 'voided' AND s.created_at >= b.ts_start AND s.created_at < b.ts_end_excl
        LEFT JOIN public.sale_items si ON si.organization_id = s.organization_id AND si.sale_id = s.id
        GROUP BY b.b_key
    ),
    pos_ex_r AS (
        SELECT b.b_key, COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END), 0.0000) AS amt
        FROM buckets b
        LEFT JOIN public.sale_returns sr ON sr.organization_id = p_org_id AND sr.created_at >= b.ts_start AND sr.created_at < b.ts_end_excl
        LEFT JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        LEFT JOIN public.sale_return_items sri ON s.status <> 'voided' AND sri.organization_id = sr.organization_id AND sri.return_id = sr.id
        LEFT JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        GROUP BY b.b_key
    ),
    inv_b AS (
        SELECT b.b_key, COALESCE(SUM(i.total_amount - i.tax_amount), 0.0000) AS amt
        FROM buckets b
        LEFT JOIN public.invoices i ON i.organization_id = p_org_id AND i.status IN ('issued', 'partially_paid', 'paid') AND i.issue_date BETWEEN b.b_start AND b.b_end
        GROUP BY b.b_key
    ),
    pt_b AS (
        SELECT b.b_key, COALESCE(SUM(p.amount), 0.0000) AS amt
        FROM buckets b
        LEFT JOIN public.payments p ON p.organization_id = p_org_id AND p.created_at >= b.ts_start AND p.created_at < b.ts_end_excl
        GROUP BY b.b_key
    ),
    pr_b AS (
        SELECT b.b_key, COALESCE(SUM(r.amount), 0.0000) AS amt
        FROM buckets b
        LEFT JOIN public.refunds r ON r.organization_id = p_org_id AND r.status = 'completed' AND r.updated_at >= b.ts_start AND r.updated_at < b.ts_end_excl
        GROUP BY b.b_key
    ),
    ip_b AS (
        SELECT b.b_key, COALESCE(SUM(ip.amount), 0.0000) AS amt
        FROM buckets b
        LEFT JOIN public.invoice_payments ip ON ip.organization_id = p_org_id AND ip.status = 'recorded' AND ip.payment_date BETWEEN b.b_start AND b.b_end
        GROUP BY b.b_key
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'bucketKey', b.b_key,
            'bucketLabel', b.b_label,
            'posNetRevenueExTax', to_char(ROUND(pes.amt - per.amt, v_decimals), 'FM9999999990.0000'),
            'invoicedRevenueExTax', to_char(ROUND(ib.amt, v_decimals), 'FM9999999990.0000'),
            'combinedRevenueExTax', to_char(ROUND((pes.amt - per.amt) + ib.amt, v_decimals), 'FM9999999990.0000'),
            'posNetCollections', to_char(ROUND(ptb.amt - prb.amt, v_decimals), 'FM9999999990.0000'),
            'invoicePaymentsCollected', to_char(ROUND(ipb.amt, v_decimals), 'FM9999999990.0000'),
            'totalCashCollected', to_char(ROUND((ptb.amt - prb.amt) + ipb.amt, v_decimals), 'FM9999999990.0000')
        ) ORDER BY b.b_start ASC
    ), '[]'::jsonb)
    INTO v_trend_json
    FROM buckets b
    JOIN pos_ex_s pes ON pes.b_key = b.b_key
    JOIN pos_ex_r per ON per.b_key = b.b_key
    JOIN inv_b ib ON ib.b_key = b.b_key
    JOIN pt_b ptb ON ptb.b_key = b.b_key
    JOIN pr_b prb ON prb.b_key = b.b_key
    JOIN ip_b ipb ON ipb.b_key = b.b_key;

    -- Paginated qualifying issued/open invoices
    WITH qual AS (
        SELECT
            i.id,
            COALESCE(i.invoice_number, 'Draft') AS invoice_number,
            i.customer_name_snapshot,
            i.issue_date,
            i.due_date,
            i.status,
            (i.total_amount - i.tax_amount) AS ex_tax_total,
            i.tax_amount,
            i.total_amount,
            i.paid_amount,
            i.outstanding_balance,
            (i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today) AS is_overdue,
            CASE WHEN i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today
                 THEN (v_org_today - i.due_date)::integer
                 ELSE 0
            END AS days_overdue
        FROM public.invoices i
        WHERE i.organization_id = p_org_id
          AND i.status IN ('issued', 'partially_paid', 'paid')
          AND (i.issue_date BETWEEN p_from_date AND p_to_date OR i.status IN ('issued', 'partially_paid'))
    )
    SELECT
        COALESCE((SELECT COUNT(*)::integer FROM qual), 0),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', q.id,
                    'invoiceNumber', q.invoice_number,
                    'customerName', q.customer_name_snapshot,
                    'issueDate', to_char(q.issue_date, 'YYYY-MM-DD'),
                    'dueDate', to_char(q.due_date, 'YYYY-MM-DD'),
                    'status', q.status,
                    'isOverdue', q.is_overdue,
                    'daysOverdue', q.days_overdue,
                    'exTaxTotal', to_char(ROUND(q.ex_tax_total, v_decimals), 'FM9999999990.0000'),
                    'taxAmount', to_char(ROUND(q.tax_amount, v_decimals), 'FM9999999990.0000'),
                    'totalAmount', to_char(ROUND(q.total_amount, v_decimals), 'FM9999999990.0000'),
                    'paidAmount', to_char(ROUND(q.paid_amount, v_decimals), 'FM9999999990.0000'),
                    'outstandingBalance', to_char(ROUND(q.outstanding_balance, v_decimals), 'FM9999999990.0000')
                )
            )
            FROM (
                SELECT *
                FROM qual
                ORDER BY
                    CASE WHEN v_sort_by = 'due_date' AND v_sort_dir = 'asc' THEN due_date END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'due_date' AND v_sort_dir = 'desc' THEN due_date END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'issue_date' AND v_sort_dir = 'asc' THEN issue_date END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'issue_date' AND v_sort_dir = 'desc' THEN issue_date END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'outstanding_balance' AND v_sort_dir = 'asc' THEN outstanding_balance END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'outstanding_balance' AND v_sort_dir = 'desc' THEN outstanding_balance END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'asc' THEN total_amount END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'desc' THEN total_amount END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'invoice_number' AND v_sort_dir = 'asc' THEN invoice_number END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'invoice_number' AND v_sort_dir = 'desc' THEN invoice_number END DESC NULLS LAST,
                    due_date ASC,
                    id ASC
                LIMIT v_page_size OFFSET v_offset
            ) q
        ), '[]'::jsonb)
    INTO v_total_count, v_rows_json;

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
-- T005 (4/9): public.get_expense_analytics_report
-- Read-only SECURITY DEFINER RPC strictly gated by reports:read + financial_summaries:read.
-- Reuses Feature 006 lifecycle_status = 'active' rules; zero attachment URLs.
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

    v_curr              RECORD;
    v_prev              RECORD;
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

    -- Current period active expenses (FM-14)
    SELECT
        COUNT(*)::integer AS active_cnt,
        COUNT(*) FILTER (WHERE e.payment_status = 'paid')::integer AS paid_cnt,
        COUNT(*) FILTER (WHERE e.payment_status = 'unpaid')::integer AS unpaid_cnt,
        ROUND(COALESCE(SUM(e.net_amount), 0.0000), v_decimals) AS net_total,
        ROUND(COALESCE(SUM(e.tax_amount), 0.0000), v_decimals) AS tax_total,
        ROUND(COALESCE(SUM(e.total_amount), 0.0000), v_decimals) AS active_total,
        ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid'), 0.0000), v_decimals) AS paid_total,
        ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid'), 0.0000), v_decimals) AS unpaid_total
    INTO v_curr
    FROM public.expenses e
    WHERE e.organization_id = p_org_id
      AND e.lifecycle_status = 'active'
      AND e.expense_date BETWEEN p_from_date AND p_to_date
      AND (v_filter_cat_id IS NULL OR e.category_id = v_filter_cat_id)
      AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat);

    SELECT
        ROUND(COALESCE(SUM(e.total_amount), 0.0000), v_decimals) AS active_total,
        ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid'), 0.0000), v_decimals) AS paid_total,
        ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid'), 0.0000), v_decimals) AS unpaid_total
    INTO v_prev
    FROM public.expenses e
    WHERE e.organization_id = p_org_id
      AND e.lifecycle_status = 'active'
      AND e.expense_date BETWEEN v_prev_from AND v_prev_to
      AND (v_filter_cat_id IS NULL OR e.category_id = v_filter_cat_id)
      AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat);

    -- Trend buckets (by expense_date DATE column)
    WITH raw_buckets AS (
        SELECT
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN GREATEST(d::date, p_from_date) ELSE GREATEST(d::date, p_from_date) END AS b_start,
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN LEAST((d::date + 6), p_to_date) ELSE LEAST(((d::date + INTERVAL '1 month' - INTERVAL '1 day')::date), p_to_date) END AS b_end,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END AS b_key,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END AS b_label
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d
    ),
    bucket_agg AS (
        SELECT
            rb.b_start,
            rb.b_key,
            rb.b_label,
            ROUND(COALESCE(SUM(e.total_amount), 0.0000), v_decimals) AS active_amt,
            ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid'), 0.0000), v_decimals) AS paid_amt,
            ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid'), 0.0000), v_decimals) AS unpaid_amt,
            COUNT(e.id)::integer AS cnt
        FROM raw_buckets rb
        LEFT JOIN public.expenses e
          ON e.organization_id = p_org_id
         AND e.lifecycle_status = 'active'
         AND e.expense_date BETWEEN rb.b_start AND rb.b_end
         AND (v_filter_cat_id IS NULL OR e.category_id = v_filter_cat_id)
         AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat)
        GROUP BY rb.b_start, rb.b_key, rb.b_label
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'bucketKey', ba.b_key,
            'bucketLabel', ba.b_label,
            'activeTotal', to_char(ba.active_amt, 'FM9999999990.0000'),
            'paidTotal', to_char(ba.paid_amt, 'FM9999999990.0000'),
            'unpaidTotal', to_char(ba.unpaid_amt, 'FM9999999990.0000'),
            'expenseCount', ba.cnt
        ) ORDER BY ba.b_start ASC
    ), '[]'::jsonb)
    INTO v_trend_json
    FROM bucket_agg ba;

    -- Category breakdown retaining archived categories (Feature 006 parity)
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'categoryId', sub.category_id,
            'categoryName', sub.category_name,
            'categoryStatus', sub.category_status,
            'expenseCount', sub.cnt,
            'netTotal', to_char(ROUND(sub.net_amt, v_decimals), 'FM9999999990.0000'),
            'taxTotal', to_char(ROUND(sub.tax_amt, v_decimals), 'FM9999999990.0000'),
            'totalAmount', to_char(ROUND(sub.tot_amt, v_decimals), 'FM9999999990.0000'),
            'paidAmount', to_char(ROUND(sub.paid_amt, v_decimals), 'FM9999999990.0000'),
            'unpaidAmount', to_char(ROUND(sub.unpaid_amt, v_decimals), 'FM9999999990.0000')
        ) ORDER BY sub.tot_amt DESC, sub.category_name ASC, sub.category_id ASC
    ), '[]'::jsonb)
    INTO v_cat_json
    FROM (
        SELECT
            ec.id AS category_id,
            ec.name AS category_name,
            ec.status AS category_status,
            COUNT(*)::integer AS cnt,
            SUM(e.net_amount) AS net_amt,
            SUM(e.tax_amount) AS tax_amt,
            SUM(e.total_amount) AS tot_amt,
            COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid'), 0.0000) AS paid_amt,
            COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid'), 0.0000) AS unpaid_amt
        FROM public.expenses e
        JOIN public.expense_categories ec
          ON ec.organization_id = e.organization_id
         AND ec.id = e.category_id
        WHERE e.organization_id = p_org_id
          AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN p_from_date AND p_to_date
          AND (v_filter_cat_id IS NULL OR e.category_id = v_filter_cat_id)
          AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat)
        GROUP BY ec.id, ec.name, ec.status
    ) sub;

    -- Paginated active expenses (strictly zero private attachment paths/URLs)
    WITH base_rows AS (
        SELECT
            e.id,
            e.expense_number,
            e.expense_date,
            e.title,
            e.payee_name,
            ec.id AS category_id,
            ec.name AS category_name,
            ec.status AS category_status,
            e.payment_status,
            e.payment_method,
            e.net_amount,
            e.tax_amount,
            e.total_amount,
            e.supersedes_expense_id
        FROM public.expenses e
        JOIN public.expense_categories ec
          ON ec.organization_id = e.organization_id
         AND ec.id = e.category_id
        WHERE e.organization_id = p_org_id
          AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN p_from_date AND p_to_date
          AND (v_filter_cat_id IS NULL OR e.category_id = v_filter_cat_id)
          AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat)
    )
    SELECT
        COALESCE((SELECT COUNT(*)::integer FROM base_rows), 0),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', r.id,
                    'expenseNumber', r.expense_number,
                    'expenseDate', to_char(r.expense_date, 'YYYY-MM-DD'),
                    'title', r.title,
                    'payeeName', r.payee_name,
                    'categoryId', r.category_id,
                    'categoryName', r.category_name,
                    'categoryStatus', r.category_status,
                    'paymentStatus', r.payment_status,
                    'paymentMethod', r.payment_method,
                    'netAmount', to_char(ROUND(r.net_amount, v_decimals), 'FM9999999990.0000'),
                    'taxAmount', to_char(ROUND(r.tax_amount, v_decimals), 'FM9999999990.0000'),
                    'totalAmount', to_char(ROUND(r.total_amount, v_decimals), 'FM9999999990.0000'),
                    'isReplacementCorrection', (r.supersedes_expense_id IS NOT NULL)
                )
            )
            FROM (
                SELECT *
                FROM base_rows
                ORDER BY
                    CASE WHEN v_sort_by = 'expense_date' AND v_sort_dir = 'asc' THEN expense_date END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'expense_date' AND v_sort_dir = 'desc' THEN expense_date END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'asc' THEN total_amount END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'desc' THEN total_amount END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'expense_number' AND v_sort_dir = 'asc' THEN expense_number END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'expense_number' AND v_sort_dir = 'desc' THEN expense_number END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'payment_status' AND v_sort_dir = 'asc' THEN payment_status END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'payment_status' AND v_sort_dir = 'desc' THEN payment_status END DESC NULLS LAST,
                    expense_date DESC,
                    id DESC
                LIMIT v_page_size OFFSET v_offset
            ) r
        ), '[]'::jsonb)
    INTO v_total_count, v_rows_json;

    RETURN jsonb_build_object(
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'granularity', v_granularity,
        'summary', jsonb_build_object(
            'activeCount', v_curr.active_cnt,
            'paidCount', v_curr.paid_cnt,
            'unpaidCount', v_curr.unpaid_cnt,
            'netTotal', to_char(v_curr.net_total, 'FM9999999990.0000'),
            'taxTotal', to_char(v_curr.tax_total, 'FM9999999990.0000'),
            'activeTotal', jsonb_build_object(
                'current', to_char(v_curr.active_total, 'FM9999999990.0000'),
                'previous', to_char(v_prev.active_total, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_curr.active_total - v_prev.active_total, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_prev.active_total <> 0 THEN ROUND(((v_curr.active_total - v_prev.active_total) / ABS(v_prev.active_total)) * 100, 1) ELSE NULL END
            ),
            'paidTotal', jsonb_build_object(
                'current', to_char(v_curr.paid_total, 'FM9999999990.0000'),
                'previous', to_char(v_prev.paid_total, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_curr.paid_total - v_prev.paid_total, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_prev.paid_total <> 0 THEN ROUND(((v_curr.paid_total - v_prev.paid_total) / ABS(v_prev.paid_total)) * 100, 1) ELSE NULL END
            ),
            'unpaidTotal', jsonb_build_object(
                'current', to_char(v_curr.unpaid_total, 'FM9999999990.0000'),
                'previous', to_char(v_prev.unpaid_total, 'FM9999999990.0000'),
                'delta', to_char(ROUND(v_curr.unpaid_total - v_prev.unpaid_total, v_decimals), 'FM9999999990.0000'),
                'pctChange', CASE WHEN v_prev.unpaid_total <> 0 THEN ROUND(((v_curr.unpaid_total - v_prev.unpaid_total) / ABS(v_prev.unpaid_total)) * 100, 1) ELSE NULL END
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
-- T006 (5/9): public.get_pos_profitability_report
-- Read-only SECURITY DEFINER RPC strictly gated by:
--   reports:read + analytics:profitability + inventory:read_valuation + products:read_cost + sales:read
-- Optional separateOperatingExpensesTotal strictly gated by financial_summaries:read.
-- Explicitly excludes FM-16 Accounting Net Profit (C2 Option A).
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
    v_sep_expenses_total    NUMERIC := NULL;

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

    -- Compute FM-04 (all filtered POS ex-tax revenue) and FM-15 (costed revenue & COGS)
    WITH sales_lines AS (
        SELECT
            COALESCE(SUM(si.taxable_amount), 0.0000) AS all_rev,
            COALESCE(SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS costed_rev,
            COALESCE(SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS out_cogs
        FROM public.sale_items si
        JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
        JOIN public.products pr ON pr.organization_id = si.organization_id AND pr.id = si.product_id
        WHERE si.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
    ),
    ret_lines AS (
        SELECT
            COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END), 0.0000) AS all_ret_rev,
            COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL), 0.0000) AS costed_ret_rev,
            COALESCE(SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE), 0.0000) AS restock_cogs
        FROM public.sale_return_items sri
        JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        JOIN public.products pr ON pr.organization_id = sri.organization_id AND pr.id = sri.product_id
        WHERE sri.organization_id = p_org_id
          AND s.status <> 'voided'
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
    )
    SELECT
        ROUND(sl.all_rev - rl.all_ret_rev, v_decimals),
        ROUND(sl.costed_rev - rl.costed_ret_rev, v_decimals),
        ROUND(sl.out_cogs - rl.restock_cogs, v_decimals)
    INTO v_all_pos_net_rev, v_costed_rev, v_pos_cogs
    FROM sales_lines sl, ret_lines rl;

    v_gross_profit := ROUND(v_costed_rev - v_pos_cogs, v_decimals);
    v_margin_pct := CASE WHEN v_costed_rev > 0 THEN ROUND((v_gross_profit / v_costed_rev) * 100, 1) ELSE NULL END;
    v_uncosted_rev := ROUND(v_all_pos_net_rev - v_costed_rev, v_decimals);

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

    IF v_has_fin THEN
        SELECT ROUND(COALESCE(SUM(e.total_amount), 0.0000), v_decimals)
        INTO v_sep_expenses_total
        FROM public.expenses e
        WHERE e.organization_id = p_org_id
          AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN p_from_date AND p_to_date;
    END IF;

    -- Zero-filled Profitability Trend Series
    WITH raw_buckets AS (
        SELECT
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN GREATEST(d::date, p_from_date) ELSE GREATEST(d::date, p_from_date) END AS b_start,
            CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN LEAST((d::date + 6), p_to_date) ELSE LEAST(((d::date + INTERVAL '1 month' - INTERVAL '1 day')::date), p_to_date) END AS b_end,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END AS b_key,
            CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END AS b_label
        FROM generate_series(
            CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
            CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
        ) AS d
    ),
    buckets AS (
        SELECT b_key, b_label, b_start, (b_start::timestamp AT TIME ZONE v_tz) AS ts_start, ((b_end + 1)::timestamp AT TIME ZONE v_tz) AS ts_end_excl
        FROM raw_buckets
    ),
    sb AS (
        SELECT
            b.b_key,
            COALESCE(SUM(si.taxable_amount), 0.0000) AS rev,
            COALESCE(SUM(si.quantity * si.unit_cost), 0.0000) AS cogs
        FROM buckets b
        LEFT JOIN public.sales s ON s.organization_id = p_org_id AND s.status <> 'voided' AND s.created_at >= b.ts_start AND s.created_at < b.ts_end_excl
        LEFT JOIN public.sale_items si ON si.organization_id = s.organization_id AND si.sale_id = s.id AND si.unit_cost IS NOT NULL
        GROUP BY b.b_key
    ),
    rb AS (
        SELECT
            b.b_key,
            COALESCE(SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END), 0.0000) AS ret_rev,
            COALESCE(SUM(CASE WHEN sri.restock_to_inventory THEN sri.quantity * si.unit_cost ELSE 0.0000 END), 0.0000) AS restock_cogs
        FROM buckets b
        LEFT JOIN public.sale_returns sr ON sr.organization_id = p_org_id AND sr.created_at >= b.ts_start AND sr.created_at < b.ts_end_excl
        LEFT JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        LEFT JOIN public.sale_return_items sri ON s.status <> 'voided' AND sri.organization_id = sr.organization_id AND sri.return_id = sr.id
        LEFT JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id AND si.unit_cost IS NOT NULL
        GROUP BY b.b_key
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'bucketKey', b.b_key,
            'bucketLabel', b.b_label,
            'costedRevenueExTax', to_char(ROUND(sb.rev - rb.ret_rev, v_decimals), 'FM9999999990.0000'),
            'posCogs', to_char(ROUND(sb.cogs - rb.restock_cogs, v_decimals), 'FM9999999990.0000'),
            'posGrossProfit', to_char(ROUND((sb.rev - rb.ret_rev) - (sb.cogs - rb.restock_cogs), v_decimals), 'FM9999999990.0000')
        ) ORDER BY b.b_start ASC
    ), '[]'::jsonb)
    INTO v_trend_json
    FROM buckets b
    JOIN sb ON sb.b_key = b.b_key
    JOIN rb ON rb.b_key = b.b_key;

    -- Category Margin Breakdown
    WITH cat_s AS (
        SELECT
            COALESCE(pr.category_id::text, 'uncategorized') AS cat_key,
            COALESCE(pc.name, 'Uncategorized') AS cat_name,
            COALESCE(pc.status, 'active') AS cat_status,
            SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL) AS rev,
            SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL) AS cogs
        FROM public.sale_items si
        JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
        JOIN public.products pr ON pr.organization_id = si.organization_id AND pr.id = si.product_id
        LEFT JOIN public.product_categories pc ON pc.organization_id = pr.organization_id AND pc.id = pr.category_id
        WHERE si.organization_id = p_org_id AND s.status <> 'voided' AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
        GROUP BY COALESCE(pr.category_id::text, 'uncategorized'), COALESCE(pc.name, 'Uncategorized'), COALESCE(pc.status, 'active')
    ),
    cat_r AS (
        SELECT
            COALESCE(pr.category_id::text, 'uncategorized') AS cat_key,
            COALESCE(pc.name, 'Uncategorized') AS cat_name,
            COALESCE(pc.status, 'active') AS cat_status,
            SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL) AS ret_rev,
            SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE) AS restock_cogs
        FROM public.sale_return_items sri
        JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        JOIN public.products pr ON pr.organization_id = sri.organization_id AND pr.id = sri.product_id
        LEFT JOIN public.product_categories pc ON pc.organization_id = pr.organization_id AND pc.id = pr.category_id
        WHERE sri.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
        GROUP BY COALESCE(pr.category_id::text, 'uncategorized'), COALESCE(pc.name, 'Uncategorized'), COALESCE(pc.status, 'active')
    ),
    cat_u AS (
        SELECT
            COALESCE(cs.cat_key, cr.cat_key) AS cat_key,
            COALESCE(cs.cat_name, cr.cat_name) AS cat_name,
            COALESCE(cs.cat_status, cr.cat_status) AS cat_status,
            ROUND(COALESCE(cs.rev, 0.0000) - COALESCE(cr.ret_rev, 0.0000), v_decimals) AS costed_rev,
            ROUND(COALESCE(cs.cogs, 0.0000) - COALESCE(cr.restock_cogs, 0.0000), v_decimals) AS pos_cogs
        FROM cat_s cs
        FULL OUTER JOIN cat_r cr ON cr.cat_key = cs.cat_key
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'categoryId', cu.cat_key,
            'categoryName', cu.cat_name,
            'categoryStatus', cu.cat_status,
            'costedRevenueExTax', to_char(cu.costed_rev, 'FM9999999990.0000'),
            'posCogs', to_char(cu.pos_cogs, 'FM9999999990.0000'),
            'posGrossProfit', to_char(ROUND(cu.costed_rev - cu.pos_cogs, v_decimals), 'FM9999999990.0000'),
            'grossMarginPct', CASE WHEN cu.costed_rev > 0 THEN ROUND(((cu.costed_rev - cu.pos_cogs) / cu.costed_rev) * 100, 1) ELSE NULL END
        ) ORDER BY ROUND(cu.costed_rev - cu.pos_cogs, v_decimals) DESC, cu.cat_key ASC
    ), '[]'::jsonb)
    INTO v_cat_json
    FROM cat_u cu;

    -- Paginated Product Profitability Rows
    WITH prod_s AS (
        SELECT
            si.product_id,
            SUM(si.quantity) FILTER (WHERE si.unit_cost IS NOT NULL) AS costed_qty,
            SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL) AS costed_rev,
            SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL) AS out_cogs,
            COUNT(*) FILTER (WHERE si.unit_cost IS NULL)::integer AS uncosted_lines
        FROM public.sale_items si
        JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
        WHERE si.organization_id = p_org_id AND s.status <> 'voided' AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
        GROUP BY si.product_id
    ),
    prod_r AS (
        SELECT
            sri.product_id,
            SUM(sri.quantity) FILTER (WHERE si.unit_cost IS NOT NULL) AS ret_qty,
            SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL) AS ret_rev,
            SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE) AS restock_cogs,
            COUNT(*) FILTER (WHERE si.unit_cost IS NULL)::integer AS uncosted_ret_lines
        FROM public.sale_return_items sri
        JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
        WHERE sri.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
        GROUP BY sri.product_id
    ),
    prod_u AS (
        SELECT
            pr.id AS product_id,
            pr.name,
            pr.sku,
            pr.status AS product_status,
            COALESCE(pc.name, 'Uncategorized') AS category_name,
            COALESCE(ps.costed_qty, 0.0000) - COALESCE(prt.ret_qty, 0.0000) AS net_qty,
            ROUND(COALESCE(ps.costed_rev, 0.0000) - COALESCE(prt.ret_rev, 0.0000), v_decimals) AS costed_rev,
            ROUND(COALESCE(ps.out_cogs, 0.0000) - COALESCE(prt.restock_cogs, 0.0000), v_decimals) AS pos_cogs,
            ROUND((COALESCE(ps.costed_rev, 0.0000) - COALESCE(prt.ret_rev, 0.0000)) - (COALESCE(ps.out_cogs, 0.0000) - COALESCE(prt.restock_cogs, 0.0000)), v_decimals) AS gross_profit,
            (COALESCE(ps.uncosted_lines, 0) + COALESCE(prt.uncosted_ret_lines, 0))::integer AS uncosted_line_count
        FROM public.products pr
        LEFT JOIN public.product_categories pc ON pc.organization_id = pr.organization_id AND pc.id = pr.category_id
        LEFT JOIN prod_s ps ON ps.product_id = pr.id
        LEFT JOIN prod_r prt ON prt.product_id = pr.id
        WHERE pr.organization_id = p_org_id
          AND (ps.product_id IS NOT NULL OR prt.product_id IS NOT NULL)
          AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL)
               OR (v_filter_uncat AND pr.category_id IS NULL)
               OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
    )
    SELECT
        COALESCE((SELECT COUNT(*)::integer FROM prod_u), 0),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'productId', r.product_id,
                    'name', r.name,
                    'sku', r.sku,
                    'productStatus', r.product_status,
                    'categoryName', r.category_name,
                    'costedNetQuantity', to_char(r.net_qty, 'FM9999999990.0000'),
                    'costedRevenueExTax', to_char(r.costed_rev, 'FM9999999990.0000'),
                    'posCogs', to_char(r.pos_cogs, 'FM9999999990.0000'),
                    'posGrossProfit', to_char(r.gross_profit, 'FM9999999990.0000'),
                    'grossMarginPct', CASE WHEN r.costed_rev > 0 THEN ROUND((r.gross_profit / r.costed_rev) * 100, 1) ELSE NULL END,
                    'uncostedLineCount', r.uncosted_line_count
                )
            )
            FROM (
                SELECT *
                FROM prod_u
                ORDER BY
                    CASE WHEN v_sort_by = 'gross_profit' AND v_sort_dir = 'asc' THEN gross_profit END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'gross_profit' AND v_sort_dir = 'desc' THEN gross_profit END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'costed_revenue' AND v_sort_dir = 'asc' THEN costed_rev END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'costed_revenue' AND v_sort_dir = 'desc' THEN costed_rev END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'pos_cogs' AND v_sort_dir = 'asc' THEN pos_cogs END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'pos_cogs' AND v_sort_dir = 'desc' THEN pos_cogs END DESC NULLS LAST,
                    CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'asc' THEN name END ASC NULLS LAST,
                    CASE WHEN v_sort_by = 'name' AND v_sort_dir = 'desc' THEN name END DESC NULLS LAST,
                    gross_profit DESC,
                    product_id ASC
                LIMIT v_page_size OFFSET v_offset
            ) r
        ), '[]'::jsonb)
    INTO v_total_count, v_rows_json;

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
-- T006 (6/9): public.get_inventory_analytics_report
-- Read-only SECURITY DEFINER RPC: reports:read + inventory:read.
-- Valuation gated strictly by inventory:read + inventory:read_valuation + products:read_cost.
-- Stock movements gated strictly by inventory:history.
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

    -- Point-in-time inventory snapshot & paginated rows
    WITH inv_rows AS (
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
    filtered_rows AS (
        SELECT * FROM inv_rows
        WHERE v_filter_stock_status IS NULL OR stock_status = v_filter_stock_status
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
            SELECT * FROM inv_rows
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
        COALESCE((SELECT COUNT(*)::integer FROM filtered_rows), 0),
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
                FROM filtered_rows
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

    -- Stock Movements Summary (FM-18; inventory:history only)
    IF v_has_history THEN
        WITH mvt_defs AS (
            SELECT * FROM (VALUES
                (1, 'initial'), (2, 'restock'), (3, 'adjustment'), (4, 'damage'),
                (5, 'loss'), (6, 'internal_use'), (7, 'sale'), (8, 'return')
            ) AS t(ord, mtype)
        ),
        mvt_by_type AS (
            SELECT
                md.ord,
                md.mtype,
                COUNT(sm.id)::integer AS cnt,
                COALESCE(SUM(sm.quantity_delta) FILTER (WHERE sm.quantity_delta > 0), 0.0000) AS in_units,
                COALESCE(SUM(ABS(sm.quantity_delta)) FILTER (WHERE sm.quantity_delta < 0), 0.0000) AS out_units
            FROM mvt_defs md
            LEFT JOIN public.stock_movements sm
              ON sm.organization_id = p_org_id
             AND sm.movement_type = md.mtype
             AND sm.created_at >= v_from_ts AND sm.created_at < v_to_ts_excl
            GROUP BY md.ord, md.mtype
        ),
        raw_buckets AS (
            SELECT
                CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN GREATEST(d::date, p_from_date) ELSE GREATEST(d::date, p_from_date) END AS b_start,
                CASE v_granularity WHEN 'daily' THEN d::date WHEN 'weekly' THEN LEAST((d::date + 6), p_to_date) ELSE LEAST(((d::date + INTERVAL '1 month' - INTERVAL '1 day')::date), p_to_date) END AS b_end,
                CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'YYYY-MM-DD') WHEN 'weekly' THEN to_char(d::date, 'IYYY-"W"IW') ELSE to_char(d::date, 'YYYY-MM') END AS b_key,
                CASE v_granularity WHEN 'daily' THEN to_char(d::date, 'Mon DD') WHEN 'weekly' THEN to_char(GREATEST(d::date, p_from_date), 'Mon DD') ELSE to_char(d::date, 'Mon YYYY') END AS b_label
            FROM generate_series(
                CASE v_granularity WHEN 'daily' THEN p_from_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_from_date::timestamp) ELSE date_trunc('month', p_from_date::timestamp) END,
                CASE v_granularity WHEN 'daily' THEN p_to_date::timestamp WHEN 'weekly' THEN date_trunc('week', p_to_date::timestamp) ELSE date_trunc('month', p_to_date::timestamp) END,
                CASE v_granularity WHEN 'daily' THEN INTERVAL '1 day' WHEN 'weekly' THEN INTERVAL '7 days' ELSE INTERVAL '1 month' END
            ) AS d
        ),
        mvt_trend AS (
            SELECT
                rb.b_start,
                rb.b_key,
                rb.b_label,
                COUNT(sm.id)::integer AS cnt,
                COALESCE(SUM(sm.quantity_delta) FILTER (WHERE sm.quantity_delta > 0), 0.0000) AS in_units,
                COALESCE(SUM(ABS(sm.quantity_delta)) FILTER (WHERE sm.quantity_delta < 0), 0.0000) AS out_units
            FROM raw_buckets rb
            LEFT JOIN public.stock_movements sm
              ON sm.organization_id = p_org_id
             AND sm.created_at >= (rb.b_start::timestamp AT TIME ZONE v_tz)
             AND sm.created_at < ((rb.b_end + 1)::timestamp AT TIME ZONE v_tz)
            GROUP BY rb.b_start, rb.b_key, rb.b_label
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
                        'bucketKey', mt.b_key,
                        'bucketLabel', mt.b_label,
                        'movementCount', mt.cnt,
                        'stockInUnits', to_char(mt.in_units, 'FM9999999990.0000'),
                        'stockOutUnits', to_char(mt.out_units, 'FM9999999990.0000')
                    ) ORDER BY mt.b_start ASC
                ) FROM mvt_trend mt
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
-- T006 (7/9): public.get_customer_analytics_report
-- Read-only SECURITY DEFINER RPC: reports:read + customers:read + sales:read.
-- Optional invoicedBilledTotal strictly gated on financial_summaries:read.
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

    SELECT
        COUNT(DISTINCT s.customer_id)::integer,
        COUNT(*)::integer
    INTO v_active_buyers, v_cust_tx_cnt
    FROM public.sales s
    WHERE s.organization_id = p_org_id
      AND s.status <> 'voided'
      AND s.customer_id IS NOT NULL
      AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl;

    v_avg_orders := CASE WHEN v_active_buyers > 0 THEN ROUND(v_cust_tx_cnt::numeric / v_active_buyers, 2) ELSE 0.00 END;

    -- Walk-in / Unassigned summary (customer_id IS NULL)
    WITH walk_s AS (
        SELECT
            COUNT(*)::integer AS cnt,
            ROUND(COALESCE(SUM(s.total_amount), 0.0000), v_decimals) AS gross_amt
        FROM public.sales s
        WHERE s.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.customer_id IS NULL
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
    ),
    walk_r AS (
        SELECT ROUND(COALESCE(SUM(sr.total_refund_amount), 0.0000), v_decimals) AS ret_amt
        FROM public.sale_returns sr
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.customer_id IS NULL
          AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
    )
    SELECT ws.cnt, ws.gross_amt, wr.ret_amt, ROUND(ws.gross_amt - wr.ret_amt, v_decimals)
    INTO v_walk_tx_cnt, v_walk_gross, v_walk_ret, v_walk_net
    FROM walk_s ws, walk_r wr;

    -- Top Customers Leaderboard (FM-19: preserves historical archived buyer activity)
    WITH cust_sales AS (
        SELECT
            s.customer_id,
            COUNT(*)::integer AS order_cnt,
            SUM(s.total_amount) AS gross_spend,
            MAX(s.created_at) AS last_purchase_at
        FROM public.sales s
        WHERE s.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.customer_id IS NOT NULL
          AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
        GROUP BY s.customer_id
    ),
    cust_rets AS (
        SELECT
            s.customer_id,
            SUM(sr.total_refund_amount) AS ret_amt
        FROM public.sale_returns sr
        JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
        WHERE sr.organization_id = p_org_id
          AND s.status <> 'voided'
          AND s.customer_id IS NOT NULL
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
    joined AS (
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
        LEFT JOIN cust_sales cs ON cs.customer_id = c.id
        LEFT JOIN cust_rets cr ON cr.customer_id = c.id
        LEFT JOIN cust_inv ci ON v_has_fin AND ci.customer_id = c.id
        WHERE c.organization_id = p_org_id
          AND (cs.customer_id IS NOT NULL OR cr.customer_id IS NOT NULL OR (v_has_fin AND ci.customer_id IS NOT NULL))
    )
    SELECT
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
    INTO v_total_count, v_rows_json;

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
-- T007 (8/9): public.get_report_export_rows
-- Read-only SECURITY DEFINER RPC enforcing reports:export + exact target report
-- permissions and <= 10,000 synchronous row cap (P0090).
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_report_export_rows(
    p_org_id     UUID,
    p_report_key TEXT,
    p_from_date  DATE,
    p_to_date    DATE,
    p_filters    JSONB DEFAULT '{}'::jsonb,
    p_sort_by    TEXT DEFAULT '',
    p_sort_dir   TEXT DEFAULT 'desc'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_org               RECORD;
    v_tz                TEXT;
    v_org_today         DATE;
    v_decimals          INTEGER;
    v_from_ts           TIMESTAMPTZ;
    v_to_ts_excl        TIMESTAMPTZ;
    v_report_key        TEXT := lower(trim(COALESCE(p_report_key, '')));
    v_sort_by           TEXT := lower(trim(COALESCE(p_sort_by, '')));
    v_sort_dir          TEXT := CASE WHEN lower(trim(COALESCE(p_sort_dir, 'desc'))) = 'asc' THEN 'asc' ELSE 'desc' END;

    v_has_valuation     BOOLEAN := FALSE;
    v_has_fin           BOOLEAN := FALSE;

    v_filter_cat_raw    TEXT := NULLIF(trim(COALESCE(p_filters->>'categoryId', '')), '');
    v_filter_cat_uuid   UUID := NULL;
    v_filter_uncat      BOOLEAN := FALSE;
    v_filter_method     TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'paymentMethod', ''))), '');
    v_filter_cashier    UUID := NULL;
    v_filter_status     TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'status', ''))), '');
    v_filter_pay_stat   TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'paymentStatus', ''))), '');
    v_filter_stk_stat   TEXT := NULLIF(lower(trim(COALESCE(p_filters->>'stockStatus', ''))), '');
    v_include_archived  BOOLEAN := COALESCE((p_filters->>'includeArchived')::boolean, FALSE);

    v_total_count       INTEGER := 0;
    v_columns_json      JSONB := '[]'::jsonb;
    v_rows_json         JSONB := '[]'::jsonb;
    v_summary_json      JSONB := '{}'::jsonb;
    v_report_payload    JSONB;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    SELECT id, name, currency, timezone INTO v_org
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

    IF v_report_key NOT IN ('sales', 'revenue', 'expenses', 'inventory', 'customers', 'profitability', 'executive_summary') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'INVALID_REPORT_KEY';
    END IF;

    -- Entry export permission + exact underlying target report permissions
    IF NOT public.check_user_permission(p_org_id, v_uid, 'reports:export') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF v_report_key = 'sales' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'sales:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key IN ('revenue', 'expenses') THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'inventory' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'inventory:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'customers' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'customers:read') AND public.check_user_permission(p_org_id, v_uid, 'sales:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'profitability' THEN
        IF NOT (
            public.check_user_permission(p_org_id, v_uid, 'reports:read')
            AND public.check_user_permission(p_org_id, v_uid, 'analytics:profitability')
            AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
            AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost')
            AND public.check_user_permission(p_org_id, v_uid, 'sales:read')
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'executive_summary' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'dashboard:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731 THEN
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
    IF v_filter_method NOT IN ('cash', 'card', 'bank_transfer', 'other') THEN v_filter_method := NULL; END IF;
    IF v_filter_status NOT IN ('completed', 'partially_returned', 'returned', 'voided') THEN v_filter_status := NULL; END IF;
    IF v_filter_pay_stat NOT IN ('paid', 'unpaid') THEN v_filter_pay_stat := NULL; END IF;
    IF v_filter_stk_stat NOT IN ('in_stock', 'low_stock', 'out_of_stock') THEN v_filter_stk_stat := NULL; END IF;

    v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');
    v_org_today := (now() AT TIME ZONE v_tz)::DATE;
    v_decimals := public.get_currency_exponent(v_org.currency);
    v_from_ts := (p_from_date::timestamp AT TIME ZONE v_tz);
    v_to_ts_excl := ((p_to_date + 1)::timestamp AT TIME ZONE v_tz);
    v_has_fin := public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read');
    v_has_valuation := public.check_user_permission(p_org_id, v_uid, 'inventory:read')
                       AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
                       AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost');

    IF v_report_key = 'sales' THEN
        v_report_payload := public.get_sales_analytics_report(p_org_id, p_from_date, p_to_date, 'monthly', p_filters, v_sort_by, v_sort_dir, 1, 1);
        v_summary_json := v_report_payload->'summary';
        v_columns_json := jsonb_build_array(
            jsonb_build_object('key', 'documentNumber', 'label', 'Document #', 'type', 'text'),
            jsonb_build_object('key', 'rowType', 'label', 'Type', 'type', 'text'),
            jsonb_build_object('key', 'createdAtLocal', 'label', 'Date/Time (' || v_tz || ')', 'type', 'date'),
            jsonb_build_object('key', 'customerName', 'label', 'Customer', 'type', 'text'),
            jsonb_build_object('key', 'status', 'label', 'Status', 'type', 'text'),
            jsonb_build_object('key', 'amount', 'label', 'Amount (' || v_org.currency || ')', 'type', 'money')
        );

        WITH ledger AS (
            SELECT s.id, 'sale'::text AS row_type, s.sale_number AS doc_number, s.created_at,
                   COALESCE(c.name, 'Walk-in Customer') AS customer_name, s.status, s.total_amount AS amount
            FROM public.sales s
            LEFT JOIN public.customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
            WHERE s.organization_id = p_org_id AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
              AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
              AND (v_filter_status IS NULL OR s.status = v_filter_status)
              AND (v_filter_method IS NULL OR EXISTS (SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method))
            UNION ALL
            SELECT sr.id, 'return'::text AS row_type, sr.return_number AS doc_number, sr.created_at,
                   COALESCE(c.name, 'Walk-in Customer') AS customer_name, 'returned'::text AS status, -sr.total_refund_amount AS amount
            FROM public.sale_returns sr
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            LEFT JOIN public.customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
            WHERE sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
              AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
              AND (v_filter_status IS NULL OR s.status = v_filter_status)
        )
        SELECT COUNT(*)::integer INTO v_total_count FROM ledger;
        IF v_total_count > 10000 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0090', MESSAGE = 'EXPORT_ROW_LIMIT_EXCEEDED';
        END IF;

        WITH ledger AS (
            SELECT s.id, 'sale'::text AS row_type, s.sale_number AS doc_number, s.created_at,
                   COALESCE(c.name, 'Walk-in Customer') AS customer_name, s.status, s.total_amount AS amount
            FROM public.sales s
            LEFT JOIN public.customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
            WHERE s.organization_id = p_org_id AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
              AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
              AND (v_filter_status IS NULL OR s.status = v_filter_status)
              AND (v_filter_method IS NULL OR EXISTS (SELECT 1 FROM public.payments p WHERE p.organization_id = s.organization_id AND p.sale_id = s.id AND p.payment_method = v_filter_method))
            UNION ALL
            SELECT sr.id, 'return'::text AS row_type, sr.return_number AS doc_number, sr.created_at,
                   COALESCE(c.name, 'Walk-in Customer') AS customer_name, 'returned'::text AS status, -sr.total_refund_amount AS amount
            FROM public.sale_returns sr
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            LEFT JOIN public.customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
            WHERE sr.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
              AND (v_filter_cashier IS NULL OR s.created_by = v_filter_cashier)
              AND (v_filter_status IS NULL OR s.status = v_filter_status)
        )
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'documentNumber', l.doc_number,
                'rowType', l.row_type,
                'createdAtLocal', to_char(l.created_at AT TIME ZONE v_tz, 'YYYY-MM-DD HH24:MI:SS'),
                'customerName', l.customer_name,
                'status', l.status,
                'amount', to_char(ROUND(l.amount, v_decimals), 'FM9999999990.0000')
            )
            ORDER BY
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'asc' THEN l.created_at END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'created_at' AND v_sort_dir = 'desc' THEN l.created_at END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'asc' THEN l.amount END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'amount' AND v_sort_dir = 'desc' THEN l.amount END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'asc' THEN l.doc_number END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'number' AND v_sort_dir = 'desc' THEN l.doc_number END DESC NULLS LAST,
                l.created_at DESC,
                l.id DESC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM ledger l;

    ELSIF v_report_key = 'revenue' THEN
        v_report_payload := public.get_revenue_receivables_report(p_org_id, p_from_date, p_to_date, 'monthly', v_sort_by, v_sort_dir, 1, 1);
        v_summary_json := v_report_payload->'summary';
        v_columns_json := jsonb_build_array(
            jsonb_build_object('key', 'invoiceNumber', 'label', 'Invoice #', 'type', 'text'),
            jsonb_build_object('key', 'customerName', 'label', 'Customer', 'type', 'text'),
            jsonb_build_object('key', 'issueDate', 'label', 'Issue Date', 'type', 'date'),
            jsonb_build_object('key', 'dueDate', 'label', 'Due Date', 'type', 'date'),
            jsonb_build_object('key', 'status', 'label', 'Status', 'type', 'text'),
            jsonb_build_object('key', 'daysOverdue', 'label', 'Days Overdue', 'type', 'number'),
            jsonb_build_object('key', 'exTaxTotal', 'label', 'Ex-Tax Revenue (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'taxAmount', 'label', 'Tax (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'totalAmount', 'label', 'Total (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'paidAmount', 'label', 'Paid (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'outstandingBalance', 'label', 'Outstanding (' || v_org.currency || ')', 'type', 'money')
        );

        SELECT COUNT(*)::integer INTO v_total_count
        FROM public.invoices i
        WHERE i.organization_id = p_org_id
          AND i.status IN ('issued', 'partially_paid', 'paid')
          AND (i.issue_date BETWEEN p_from_date AND p_to_date OR i.status IN ('issued', 'partially_paid'));
        IF v_total_count > 10000 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0090', MESSAGE = 'EXPORT_ROW_LIMIT_EXCEEDED';
        END IF;

        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'invoiceNumber', COALESCE(i.invoice_number, 'Draft'),
                'customerName', i.customer_name_snapshot,
                'issueDate', to_char(i.issue_date, 'YYYY-MM-DD'),
                'dueDate', to_char(i.due_date, 'YYYY-MM-DD'),
                'status', i.status,
                'daysOverdue', CASE WHEN i.status IN ('issued', 'partially_paid') AND i.due_date < v_org_today THEN (v_org_today - i.due_date)::integer ELSE 0 END,
                'exTaxTotal', to_char(ROUND(i.total_amount - i.tax_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(i.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(i.total_amount, v_decimals), 'FM9999999990.0000'),
                'paidAmount', to_char(ROUND(i.paid_amount, v_decimals), 'FM9999999990.0000'),
                'outstandingBalance', to_char(ROUND(i.outstanding_balance, v_decimals), 'FM9999999990.0000')
            )
            ORDER BY
                CASE WHEN v_sort_by = 'due_date' AND v_sort_dir = 'asc' THEN i.due_date END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'due_date' AND v_sort_dir = 'desc' THEN i.due_date END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'outstanding_balance' AND v_sort_dir = 'asc' THEN i.outstanding_balance END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'outstanding_balance' AND v_sort_dir = 'desc' THEN i.outstanding_balance END DESC NULLS LAST,
                i.due_date ASC,
                i.id ASC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM public.invoices i
        WHERE i.organization_id = p_org_id
          AND i.status IN ('issued', 'partially_paid', 'paid')
          AND (i.issue_date BETWEEN p_from_date AND p_to_date OR i.status IN ('issued', 'partially_paid'));

    ELSIF v_report_key = 'expenses' THEN
        v_report_payload := public.get_expense_analytics_report(p_org_id, p_from_date, p_to_date, 'monthly', p_filters, v_sort_by, v_sort_dir, 1, 1);
        v_summary_json := v_report_payload->'summary';
        v_columns_json := jsonb_build_array(
            jsonb_build_object('key', 'expenseNumber', 'label', 'Expense #', 'type', 'text'),
            jsonb_build_object('key', 'expenseDate', 'label', 'Date', 'type', 'date'),
            jsonb_build_object('key', 'title', 'label', 'Title', 'type', 'text'),
            jsonb_build_object('key', 'payeeName', 'label', 'Payee', 'type', 'text'),
            jsonb_build_object('key', 'categoryName', 'label', 'Category', 'type', 'text'),
            jsonb_build_object('key', 'paymentStatus', 'label', 'Payment Status', 'type', 'text'),
            jsonb_build_object('key', 'netAmount', 'label', 'Net (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'taxAmount', 'label', 'Tax (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'totalAmount', 'label', 'Total (' || v_org.currency || ')', 'type', 'money')
        );

        SELECT COUNT(*)::integer INTO v_total_count
        FROM public.expenses e
        WHERE e.organization_id = p_org_id AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN p_from_date AND p_to_date
          AND (v_filter_cat_uuid IS NULL OR e.category_id = v_filter_cat_uuid)
          AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat);
        IF v_total_count > 10000 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0090', MESSAGE = 'EXPORT_ROW_LIMIT_EXCEEDED';
        END IF;

        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'expenseNumber', e.expense_number,
                'expenseDate', to_char(e.expense_date, 'YYYY-MM-DD'),
                'title', e.title,
                'payeeName', COALESCE(e.payee_name, ''),
                'categoryName', ec.name,
                'paymentStatus', e.payment_status,
                'netAmount', to_char(ROUND(e.net_amount, v_decimals), 'FM9999999990.0000'),
                'taxAmount', to_char(ROUND(e.tax_amount, v_decimals), 'FM9999999990.0000'),
                'totalAmount', to_char(ROUND(e.total_amount, v_decimals), 'FM9999999990.0000')
            )
            ORDER BY
                CASE WHEN v_sort_by = 'expense_date' AND v_sort_dir = 'asc' THEN e.expense_date END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'expense_date' AND v_sort_dir = 'desc' THEN e.expense_date END DESC NULLS LAST,
                CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'asc' THEN e.total_amount END ASC NULLS LAST,
                CASE WHEN v_sort_by = 'total_amount' AND v_sort_dir = 'desc' THEN e.total_amount END DESC NULLS LAST,
                e.expense_date DESC,
                e.id DESC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM public.expenses e
        JOIN public.expense_categories ec ON ec.organization_id = e.organization_id AND ec.id = e.category_id
        WHERE e.organization_id = p_org_id AND e.lifecycle_status = 'active'
          AND e.expense_date BETWEEN p_from_date AND p_to_date
          AND (v_filter_cat_uuid IS NULL OR e.category_id = v_filter_cat_uuid)
          AND (v_filter_pay_stat IS NULL OR e.payment_status = v_filter_pay_stat);

    ELSIF v_report_key = 'inventory' THEN
        v_report_payload := public.get_inventory_analytics_report(p_org_id, p_from_date, p_to_date, 'monthly', v_include_archived, p_filters, v_sort_by, v_sort_dir, 1, 1);
        v_summary_json := v_report_payload->'snapshot';
        v_columns_json := jsonb_build_array(
            jsonb_build_object('key', 'sku', 'label', 'SKU', 'type', 'text'),
            jsonb_build_object('key', 'name', 'label', 'Product', 'type', 'text'),
            jsonb_build_object('key', 'categoryName', 'label', 'Category', 'type', 'text'),
            jsonb_build_object('key', 'stockStatus', 'label', 'Stock Status', 'type', 'text'),
            jsonb_build_object('key', 'quantity', 'label', 'On Hand', 'type', 'quantity'),
            jsonb_build_object('key', 'reorderPoint', 'label', 'Reorder Point', 'type', 'quantity')
        );
        IF v_has_valuation THEN
            v_columns_json := v_columns_json || jsonb_build_array(
                jsonb_build_object('key', 'costPrice', 'label', 'Unit Cost (' || v_org.currency || ')', 'type', 'money'),
                jsonb_build_object('key', 'lineValuation', 'label', 'Line Valuation (' || v_org.currency || ')', 'type', 'money')
            );
        END IF;

        WITH inv_rows AS (
            SELECT
                inv.id AS inventory_id, p.sku, p.name, COALESCE(cat.name, 'Uncategorized') AS category_name,
                inv.quantity, inv.reorder_point,
                CASE WHEN inv.quantity <= 0 THEN 'out_of_stock'
                     WHEN inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point THEN 'low_stock'
                     ELSE 'in_stock'
                END AS stock_status,
                pc.cost_price,
                CASE WHEN v_has_valuation AND pc.cost_price IS NOT NULL THEN ROUND(GREATEST(inv.quantity, 0) * pc.cost_price, v_decimals) ELSE NULL END AS line_valuation
            FROM public.inventory inv
            JOIN public.products p ON p.organization_id = inv.organization_id AND p.id = inv.product_id
            LEFT JOIN public.product_categories cat ON cat.organization_id = p.organization_id AND cat.id = p.category_id
            LEFT JOIN public.product_costs pc ON v_has_valuation AND pc.organization_id = inv.organization_id AND pc.product_id = inv.product_id
            WHERE inv.organization_id = p_org_id
              AND (v_include_archived OR p.status <> 'archived')
              AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL) OR (v_filter_uncat AND p.category_id IS NULL) OR (v_filter_cat_uuid IS NOT NULL AND p.category_id = v_filter_cat_uuid))
        )
        SELECT COUNT(*)::integer INTO v_total_count FROM inv_rows WHERE v_filter_stk_stat IS NULL OR stock_status = v_filter_stk_stat;
        IF v_total_count > 10000 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0090', MESSAGE = 'EXPORT_ROW_LIMIT_EXCEEDED';
        END IF;

        WITH inv_rows AS (
            SELECT
                inv.id AS inventory_id, p.sku, p.name, COALESCE(cat.name, 'Uncategorized') AS category_name,
                inv.quantity, inv.reorder_point,
                CASE WHEN inv.quantity <= 0 THEN 'out_of_stock'
                     WHEN inv.reorder_point IS NOT NULL AND inv.reorder_point > 0 AND inv.quantity <= inv.reorder_point THEN 'low_stock'
                     ELSE 'in_stock'
                END AS stock_status,
                pc.cost_price,
                CASE WHEN v_has_valuation AND pc.cost_price IS NOT NULL THEN ROUND(GREATEST(inv.quantity, 0) * pc.cost_price, v_decimals) ELSE NULL END AS line_valuation
            FROM public.inventory inv
            JOIN public.products p ON p.organization_id = inv.organization_id AND p.id = inv.product_id
            LEFT JOIN public.product_categories cat ON cat.organization_id = p.organization_id AND cat.id = p.category_id
            LEFT JOIN public.product_costs pc ON v_has_valuation AND pc.organization_id = inv.organization_id AND pc.product_id = inv.product_id
            WHERE inv.organization_id = p_org_id
              AND (v_include_archived OR p.status <> 'archived')
              AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL) OR (v_filter_uncat AND p.category_id IS NULL) OR (v_filter_cat_uuid IS NOT NULL AND p.category_id = v_filter_cat_uuid))
        )
        SELECT COALESCE(jsonb_agg(
            (jsonb_build_object(
                'sku', r.sku,
                'name', r.name,
                'categoryName', r.category_name,
                'stockStatus', r.stock_status,
                'quantity', to_char(r.quantity, 'FM9999999990.0000'),
                'reorderPoint', CASE WHEN r.reorder_point IS NULL THEN '' ELSE to_char(r.reorder_point, 'FM9999999990.0000') END
            ) || CASE WHEN v_has_valuation THEN jsonb_build_object(
                'costPrice', CASE WHEN r.cost_price IS NULL THEN NULL ELSE to_char(ROUND(r.cost_price, v_decimals), 'FM9999999990.0000') END,
                'lineValuation', CASE WHEN r.line_valuation IS NULL THEN NULL ELSE to_char(r.line_valuation, 'FM9999999990.0000') END
            ) ELSE '{}'::jsonb END)
            ORDER BY r.quantity ASC, r.inventory_id ASC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM inv_rows r
        WHERE v_filter_stk_stat IS NULL OR r.stock_status = v_filter_stk_stat;

    ELSIF v_report_key = 'customers' THEN
        v_report_payload := public.get_customer_analytics_report(p_org_id, p_from_date, p_to_date, v_sort_by, v_sort_dir, 1, 1);
        v_summary_json := v_report_payload->'summary';
        v_columns_json := jsonb_build_array(
            jsonb_build_object('key', 'name', 'label', 'Customer', 'type', 'text'),
            jsonb_build_object('key', 'status', 'label', 'Status', 'type', 'text'),
            jsonb_build_object('key', 'orderCount', 'label', 'Orders', 'type', 'number'),
            jsonb_build_object('key', 'grossSpend', 'label', 'Gross POS Spend (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'returnsAmount', 'label', 'Returns (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'netPosSpend', 'label', 'Net POS Spend (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'averageOrderValue', 'label', 'Avg Order (' || v_org.currency || ')', 'type', 'money')
        );
        IF v_has_fin THEN
            v_columns_json := v_columns_json || jsonb_build_array(
                jsonb_build_object('key', 'invoicedBilledTotal', 'label', 'Invoiced Billed Ex-Tax (' || v_org.currency || ')', 'type', 'money')
            );
        END IF;

        WITH cust_sales AS (
            SELECT s.customer_id, COUNT(*)::integer AS order_cnt, SUM(s.total_amount) AS gross_spend
            FROM public.sales s
            WHERE s.organization_id = p_org_id AND s.status <> 'voided' AND s.customer_id IS NOT NULL
              AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
            GROUP BY s.customer_id
        ),
        cust_rets AS (
            SELECT s.customer_id, SUM(sr.total_refund_amount) AS ret_amt
            FROM public.sale_returns sr
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            WHERE sr.organization_id = p_org_id AND s.status <> 'voided' AND s.customer_id IS NOT NULL
              AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
            GROUP BY s.customer_id
        ),
        cust_inv AS (
            SELECT i.customer_id, SUM(i.total_amount - i.tax_amount) AS billed_ex
            FROM public.invoices i
            WHERE v_has_fin AND i.organization_id = p_org_id AND i.status IN ('issued', 'partially_paid', 'paid')
              AND i.issue_date BETWEEN p_from_date AND p_to_date
            GROUP BY i.customer_id
        ),
        joined AS (
            SELECT c.id, c.name, c.status,
                   COALESCE(cs.order_cnt, 0) AS order_count,
                   ROUND(COALESCE(cs.gross_spend, 0.0000), v_decimals) AS gross_spend,
                   ROUND(COALESCE(cr.ret_amt, 0.0000), v_decimals) AS returns_amt,
                   ROUND(COALESCE(cs.gross_spend, 0.0000) - COALESCE(cr.ret_amt, 0.0000), v_decimals) AS net_spend,
                   CASE WHEN COALESCE(cs.order_cnt, 0) > 0 THEN ROUND(COALESCE(cs.gross_spend, 0.0000) / cs.order_cnt, v_decimals) ELSE ROUND(0.0000, v_decimals) END AS atv,
                   CASE WHEN v_has_fin THEN ROUND(COALESCE(ci.billed_ex, 0.0000), v_decimals) ELSE NULL END AS invoiced_billed
            FROM public.customers c
            LEFT JOIN cust_sales cs ON cs.customer_id = c.id
            LEFT JOIN cust_rets cr ON cr.customer_id = c.id
            LEFT JOIN cust_inv ci ON v_has_fin AND ci.customer_id = c.id
            WHERE c.organization_id = p_org_id
              AND (cs.customer_id IS NOT NULL OR cr.customer_id IS NOT NULL OR (v_has_fin AND ci.customer_id IS NOT NULL))
        )
        SELECT COUNT(*)::integer INTO v_total_count FROM joined;
        IF v_total_count > 10000 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0090', MESSAGE = 'EXPORT_ROW_LIMIT_EXCEEDED';
        END IF;

        WITH cust_sales AS (
            SELECT s.customer_id, COUNT(*)::integer AS order_cnt, SUM(s.total_amount) AS gross_spend
            FROM public.sales s
            WHERE s.organization_id = p_org_id AND s.status <> 'voided' AND s.customer_id IS NOT NULL
              AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
            GROUP BY s.customer_id
        ),
        cust_rets AS (
            SELECT s.customer_id, SUM(sr.total_refund_amount) AS ret_amt
            FROM public.sale_returns sr
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            WHERE sr.organization_id = p_org_id AND s.status <> 'voided' AND s.customer_id IS NOT NULL
              AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
            GROUP BY s.customer_id
        ),
        cust_inv AS (
            SELECT i.customer_id, SUM(i.total_amount - i.tax_amount) AS billed_ex
            FROM public.invoices i
            WHERE v_has_fin AND i.organization_id = p_org_id AND i.status IN ('issued', 'partially_paid', 'paid')
              AND i.issue_date BETWEEN p_from_date AND p_to_date
            GROUP BY i.customer_id
        ),
        joined AS (
            SELECT c.id, c.name, c.status,
                   COALESCE(cs.order_cnt, 0) AS order_count,
                   ROUND(COALESCE(cs.gross_spend, 0.0000), v_decimals) AS gross_spend,
                   ROUND(COALESCE(cr.ret_amt, 0.0000), v_decimals) AS returns_amt,
                   ROUND(COALESCE(cs.gross_spend, 0.0000) - COALESCE(cr.ret_amt, 0.0000), v_decimals) AS net_spend,
                   CASE WHEN COALESCE(cs.order_cnt, 0) > 0 THEN ROUND(COALESCE(cs.gross_spend, 0.0000) / cs.order_cnt, v_decimals) ELSE ROUND(0.0000, v_decimals) END AS atv,
                   CASE WHEN v_has_fin THEN ROUND(COALESCE(ci.billed_ex, 0.0000), v_decimals) ELSE NULL END AS invoiced_billed
            FROM public.customers c
            LEFT JOIN cust_sales cs ON cs.customer_id = c.id
            LEFT JOIN cust_rets cr ON cr.customer_id = c.id
            LEFT JOIN cust_inv ci ON v_has_fin AND ci.customer_id = c.id
            WHERE c.organization_id = p_org_id
              AND (cs.customer_id IS NOT NULL OR cr.customer_id IS NOT NULL OR (v_has_fin AND ci.customer_id IS NOT NULL))
        )
        SELECT COALESCE(jsonb_agg(
            (jsonb_build_object(
                'name', j.name,
                'status', j.status,
                'orderCount', j.order_count,
                'grossSpend', to_char(j.gross_spend, 'FM9999999990.0000'),
                'returnsAmount', to_char(j.returns_amt, 'FM9999999990.0000'),
                'netPosSpend', to_char(j.net_spend, 'FM9999999990.0000'),
                'averageOrderValue', to_char(j.atv, 'FM9999999990.0000')
            ) || CASE WHEN v_has_fin THEN jsonb_build_object(
                'invoicedBilledTotal', to_char(COALESCE(j.invoiced_billed, 0.0000), 'FM9999999990.0000')
            ) ELSE '{}'::jsonb END)
            ORDER BY j.net_spend DESC, j.order_count DESC, j.id ASC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM joined j;

    ELSIF v_report_key = 'profitability' THEN
        v_report_payload := public.get_pos_profitability_report(p_org_id, p_from_date, p_to_date, 'monthly', p_filters, v_sort_by, v_sort_dir, 1, 1);
        v_summary_json := v_report_payload->'summary';
        v_columns_json := jsonb_build_array(
            jsonb_build_object('key', 'sku', 'label', 'SKU', 'type', 'text'),
            jsonb_build_object('key', 'name', 'label', 'Product', 'type', 'text'),
            jsonb_build_object('key', 'categoryName', 'label', 'Category', 'type', 'text'),
            jsonb_build_object('key', 'costedNetQuantity', 'label', 'Costed Net Qty', 'type', 'quantity'),
            jsonb_build_object('key', 'costedRevenueExTax', 'label', 'Costed Net Revenue Ex-Tax (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'posCogs', 'label', 'POS COGS (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'posGrossProfit', 'label', 'POS Gross Profit (' || v_org.currency || ')', 'type', 'money'),
            jsonb_build_object('key', 'grossMarginPct', 'label', 'Margin %', 'type', 'percent'),
            jsonb_build_object('key', 'uncostedLineCount', 'label', 'Uncosted Lines', 'type', 'number')
        );

        WITH prod_s AS (
            SELECT si.product_id,
                   SUM(si.quantity) FILTER (WHERE si.unit_cost IS NOT NULL) AS costed_qty,
                   SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL) AS costed_rev,
                   SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL) AS out_cogs,
                   COUNT(*) FILTER (WHERE si.unit_cost IS NULL)::integer AS uncosted_lines
            FROM public.sale_items si
            JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
            WHERE si.organization_id = p_org_id AND s.status <> 'voided' AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
            GROUP BY si.product_id
        ),
        prod_r AS (
            SELECT sri.product_id,
                   SUM(sri.quantity) FILTER (WHERE si.unit_cost IS NOT NULL) AS ret_qty,
                   SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL) AS ret_rev,
                   SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE) AS restock_cogs,
                   COUNT(*) FILTER (WHERE si.unit_cost IS NULL)::integer AS uncosted_ret_lines
            FROM public.sale_return_items sri
            JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
            WHERE sri.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
            GROUP BY sri.product_id
        ),
        prod_u AS (
            SELECT pr.id AS product_id
            FROM public.products pr
            LEFT JOIN prod_s ps ON ps.product_id = pr.id
            LEFT JOIN prod_r prt ON prt.product_id = pr.id
            WHERE pr.organization_id = p_org_id AND (ps.product_id IS NOT NULL OR prt.product_id IS NOT NULL)
              AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL) OR (v_filter_uncat AND pr.category_id IS NULL) OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
        )
        SELECT COUNT(*)::integer INTO v_total_count FROM prod_u;
        IF v_total_count > 10000 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0090', MESSAGE = 'EXPORT_ROW_LIMIT_EXCEEDED';
        END IF;

        WITH prod_s AS (
            SELECT si.product_id,
                   SUM(si.quantity) FILTER (WHERE si.unit_cost IS NOT NULL) AS costed_qty,
                   SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL) AS costed_rev,
                   SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL) AS out_cogs,
                   COUNT(*) FILTER (WHERE si.unit_cost IS NULL)::integer AS uncosted_lines
            FROM public.sale_items si
            JOIN public.sales s ON s.organization_id = si.organization_id AND s.id = si.sale_id
            WHERE si.organization_id = p_org_id AND s.status <> 'voided' AND s.created_at >= v_from_ts AND s.created_at < v_to_ts_excl
            GROUP BY si.product_id
        ),
        prod_r AS (
            SELECT sri.product_id,
                   SUM(sri.quantity) FILTER (WHERE si.unit_cost IS NOT NULL) AS ret_qty,
                   SUM(CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END) FILTER (WHERE si.unit_cost IS NOT NULL) AS ret_rev,
                   SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE) AS restock_cogs,
                   COUNT(*) FILTER (WHERE si.unit_cost IS NULL)::integer AS uncosted_ret_lines
            FROM public.sale_return_items sri
            JOIN public.sale_returns sr ON sr.organization_id = sri.organization_id AND sr.id = sri.return_id
            JOIN public.sales s ON s.organization_id = sr.organization_id AND s.id = sr.sale_id
            JOIN public.sale_items si ON si.organization_id = sri.organization_id AND si.id = sri.sale_item_id
            WHERE sri.organization_id = p_org_id AND s.status <> 'voided' AND sr.created_at >= v_from_ts AND sr.created_at < v_to_ts_excl
            GROUP BY sri.product_id
        ),
        prod_u AS (
            SELECT pr.id AS product_id, pr.name, pr.sku, COALESCE(pc.name, 'Uncategorized') AS category_name,
                   COALESCE(ps.costed_qty, 0.0000) - COALESCE(prt.ret_qty, 0.0000) AS net_qty,
                   ROUND(COALESCE(ps.costed_rev, 0.0000) - COALESCE(prt.ret_rev, 0.0000), v_decimals) AS costed_rev,
                   ROUND(COALESCE(ps.out_cogs, 0.0000) - COALESCE(prt.restock_cogs, 0.0000), v_decimals) AS pos_cogs,
                   ROUND((COALESCE(ps.costed_rev, 0.0000) - COALESCE(prt.ret_rev, 0.0000)) - (COALESCE(ps.out_cogs, 0.0000) - COALESCE(prt.restock_cogs, 0.0000)), v_decimals) AS gross_profit,
                   (COALESCE(ps.uncosted_lines, 0) + COALESCE(prt.uncosted_ret_lines, 0))::integer AS uncosted_line_count
            FROM public.products pr
            LEFT JOIN public.product_categories pc ON pc.organization_id = pr.organization_id AND pc.id = pr.category_id
            LEFT JOIN prod_s ps ON ps.product_id = pr.id
            LEFT JOIN prod_r prt ON prt.product_id = pr.id
            WHERE pr.organization_id = p_org_id AND (ps.product_id IS NOT NULL OR prt.product_id IS NOT NULL)
              AND ((NOT v_filter_uncat AND v_filter_cat_uuid IS NULL) OR (v_filter_uncat AND pr.category_id IS NULL) OR (v_filter_cat_uuid IS NOT NULL AND pr.category_id = v_filter_cat_uuid))
        )
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'sku', pu.sku,
                'name', pu.name,
                'categoryName', pu.category_name,
                'costedNetQuantity', to_char(pu.net_qty, 'FM9999999990.0000'),
                'costedRevenueExTax', to_char(pu.costed_rev, 'FM9999999990.0000'),
                'posCogs', to_char(pu.pos_cogs, 'FM9999999990.0000'),
                'posGrossProfit', to_char(pu.gross_profit, 'FM9999999990.0000'),
                'grossMarginPct', CASE WHEN pu.costed_rev > 0 THEN ROUND((pu.gross_profit / pu.costed_rev) * 100, 1)::text ELSE '' END,
                'uncostedLineCount', pu.uncosted_line_count
            )
            ORDER BY pu.gross_profit DESC, pu.product_id ASC
        ), '[]'::jsonb)
        INTO v_rows_json
        FROM prod_u pu;

    ELSIF v_report_key = 'executive_summary' THEN
        v_report_payload := public.get_dashboard_overview(p_org_id, p_from_date, p_to_date);
        v_summary_json := v_report_payload;
        v_columns_json := jsonb_build_array(
            jsonb_build_object('key', 'section', 'label', 'Section', 'type', 'text'),
            jsonb_build_object('key', 'metric', 'label', 'Metric', 'type', 'text'),
            jsonb_build_object('key', 'value', 'label', 'Amount / Value (' || v_org.currency || ')', 'type', 'money')
        );
        v_rows_json := '[]'::jsonb;
        IF v_report_payload->'financialSummary' IS NOT NULL AND jsonb_typeof(v_report_payload->'financialSummary') = 'object' THEN
            v_rows_json := v_rows_json || jsonb_build_array(
                jsonb_build_object('section', 'Revenue & Cash', 'metric', 'Combined Revenue (Ex-Tax)', 'value', v_report_payload#>>'{financialSummary,combinedRevenueExTax,current}'),
                jsonb_build_object('section', 'Revenue & Cash', 'metric', 'POS Net Revenue (Ex-Tax)', 'value', v_report_payload#>>'{financialSummary,posNetRevenueExTax,current}'),
                jsonb_build_object('section', 'Revenue & Cash', 'metric', 'Invoiced Revenue (Ex-Tax)', 'value', v_report_payload#>>'{financialSummary,invoicedRevenueExTax,current}'),
                jsonb_build_object('section', 'Revenue & Cash', 'metric', 'Total Cash Collected (Net)', 'value', v_report_payload#>>'{financialSummary,totalCashCollected,current}'),
                jsonb_build_object('section', 'Revenue & Cash', 'metric', 'Active Operating Expenses', 'value', v_report_payload#>>'{financialSummary,activeExpenses,total,current}'),
                jsonb_build_object('section', 'Receivables As of Today', 'metric', 'Open Receivables Balance', 'value', v_report_payload#>>'{financialSummary,receivablesSnapshot,openBalanceTotal}'),
                jsonb_build_object('section', 'Receivables As of Today', 'metric', 'Overdue Receivables Balance', 'value', v_report_payload#>>'{financialSummary,receivablesSnapshot,overdueBalanceTotal}')
            );
        END IF;
        IF v_report_payload->'salesSummary' IS NOT NULL AND jsonb_typeof(v_report_payload->'salesSummary') = 'object' THEN
            v_rows_json := v_rows_json || jsonb_build_array(
                jsonb_build_object('section', 'POS Sales', 'metric', 'POS Gross Sales (Tax-Incl.)', 'value', v_report_payload#>>'{salesSummary,posGrossSales,current}'),
                jsonb_build_object('section', 'POS Sales', 'metric', 'POS Returns (Tax-Incl.)', 'value', v_report_payload#>>'{salesSummary,posReturns,current}'),
                jsonb_build_object('section', 'POS Sales', 'metric', 'POS Net Sales (Tax-Incl.)', 'value', v_report_payload#>>'{salesSummary,posNetSales,current}')
            );
        END IF;
        IF v_report_payload->'profitabilitySummary' IS NOT NULL AND jsonb_typeof(v_report_payload->'profitabilitySummary') = 'object' THEN
            v_rows_json := v_rows_json || jsonb_build_array(
                jsonb_build_object('section', 'POS Profitability', 'metric', 'Costed POS Net Revenue (Ex-Tax)', 'value', v_report_payload#>>'{profitabilitySummary,costedPosNetRevenueExTax,current}'),
                jsonb_build_object('section', 'POS Profitability', 'metric', 'POS COGS', 'value', v_report_payload#>>'{profitabilitySummary,posCogs,current}'),
                jsonb_build_object('section', 'POS Profitability', 'metric', 'POS Gross Profit', 'value', v_report_payload#>>'{profitabilitySummary,posGrossProfit,current}'),
                jsonb_build_object('section', 'POS Profitability', 'metric', 'Uncosted POS Revenue (Excluded)', 'value', v_report_payload#>>'{profitabilitySummary,uncostedRevenue}')
            );
        END IF;
        IF v_report_payload->'inventorySnapshot'->'valuation' IS NOT NULL AND jsonb_typeof(v_report_payload->'inventorySnapshot'->'valuation') = 'object' THEN
            v_rows_json := v_rows_json || jsonb_build_array(
                jsonb_build_object('section', 'Inventory As of Today', 'metric', 'Inventory Asset Valuation', 'value', v_report_payload#>>'{inventorySnapshot,valuation,totalValuation}')
            );
        END IF;
        v_total_count := jsonb_array_length(v_rows_json);
    END IF;

    RETURN jsonb_build_object(
        'reportKey', v_report_key,
        'organizationName', v_org.name,
        'currency', v_org.currency,
        'timezone', v_tz,
        'fromDate', to_char(p_from_date, 'YYYY-MM-DD'),
        'toDate', to_char(p_to_date, 'YYYY-MM-DD'),
        'asOfDate', to_char(v_org_today, 'YYYY-MM-DD'),
        'totalCount', v_total_count,
        'columns', v_columns_json,
        'summaryTotals', v_summary_json,
        'rows', v_rows_json
    );
END;
$$;

-- ============================================================================
-- T007 (9/9): public.log_report_export
-- Sole authorized Feature 007 write path (SEC-006): records 'report.exported'
-- into public.organization_audit_events and returns created non-null audit UUID.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.log_report_export(
    p_org_id     UUID,
    p_report_key TEXT,
    p_format     TEXT,
    p_from_date  DATE,
    p_to_date    DATE,
    p_row_count  INTEGER,
    p_filters    JSONB DEFAULT '{}'::jsonb
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_report_key  TEXT := lower(trim(COALESCE(p_report_key, '')));
    v_format      TEXT := lower(trim(COALESCE(p_format, '')));
    v_audit_id    UUID;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organizations WHERE id = p_org_id AND is_active = TRUE
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORGANIZATION_INACTIVE';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.organization_memberships
        WHERE organization_id = p_org_id AND user_id = v_uid AND status = 'active'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'MEMBERSHIP_INACTIVE';
    END IF;

    IF v_report_key NOT IN ('sales', 'revenue', 'expenses', 'inventory', 'customers', 'profitability', 'executive_summary') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'INVALID_REPORT_KEY';
    END IF;

    IF v_format NOT IN ('csv', 'pdf') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'INVALID_EXPORT_FORMAT';
    END IF;

    IF NOT public.check_user_permission(p_org_id, v_uid, 'reports:export') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
    END IF;

    IF v_report_key = 'sales' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'sales:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key IN ('revenue', 'expenses') THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'financial_summaries:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'inventory' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'inventory:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'customers' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'customers:read') AND public.check_user_permission(p_org_id, v_uid, 'sales:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'profitability' THEN
        IF NOT (
            public.check_user_permission(p_org_id, v_uid, 'reports:read')
            AND public.check_user_permission(p_org_id, v_uid, 'analytics:profitability')
            AND public.check_user_permission(p_org_id, v_uid, 'inventory:read_valuation')
            AND public.check_user_permission(p_org_id, v_uid, 'products:read_cost')
            AND public.check_user_permission(p_org_id, v_uid, 'sales:read')
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    ELSIF v_report_key = 'executive_summary' THEN
        IF NOT (public.check_user_permission(p_org_id, v_uid, 'reports:read') AND public.check_user_permission(p_org_id, v_uid, 'dashboard:read')) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'INSUFFICIENT_PERMISSIONS';
        END IF;
    END IF;

    IF p_from_date IS NULL
       OR p_to_date IS NULL
       OR p_to_date < p_from_date
       OR (p_to_date - p_from_date + 1) > 731 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0071', MESSAGE = 'INVALID_DATE_RANGE';
    END IF;

    IF p_row_count IS NULL OR p_row_count < 0 OR p_row_count > 10000 THEN
        RAISE EXCEPTION USING ERRCODE = 'P0090', MESSAGE = 'EXPORT_ROW_LIMIT_EXCEEDED';
    END IF;

    INSERT INTO public.organization_audit_events (
        organization_id,
        actor_id,
        event_type,
        metadata
    )
    VALUES (
        p_org_id,
        v_uid,
        'report.exported',
        jsonb_build_object(
            'report_key', v_report_key,
            'format', v_format,
            'from_date', to_char(p_from_date, 'YYYY-MM-DD'),
            'to_date', to_char(p_to_date, 'YYYY-MM-DD'),
            'row_count', p_row_count,
            'filters', COALESCE(p_filters, '{}'::jsonb)
        )
    )
    RETURNING id INTO v_audit_id;

    RETURN v_audit_id;
END;
$$;

-- ============================================================================
-- Enforce Explicit Ownership, Revocations & Authenticated-Only Grants (All 9 RPCs)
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

ALTER FUNCTION public.get_expense_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_expense_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_expense_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_pos_profitability_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_inventory_analytics_report(UUID, DATE, DATE, TEXT, BOOLEAN, JSONB, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_customer_analytics_report(UUID, DATE, DATE, TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_customer_analytics_report(UUID, DATE, DATE, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_customer_analytics_report(UUID, DATE, DATE, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

ALTER FUNCTION public.get_report_export_rows(UUID, TEXT, DATE, DATE, JSONB, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_report_export_rows(UUID, TEXT, DATE, DATE, JSONB, TEXT, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_report_export_rows(UUID, TEXT, DATE, DATE, JSONB, TEXT, TEXT) TO authenticated;

ALTER FUNCTION public.log_report_export(UUID, TEXT, TEXT, DATE, DATE, INTEGER, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.log_report_export(UUID, TEXT, TEXT, DATE, DATE, INTEGER, JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.log_report_export(UUID, TEXT, TEXT, DATE, DATE, INTEGER, JSONB) TO authenticated;

COMMIT;
