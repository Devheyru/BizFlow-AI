export interface LocalTestEnvironment {
  supabaseUrl: string;
  anonKey: string;
  serviceRoleKey: string;
  dbUrl: string;
}

const DEFAULT_LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const DEFAULT_LOCAL_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const DEFAULT_LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DEFAULT_LOCAL_DB_URL = "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_HOST_ADDRS = new Set(["127.0.0.1", "::1"]);
const ALLOWED_LOCAL_DB_NAMES = new Set(["postgres"]);
const ALLOWED_LOCAL_PG_QUERY_VALUES: Record<string, ReadonlySet<string>> = {
  host: LOOPBACK_HOSTS,
  hostaddr: LOOPBACK_HOST_ADDRS,
  port: new Set(["54322"]),
  dbname: ALLOWED_LOCAL_DB_NAMES,
  database: ALLOWED_LOCAL_DB_NAMES,
  sslmode: new Set(["disable"]),
};
const SENSITIVE_QUERY_KEYS = new Set(["password", "sslpassword", "passfile"]);

function sanitizeUrlForError(rawValue: string): string {
  try {
    const parsed = new URL(rawValue);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "***" : "";
      parsed.password = parsed.password ? "***" : "";
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "***");
      }
    }
    return parsed.toString();
  } catch {
    return "<unparseable-url>";
  }
}

function validateLoopbackSupabaseUrl(rawValue: string, envName: string): string {
  if (/[\u0000-\u001f\u007f\s]/.test(rawValue)) {
    throw new Error(
      `Unsafe ${envName}: malformed whitespace or control characters in URL "${sanitizeUrlForError(rawValue)}".`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawValue);
  } catch {
    throw new Error(
      `Unsafe ${envName}: could not parse URL "${sanitizeUrlForError(rawValue)}". Phase 9 integration/E2E tests refuse to fall back to defaults when an explicit URL is malformed.`
    );
  }

  if (parsed.protocol !== "http:") {
    throw new Error(
      `Unsafe ${envName}: protocol "${parsed.protocol}" rejected for target "${sanitizeUrlForError(rawValue)}". Only local http:// loopback Supabase instances are permitted.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      `Unsafe ${envName}: embedded credentials rejected in Supabase URL "${sanitizeUrlForError(rawValue)}".`
    );
  }

  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Unsafe ${envName}: non-loopback host "${parsed.hostname}" rejected ("${sanitizeUrlForError(rawValue)}"). Refusing to run destructive Phase 9 tests against a remote Supabase project.`
    );
  }

  if (parsed.port !== "54321") {
    throw new Error(
      `Unsafe ${envName}: port "${parsed.port || "<default>"}" rejected for "${sanitizeUrlForError(rawValue)}". Expected local Supabase API port 54321.`
    );
  }

  if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      `Unsafe ${envName}: unexpected path, query string, or fragment in "${sanitizeUrlForError(rawValue)}".`
    );
  }

  return parsed.origin;
}

