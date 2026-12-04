import type { InvoiceStatus } from "@/types/invoices";

export interface InvoiceStatusBadgeMeta {
  label: string;
  className: string;
}

/**
 * Maps persisted `InvoiceStatus` into consistent light/dark Tailwind pill badge classes.
 */
export function getInvoiceStatusBadge(status: InvoiceStatus): InvoiceStatusBadgeMeta {
  switch (status) {
    case "draft":
      return {
        label: "Draft",
        className:
          "bg-gray-100 text-gray-700 ring-gray-500/20 dark:bg-gray-800 dark:text-gray-300 dark:ring-gray-600/30",
      };
    case "issued":
      return {
        label: "Issued",
        className:
          "bg-blue-50 text-blue-700 ring-blue-600/20 dark:bg-blue-950/40 dark:text-blue-300 dark:ring-blue-500/30",
      };
    case "partially_paid":
      return {
        label: "Partially Paid",
        className:
          "bg-amber-50 text-amber-700 ring-amber-600/20 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-500/30",
      };
    case "paid":
      return {
        label: "Paid",
        className:
          "bg-green-50 text-green-700 ring-green-600/20 dark:bg-green-950/40 dark:text-green-300 dark:ring-green-500/30",
      };
    case "cancelled":
      return {
        label: "Cancelled",
        className:
          "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950/40 dark:text-red-300 dark:ring-red-500/30",
      };
  }
}

export const OVERDUE_BADGE_CLASS =
  "bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-950/50 dark:text-red-300 dark:ring-red-500/30";

/**
 * Formats a YYYY-MM-DD calendar date cleanly without local-timezone off-by-one shifts.
 */
export function formatCalendarDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) {
    const dt = new Date(dateStr);
    if (Number.isNaN(dt.getTime())) return dateStr;
    return dt.toLocaleDateString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Adds `days` to a YYYY-MM-DD date string in UTC calendar space and returns YYYY-MM-DD.
 */
export function addDaysToCalendarDate(dateStr: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return dateStr;
  const d = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days)
  );
  return d.toISOString().slice(0, 10);
}

/**
 * Generates an RFC 4122 v4 UUID suitable for client idempotency keys.
 */
export function generateClientUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error("Cryptographic UUID generator unavailable");
}
