"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import type { AppRole } from "@/types/auth";

export interface AnalyticsQueryKeyParams {
  organizationId: string;
  role: AppRole;
  permissionFingerprint: string;
  surfaceKey: string;
  fromDate: string;
  toDate: string;
  filters?: Record<string, unknown>;
}

/**
 * Deterministic canonical permission fingerprint (`sorted unique keys`) included in every
 * TanStack Query key so role or custom-permission changes never read stale cached data.
 */
export function computePermissionFingerprint(permissions: readonly string[]): string {
  return Array.from(new Set(permissions)).sort().join("|");
}

function canonicalizeFilters(filters?: Record<string, unknown>): string {
  if (!filters) return "";
  const sortedKeys = Object.keys(filters)
    .filter((k) => filters[k] !== undefined && filters[k] !== "")
    .sort();
  if (sortedKeys.length === 0) return "";
  const ordered: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    ordered[key] = filters[key];
  }
  return JSON.stringify(ordered);
}

/**
 * Constructs a strictly tenant-, role-, and permission-isolated TanStack Query key
 * matching `NFR-005` and `SEC-005`.
 */
export function buildAnalyticsQueryKey(
  params: AnalyticsQueryKeyParams
): readonly [string, string, AppRole, string, string, string, string, string] {
  return [
    "f007",
    params.organizationId,
    params.role,
    params.permissionFingerprint,
    params.surfaceKey,
    params.fromDate,
    params.toDate,
    canonicalizeFilters(params.filters),
  ] as const;
}

export async function invalidateAnalyticsQueries(
  queryClient: QueryClient,
  organizationId?: string
): Promise<void> {
  if (organizationId) {
    await queryClient.invalidateQueries({ queryKey: ["f007", organizationId] });
    return;
  }
  await queryClient.invalidateQueries({ queryKey: ["f007"] });
}

interface AnalyticsCacheControl {
  organizationId: string;
  role: AppRole;
  permissionFingerprint: string;
  invalidateOrgQueries: (targetOrgId?: string) => void;
  clearAllQueries: () => void;
}

const AnalyticsCacheContext = createContext<AnalyticsCacheControl | null>(null);

const NOOP_CACHE_CONTROL: AnalyticsCacheControl = {
  organizationId: "",
  role: "cashier",
  permissionFingerprint: "",
  invalidateOrgQueries: () => {},
  clearAllQueries: () => {},
};

export interface AnalyticsQueryProviderProps {
  organizationId: string;
  role: AppRole;
  permissions: readonly string[];
  children: React.ReactNode;
}

/**
 * Tenant- & Permission-Isolated TanStack Query Provider (`T013`, `NFR-005`).
 * Automatically purges all cached analytics queries when:
 * - active `organizationId`, `role`, or `permissionFingerprint` changes; or
 * - Supabase Auth emits `SIGNED_OUT`.
 */
export function AnalyticsQueryProvider({
  organizationId,
  role,
  permissions,
  children,
}: AnalyticsQueryProviderProps) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60 * 1000,
            gcTime: 5 * 60 * 1000,
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      })
  );

  const permissionFingerprint = useMemo(
    () => computePermissionFingerprint(permissions),
    [permissions]
  );

  const identityToken = `${organizationId}:${role}:${permissionFingerprint}`;
  const prevIdentityRef = useRef<string>(identityToken);

  useEffect(() => {
    if (prevIdentityRef.current !== identityToken) {
      prevIdentityRef.current = identityToken;
      queryClient.clear();
    }
  }, [identityToken, queryClient]);

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    try {
      const supabase = createClient();
      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange((event) => {
        if (event === "SIGNED_OUT") {
          queryClient.clear();
        }
      });
      unsubscribe = () => subscription.unsubscribe();
    } catch {
      // Safe no-op when Supabase browser env vars are absent in isolated unit tests
    }
    return () => {
      unsubscribe?.();
    };
  }, [queryClient]);

  const invalidateOrgQueries = useCallback(
    (targetOrgId?: string) => {
      void invalidateAnalyticsQueries(queryClient, targetOrgId ?? organizationId);
    },
    [queryClient, organizationId]
  );

  const clearAllQueries = useCallback(() => {
    queryClient.clear();
  }, [queryClient]);

  const contextValue = useMemo<AnalyticsCacheControl>(
    () => ({
      organizationId,
      role,
      permissionFingerprint,
      invalidateOrgQueries,
      clearAllQueries,
    }),
    [organizationId, role, permissionFingerprint, invalidateOrgQueries, clearAllQueries]
  );

  return (
    <QueryClientProvider client={queryClient}>
      <AnalyticsCacheContext.Provider value={contextValue}>
        {children}
      </AnalyticsCacheContext.Provider>
    </QueryClientProvider>
  );
}

/**
 * Provider-optional hook returning analytics cache invalidation & purge callbacks.
 * Safely degrades to no-op outside `<AnalyticsQueryProvider>` so Feature 003–006 unit tests remain isolated.
 */
export function useInvalidateAnalyticsQueries() {
  const ctx = useContext(AnalyticsCacheContext);
  return ctx ?? NOOP_CACHE_CONTROL;
}

export function useOptionalAnalyticsIdentity(): AnalyticsCacheControl | null {
  return useContext(AnalyticsCacheContext);
}