function validateLoopbackPostgresUrl(rawValue: string, envName: string): string {
  if (/[\u0000-\u001f\u007f\s]/.test(rawValue)) {
    throw new Error(
      `Unsafe ${envName}: malformed whitespace or control characters in PostgreSQL connection string "${sanitizeUrlForError(rawValue)}".`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawValue);
  } catch {
    throw new Error(
      `Unsafe ${envName}: could not parse PostgreSQL connection string "${sanitizeUrlForError(rawValue)}". Phase 9 tests do not fall back to local defaults when an explicit target is malformed.`
    );
  }

  if (parsed.hash !== "") {
    throw new Error(
      `Unsafe ${envName}: URL fragment rejected in PostgreSQL connection string "${sanitizeUrlForError(rawValue)}".`
    );
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(
      `Unsafe ${envName}: unsupported protocol "${parsed.protocol}" in "${sanitizeUrlForError(rawValue)}".`
    );
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (!normalizedHost || normalizedHost.includes(",") || !LOOPBACK_HOSTS.has(normalizedHost)) {
    throw new Error(
      `Unsafe ${envName}: non-loopback PostgreSQL host "${parsed.hostname}" rejected ("${sanitizeUrlForError(rawValue)}"). Refusing to execute against a remote database.`
    );
  }

  if (parsed.port !== "54322") {
    throw new Error(
      `Unsafe ${envName}: PostgreSQL port "${parsed.port || "<default>"}" rejected in "${sanitizeUrlForError(rawValue)}". Expected local Supabase Postgres port 54322.`
    );
  }

  const dbName = parsed.pathname.replace(/^\/+/, "");
  if (!ALLOWED_LOCAL_DB_NAMES.has(dbName)) {
    throw new Error(
      `Unsafe ${envName}: unexpected database name "${dbName || "<empty>"}" in "${sanitizeUrlForError(rawValue)}". Expected local "postgres" database.`
    );
  }

  // Validate every query-string parameter (including duplicate keys & case variants).
  // Reject any host/hostaddr/port/dbname overrides pointing outside the local target as
  // well as any unrecognized query parameter so unchecked options are never forwarded.
  for (const [rawKey, rawParamVal] of parsed.searchParams.entries()) {
    const key = rawKey.toLowerCase();
    const val = rawParamVal.trim().toLowerCase();
    const allowedValues = ALLOWED_LOCAL_PG_QUERY_VALUES[key];

    if (!allowedValues) {
      throw new Error(
        `Unsafe ${envName}: unvalidated PostgreSQL query parameter "${rawKey}" rejected in "${sanitizeUrlForError(rawValue)}".`
      );
    }

    if (!val || !allowedValues.has(val)) {
      throw new Error(
        `Unsafe ${envName}: PostgreSQL query parameter "${rawKey}" override rejected ("${rawParamVal}") in "${sanitizeUrlForError(rawValue)}".`
      );
    }
  }

  // Reconstruct a canonical, query-free, fragment-free loopback URL so pg.Client
  // never receives an unvalidated raw connection string.
  const credPart =
    parsed.username || parsed.password
      ? `${parsed.username}:${parsed.password}@`
      : "";
  return `postgresql://${credPart}${parsed.hostname}:54322/${dbName}`;
}

function validateLibpqEnvOverrides(env: Record<string, string | undefined>): void {
  const pgHost = env.PGHOST?.trim();
  if (pgHost && !LOOPBACK_HOSTS.has(pgHost.toLowerCase())) {
    throw new Error(`Unsafe PGHOST: non-loopback PostgreSQL host "${pgHost}" rejected.`);
  }

  const pgHostAddr = env.PGHOSTADDR?.trim();
  if (pgHostAddr && !LOOPBACK_HOST_ADDRS.has(pgHostAddr.toLowerCase())) {
    throw new Error(`Unsafe PGHOSTADDR: non-loopback PostgreSQL address "${pgHostAddr}" rejected.`);
  }

  const pgPort = env.PGPORT?.trim();
  if (pgPort && pgPort !== "54322") {
    throw new Error(`Unsafe PGPORT: PostgreSQL port "${pgPort}" rejected; expected 54322.`);
  }

  const pgDatabase = env.PGDATABASE?.trim();
  if (pgDatabase && !ALLOWED_LOCAL_DB_NAMES.has(pgDatabase)) {
    throw new Error(`Unsafe PGDATABASE: unexpected database name "${pgDatabase}" rejected; expected "postgres".`);
  }

  const pgService = env.PGSERVICE?.trim();
  if (pgService) {
    throw new Error(`Unsafe PGSERVICE: named libpq service "${pgService}" rejected in Phase 9 local-only tests.`);
  }
}

function validateLocalDemoJwt(token: string, envName: string, expectedRole: "anon" | "service_role"): string {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new Error(
      `Unsafe ${envName}: credential is not a valid JWT; refusing to execute Phase 9 tests.`
    );
  }

  let payload: Record<string, unknown>;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    payload = JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    throw new Error(
      `Unsafe ${envName}: failed to decode JWT payload; refusing to execute Phase 9 tests.`
    );
  }

  if (payload.iss !== "supabase-demo") {
    throw new Error(
      `Unsafe ${envName}: JWT issuer "${String(payload.iss ?? "<missing>")}" rejected. Only local "supabase-demo" credentials are permitted.`
    );
  }

  if (payload.role !== expectedRole) {
    throw new Error(
      `Unsafe ${envName}: JWT role "${String(payload.role ?? "<missing>")}" rejected; expected "${expectedRole}".`
    );
  }

  return token.trim();
}

