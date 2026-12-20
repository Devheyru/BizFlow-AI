import { describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import pg from "pg";
import { resolveLocalTestEnvironment } from "../../helpers/local-test-env";

vi.mock("server-only", () => ({}));

const ROOT = process.cwd();

const MIGRATION_PATH = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20261219000038_dashboard_analytics_schema.sql"
);
const OPT_MIGRATION_PATH = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20261220000039_optimize_analytics_rpcs_and_indexes.sql"
);
const REM_MIGRATION_PATH = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20261220000040_remediate_analytics_performance.sql"
);
const REM2_MIGRATION_PATH = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20261220000041_optimize_prof_and_parallel_dashboard.sql"
);
const REM3_MIGRATION_PATH = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20261220000042_tune_parallel_workers.sql"
);
const REM4_MIGRATION_PATH = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20261220000043_drop_redundant_payments_index.sql"
);

const REMEDIATED2_READ_ONLY_RPCS = [
  "get_pos_profitability_report",
  "get_dashboard_pos_sales_card_group",
  "get_dashboard_pos_prof_card_group",
] as const;

const REMEDIATED_READ_ONLY_RPCS = [
  "get_inventory_analytics_report",
  "get_pos_profitability_report",
  "get_sales_analytics_report",
  "get_dashboard_overview",
  "get_dashboard_pos_card_group",
  "get_dashboard_financial_card_group",
  "get_dashboard_operations_card_group",
] as const;

const OPTIMIZED_READ_ONLY_RPCS = [
  "get_dashboard_overview",
  "get_sales_analytics_report",
  "get_revenue_receivables_report",
  "get_pos_profitability_report",
  "get_inventory_analytics_report",
  "get_customer_analytics_report",
  "get_expense_analytics_report",
] as const;

const READ_ONLY_RPCS = [
  "get_dashboard_overview",
  "get_dashboard_pos_card_group",
  "get_dashboard_pos_sales_card_group",
  "get_dashboard_pos_prof_card_group",
  "get_dashboard_financial_card_group",
  "get_dashboard_operations_card_group",
  "get_sales_analytics_report",
  "get_revenue_receivables_report",
  "get_expense_analytics_report",
  "get_pos_profitability_report",
  "get_inventory_analytics_report",
  "get_customer_analytics_report",
  "get_report_export_rows",
] as const;

const ALL_RPCS = [...READ_ONLY_RPCS, "log_report_export"] as const;

const PROHIBITED_DML_TABLES = [
  "sales",
  "sale_items",
  "payments",
  "sale_returns",
  "sale_return_items",
  "refunds",
  "invoices",
  "invoice_items",
  "invoice_payments",
  "expenses",
  "inventory",
  "stock_movements",
  "stock_movement_costs",
  "customers",
  "products",
] as const;

const FEATURE_007_TS_PATHS = [
  "src/types/analytics.ts",
  "src/lib/validations/analytics.ts",
  "src/lib/analytics/error-codes.ts",
  "src/lib/analytics/formatters.ts",
  "src/lib/analytics/queries.ts",
  "src/lib/analytics/csv-builder.ts",
  "src/lib/analytics/pdf-summary-builder.ts",
  "src/lib/analytics/export-route-handler.ts",
  "src/actions/analytics-actions.ts",
  "src/app/[slug]/dashboard/page.tsx",
  "src/app/[slug]/reports/page.tsx",
  "src/app/[slug]/reports/export/csv/route.ts",
  "src/app/[slug]/reports/export/pdf/route.ts",
] as const;

const NON_UI_MODULE_PATHS = [
  "src/types/analytics.ts",
  "src/lib/validations/analytics.ts",
  "src/lib/analytics/error-codes.ts",
  "src/lib/analytics/formatters.ts",
  "src/lib/analytics/csv-builder.ts",
  "src/lib/analytics/pdf-summary-builder.ts",
  "src/lib/analytics/queries.ts",
  "src/lib/analytics/export-route-handler.ts",
] as const;

async function collectFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFilesRecursive(full)));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

const REGRESSION_BASE_READ_ONLY_RPCS = [
  "get_dashboard_overview",
  "get_sales_analytics_report",
  "get_revenue_receivables_report",
  "get_expense_analytics_report",
  "get_pos_profitability_report",
  "get_inventory_analytics_report",
  "get_customer_analytics_report",
  "get_report_export_rows",
] as const;

