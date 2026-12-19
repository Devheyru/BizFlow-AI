import { describe, it, expect, vi } from "vitest";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type Phase9StorageBucketApi,
} from "@/../tests/helpers/local-test-env";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("Phase 9 Local-Only Database & Supabase Target Guard", () => {
  it("permits clean default configuration and explicit local loopback targets including IPv6", () => {
    const defaults = resolveLocalTestEnvironment({});
    expect(defaults.supabaseUrl).toBe("http://127.0.0.1:54321");
    expect(defaults.dbUrl).toBe("postgresql://postgres:postgres@127.0.0.1:54322/postgres");

    const explicitLocal = resolveLocalTestEnvironment({
      NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
      DATABASE_URL: "postgresql://postgres:postgres@localhost:54322/postgres?sslmode=disable",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: makeJwt({ iss: "supabase-demo", role: "anon" }),
      SUPABASE_SERVICE_ROLE_KEY: makeJwt({ iss: "supabase-demo", role: "service_role" }),
    });
    expect(explicitLocal.supabaseUrl).toBe("http://localhost:54321");
    expect(explicitLocal.dbUrl).toBe("postgresql://postgres:postgres@localhost:54322/postgres");

    const ipv6Local = resolveLocalTestEnvironment({
      NEXT_PUBLIC_SUPABASE_URL: "http://[::1]:54321",
      DATABASE_URL: "postgresql://postgres:postgres@[::1]:54322/postgres",
    });
    expect(ipv6Local.supabaseUrl).toBe("http://[::1]:54321");
    expect(ipv6Local.dbUrl).toBe("postgresql://postgres:postgres@[::1]:54322/postgres");
  });

  it("fails closed on remote Supabase URLs without falling back to local defaults", () => {
    expect(() =>
      resolveLocalTestEnvironment({
        NEXT_PUBLIC_SUPABASE_URL: "https://lzamaipzrabnscpolnba.supabase.co",
      })
    ).toThrow(/NEXT_PUBLIC_SUPABASE_URL/i);

    expect(() =>
      resolveLocalTestEnvironment({
        SUPABASE_URL: "http://10.0.0.12:54321",
      })
    ).toThrow(/non-loopback host/i);

    expect(() =>
      resolveLocalTestEnvironment({
        NEXT_PUBLIC_SUPABASE_URL: "not-a-url",
      })
    ).toThrow(/could not parse/i);

    expect(() =>
      resolveLocalTestEnvironment({
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321/rest/v1?evil=1",
      })
    ).toThrow(/unexpected path, query string, or fragment/i);
  });

  it("fails closed on remote DB hosts, unexpected DB names, unexpected ports, and suppresses DB passwords in errors", () => {
    let errMsg = "";
    try {
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:TopSecretPass99!@db.prod.example.com:54322/postgres",
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("db.prod.example.com");
    expect(errMsg).not.toContain("TopSecretPass99!");

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
        SUPABASE_DB_URL: "postgresql://postgres:secret@remote-replica.internal:54322/postgres",
      })
    ).toThrow(/SUPABASE_DB_URL/);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/production",
      })
    ).toThrow(/unexpected database name/i);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
      })
    ).toThrow(/54322/);
  });

  it("rejects query-string overrides (host, hostaddr, port, dbname, duplicate params, unvalidated params), fragments, malformed strings, and libpq env overrides", () => {
    // 1. Loopback hostname + remote host query override (case-variant included)
    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:Secret99!@127.0.0.1:54322/postgres?host=db.remote.com",
      })
    ).toThrow(/query parameter "host" override rejected/i);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres?HOST=10.20.30.40",
      })
    ).toThrow(/query parameter "HOST" override rejected/i);

    // 2. Loopback hostname + remote hostaddr override
    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres?hostaddr=198.51.100.42",
      })
    ).toThrow(/query parameter "hostaddr" override rejected/i);

    // 3. Loopback hostname + port override & duplicate port override
    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres?port=5432",
      })
    ).toThrow(/query parameter "port" override rejected/i);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres?port=54322&port=5432",
      })
    ).toThrow(/query parameter "port" override rejected/i);

    // 4. Unexpected dbname / unvalidated query params / URL fragments / malformed strings
    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres?dbname=prod",
      })
    ).toThrow(/query parameter "dbname" override rejected/i);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres?sslmode=require",
      })
    ).toThrow(/query parameter "sslmode" override rejected/i);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres?application_name=leak",
      })
    ).toThrow(/unvalidated PostgreSQL query parameter/i);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres#frag",
      })
    ).toThrow(/fragment rejected/i);

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1,evil.com:54322/postgres",
      })
    ).toThrow();

    expect(() =>
      resolveLocalTestEnvironment({
        DATABASE_URL: "not-a-valid-pg-url",
      })
    ).toThrow(/could not parse/i);

    // 5. libpq environment variable overrides
    expect(() => resolveLocalTestEnvironment({ PGHOST: "prod.example.com" })).toThrow(/PGHOST/i);
    expect(() => resolveLocalTestEnvironment({ PGHOSTADDR: "198.51.100.10" })).toThrow(/PGHOSTADDR/i);
    expect(() => resolveLocalTestEnvironment({ PGPORT: "5432" })).toThrow(/PGPORT/i);
    expect(() => resolveLocalTestEnvironment({ PGDATABASE: "prod_db" })).toThrow(/PGDATABASE/i);
    expect(() => resolveLocalTestEnvironment({ PGSERVICE: "prod" })).toThrow(/PGSERVICE/i);
  });

  it("rejects production or malformed service-role / anon JWT credentials without exposing raw tokens", () => {
    const prodServiceJwt = makeJwt({
      iss: "supabase",
      ref: "lzamaipzrabnscpolnba",
      role: "service_role",
    });

    let errMsg = "";
    try {
      resolveLocalTestEnvironment({
        SUPABASE_SERVICE_ROLE_KEY: prodServiceJwt,
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("SUPABASE_SERVICE_ROLE_KEY");
    expect(errMsg).toContain("supabase-demo");
    expect(errMsg).not.toContain(prodServiceJwt);
  });
});

describe("Phase 9 Storage Teardown Verification & Metadata Safety", () => {
  const samplePath = "org-1/exp-1/uuid-receipt.pdf";

  function makeMockEnv(bucketApi: Phase9StorageBucketApi, remainingRows: Array<Record<string, unknown>> = []) {
    const queryMock = vi.fn(async (sql: string) => {
      if (sql.includes("FROM storage.objects")) {
        return { rows: remainingRows };
      }
      return { rows: [] };
    });
    const deleteUserMock = vi.fn(async () => ({ error: null }));

    return {
      pgClient: { query: queryMock },
      adminClient: {
        auth: { admin: { deleteUser: deleteUserMock } },
        storage: { from: () => bucketApi },
      },
      queryMock,
    };
  }

  it("surfaces Storage remove() errors and aborts before deleting DB attachment metadata", async () => {
    const { pgClient, adminClient, queryMock } = makeMockEnv({
      remove: vi.fn().mockResolvedValue({
        data: null,
        error: { message: "Storage service 500 Internal Error" },
      }),
      list: vi.fn().mockResolvedValue({ data: [], error: null }),
    });

    await expect(
      cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: ["org-1"],
        uploadedPaths: [samplePath],
      })
    ).rejects.toThrow(/Storage teardown failed while removing expense attachments: Storage service 500 Internal Error/);

    expect(queryMock).not.toHaveBeenCalled();
  });

  it("propagates thrown Storage remove() rejections and prevents DB metadata deletion", async () => {
    const { pgClient, adminClient, queryMock } = makeMockEnv({
      remove: vi.fn().mockRejectedValue(new Error("ECONNRESET during Storage remove")),
    });

    await expect(
      cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: ["org-1"],
        uploadedPaths: [samplePath],
      })
    ).rejects.toThrow("ECONNRESET during Storage remove");

    expect(queryMock).not.toHaveBeenCalled();
  });

  it("prevents DB metadata deletion when Storage list() shows the uploaded object still exists", async () => {
    const { pgClient, adminClient, queryMock } = makeMockEnv({
      remove: vi.fn().mockResolvedValue({ data: [], error: null }),
      list: vi.fn().mockResolvedValue({
        data: [{ name: "uuid-receipt.pdf" }],
        error: null,
      }),
    });

    await expect(
      cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: ["org-1"],
        uploadedPaths: [samplePath],
      })
    ).rejects.toThrow(/still exists in bucket "expense-attachments"; aborting attachment metadata deletion/);

    expect(queryMock).not.toHaveBeenCalled();
  });

  it("prevents DB metadata deletion when storage.objects SQL verification detects a remaining object", async () => {
    const { pgClient, adminClient, queryMock } = makeMockEnv(
      {
        remove: vi.fn().mockResolvedValue({ data: [], error: null }),
        list: vi.fn().mockResolvedValue({ data: [], error: null }),
      },
      [{ name: samplePath }]
    );

    await expect(
      cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: ["org-1"],
        uploadedPaths: [samplePath],
      })
    ).rejects.toThrow(/remain in storage\.objects.*aborting attachment metadata deletion/);

    const deleteCalls = queryMock.mock.calls.filter(([sql]) => sql.trim().startsWith("DELETE "));
    expect(deleteCalls).toHaveLength(0);
  });

  it("succeeds idempotently for already-absent objects only after verifying absence", async () => {
    const listMock = vi.fn().mockResolvedValue({ data: [], error: null });
    const { pgClient, adminClient, queryMock } = makeMockEnv(
      {
        remove: vi.fn().mockResolvedValue({ data: [], error: null }),
        list: listMock,
      },
      []
    );

    await cleanupIsolatedPhase9Data({
      pgClient,
      adminClient,
      orgIds: ["org-1"],
      uploadedPaths: [samplePath, samplePath],
    });

    expect(listMock).toHaveBeenCalledTimes(1);
    const sqlStatements = queryMock.mock.calls.map(([sql]) => sql);
    expect(sqlStatements[0]).toContain("FROM storage.objects");
    expect(sqlStatements.some((s) => s.includes("DELETE FROM public.expense_attachments"))).toBe(true);
    expect(sqlStatements.some((s) => s.includes("DELETE FROM public.organization_memberships"))).toBe(true);
    expect(sqlStatements.some((s) => s.includes("UPDATE public.organizations"))).toBe(false);
  });
});
