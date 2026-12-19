import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  cleanupIsolatedSalesAndCatalogData,
  type SafeCleanupAdminClient,
  type SafeCleanupPgClient,
} from "@/../tests/helpers/safe-cleanup";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const CASHIER_ID = "33333333-3333-4333-8333-333333333333";

function makeMockDeps(overrides?: {
  queryImpl?: (
    sql: string,
    params?: unknown[]
  ) => Promise<{ rowCount?: number | null; rows?: Array<Record<string, unknown>> }>;
  endImpl?: () => Promise<void>;
  deleteUserImpl?: (id: string) => Promise<{ error?: { message: string } | null }>;
}) {
  const queryMock = vi.fn(
    overrides?.queryImpl ??
      (async (sql: string) => {
        if (sql.includes("COUNT(*)::int AS cnt FROM public.refunds")) {
          return { rows: [{ cnt: 0 }] };
        }
        return { rowCount: 0, rows: [] };
      })
  );
  const endMock = vi.fn(overrides?.endImpl ?? (async () => {}));
  const deleteUserMock = vi.fn(
    overrides?.deleteUserImpl ?? (async () => ({ error: null }))
  );

  const pgClient: SafeCleanupPgClient = {
    query: queryMock,
    end: endMock,
  };
  const adminClient: SafeCleanupAdminClient = {
    auth: {
      admin: {
        deleteUser: deleteUserMock,
      },
    },
  };

  return { pgClient, adminClient, queryMock, endMock, deleteUserMock };
}

