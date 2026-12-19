const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SafeCleanupPgClient {
  query: (
    sql: string,
    params?: unknown[]
  ) => Promise<{ rowCount?: number | null; rows?: Array<Record<string, unknown>> }>;
  end: () => Promise<void>;
}

export interface SafeCleanupAdminClient {
  auth: {
    admin: {
      deleteUser: (
        id: string
      ) => Promise<{ error?: { message: string } | null } | unknown>;
    };
  };
}

export interface SafeTestCleanupOptions {
  pgClient: SafeCleanupPgClient | null | undefined;
  adminClient: SafeCleanupAdminClient | null | undefined;
  orgIds: string[];
  nonOwnerUserIds?: string[];
  allCreatedUserIds?: string[];
}

function validateUuidList(ids: string[], label: string): string[] {
  const unique = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
  for (const id of unique) {
    if (!UUID_REGEX.test(id)) {
      throw new Error(`Invalid UUID in ${label}: "${id}"`);
    }
  }
  return unique;
}

/**
 * Deletes test-owned domain data and non-owner memberships in strict FK dependency order
 * WITHOUT disabling database triggers (`trg_check_owner_invariant`) or changing
 * `session_replication_role`.
 *
 * Fail-closed guarantees:
 * - Rejects malformed UUIDs before executing any DB or Auth deletion.
 * - Refuses Auth user deletion whenever non-empty `orgIds` cannot be cleaned in PostgreSQL
 *   (missing `pgClient` or mid-cleanup database failure).
 * - Never swallows errors: collects DB/Auth/disconnect failures and rethrows explicitly.
 * - Always closes `pgClient` in `finally`.
 * - Scopes every DELETE strictly to `orgIds`.
 * - Retains only the empty isolated test organization and its sole owner account when
 *   `orgIds` is non-empty, preserving `trg_check_owner_invariant` (`P0002`).
 */
export async function cleanupIsolatedSalesAndCatalogData(
  opts: SafeTestCleanupOptions
): Promise<void> {
  const {
    pgClient,
    adminClient,
    orgIds,
    nonOwnerUserIds = [],
    allCreatedUserIds = [],
  } = opts;

  const errors: string[] = [];

  try {
    const validOrgIds = validateUuidList(orgIds, "orgIds");

    if (validOrgIds.length > 0) {
      if (!pgClient) {
        throw new Error(
          "Database cleanup capability unavailable: pgClient is required when orgIds are provided; aborting Auth user deletion."
        );
      }

      // 1. Delete self-referential refunds leaf-first (fk_refunds_org_sale_parent / fk_refunds_org_obligation are RESTRICT)
      for (let pass = 0; pass < 10; pass++) {
        const res = await pgClient.query(
          `DELETE FROM public.refunds r
           WHERE r.organization_id = ANY($1::uuid[])
             AND NOT EXISTS (
               SELECT 1 FROM public.refunds child
               WHERE child.organization_id = ANY($1::uuid[])
                 AND child.id <> r.id
                 AND (child.parent_refund_id = r.id OR child.obligation_refund_id = r.id)
             );`,
          [validOrgIds]
        );
        if (!res?.rowCount) {
          break;
        }
      }
      const leftoverRefunds = await pgClient.query(
        `SELECT COUNT(*)::int AS cnt FROM public.refunds WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      const remainingCount = Number(leftoverRefunds?.rows?.[0]?.cnt ?? 0);
      if (remainingCount > 0) {
        throw new Error(
          `Safe cleanup failed: ${remainingCount} refund row(s) remained after topological deletion.`
        );
      }

      // 2. Delete return items before sale_returns, sale_items, and stock_movements (RESTRICT FKs)
      await pgClient.query(
        `DELETE FROM public.sale_return_items
         WHERE return_id IN (
           SELECT id FROM public.sale_returns WHERE organization_id = ANY($1::uuid[])
         );`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.sale_returns WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );

      // 3. Delete payments & sale_items before sales and stock_movements (RESTRICT FKs)
      await pgClient.query(
        `DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.sale_items WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );

      // 4. Delete inventory movement history before inventory and products
      await pgClient.query(
        `DELETE FROM public.stock_movement_costs WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.stock_movements WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.zero_delta_stocktakes WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );

      // 5. Delete catalog entities (product_costs & inventory before products -> product_categories)
      await pgClient.query(
        `DELETE FROM public.product_costs WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.inventory WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.products WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.product_categories WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );

      // 6. Delete remaining org-scoped configuration/master/audit records
      await pgClient.query(
        `DELETE FROM public.customers WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.sale_sequences WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.organization_tax_settings WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );
      await pgClient.query(
        `DELETE FROM public.organization_audit_events WHERE organization_id = ANY($1::uuid[]);`,
        [validOrgIds]
      );

      // 7. Delete only non-owner memberships so trg_check_owner_invariant remains intact
      await pgClient.query(
        `DELETE FROM public.organization_memberships
         WHERE organization_id = ANY($1::uuid[]) AND role <> 'owner';`,
        [validOrgIds]
      );
    }

    // 8. Delete non-owner auth users only after database cleanup succeeded (or all users only when no org existed)
    const usersToDelete = validateUuidList(
      validOrgIds.length > 0 ? nonOwnerUserIds : allCreatedUserIds,
      "userIds"
    );

    if (adminClient && usersToDelete.length > 0) {
      for (const uid of usersToDelete) {
        const res = (await adminClient.auth.admin.deleteUser(uid)) as
          | { error?: { message: string } | null }
          | undefined;
        if (res?.error && !/not\s*found/i.test(res.error.message)) {
          errors.push(`deleteUser(${uid}): ${res.error.message}`);
        }
      }
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    if (pgClient) {
      try {
        await pgClient.end();
      } catch (endErr) {
        errors.push(
          `pgClient.end(): ${endErr instanceof Error ? endErr.message : String(endErr)}`
        );
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Test cleanup failed: ${errors.join(" | ")}`);
  }
}