/**
 * Resolves and validates local-only Supabase + PostgreSQL endpoints for Phase 9 tests.
 * Fails closed without falling back to defaults whenever an explicit env var points to
 * a non-loopback host, query/libpq override, unexpected port/database, fragment, or non-demo credential.
 */
export function resolveLocalTestEnvironment(
  env: Record<string, string | undefined> = process.env
): LocalTestEnvironment {
  validateLibpqEnvOverrides(env);

  const rawSupabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const rawServerSupabaseUrl = env.SUPABASE_URL?.trim();
  const rawDatabaseUrl = env.DATABASE_URL?.trim();
  const rawSupabaseDbUrl = env.SUPABASE_DB_URL?.trim();
  const rawAnonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const rawServiceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (rawServerSupabaseUrl) {
    validateLoopbackSupabaseUrl(rawServerSupabaseUrl, "SUPABASE_URL");
  }

  const supabaseUrl = rawSupabaseUrl
    ? validateLoopbackSupabaseUrl(rawSupabaseUrl, "NEXT_PUBLIC_SUPABASE_URL")
    : DEFAULT_LOCAL_SUPABASE_URL;

  const validatedDatabaseUrl = rawDatabaseUrl
    ? validateLoopbackPostgresUrl(rawDatabaseUrl, "DATABASE_URL")
    : undefined;
  const validatedSupabaseDbUrl = rawSupabaseDbUrl
    ? validateLoopbackPostgresUrl(rawSupabaseDbUrl, "SUPABASE_DB_URL")
    : undefined;

  const dbUrl = validatedDatabaseUrl || validatedSupabaseDbUrl || DEFAULT_LOCAL_DB_URL;

  const anonKey = rawAnonKey
    ? validateLocalDemoJwt(rawAnonKey, "NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon")
    : DEFAULT_LOCAL_ANON_KEY;

  const serviceRoleKey = rawServiceRoleKey
    ? validateLocalDemoJwt(rawServiceRoleKey, "SUPABASE_SERVICE_ROLE_KEY", "service_role")
    : DEFAULT_LOCAL_SERVICE_ROLE_KEY;

  return {
    supabaseUrl,
    anonKey,
    serviceRoleKey,
    dbUrl,
  };
}

export interface Phase9StorageBucketApi {
  remove: (
    paths: string[]
  ) => Promise<{ data?: unknown[] | null; error?: { message: string } | null }>;
  list?: (
    path?: string,
    options?: { limit?: number; search?: string }
  ) => Promise<{
    data?: Array<{ name: string }> | null;
    error?: { message: string } | null;
  }>;
}

export interface Phase9CleanupOptions {
  pgClient:
    | {
        query: (
          sql: string,
          params?: unknown[]
        ) => Promise<{ rows?: Array<Record<string, unknown>> }>;
      }
    | null
    | undefined;
  adminClient:
    | {
        auth: {
          admin: {
            deleteUser: (
              id: string
            ) => Promise<{ error?: { message: string } | null } | unknown>;
          };
        };
        storage: { from: (bucket: string) => Phase9StorageBucketApi };
      }
    | null
    | undefined;
  orgIds: string[];
  nonOwnerUserIds?: string[];
  uploadedPaths?: string[];
}