describe("Safe Dependency-Ordered Test Cleanup", () => {
  it("executes dependency-ordered tenant-scoped deletes without trigger bypasses and retains owner account when org exists", async () => {
    let refundPass = 0;
    const { pgClient, adminClient, queryMock, endMock, deleteUserMock } = makeMockDeps({
      queryImpl: async (sql: string) => {
        if (sql.includes("DELETE FROM public.refunds r")) {
          refundPass += 1;
          return { rowCount: refundPass === 1 ? 2 : 0 };
        }
        if (sql.includes("COUNT(*)::int AS cnt FROM public.refunds")) {
          return { rows: [{ cnt: 0 }] };
        }
        return { rowCount: 1, rows: [] };
      },
    });

    await cleanupIsolatedSalesAndCatalogData({
      pgClient,
      adminClient,
      orgIds: [ORG_A],
      nonOwnerUserIds: [CASHIER_ID],
      allCreatedUserIds: [OWNER_ID, CASHIER_ID],
    });

    const sqlStatements = queryMock.mock.calls.map(([sql]) => sql);
    for (const sql of sqlStatements) {
      expect(sql).not.toMatch(/DISABLE\s+TRIGGER/i);
      expect(sql).not.toMatch(/ENABLE\s+TRIGGER/i);
      expect(sql).not.toMatch(/session_replication_role/i);
      expect(sql).not.toMatch(/DELETE\s+FROM\s+public\.organizations/i);
    }

    // Check strict dependency order
    const idxRefunds = sqlStatements.findIndex((s) => s.includes("DELETE FROM public.refunds"));
    const idxReturnItems = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.sale_return_items")
    );
    const idxReturns = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.sale_returns")
    );
    const idxPayments = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.payments")
    );
    const idxSaleItems = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.sale_items")
    );
    const idxSales = sqlStatements.findIndex((s) => s.includes("DELETE FROM public.sales"));
    const idxMovements = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.stock_movements")
    );
    const idxProducts = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.products")
    );
    const idxCategories = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.product_categories")
    );
    const idxMemberships = sqlStatements.findIndex((s) =>
      s.includes("DELETE FROM public.organization_memberships")
    );

    expect(idxRefunds).toBeGreaterThanOrEqual(0);
    expect(sqlStatements[idxRefunds]).toContain("child.id <> r.id");
    expect(idxReturnItems).toBeGreaterThan(idxRefunds);
    expect(idxReturns).toBeGreaterThan(idxReturnItems);
    expect(idxPayments).toBeGreaterThan(idxReturns);
    expect(idxSaleItems).toBeGreaterThan(idxPayments);
    expect(idxSales).toBeGreaterThan(idxSaleItems);
    expect(idxMovements).toBeGreaterThan(idxSales);
    expect(idxProducts).toBeGreaterThan(idxMovements);
    expect(idxCategories).toBeGreaterThan(idxProducts);
    expect(idxMemberships).toBeGreaterThan(idxCategories);
    expect(sqlStatements[idxMemberships]).toContain("role <> 'owner'");

    // Every query must bind only the test org IDs
    for (const [, params] of queryMock.mock.calls) {
      expect(params).toEqual([[ORG_A]]);
    }

    // Only cashier deleted; sole owner retained while empty org remains
    expect(deleteUserMock).toHaveBeenCalledTimes(1);
    expect(deleteUserMock).toHaveBeenCalledWith(CASHIER_ID);
    expect(endMock).toHaveBeenCalledTimes(1);
  });

  it("deletes all created users when no organization was created yet", async () => {
    const { pgClient, adminClient, queryMock, endMock, deleteUserMock } = makeMockDeps();

    await cleanupIsolatedSalesAndCatalogData({
      pgClient,
      adminClient,
      orgIds: [],
      nonOwnerUserIds: [],
      allCreatedUserIds: [OWNER_ID, CASHIER_ID],
    });

    expect(queryMock).not.toHaveBeenCalled();
    expect(deleteUserMock).toHaveBeenCalledTimes(2);
    expect(deleteUserMock).toHaveBeenCalledWith(OWNER_ID);
    expect(deleteUserMock).toHaveBeenCalledWith(CASHIER_ID);
    expect(endMock).toHaveBeenCalledTimes(1);
  });

  it("fails closed on invalid orgIds even with populated allCreatedUserIds and still closes pgClient", async () => {
    const { pgClient, adminClient, queryMock, endMock, deleteUserMock } = makeMockDeps();
    await expect(
      cleanupIsolatedSalesAndCatalogData({
        pgClient,
        adminClient,
        orgIds: ["not-a-uuid"],
        nonOwnerUserIds: [CASHIER_ID],
        allCreatedUserIds: [OWNER_ID, CASHIER_ID],
      })
    ).rejects.toThrow(/Invalid UUID in orgIds/);

    expect(queryMock).not.toHaveBeenCalled();
    expect(deleteUserMock).not.toHaveBeenCalled();
    expect(endMock).toHaveBeenCalledTimes(1);
  });

  it("fails closed when valid non-empty orgIds are given without pgClient and skips Auth deletion", async () => {
    const { adminClient, deleteUserMock } = makeMockDeps();
    await expect(
      cleanupIsolatedSalesAndCatalogData({
        pgClient: null,
        adminClient,
        orgIds: [ORG_A],
        nonOwnerUserIds: [CASHIER_ID],
        allCreatedUserIds: [OWNER_ID, CASHIER_ID],
      })
    ).rejects.toThrow(/pgClient is required when orgIds are provided/i);

    expect(deleteUserMock).not.toHaveBeenCalled();
  });

  it("skips Auth deletion when database cleanup fails partway through and still reports DB and disconnect errors", async () => {
    const dbFail = makeMockDeps({
      queryImpl: async (sql: string) => {
        if (sql.includes("DELETE FROM public.sales")) {
          throw new Error("fk violation on sales");
        }
        return { rowCount: 0, rows: [{ cnt: 0 }] };
      },
      endImpl: async () => {
        throw new Error("disconnect failed");
      },
    });
    await expect(
      cleanupIsolatedSalesAndCatalogData({
        pgClient: dbFail.pgClient,
        adminClient: dbFail.adminClient,
        orgIds: [ORG_A],
        nonOwnerUserIds: [CASHIER_ID],
        allCreatedUserIds: [OWNER_ID, CASHIER_ID],
      })
    ).rejects.toThrow(/fk violation on sales.*pgClient\.end\(\): disconnect failed/);

    expect(dbFail.endMock).toHaveBeenCalledTimes(1);
    expect(dbFail.deleteUserMock).not.toHaveBeenCalled();

    const cycleFail = makeMockDeps({
      queryImpl: async (sql: string) => {
        if (sql.includes("COUNT(*)::int AS cnt FROM public.refunds")) {
          return { rows: [{ cnt: 2 }] };
        }
        return { rowCount: 1, rows: [] };
      },
    });
    await expect(
      cleanupIsolatedSalesAndCatalogData({
        pgClient: cycleFail.pgClient,
        adminClient: cycleFail.adminClient,
        orgIds: [ORG_A],
        nonOwnerUserIds: [CASHIER_ID],
      })
    ).rejects.toThrow(/2 refund row\(s\) remained/);
    expect(cycleFail.deleteUserMock).not.toHaveBeenCalled();
    expect(cycleFail.endMock).toHaveBeenCalledTimes(1);
  });

  it("never swallows Auth deleteUser errors or pgClient.end() failures after successful DB cleanup", async () => {
    const authFail = makeMockDeps({
      deleteUserImpl: async () => ({ error: { message: "Auth admin timeout" } }),
    });
    await expect(
      cleanupIsolatedSalesAndCatalogData({
        pgClient: authFail.pgClient,
        adminClient: authFail.adminClient,
        orgIds: [ORG_A],
        nonOwnerUserIds: [CASHIER_ID],
      })
    ).rejects.toThrow(/Auth admin timeout/);
    expect(authFail.endMock).toHaveBeenCalledTimes(1);

    const endFail = makeMockDeps({
      endImpl: async () => {
        throw new Error("socket close error");
      },
    });
    await expect(
      cleanupIsolatedSalesAndCatalogData({
        pgClient: endFail.pgClient,
        adminClient: endFail.adminClient,
        orgIds: [ORG_A],
      })
    ).rejects.toThrow(/socket close error/);
  });

  it("static regression guard: remediated T072 files and Phase 9 suites contain zero trigger or replication-role bypasses", () => {
    const root = process.cwd();
    const filesToCheck = [
      "tests/integration/catalog-performance.test.ts",
      "tests/e2e/sale-return-workflow.spec.ts",
      "tests/e2e/sale-void-workflow.spec.ts",
      "tests/helpers/local-test-env.ts",
      "tests/helpers/safe-cleanup.ts",
      "tests/integration/invoices/lifecycle-and-payments.test.ts",
      "tests/integration/invoices/concurrency-and-idempotency.test.ts",
      "tests/integration/invoices/security-and-regression.test.ts",
      "tests/integration/expenses/lifecycle-and-summaries.test.ts",
      "tests/e2e/invoices-expenses/invoice-billing.e2e.ts",
      "tests/e2e/invoices-expenses/expense-lifecycle.e2e.ts",
    ];

    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(root, rel), "utf8");
      expect(content, `${rel} must not use DISABLE TRIGGER`).not.toMatch(/DISABLE\s+TRIGGER/i);
      expect(content, `${rel} must not use ENABLE TRIGGER`).not.toMatch(/ENABLE\s+TRIGGER/i);
      expect(content, `${rel} must not set session_replication_role`).not.toMatch(
        /SET\s+(?:LOCAL\s+|SESSION\s+)?session_replication_role/i
      );
      expect(content, `${rel} must not use replica replication mode`).not.toMatch(
        /session_replication_role\s*=\s*['"]?replica/i
      );
    }
  });
});
