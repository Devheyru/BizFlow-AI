export interface AnalyticsErrorDefinition {
  code: string;
  message: string;
  status: number;
}

export const KNOWN_ANALYTICS_ERRORS: Readonly<Record<string, AnalyticsErrorDefinition>> =
  Object.freeze({
    "08001": {
      code: "UNAUTHENTICATED",
      message: "Authentication required.",
      status: 401,
    },
    "42501": {
      code: "INSUFFICIENT_PERMISSIONS",
      message: "Insufficient permissions to access this analytics resource.",
      status: 403,
    },
    P0001: {
      code: "ORGANIZATION_INACTIVE",
      message: "Organization is currently inactive or unavailable.",
      status: 403,
    },
    P0002: {
      code: "MEMBERSHIP_INACTIVE",
      message: "Caller is not an active member of this organization.",
      status: 403,
    },
    P0009: {
      code: "INVALID_CURRENCY",
      message: "Organization currency configuration is unsupported.",
      status: 422,
    },
    P0071: {
      code: "INVALID_DATE_RANGE",
      message:
        "Invalid date range or granularity. Ensure end date >= start date and span <= 731 days.",
      status: 422,
    },
    P0090: {
      code: "EXPORT_ROW_LIMIT_EXCEEDED",
      message:
        "Export exceeds the 10,000-row synchronous limit. Narrow your date range or filters and retry.",
      status: 422,
    },
    "22023": {
      code: "VALIDATION_ERROR",
      message: "Invalid analytics query or export parameters.",
      status: 422,
    },
    EXPORT_AUDIT_FAILED: {
      code: "EXPORT_AUDIT_FAILED",
      message: "Unable to complete export audit logging. Please try again.",
      status: 500,
    },
  });

/**
 * Maps PostgREST / PostgreSQL SQLSTATE errors and internal application errors
 * deterministically to sanitized HTTP/Action responses without leaking internal SQL
 * traces, cross-tenant IDs, or sensitive report payloads.
 */
export function mapAnalyticsError(err: unknown): AnalyticsErrorDefinition {
  if (typeof err === "object" && err !== null) {
    const record = err as Record<string, unknown>;
    const rawCode =
      typeof record.code === "string"
        ? record.code.trim()
        : typeof record.errcode === "string"
          ? record.errcode.trim()
          : "";

    if (rawCode && rawCode in KNOWN_ANALYTICS_ERRORS) {
      return KNOWN_ANALYTICS_ERRORS[rawCode]!;
    }

    const msg =
      typeof record.message === "string" ? record.message.trim() : "";
    for (const def of Object.values(KNOWN_ANALYTICS_ERRORS)) {
      if (msg === def.code) {
        return def;
      }
    }
  }

  return {
    code: "ANALYTICS_ERROR",
    message: "Unable to process analytics request. Please try again.",
    status: 500,
  };
}