async function verifyStorageObjectsAbsent(
  bucketApi: Phase9StorageBucketApi,
  pgClient: Phase9CleanupOptions["pgClient"],
  uniquePaths: string[]
): Promise<void> {
  if (typeof bucketApi.list === "function") {
    for (const objectPath of uniquePaths) {
      const lastSlash = objectPath.lastIndexOf("/");
      const folder = lastSlash >= 0 ? objectPath.slice(0, lastSlash) : "";
      const fileName = lastSlash >= 0 ? objectPath.slice(lastSlash + 1) : objectPath;

      const listRes = await bucketApi.list(folder, { limit: 100, search: fileName });
      if (listRes?.error) {
        throw new Error(
          `Storage teardown verification failed while listing "${objectPath}": ${listRes.error.message}`
        );
      }
      if ((listRes?.data ?? []).some((entry) => entry.name === fileName)) {
        throw new Error(
          `Storage teardown failed: object "${objectPath}" still exists in bucket "expense-attachments"; aborting attachment metadata deletion.`
        );
      }
    }
  }

  if (pgClient) {
    const remainingRes = await pgClient.query(
      `SELECT name FROM storage.objects WHERE bucket_id = 'expense-attachments' AND name = ANY($1::text[]);`,
      [uniquePaths]
    );
    const remainingRows = remainingRes?.rows ?? [];
    if (remainingRows.length > 0) {
      const remainingNames = remainingRows.map((row) => String(row.name ?? "<unknown>"));
      throw new Error(
        `Storage teardown failed: ${remainingRows.length} object(s) remain in storage.objects (${remainingNames.join(", ")}); aborting attachment metadata deletion.`
      );
    }
  }
}

/**
 * Cleans all Storage objects, domain data, non-owner memberships, and non-owner users created
 * by a Phase 9 suite WITHOUT disabling database triggers (`trg_check_owner_invariant`).
 *
 * Fail-closed Storage guarantee: if any tracked uploaded object fails removal OR cannot be
 * verified absent in Storage, an error is surfaced to the test runner and NO attachment or
 * parent database metadata is deleted. Already-absent objects verify cleanly (idempotent).
 *
 * Because deleting an organization or its sole owner profile cascades onto `organization_memberships`
 * and trips `trg_check_owner_invariant` (`P0002`), and direct `organizations.is_active` updates are
 * blocked by organization lifecycle triggers, isolated empty test organizations and their sole-owner
 * account are retained cleanly to preserve all database invariants.
 */
export async function cleanupIsolatedPhase9Data(opts: Phase9CleanupOptions): Promise<void> {
  const { pgClient, adminClient, orgIds, nonOwnerUserIds = [], uploadedPaths = [] } = opts;

  const uniquePaths = Array.from(
    new Set(uploadedPaths.map((p) => p.trim()).filter(Boolean))
  );

  if (uniquePaths.length > 0) {
    if (!adminClient) {
      throw new Error(
        "Storage teardown failed: adminClient is required to remove and verify tracked uploaded objects before deleting database metadata."
      );
    }

    const bucketApi = adminClient.storage.from("expense-attachments");
    const rmRes = await bucketApi.remove(uniquePaths);
    if (rmRes?.error) {
      throw new Error(
        `Storage teardown failed while removing expense attachments: ${rmRes.error.message}`
      );
    }

    await verifyStorageObjectsAbsent(bucketApi, pgClient, uniquePaths);
  }

  if (pgClient && orgIds.length > 0) {
    await pgClient.query(`DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.expense_attachment_upload_intents WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.expense_attachments WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.expenses WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.expense_categories WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.invoice_payments WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.invoice_items WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.invoices WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.financial_sequences WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.product_costs WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.inventory WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.products WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.customers WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.organization_tax_settings WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(`DELETE FROM public.organization_audit_events WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
    await pgClient.query(
      `DELETE FROM public.organization_memberships WHERE organization_id = ANY($1::uuid[]) AND role <> 'owner';`,
      [orgIds]
    );
  }

  if (adminClient && nonOwnerUserIds.length > 0) {
    const deleteResults = await Promise.all(
      nonOwnerUserIds
        .filter(Boolean)
        .map(async (id) => {
          const res = (await adminClient.auth.admin.deleteUser(id)) as
            | { error?: { message: string } | null }
            | undefined;
          return { id, error: res?.error ?? null };
        })
    );
    const unexpectedError = deleteResults.find(
      (r) => r.error && !/not\s*found/i.test(r.error.message)
    );
    if (unexpectedError?.error) {
      throw new Error(
        `Non-owner test user cleanup failed for "${unexpectedError.id}": ${unexpectedError.error.message}`
      );
    }
  }
}
