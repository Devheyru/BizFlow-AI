import type { ExpenseCategoryStatus, ExpenseLifecycleStatus, ExpensePaymentStatus } from "@/types/expenses";

/**
 * Allowed MIME types for expense receipt attachments (private bucket `expense-attachments`).
 */
export const ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES = Object.freeze(
  new Set<string>(["application/pdf", "image/jpeg", "image/png", "image/webp"])
);

/**
 * Maximum file size per attachment in bytes (5 MB).
 */
export const MAX_EXPENSE_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export interface ExpenseBadgeDescriptor {
  label: string;
  variant: "default" | "secondary" | "destructive" | "outline" | "warning";
}

/**
 * Deterministic badge descriptor for expense record lifecycle status (`active`, `voided`, `corrected`).
 */
export function getExpenseLifecycleBadge(
  status: ExpenseLifecycleStatus
): ExpenseBadgeDescriptor {
  switch (status) {
    case "active":
      return { label: "Active", variant: "default" };
    case "voided":
      return { label: "Voided", variant: "destructive" };
    case "corrected":
      return { label: "Corrected", variant: "secondary" };
  }
}

/**
 * Deterministic badge descriptor for expense payment settlement status (`unpaid`, `paid`).
 */
export function getExpensePaymentStatusBadge(
  status: ExpensePaymentStatus
): ExpenseBadgeDescriptor {
  switch (status) {
    case "paid":
      return { label: "Paid", variant: "default" };
    case "unpaid":
      return { label: "Unpaid", variant: "warning" };
  }
}

/**
 * Deterministic badge descriptor for expense category status (`active`, `archived`).
 */
export function getExpenseCategoryStatusBadge(
  status: ExpenseCategoryStatus
): ExpenseBadgeDescriptor {
  switch (status) {
    case "active":
      return { label: "Active", variant: "default" };
    case "archived":
      return { label: "Archived", variant: "outline" };
  }
}

/**
 * Sanitizes an untrusted client filename into a safe Storage object basename matching
 * `^[A-Za-z0-9._-]+$` (matching the SQL regex for `expense-attachments`).
 */
export function sanitizeAttachmentFilename(rawName: string | null | undefined): string {
  const input = typeof rawName === "string" ? rawName.trim() : "";
  if (!input) {
    return "attachment";
  }

  // Strip directory path segments if a client sends C:\fakepath\file.pdf or /tmp/file.pdf
  const base = input.split(/[/\\]/).pop() ?? "";
  // Prevent dot-traversal tokens
  const noTraversal = base.replace(/\.\.+/g, ".");
  // Replace disallowed characters with underscores and collapse consecutive underscores
  const cleaned = noTraversal
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");

  if (!cleaned) {
    return "attachment";
  }

  // Cap basename length while preserving extension where possible (room for {org}/{expense}/{uuid}-)
  if (cleaned.length <= 120) {
    return cleaned;
  }

  const lastDot = cleaned.lastIndexOf(".");
  if (lastDot > 0 && cleaned.length - lastDot <= 12) {
    const ext = cleaned.slice(lastDot);
    const stem = cleaned.slice(0, 120 - ext.length).replace(/[._-]+$/, "") || "file";
    return `${stem}${ext}`;
  }

  return cleaned.slice(0, 120);
}

/**
 * Builds the strict Storage path `{orgId}/{expenseId}/{uuid}-{safeFilename}`.
 */
export function buildExpenseAttachmentStoragePath(
  organizationId: string,
  expenseId: string,
  uniqueId: string,
  originalFilename: string
): string {
  const safeName = sanitizeAttachmentFilename(originalFilename);
  return `${organizationId.toLowerCase().trim()}/${expenseId.toLowerCase().trim()}/${uniqueId.toLowerCase().trim()}-${safeName}`;
}
