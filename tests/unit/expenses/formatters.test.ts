import { describe, it, expect } from "vitest";
import {
  ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES,
  MAX_EXPENSE_ATTACHMENT_BYTES,
  buildExpenseAttachmentStoragePath,
  getExpenseCategoryStatusBadge,
  getExpenseLifecycleBadge,
  getExpensePaymentStatusBadge,
  sanitizeAttachmentFilename,
} from "@/lib/expenses/formatters";

describe("Feature 006 Expense Formatters & Attachment Path Helpers (T029)", () => {
  it("exposes exact bucket security constants (4 MIME types, 5 MB cap)", () => {
    expect(MAX_EXPENSE_ATTACHMENT_BYTES).toBe(5 * 1024 * 1024);
    expect(ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES.has("application/pdf")).toBe(true);
    expect(ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES.has("image/jpeg")).toBe(true);
    expect(ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES.has("image/png")).toBe(true);
    expect(ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES.has("image/webp")).toBe(true);
    expect(ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES.has("text/html")).toBe(false);
    expect(ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES.has("image/svg+xml")).toBe(false);
  });

  it("maps lifecycle, payment, and category statuses to deterministic badges", () => {
    expect(getExpenseLifecycleBadge("active")).toEqual({ label: "Active", variant: "default" });
    expect(getExpenseLifecycleBadge("voided")).toEqual({ label: "Voided", variant: "destructive" });
    expect(getExpenseLifecycleBadge("corrected")).toEqual({ label: "Corrected", variant: "secondary" });

    expect(getExpensePaymentStatusBadge("paid")).toEqual({ label: "Paid", variant: "default" });
    expect(getExpensePaymentStatusBadge("unpaid")).toEqual({ label: "Unpaid", variant: "warning" });

    expect(getExpenseCategoryStatusBadge("active")).toEqual({ label: "Active", variant: "default" });
    expect(getExpenseCategoryStatusBadge("archived")).toEqual({ label: "Archived", variant: "outline" });
  });

  it("sanitizes untrusted filenames to strictly match ^[A-Za-z0-9._-]+$ without path traversal", () => {
    const SAFE_BASENAME_REGEX = /^[A-Za-z0-9._-]+$/;

    const cases = [
      "C:\\fakepath\\My Vendor Invoice (Nov 2026)!.pdf",
      "../../etc/passwd",
      "/tmp/weird..name//file?.png",
      "   ...   ",
      "",
      `${"a".repeat(200)}.webp`,
    ];

    for (const raw of cases) {
      const safe = sanitizeAttachmentFilename(raw);
      expect(safe).toMatch(SAFE_BASENAME_REGEX);
      expect(safe).not.toContain("..");
      expect(safe.length).toBeLessThanOrEqual(120);
    }

    expect(sanitizeAttachmentFilename(null)).toBe("attachment");
    expect(sanitizeAttachmentFilename("receipt #1.pdf")).toBe("receipt_1.pdf");
    expect(sanitizeAttachmentFilename(`${"x".repeat(200)}.pdf`).endsWith(".pdf")).toBe(true);
  });

  it("builds valid Storage object paths matching SQL regex ^[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$", () => {
    const orgId = "11111111-1111-4111-8111-111111111111";
    const expId = "22222222-2222-4222-8222-222222222222";
    const uid = "33333333-3333-4333-8333-333333333333";

    const path = buildExpenseAttachmentStoragePath(
      orgId.toUpperCase(),
      expId,
      uid,
      "C:\\Users\\test\\Receipt (Final).pdf"
    );

    expect(path).toBe(`${orgId}/${expId}/${uid}-Receipt_Final_.pdf`);
    expect(path).toMatch(/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9._-]+$/);
  });
});
