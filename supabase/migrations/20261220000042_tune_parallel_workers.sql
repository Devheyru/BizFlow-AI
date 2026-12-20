-- ============================================================================
-- Migration: 20261220000042_tune_parallel_workers.sql
-- Feature: 007 — Parallel Worker Budget & Report Tuning (Pass 3)
-- Description:
--   - Forward-only GUC tuning preserving migrations 1-41 and all security/data
--     contracts untouched:
--       1. Eliminates parallel-worker pool thrashing across concurrent 4-way
--          dashboard RPC execution (keeps simultaneous requested workers <= 5
--          so 4 backends + workers fit cleanly within 8 CPU cores).
--       2. Applies identical 512kB parallel threshold + 0.01 tuple cost to
--          get_sales_analytics_report (matching get_pos_profitability_report).
-- ============================================================================

BEGIN;

-- Small/fast card groups: minimize/avoid worker spawn overhead under 4-way Promise.all
ALTER FUNCTION public.get_dashboard_pos_sales_card_group(UUID, DATE, DATE)
    SET max_parallel_workers_per_gather = 1;

ALTER FUNCTION public.get_dashboard_operations_card_group(UUID, DATE, DATE)
    SET max_parallel_workers_per_gather = 0;

-- Heavy card groups: cap to 2 workers each so concurrent 4-way dashboard stays <= 5 workers
ALTER FUNCTION public.get_dashboard_pos_prof_card_group(UUID, DATE, DATE)
    SET max_parallel_workers_per_gather = 2;

ALTER FUNCTION public.get_dashboard_financial_card_group(UUID, DATE, DATE)
    SET max_parallel_workers_per_gather = 2
    SET min_parallel_table_scan_size = '512kB'
    SET min_parallel_index_scan_size = '512kB'
    SET parallel_tuple_cost = 0.01;

-- Single-report parallel tuning matching get_pos_profitability_report
ALTER FUNCTION public.get_sales_analytics_report(UUID, DATE, DATE, TEXT, JSONB, TEXT, TEXT, INTEGER, INTEGER)
    SET parallel_tuple_cost = 0.01
    SET min_parallel_table_scan_size = '512kB'
    SET min_parallel_index_scan_size = '512kB';

COMMIT;