describe("T051 (AC-012, AC-013, FR-035, FR-036, NFR-007, NFR-008, SEC-007, SEC-009, SEC-010): Architecture & Security Audit", () => {
  it("FR-036 & SEC-009 & SEC-007: Feature 007 SQL RPCs are strictly read-only except log_report_export audit insert, use static CASE ordering, and zero dynamic SQL", async () => {
    const baseSql = await fs.readFile(MIGRATION_PATH, "utf8");
    const optSql = await fs.readFile(OPT_MIGRATION_PATH, "utf8");
    const remSql = await fs.readFile(REM_MIGRATION_PATH, "utf8");
    const rem2Sql = await fs.readFile(REM2_MIGRATION_PATH, "utf8");
    const rem3Sql = await fs.readFile(REM3_MIGRATION_PATH, "utf8");
    const rem4Sql = await fs.readFile(REM4_MIGRATION_PATH, "utf8");

    for (const [label, sql] of [
      ["20261219000038", baseSql],
      ["20261220000039", optSql],
      ["20261220000040", remSql],
      ["20261220000041", rem2Sql],
      ["20261220000042", rem3Sql],
      ["20261220000043", rem4Sql],
    ] as const) {
      // Zero dynamic SQL concatenation anywhere in Feature 007 migrations
      expect(sql, `EXECUTE format found in ${label}`).not.toMatch(/\bEXECUTE\s+format\s*\(/i);
      expect(sql, `EXECUTE '...' found in ${label}`).not.toMatch(/\bEXECUTE\s+'/i);

      const sqlWithoutComments = sql
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/--.*$/gm, "");

      for (const table of PROHIBITED_DML_TABLES) {
        const writePattern = new RegExp(
          `\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|TRUNCATE\\s+TABLE)\\s+(public\\.)?${table}\\b`,
          "i"
        );
        expect(
          writePattern.test(sqlWithoutComments),
          `Prohibited DML against operational table ${table} in ${label}`
        ).toBe(false);
      }
    }

    const baseClean = baseSql
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--.*$/gm, "");
    const optClean = optSql
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--.*$/gm, "");
    const remClean = remSql
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--.*$/gm, "");
    const rem2Clean = rem2Sql
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--.*$/gm, "");

    // Parse each function body in base migration (20261219000038) and verify read-only vs sole audit write invariant
    for (const fn of REGRESSION_BASE_READ_ONLY_RPCS) {
      const fnRegex = new RegExp(
        `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fn}\\b[\\s\\S]*?AS\\s+\\$\\$([\\s\\S]*?)\\$\\$;`,
        "i"
      );
      const match = baseClean.match(fnRegex);
      expect(match, `Missing SQL definition for public.${fn} in 20261219000038`).not.toBeNull();
      const body = match![1] ?? "";
      expect(body).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|MERGE)\b/i);
    }

    const logExportMatch = baseClean.match(
      /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.log_report_export\b[\s\S]*?AS\s+\$\$([\s\S]*?)\$\$;/i
    );
    expect(logExportMatch).not.toBeNull();
    const logExportBody = logExportMatch![1] ?? "";
    expect(logExportBody).toMatch(/INSERT\s+INTO\s+public\.organization_audit_events/i);
    expect(logExportBody).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|MERGE)\b/i);

    // Verify all 9 base functions enforce SECURITY DEFINER, fixed search_path, postgres ownership, and revoke service_role/anon/PUBLIC
    const BASE_ALL_RPCS = [...REGRESSION_BASE_READ_ONLY_RPCS, "log_report_export"] as const;
    for (const fn of BASE_ALL_RPCS) {
      const headerRegex = new RegExp(
        `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fn}\\b[\\s\\S]*?REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+public\\.${fn}\\([^)]*\\)\\s+FROM\\s+PUBLIC,\\s*anon,\\s*service_role;`,
        "i"
      );
      expect(headerRegex.test(baseClean), `Missing hardening/revoke block for ${fn} in 20261219000038`).toBe(true);
    }

    // Parse each rewritten RPC in forward optimization migrations (20261220000039, 20261220000040, and 20261220000041)
    for (const [migLabel, migClean, fns] of [
      ["20261220000039", optClean, OPTIMIZED_READ_ONLY_RPCS],
      ["20261220000040", remClean, REMEDIATED_READ_ONLY_RPCS],
      ["20261220000041", rem2Clean, REMEDIATED2_READ_ONLY_RPCS],
    ] as const) {
      for (const fn of fns) {
        const fnRegex = new RegExp(
          `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fn}\\b([\\s\\S]*?)AS\\s+\\$\\$([\\s\\S]*?)\\$\\$;`,
          "i"
        );
        const match = migClean.match(fnRegex);
        expect(match, `Missing SQL definition for public.${fn} in ${migLabel}`).not.toBeNull();
        const signatureBlock = match![1] ?? "";
        const body = match![2] ?? "";
        expect(signatureBlock, `Missing SECURITY DEFINER for ${fn} in ${migLabel}`).toMatch(/\bSECURITY\s+DEFINER\b/i);
        expect(signatureBlock, `Missing search_path for ${fn} in ${migLabel}`).toMatch(
          /SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i
        );
        expect(body, `Prohibited DML inside ${fn} in ${migLabel}`).not.toMatch(
          /\b(INSERT|UPDATE|DELETE|TRUNCATE|MERGE)\b/i
        );

        const ownerRegex = new RegExp(
          `ALTER\\s+FUNCTION\\s+public\\.${fn}\\([^)]*\\)\\s+OWNER\\s+TO\\s+postgres;`,
          "i"
        );
        const revokeRegex = new RegExp(
          `REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+public\\.${fn}\\([^)]*\\)\\s+FROM\\s+PUBLIC,\\s*anon,\\s*service_role;`,
          "i"
        );
        const grantRegex = new RegExp(
          `GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+public\\.${fn}\\([^)]*\\)\\s+TO\\s+authenticated;`,
          "i"
        );
        expect(ownerRegex.test(migClean), `Missing OWNER TO postgres for ${fn} in ${migLabel}`).toBe(true);
        expect(revokeRegex.test(migClean), `Missing REVOKE ALL for ${fn} in ${migLabel}`).toBe(true);
        expect(grantRegex.test(migClean), `Missing GRANT EXECUTE for ${fn} in ${migLabel}`).toBe(true);
      }
    }

    // Verify static CASE ordering in report RPCs
    expect(baseClean).toMatch(/\bCASE\b[\s\S]*\bp_sort_by\b/i);
    expect(optClean).toMatch(/\bCASE\b[\s\S]*\bv_sort_by\b/i);
    expect(remClean).toMatch(/\bCASE\b[\s\S]*\bv_sort_by\b/i);
    expect(rem2Clean).toMatch(/\bCASE\b[\s\S]*\bv_sort_by\b/i);
  });

  it("FR-036 & SEC-009 & SEC-010: Application paths execute zero transactional DML or service_role usage, and no AI/mobile/api-v1 files exist", async () => {
    const appWritePaths = [
      "src/actions/analytics-actions.ts",
      "src/lib/analytics/queries.ts",
      "src/lib/analytics/csv-builder.ts",
      "src/lib/analytics/pdf-summary-builder.ts",
      "src/lib/analytics/export-route-handler.ts",
      "src/app/[slug]/dashboard/page.tsx",
      "src/app/[slug]/reports/page.tsx",
      "src/app/[slug]/reports/export/csv/route.ts",
      "src/app/[slug]/reports/export/pdf/route.ts",
    ];

    for (const relPath of appWritePaths) {
      const content = await fs.readFile(path.join(ROOT, relPath), "utf8");
      expect(content, `Prohibited PostgREST write in ${relPath}`).not.toMatch(
        /\.\s*(insert|update|delete|upsert)\s*\(/
      );
      expect(content, `Prohibited service_role reference in ${relPath}`).not.toMatch(
        /\bservice_role\b|SUPABASE_SERVICE_ROLE_KEY|createAdminClient/
      );
    }

    // Sole audit write exception is .rpc("log_report_export", ...) in queries.ts (invoked fail-closed by export-route-handler.ts)
    const queriesContent = await fs.readFile(
      path.join(ROOT, "src/lib/analytics/queries.ts"),
      "utf8"
    );
    const exportHandlerContent = await fs.readFile(
      path.join(ROOT, "src/lib/analytics/export-route-handler.ts"),
      "utf8"
    );
    expect(queriesContent).toMatch(/\.rpc\(\s*"log_report_export"/);
    expect(exportHandlerContent).toMatch(/\brecordReportExportAudit\(/);

    // Tenant identity strictly resolved server-side via resolveTenantContext / getTenantContext
    const actionsContent = await fs.readFile(
      path.join(ROOT, "src/actions/analytics-actions.ts"),
      "utf8"
    );
    expect(actionsContent).toMatch(/\bresolveTenantContext\b/);
    expect(exportHandlerContent).toMatch(/\bresolveTenantContext\b/);

    // Out-of-scope deferrals (FR-036): zero /api/v1 routes, zero AI Feature 008 paths, zero Flutter files
    const forbiddenDirs = [
      path.join(ROOT, "src/app/api/v1"),
      path.join(ROOT, "src/lib/ai"),
      path.join(ROOT, "lib/main.dart"),
      path.join(ROOT, "pubspec.yaml"),
    ];
    for (const forbidden of forbiddenDirs) {
      const exists = await fs
        .stat(forbidden)
        .then(() => true)
        .catch(() => false);
      expect(exists, `Out-of-scope path must not exist: ${forbidden}`).toBe(false);
    }
  });

  it("NFR-007 & NFR-008: Analytics/validation modules import cleanly without React or UI dependencies and contain zero explicit any", async () => {
    // 1. Static import check across non-UI modules
    for (const relPath of NON_UI_MODULE_PATHS) {
      const content = await fs.readFile(path.join(ROOT, relPath), "utf8");
      expect(content, `UI/React dependency prohibited in ${relPath}`).not.toMatch(
        /from\s+["'](react|react-dom|next\/navigation|next\/link|@\/components\/|recharts|lucide-react)/
      );
      expect(content, `"use client" prohibited in ${relPath}`).not.toMatch(
        /["']use client["']/
      );
    }

    // 2. Runtime Node import verification for pure validation/formatters/export builders
    const [typesMod, validationsMod, errorsMod, formattersMod, csvMod, pdfMod, queriesMod] =
      await Promise.all([
        import("@/types/analytics"),
        import("@/lib/validations/analytics"),
        import("@/lib/analytics/error-codes"),
        import("@/lib/analytics/formatters"),
        import("@/lib/analytics/csv-builder"),
        import("@/lib/analytics/pdf-summary-builder"),
        import("@/lib/analytics/queries"),
      ]);

    expect(typeof validationsMod.dashboardOverviewQuerySchema.safeParse).toBe("function");
    expect(typeof errorsMod.mapAnalyticsError).toBe("function");
    expect(typeof formattersMod.parseExactMoneyValue).toBe("function");
    expect(typeof csvMod.buildAnalyticsCsvBuffer).toBe("function");
    expect(typeof pdfMod.buildAnalyticsSummaryPdfBuffer).toBe("function");
    expect(typeof queriesMod.sanitizeOverviewByPermissions).toBe("function");
    expect(typesMod).toBeDefined();

    // 3. Zero explicit any across all Feature 007 source & test files
    const featureTestDirs = [
      path.join(ROOT, "tests/unit/analytics"),
      path.join(ROOT, "tests/integration/analytics"),
      path.join(ROOT, "tests/e2e/analytics"),
      path.join(ROOT, "src/components/dashboard"),
      path.join(ROOT, "src/components/reports"),
    ];
    const allFiles: string[] = FEATURE_007_TS_PATHS.map((p) => path.join(ROOT, p));
    for (const dir of featureTestDirs) {
      allFiles.push(...(await collectFilesRecursive(dir)));
    }

    for (const absPath of allFiles) {
      const content = await fs.readFile(absPath, "utf8");
      expect(content, `Explicit any prohibited in ${absPath}`).not.toMatch(
        /\b(as\s+any|:\s*any\b|<any>|Record<[^>]+,\s*any>)/
      );
    }
  });

  it("Quickstart §2 & C3 DB Invariants: PostgreSQL catalog has 53 permissions, exact C3 grants, and hardened SECURITY DEFINER RPCs", async () => {
    const env = await resolveLocalTestEnvironment();
    const pgClient = new pg.Client({ connectionString: env.dbUrl });
    await pgClient.connect();

    try {
      const permRes = await pgClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.permissions;`
      );
      expect(Number(permRes.rows[0]?.cnt)).toBe(53);

      const rpRes = await pgClient.query<{ permission_id: string; role: string }>(
        `SELECT permission_id, role::text AS role
         FROM public.role_permissions
         WHERE permission_id IN ('dashboard:read', 'reports:read', 'analytics:profitability', 'reports:export')
         ORDER BY permission_id, role;`
      );

      const byPerm: Record<string, string[]> = {};
      for (const row of rpRes.rows) {
        if (!byPerm[row.permission_id]) byPerm[row.permission_id] = [];
        byPerm[row.permission_id]!.push(row.role);
      }

      expect(byPerm["dashboard:read"]).toEqual(["admin", "cashier", "manager", "owner"]);
      expect(byPerm["reports:read"]).toEqual(["admin", "manager", "owner"]);
      expect(byPerm["analytics:profitability"]).toEqual(["admin", "manager", "owner"]);
      expect(byPerm["reports:export"]).toEqual(["admin", "owner"]);

      const procRes = await pgClient.query<{
        proname: string;
        prosecdef: boolean;
        owner_name: string;
        proconfig: string[] | null;
      }>(
        `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner_name, p.proconfig
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = ANY($1::text[])
         ORDER BY p.proname;`,
        [[...ALL_RPCS]]
      );

      expect(procRes.rows).toHaveLength(ALL_RPCS.length);
      for (const row of procRes.rows) {
        expect(row.prosecdef, `${row.proname} must be SECURITY DEFINER`).toBe(true);
        expect(row.owner_name, `${row.proname} must be owned by postgres`).toBe("postgres");
        expect(
          row.proconfig?.some((c) => c.includes("search_path=pg_catalog, public, pg_temp")),
          `${row.proname} missing pinned search_path`
        ).toBe(true);
      }

      // Defect A regression check: redundant idx_payments_org_created is dropped while covering idx_payments_org_created_cover & companion indexes remain valid
      const rem4Sql = await fs.readFile(REM4_MIGRATION_PATH, "utf8");
      const rem4Clean = rem4Sql
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/--.*$/gm, "")
        .trim();
      expect(rem4Clean).toMatch(
        /^BEGIN;\s*DROP\s+INDEX\s+IF\s+EXISTS\s+public\.idx_payments_org_created\s*;\s*COMMIT;$/i
      );
      expect(rem4Clean).not.toMatch(/idx_payments_org_created_cover/i);

      const idxRes = await pgClient.query<{
        indexname: string;
        indisvalid: boolean;
        indisready: boolean;
        indexdef: string;
      }>(
        `SELECT c.relname AS indexname, ix.indisvalid, ix.indisready, pg_get_indexdef(c.oid) AS indexdef
         FROM pg_class c
         JOIN pg_index ix ON ix.indexrelid = c.oid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname IN (
             'idx_payments_org_created',
             'idx_payments_org_created_cover',
             'idx_payments_sale_id',
             'idx_sales_org_nonvoid_created_amt',
             'idx_products_org_id_cat',
             'idx_sale_returns_org_created',
             'idx_refunds_org_status_updated',
             'idx_customers_org_created'
           )
         ORDER BY c.relname;`
      );
      const byIdx = new Map(idxRes.rows.map((r) => [r.indexname, r]));
      expect(byIdx.has("idx_payments_org_created")).toBe(false);
      expect(byIdx.get("idx_payments_org_created_cover")).toMatchObject({
        indisvalid: true,
        indisready: true,
      });
      expect(byIdx.get("idx_payments_org_created_cover")?.indexdef).toContain(
        "(organization_id, created_at DESC) INCLUDE (sale_id, payment_method, amount)"
      );
      for (const keptIdx of [
        "idx_payments_sale_id",
        "idx_sales_org_nonvoid_created_amt",
        "idx_products_org_id_cat",
        "idx_sale_returns_org_created",
        "idx_refunds_org_status_updated",
        "idx_customers_org_created",
      ]) {
        expect(byIdx.get(keptIdx), `Missing kept index ${keptIdx}`).toMatchObject({
          indisvalid: true,
          indisready: true,
        });
      }
    } finally {
      await pgClient.end();
    }
  });
});
