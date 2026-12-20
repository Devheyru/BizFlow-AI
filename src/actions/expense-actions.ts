"use server";

import "server-only";
import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { resolveTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import {
  buildExpenseAttachmentStoragePath,
  sanitizeAttachmentFilename,
} from "@/lib/expenses/formatters";
import { mapInvoiceExpenseError } from "@/lib/invoices/error-codes";
import {
  expenseAttachmentMetadataSchema,
  expenseCategorySchema,
  expenseListQuerySchema,
  markExpensePaidSchema,
  updateExpenseCategorySchema,
  validateCorrectPaidExpenseWithOrganization,
  validateCreateExpenseWithOrganization,
  validateUpdateExpenseWithOrganization,
  voidExpenseSchema,
} from "@/lib/validations/expenses";
import { extractTrustedOrganizationFromTenantContext } from "@/lib/validations/invoices";
import type { ActionResult, PermissionKey, TenantContext } from "@/types/auth";
import type {
  ArchiveExpenseCategoryResult,
  AttachmentDownloadUrlResult,
  CorrectPaidExpenseResult,
  CreateExpenseCategoryResult,
  CreateExpenseResult,
  DeleteExpenseAttachmentResult,
  ExpenseAttachmentMimeType,
  ExpenseAttachmentRecord,
  ExpenseCategory,
  ExpenseCategoryStatus,
  ExpenseDetail,
  ExpenseLifecycleStatus,
  ExpenseLinkedReference,
  ExpenseListItem,
  ExpensePaymentStatus,
  ExpenseRecoverableUploadIntent,
  ExpenseUploadIntentStatus,
  MarkExpensePaidResult,
  PaginatedExpensesList,
  RecoverExpenseAttachmentUploadResult,
  RegisterExpenseAttachmentResult,
  UpdateExpenseCategoryResult,
  UpdateExpenseResult,
  VoidExpenseResult,
} from "@/types/expenses";
import type { InvoicePaymentMethod } from "@/types/invoices";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPENSE_ATTACHMENTS_BUCKET = "expense-attachments";
const SIGNED_URL_EXPIRES_SECONDS = 60;

function failResult(
  code: string,
  message: string,
  details?: Record<string, string[]>
): ActionResult<never> {
  return {
    success: false,
    error: details ? { code, message, details } : { code, message },
  };
}

function validateUuidParam(value: unknown, fieldName: string): string | null {
  if (typeof value !== "string" || !UUID_REGEX.test(value.trim())) {
    return `Invalid ${fieldName} format.`;
  }
  return null;
}

function parseFiniteNumeric(value: string | number | null | undefined): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid non-finite numeric database value: ${value}`);
    }
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid numeric database string: ${value}`);
    }
    return parsed;
  }
  throw new Error(`Missing required numeric database value: ${String(value)}`);
}

function mapActionError(err: unknown): { code: string; message: string } {
  if (err && typeof err === "object" && "message" in err) {
    const rawMsg = typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message
      : "";
    if (rawMsg.includes("ATTACHMENT_STORAGE_DELETE_INCOMPLETE")) {
      return {
        code: "STORAGE_ERROR",
        message:
          "Attachment file could not be removed from storage. Original attachment remains preserved.",
      };
    }
    if (rawMsg.includes("ATTACHMENT_STORAGE_ALREADY_REMOVED")) {
      return {
        code: "STORAGE_ERROR",
        message:
          "Attachment file was already removed from storage; retry removal to finalize metadata cleanup.",
      };
    }
    if (rawMsg.includes("UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED")) {
      return {
        code: "UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED",
        message:
          "An ambiguous upload may still be finishing in storage. Wait until the upload window expires before running cleanup recovery.",
      };
    }
    if (rawMsg.includes("ATTACHMENT_INTENT_CANCELLED")) {
      return {
        code: "ATTACHMENT_INTENT_CANCELLED",
        message: "This attachment upload attempt was already cancelled or cleaned up.",
      };
    }
    if (rawMsg.includes("ATTACHMENT_STORAGE_OBJECT_MISSING")) {
      return {
        code: "INVALID_ATTACHMENT",
        message: "Uploaded attachment file could not be verified in private storage.",
      };
    }
    if (rawMsg.includes("ATTACHMENT_ALREADY_REGISTERED")) {
      return {
        code: "ATTACHMENT_ALREADY_REGISTERED",
        message: "This attachment was already registered and cannot be cleaned up as an orphan.",
      };
    }
    if (rawMsg.includes("ATTACHMENT_CLEANUP_NOT_AUTHORIZED")) {
      return {
        code: "FORBIDDEN",
        message: "Attachment upload cleanup has not been authorized.",
      };
    }
    if (rawMsg.includes("UPLOAD_INTENT_LIMIT_EXCEEDED")) {
      return {
        code: "UPLOAD_INTENT_LIMIT_EXCEEDED",
        message:
          "Too many pending attachment uploads are awaiting recovery. Wait a moment or recover pending uploads before retrying.",
      };
    }
  }
  if (err instanceof Error) {
    if (err.message.startsWith("INVALID_TENANT_CONTEXT")) {
      return {
        code: "INVALID_TENANT_CONTEXT",
        message: "Organization context could not be verified.",
      };
    }
    if (err.message.startsWith("INVALID_CURRENCY")) {
      return {
        code: "INVALID_CURRENCY",
        message: "Organization currency configuration is invalid.",
      };
    }
  }
  return mapInvoiceExpenseError(err);
}

async function authorizeExpenseAction(
  slug: string,
  requiredPermissions: PermissionKey[],
  forbiddenMessage: string,
  requireAny = false
): Promise<
  { ok: true; context: TenantContext } | { ok: false; failure: ActionResult<never> }
> {
  const tenantRes = await resolveTenantContext(slug);
  if (!tenantRes.ok) {
    return {
      ok: false,
      failure: failResult(
        tenantRes.error.toUpperCase(),
        "Organization not found or access denied."
      ),
    };
  }

  const authorized = requireAny
    ? requiredPermissions.some((perm) => hasPermission(tenantRes.context, perm))
    : requiredPermissions.every((perm) => hasPermission(tenantRes.context, perm));

  if (!authorized) {
    return {
      ok: false,
      failure: failResult("FORBIDDEN", forbiddenMessage),
    };
  }

  return { ok: true, context: tenantRes.context };
}

function revalidateExpenseRoutes(slug: string): void {
  revalidatePath(`/${slug}/expenses`);
  revalidatePath(`/${slug}/invoices`);
  revalidatePath(`/${slug}/dashboard`);
  revalidatePath(`/${slug}/reports`);
}

function escapePostgrestIlike(term: string): string {
  return term
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .replace(/[,()]/g, " ");
}

interface RawCategoryRow {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  status: string;
  is_system_default: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

function mapCategoryRow(row: RawCategoryRow): ExpenseCategory {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    description: row.description,
    status: (row.status === "archived" ? "archived" : "active") as ExpenseCategoryStatus,
    isSystemDefault: Boolean(row.is_system_default),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ============================================================================
// 1. Get Expense Categories (T053, FR-024, FR-025)
// ============================================================================
export async function getExpenseCategoriesAction(
  slug: string,
  includeArchived = false
): Promise<ActionResult<ExpenseCategory[]>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expense_categories:read", "expense_categories:manage"],
      "Insufficient permissions to view expense categories.",
      true
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const supabase = await createClient();

    // Seed standard default categories idempotently when organization has zero categories
    const { count, error: countErr } = await supabase
      .from("expense_categories")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", context.organization.id);

    if (countErr) {
      const mapped = mapActionError(countErr);
      return failResult(mapped.code, mapped.message);
    }

    if ((count ?? 0) === 0) {
      const { error: seedErr } = await supabase.rpc("seed_default_expense_categories", {
        p_org_id: context.organization.id,
      });
      if (seedErr) {
        const mapped = mapActionError(seedErr);
        return failResult(mapped.code, mapped.message);
      }
    }

    let query = supabase
      .from("expense_categories")
      .select(
        "id, organization_id, name, description, status, is_system_default, created_by, created_at, updated_at"
      )
      .eq("organization_id", context.organization.id);

    if (!includeArchived) {
      query = query.eq("status", "active");
    }

    const { data, error } = await query
      .order("status", { ascending: true })
      .order("is_system_default", { ascending: false })
      .order("name", { ascending: true });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    return {
      success: true,
      data: (data || []).map((row) => mapCategoryRow(row as RawCategoryRow)),
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 2. Create Expense Category (T053, FR-024, FR-026)
// ============================================================================
export async function createExpenseCategoryAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<CreateExpenseCategoryResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expense_categories:manage"],
      "Insufficient permissions to manage expense categories."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const parsed = expenseCategorySchema.safeParse(rawInput);
    if (!parsed.success) {
      return failResult(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message || "Invalid expense category payload.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("create_expense_category", {
      p_org_id: context.organization.id,
      p_name: parsed.data.name,
      p_description:
        parsed.data.description && parsed.data.description.length > 0
          ? parsed.data.description
          : null,
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      category_id: string;
      name: string;
      status: ExpenseCategoryStatus;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        categoryId: res.category_id,
        name: res.name,
        status: res.status,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 3. Update Expense Category (T053, FR-024, FR-026)
// ============================================================================
export async function updateExpenseCategoryAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<UpdateExpenseCategoryResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expense_categories:manage"],
      "Insufficient permissions to manage expense categories."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const parsed = updateExpenseCategorySchema.safeParse(rawInput);
    if (!parsed.success) {
      return failResult(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message || "Invalid expense category update payload.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("update_expense_category", {
      p_org_id: context.organization.id,
      p_category_id: parsed.data.categoryId,
      p_name: parsed.data.name,
      p_description:
        parsed.data.description && parsed.data.description.length > 0
          ? parsed.data.description
          : null,
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      category_id: string;
      name: string;
      status: ExpenseCategoryStatus;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        categoryId: res.category_id,
        name: res.name,
        status: res.status,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 4. Archive Expense Category (T053, FR-024, FR-026)
// ============================================================================
export async function archiveExpenseCategoryAction(
  slug: string,
  categoryId: string
): Promise<ActionResult<ArchiveExpenseCategoryResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expense_categories:manage"],
      "Insufficient permissions to manage expense categories."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const uuidErr = validateUuidParam(categoryId, "categoryId");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { categoryId: [uuidErr] });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("archive_expense_category", {
      p_org_id: context.organization.id,
      p_category_id: categoryId.trim(),
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      category_id: string;
      status: ExpenseCategoryStatus;
      is_noop: boolean;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        categoryId: res.category_id,
        status: res.status,
        isNoop: Boolean(res.is_noop),
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 5. Get Expenses List (T053, FR-033)
// ============================================================================
export async function getExpensesAction(
  slug: string,
  rawQuery: unknown = {}
): Promise<ActionResult<PaginatedExpensesList>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:read"],
      "Insufficient permissions to view expenses."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const parsed = expenseListQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) {
      return failResult(
        "INVALID_QUERY_PARAMETERS",
        parsed.error.issues[0]?.message || "Invalid expense filter parameters.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const q = parsed.data;
    const supabase = await createClient();

    let query = supabase
      .from("expenses")
      .select(
        `
        id,
        expense_number,
        category_id,
        title,
        payee_name,
        net_amount,
        tax_amount,
        total_amount,
        currency,
        expense_date,
        lifecycle_status,
        payment_status,
        payment_date,
        payment_method,
        reference_no,
        supersedes_expense_id,
        corrected_by_expense_id,
        created_at,
        category:expense_categories(name, status),
        expense_attachments(count)
      `,
        { count: "exact" }
      )
      .eq("organization_id", context.organization.id);

    if (q.search && q.search.length > 0) {
      const safeTerm = escapePostgrestIlike(q.search);
      query = query.or(
        `expense_number.ilike.%${safeTerm}%,title.ilike.%${safeTerm}%,payee_name.ilike.%${safeTerm}%`
      );
    }

    if (q.categoryId) {
      query = query.eq("category_id", q.categoryId);
    }

    if (q.lifecycleStatus && q.lifecycleStatus !== "all") {
      query = query.eq("lifecycle_status", q.lifecycleStatus);
    }

    if (q.paymentStatus && q.paymentStatus !== "all") {
      query = query.eq("payment_status", q.paymentStatus);
    }

    if (q.fromDate) {
      query = query.gte("expense_date", q.fromDate);
    }

    if (q.toDate) {
      query = query.lte("expense_date", q.toDate);
    }

    const from = (q.page - 1) * q.pageSize;
    const to = from + q.pageSize - 1;

    const { data, error, count } = await query
      .order(q.sortBy, { ascending: q.sortOrder === "asc" })
      .order("created_at", { ascending: false })
      .range(from, to);

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const totalCount = count ?? 0;
    const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / q.pageSize);

    const items: ExpenseListItem[] = (data || []).map((row) => {
      const catRel = Array.isArray(row.category) ? row.category[0] : row.category;
      const attRel = Array.isArray(row.expense_attachments)
        ? row.expense_attachments[0]
        : row.expense_attachments;
      const attCount =
        attRel && typeof attRel === "object" && "count" in attRel
          ? Number(attRel.count ?? 0)
          : 0;

      return {
        id: row.id,
        expenseNumber: row.expense_number,
        categoryId: row.category_id,
        categoryName:
          catRel && typeof catRel === "object" && "name" in catRel
            ? String(catRel.name)
            : "Unknown Category",
        categoryStatus: (
          catRel &&
          typeof catRel === "object" &&
          "status" in catRel &&
          catRel.status === "archived"
            ? "archived"
            : "active"
        ) as ExpenseCategoryStatus,
        title: row.title,
        payeeName: row.payee_name,
        netAmount: parseFiniteNumeric(row.net_amount),
        taxAmount: parseFiniteNumeric(row.tax_amount),
        totalAmount: parseFiniteNumeric(row.total_amount),
        currency: row.currency,
        expenseDate: row.expense_date,
        lifecycleStatus: row.lifecycle_status as ExpenseLifecycleStatus,
        paymentStatus: row.payment_status as ExpensePaymentStatus,
        paymentDate: row.payment_date,
        paymentMethod: (row.payment_method as InvoicePaymentMethod | null) ?? null,
        referenceNo: row.reference_no,
        supersedesExpenseId: row.supersedes_expense_id,
        correctedByExpenseId: row.corrected_by_expense_id,
        attachmentCount: Number.isFinite(attCount) ? attCount : 0,
        createdAt: row.created_at,
      };
    });

    return {
      success: true,
      data: {
        items,
        totalCount,
        page: q.page,
        pageSize: q.pageSize,
        totalPages,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 6. Get Expense Detail (T053, FR-027..FR-032)
// ============================================================================
export async function getExpenseDetailAction(
  slug: string,
  expenseId: string
): Promise<ActionResult<ExpenseDetail>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:read"],
      "Insufficient permissions to view expense details."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const uuidErr = validateUuidParam(expenseId, "expenseId");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { expenseId: [uuidErr] });
    }
    const cleanId = expenseId.trim();

    const supabase = await createClient();
    const { data: expRow, error: expErr } = await supabase
      .from("expenses")
      .select(
        `
        id,
        organization_id,
        expense_number,
        category_id,
        title,
        description,
        payee_name,
        net_amount,
        tax_amount,
        total_amount,
        currency,
        expense_date,
        lifecycle_status,
        payment_status,
        payment_date,
        payment_method,
        reference_no,
        paid_at,
        paid_by,
        voided_at,
        voided_by,
        void_reason,
        supersedes_expense_id,
        corrected_by_expense_id,
        correction_reason,
        created_by,
        updated_by,
        created_at,
        updated_at,
        category:expense_categories(name, status)
      `
      )
      .eq("organization_id", context.organization.id)
      .eq("id", cleanId)
      .maybeSingle();

    if (expErr) {
      const mapped = mapActionError(expErr);
      return failResult(mapped.code, mapped.message);
    }

    if (!expRow) {
      return failResult(
        "EXPENSE_NOT_FOUND",
        "Expense record was not found in this organization."
      );
    }

    const { data: attRows, error: attErr } = await supabase
      .from("expense_attachments")
      .select(
        "id, organization_id, expense_id, storage_path, file_name, mime_type, file_size, uploaded_by, created_at, deletion_requested_at"
      )
      .eq("organization_id", context.organization.id)
      .eq("expense_id", cleanId)
      .order("created_at", { ascending: true });

    if (attErr) {
      const mapped = mapActionError(attErr);
      return failResult(mapped.code, mapped.message);
    }

    const linkedIds = [
      expRow.supersedes_expense_id,
      expRow.corrected_by_expense_id,
    ].filter((id): id is string => typeof id === "string" && UUID_REGEX.test(id));

    const linkedMap = new Map<string, ExpenseLinkedReference>();
    if (linkedIds.length > 0) {
      const { data: linkedRows, error: linkedErr } = await supabase
        .from("expenses")
        .select("id, expense_number, lifecycle_status, total_amount")
        .eq("organization_id", context.organization.id)
        .in("id", linkedIds);

      if (linkedErr) {
        const mapped = mapActionError(linkedErr);
        return failResult(mapped.code, mapped.message);
      }

      for (const lr of linkedRows || []) {
        linkedMap.set(lr.id, {
          id: lr.id,
          expenseNumber: lr.expense_number,
          lifecycleStatus: lr.lifecycle_status as ExpenseLifecycleStatus,
          totalAmount: parseFiniteNumeric(lr.total_amount),
        });
      }
    }

    const catRel = Array.isArray(expRow.category) ? expRow.category[0] : expRow.category;

    const attachments: ExpenseAttachmentRecord[] = (attRows || []).map((a) => ({
      id: a.id,
      organizationId: a.organization_id,
      expenseId: a.expense_id,
      storagePath: a.storage_path,
      fileName: a.file_name,
      mimeType: a.mime_type as ExpenseAttachmentMimeType,
      fileSize: Number(a.file_size),
      uploadedBy: a.uploaded_by,
      createdAt: a.created_at,
      deletionRequestedAt:
        "deletion_requested_at" in a ? (a.deletion_requested_at ?? null) : null,
    }));

    let pendingUploadIntents: ExpenseRecoverableUploadIntent[] = [];
    if (
      typeof supabase.rpc === "function" &&
      (hasPermission(context, "expenses:create") ||
        hasPermission(context, "expenses:update"))
    ) {
      try {
        const { data: intentRows, error: intentErr } = await supabase.rpc(
          "get_expense_recoverable_upload_intents",
          {
            p_org_id: context.organization.id,
            p_expense_id: cleanId,
          }
        );
        if (!intentErr && Array.isArray(intentRows)) {
          pendingUploadIntents = (intentRows as Array<Record<string, unknown>>)
            .filter(
              (r) =>
                typeof r.id === "string" &&
                typeof r.file_name === "string" &&
                typeof r.status === "string"
            )
            .map((r) => ({
              id: String(r.id),
              expenseId: typeof r.expense_id === "string" ? r.expense_id : cleanId,
              fileName: String(r.file_name),
              mimeType: String(r.mime_type) as ExpenseAttachmentMimeType,
              fileSize: Number(r.file_size ?? 0),
              status: String(r.status) as ExpenseUploadIntentStatus,
              uploadExpiresAt: String(r.upload_expires_at ?? ""),
              createdAt: String(r.created_at ?? ""),
            }));
        }
      } catch {
        pendingUploadIntents = [];
      }
    }

    return {
      success: true,
      data: {
        expense: {
          id: expRow.id,
          organizationId: expRow.organization_id,
          expenseNumber: expRow.expense_number,
          categoryId: expRow.category_id,
          categoryName:
            catRel && typeof catRel === "object" && "name" in catRel
              ? String(catRel.name)
              : "Unknown Category",
          categoryStatus: (
            catRel &&
            typeof catRel === "object" &&
            "status" in catRel &&
            catRel.status === "archived"
              ? "archived"
              : "active"
          ) as ExpenseCategoryStatus,
          title: expRow.title,
          description: expRow.description,
          payeeName: expRow.payee_name,
          netAmount: parseFiniteNumeric(expRow.net_amount),
          taxAmount: parseFiniteNumeric(expRow.tax_amount),
          totalAmount: parseFiniteNumeric(expRow.total_amount),
          currency: expRow.currency,
          expenseDate: expRow.expense_date,
          lifecycleStatus: expRow.lifecycle_status as ExpenseLifecycleStatus,
          paymentStatus: expRow.payment_status as ExpensePaymentStatus,
          paymentDate: expRow.payment_date,
          paymentMethod: (expRow.payment_method as InvoicePaymentMethod | null) ?? null,
          referenceNo: expRow.reference_no,
          paidAt: expRow.paid_at,
          paidBy: expRow.paid_by,
          voidedAt: expRow.voided_at,
          voidedBy: expRow.voided_by,
          voidReason: expRow.void_reason,
          supersedesExpenseId: expRow.supersedes_expense_id,
          correctedByExpenseId: expRow.corrected_by_expense_id,
          correctionReason: expRow.correction_reason,
          createdBy: expRow.created_by,
          updatedBy: expRow.updated_by,
          createdAt: expRow.created_at,
          updatedAt: expRow.updated_at,
        },
        attachments,
        pendingUploadIntents,
        supersedesExpense: expRow.supersedes_expense_id
          ? linkedMap.get(expRow.supersedes_expense_id) ?? null
          : null,
        correctedByExpense: expRow.corrected_by_expense_id
          ? linkedMap.get(expRow.corrected_by_expense_id) ?? null
          : null,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 7. Create Expense (T053, FR-027, FR-028, F-05)
// ============================================================================
export async function createExpenseAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<CreateExpenseResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:create"],
      "Insufficient permissions to create expenses."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(context);
    const parsed = validateCreateExpenseWithOrganization(rawInput, trustedOrg);
    if (!parsed.success) {
      return failResult(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message || "Invalid expense creation payload.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const v = parsed.data;
    const supabase = await createClient();

    const { data, error } = await supabase.rpc("create_expense", {
      p_org_id: trustedOrg.id,
      p_title: v.title,
      p_category_id: v.categoryId,
      p_net_amount: v.netAmount,
      p_tax_amount: v.taxAmount,
      p_expense_date: v.expenseDate,
      p_payee_name: v.payeeName && v.payeeName.length > 0 ? v.payeeName : null,
      p_description: v.description && v.description.length > 0 ? v.description : null,
      p_payment_status: v.paymentStatus,
      p_payment_date: v.paymentStatus === "paid" ? v.paymentDate ?? null : null,
      p_payment_method: v.paymentStatus === "paid" ? v.paymentMethod ?? null : null,
      p_reference_no:
        v.paymentStatus === "paid" ? v.referenceNo?.trim() || null : null,
      p_idempotency_key: v.idempotencyKey,
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      is_replay: boolean;
      expense_id: string;
      expense_number: string;
      lifecycle_status: ExpenseLifecycleStatus;
      payment_status: ExpensePaymentStatus;
      total_amount: string | number;
      currency: string;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        isReplay: Boolean(res.is_replay),
        expenseId: res.expense_id,
        expenseNumber: res.expense_number,
        lifecycleStatus: res.lifecycle_status,
        paymentStatus: res.payment_status,
        totalAmount: parseFiniteNumeric(res.total_amount),
        currency: res.currency,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 8. Update Expense (T053, FR-029, P0084)
// ============================================================================
export async function updateExpenseAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<UpdateExpenseResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:update"],
      "Insufficient permissions to update expenses."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(context);
    const parsed = validateUpdateExpenseWithOrganization(rawInput, trustedOrg);
    if (!parsed.success) {
      return failResult(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message || "Invalid expense update payload.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const v = parsed.data;
    const supabase = await createClient();

    const { data, error } = await supabase.rpc("update_expense", {
      p_org_id: trustedOrg.id,
      p_expense_id: v.expenseId,
      p_title: v.title,
      p_category_id: v.categoryId,
      p_net_amount: v.netAmount,
      p_tax_amount: v.taxAmount,
      p_expense_date: v.expenseDate,
      p_payee_name: v.payeeName && v.payeeName.length > 0 ? v.payeeName : null,
      p_description: v.description && v.description.length > 0 ? v.description : null,
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      expense_id: string;
      expense_number: string;
      payment_status: ExpensePaymentStatus;
      total_amount: string | number;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        expenseId: res.expense_id,
        expenseNumber: res.expense_number,
        paymentStatus: res.payment_status,
        totalAmount: parseFiniteNumeric(res.total_amount),
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 9. Mark Expense Paid (T053, FR-030)
// ============================================================================
export async function markExpensePaidAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<MarkExpensePaidResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:pay"],
      "Insufficient permissions to mark expenses as paid."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const parsed = markExpensePaidSchema.safeParse(rawInput);
    if (!parsed.success) {
      return failResult(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message || "Invalid expense settlement payload.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const v = parsed.data;
    const supabase = await createClient();

    const { data, error } = await supabase.rpc("mark_expense_paid", {
      p_org_id: context.organization.id,
      p_expense_id: v.expenseId,
      p_payment_date: v.paymentDate,
      p_payment_method: v.paymentMethod,
      p_reference_no: v.referenceNo?.trim() || null,
      p_idempotency_key: v.idempotencyKey,
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      is_replay: boolean;
      expense_id: string;
      expense_number: string;
      payment_status: ExpensePaymentStatus;
      paid_at: string;
      paid_by: string;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        isReplay: Boolean(res.is_replay),
        expenseId: res.expense_id,
        expenseNumber: res.expense_number,
        paymentStatus: res.payment_status,
        paidAt: res.paid_at,
        paidBy: res.paid_by,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 10. Void Unpaid Expense (T053, FR-031a, P0087)
// ============================================================================
export async function voidExpenseAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<VoidExpenseResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:void"],
      "Insufficient permissions to void expenses."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const parsed = voidExpenseSchema.safeParse(rawInput);
    if (!parsed.success) {
      return failResult(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message || "Invalid expense void payload.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const v = parsed.data;
    const supabase = await createClient();

    const { data, error } = await supabase.rpc("void_expense", {
      p_org_id: context.organization.id,
      p_expense_id: v.expenseId,
      p_reason: v.reason,
      p_idempotency_key: v.idempotencyKey,
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      is_replay: boolean;
      expense_id: string;
      expense_number: string;
      lifecycle_status: ExpenseLifecycleStatus;
      voided_at: string;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        isReplay: Boolean(res.is_replay),
        expenseId: res.expense_id,
        expenseNumber: res.expense_number,
        lifecycleStatus: res.lifecycle_status,
        voidedAt: res.voided_at,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 11. Correct Paid Expense (T053, FR-031b, F-01)
// ============================================================================
export async function correctPaidExpenseAction(
  slug: string,
  rawInput: unknown
): Promise<ActionResult<CorrectPaidExpenseResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:void"],
      "Insufficient permissions to correct paid expenses."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const trustedOrg = extractTrustedOrganizationFromTenantContext(context);
    const parsed = validateCorrectPaidExpenseWithOrganization(rawInput, trustedOrg);
    if (!parsed.success) {
      return failResult(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message || "Invalid paid expense correction payload.",
        parsed.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    const v = parsed.data;
    const supabase = await createClient();

    const { data, error } = await supabase.rpc("correct_paid_expense", {
      p_org_id: trustedOrg.id,
      p_expense_id: v.expenseId,
      p_reason: v.reason,
      p_title: v.title,
      p_category_id: v.categoryId,
      p_net_amount: v.netAmount,
      p_tax_amount: v.taxAmount,
      p_expense_date: v.expenseDate,
      p_payee_name: v.payeeName && v.payeeName.length > 0 ? v.payeeName : null,
      p_description: v.description && v.description.length > 0 ? v.description : null,
      p_payment_date: v.paymentDate,
      p_payment_method: v.paymentMethod,
      p_reference_no: v.referenceNo?.trim() || null,
      p_idempotency_key: v.idempotencyKey,
    });

    if (error) {
      const mapped = mapActionError(error);
      return failResult(mapped.code, mapped.message);
    }

    const res = data as {
      success: boolean;
      is_replay: boolean;
      original_expense_id: string;
      replacement_expense_id: string;
      replacement_expense_number: string;
      total_amount: string | number;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(res.success),
        isReplay: Boolean(res.is_replay),
        originalExpenseId: res.original_expense_id,
        replacementExpenseId: res.replacement_expense_id,
        replacementExpenseNumber: res.replacement_expense_number,
        totalAmount: parseFiniteNumeric(res.total_amount),
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 12. Upload Expense Attachment with Compensating Cleanup (T054, FR-032)
// ============================================================================
const DEFINITE_REGISTRATION_ROLLBACK_SQLSTATES = new Set<string>([
  "P0001", // ORGANIZATION_INACTIVE
  "P0002", // MEMBERSHIP_INACTIVE
  "P0024", // IDEMPOTENCY_CONFLICT
  "P0081", // EXPENSE_NOT_FOUND
  "P0083", // EXPENSE_VOIDED
  "P0085", // INVALID_ATTACHMENT / ATTACHMENT_INTENT_CANCELLED / MISSING_OBJECT
  "P0088", // EXPENSE_NOT_ACTIVE
  "42501", // INSUFFICIENT_PERMISSIONS
  "23502", // NOT NULL violation
  "23503", // FOREIGN KEY violation
  "23505", // UNIQUE violation
  "23514", // CHECK violation
  "22P02", // INVALID TEXT REPRESENTATION
]);

const DEFINITE_STORAGE_UPLOAD_CLIENT_STATUS_CODES = new Set<number>([
  400, 401, 403, 404, 409, 413, 415, 422,
]);

function isDefiniteRegistrationRejection(regErr: unknown, regThrown: boolean): boolean {
  if (regThrown || !regErr || typeof regErr !== "object") {
    return false;
  }
  const rawCode = "code" in regErr ? (regErr as { code?: unknown }).code : null;
  if (typeof rawCode !== "string") {
    return false;
  }
  // Never treat SQLSTATE class 08* (connection/disconnect) or unknown codes as definite rollbacks.
  return DEFINITE_REGISTRATION_ROLLBACK_SQLSTATES.has(rawCode.trim().toUpperCase());
}

type StorageUploadOutcome =
  | { kind: "confirmed_success" }
  | { kind: "definite_failure"; message: string }
  | { kind: "ambiguous"; message: string };

function classifyStorageUploadOutcome(
  uploadRes: { data?: { path?: string } | null; error?: unknown } | null | undefined,
  uploadThrown: unknown
): StorageUploadOutcome {
  if (uploadThrown !== null && uploadThrown !== undefined) {
    return {
      kind: "ambiguous",
      message:
        uploadThrown instanceof Error && uploadThrown.message
          ? uploadThrown.message
          : "Storage upload terminated with an ambiguous transport error.",
    };
  }

  if (uploadRes?.error) {
    const errObj = uploadRes.error as { statusCode?: unknown; status?: unknown; message?: unknown };
    const rawMsg =
      typeof errObj.message === "string" && errObj.message.trim().length > 0
        ? errObj.message
        : "Failed to upload receipt attachment to storage.";
    const rawStatus = errObj.statusCode ?? errObj.status;
    const numericStatus =
      typeof rawStatus === "number"
        ? rawStatus
        : typeof rawStatus === "string" && /^\d+$/.test(rawStatus.trim())
          ? Number(rawStatus.trim())
          : null;

    if (
      numericStatus !== null &&
      DEFINITE_STORAGE_UPLOAD_CLIENT_STATUS_CODES.has(numericStatus)
    ) {
      return { kind: "definite_failure", message: rawMsg };
    }

    return { kind: "ambiguous", message: rawMsg };
  }

  // Real @supabase/storage-js returns { data: { path: ... }, error: null }.
  // Only accept undefined data for lightweight test mocks, never explicit data === null.
  if (
    uploadRes &&
    (typeof uploadRes.data?.path === "string" || uploadRes.data === undefined)
  ) {
    return { kind: "confirmed_success" };
  }

  return {
    kind: "ambiguous",
    message: "Storage upload did not return confirmation of persistence.",
  };
}

async function compensateAuthorizedStorageObject(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string,
  intentId: string,
  storagePath: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const rmRes = await supabase.storage
      .from(EXPENSE_ATTACHMENTS_BUCKET)
      .remove([storagePath]);
    if (rmRes?.error) {
      return {
        ok: false,
        reason: rmRes.error.message || "Storage cleanup returned an error.",
      };
    }
    // Note: An empty `data` array (`{ data: [], error: null }`) occurs when the object is
    // already absent from Storage (e.g. a prior pass removed the object before finalization).
    // Do NOT abort here — continue to `complete_expense_attachment_upload_cleanup`, which
    // authoritatively verifies absence in `storage.objects` and intent eligibility under DB locks.
  } catch (err: unknown) {
    return {
      ok: false,
      reason:
        err instanceof Error && err.message
          ? err.message
          : "Storage cleanup rejected unexpectedly.",
    };
  }

  try {
    const compRes = await supabase.rpc("complete_expense_attachment_upload_cleanup", {
      p_org_id: orgId,
      p_intent_id: intentId,
    });
    if (compRes?.error) {
      return {
        ok: false,
        reason:
          compRes.error.message ||
          "Storage file removed, but cleanup state finalization failed.",
      };
    }
    const finalizedStatus = (compRes?.data as { status?: string } | null)?.status;
    if (finalizedStatus !== "cleaned_up") {
      return {
        ok: false,
        reason: "Cleanup finalization did not confirm cleaned_up state.",
      };
    }
    return { ok: true };
  } catch (err: unknown) {
    return {
      ok: false,
      reason:
        err instanceof Error && err.message
          ? err.message
          : "Cleanup finalization rejected unexpectedly.",
    };
  }
}

export async function uploadExpenseAttachmentAction(
  slug: string,
  expenseId: string,
  formData: FormData
): Promise<ActionResult<RegisterExpenseAttachmentResult>> {
  let supabase: Awaited<ReturnType<typeof createClient>> | null = null;
  let orgId: string | null = null;
  let intentId: string | null = null;
  let uploadConfirmed = false;

  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:create", "expenses:update"],
      "Insufficient permissions to upload expense attachments.",
      true
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;
    orgId = context.organization.id;

    const uuidErr = validateUuidParam(expenseId, "expenseId");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { expenseId: [uuidErr] });
    }
    const cleanExpenseId = expenseId.trim().toLowerCase();

    const rawFile = formData instanceof FormData ? formData.get("file") : null;
    if (
      !rawFile ||
      typeof rawFile !== "object" ||
      typeof (rawFile as File).arrayBuffer !== "function" ||
      typeof (rawFile as File).size !== "number" ||
      typeof (rawFile as File).type !== "string" ||
      typeof (rawFile as File).name !== "string"
    ) {
      return failResult(
        "INVALID_ATTACHMENT",
        "A valid receipt file (PDF, JPEG, PNG, or WebP) is required."
      );
    }

    const file = rawFile as File;
    const safeFileName = sanitizeAttachmentFilename(file.name);
    const normalizedMime = file.type.toLowerCase().trim();

    const parsedMeta = expenseAttachmentMetadataSchema.safeParse({
      fileName: safeFileName,
      mimeType: normalizedMime,
      fileSize: file.size,
    });
    if (!parsedMeta.success) {
      return failResult(
        "INVALID_ATTACHMENT",
        parsedMeta.error.issues[0]?.message ||
          "Unsupported attachment file type or size.",
        parsedMeta.error.flatten().fieldErrors as Record<string, string[]>
      );
    }

    supabase = await createClient();

    // Verify parent expense belongs to active organization and is active before creating intent
    const { data: parentExp, error: parentErr } = await supabase
      .from("expenses")
      .select("id, lifecycle_status")
      .eq("organization_id", orgId)
      .eq("id", cleanExpenseId)
      .maybeSingle();

    if (parentErr) {
      const mapped = mapActionError(parentErr);
      return failResult(mapped.code, mapped.message);
    }
    if (!parentExp) {
      return failResult(
        "EXPENSE_NOT_FOUND",
        "Expense record was not found in this organization."
      );
    }
    if (parentExp.lifecycle_status === "voided") {
      return failResult(
        "EXPENSE_VOIDED",
        "Voided expenses are locked and cannot receive new attachments."
      );
    }
    if (parentExp.lifecycle_status === "corrected") {
      return failResult(
        "EXPENSE_NOT_ACTIVE",
        "Corrected historical expenses cannot receive new attachments."
      );
    }

    const storagePath = buildExpenseAttachmentStoragePath(
      orgId,
      cleanExpenseId,
      randomUUID(),
      parsedMeta.data.fileName
    );
    const fileBytes = new Uint8Array(await file.arrayBuffer());

    // Step 1: Persist durable upload intent BEFORE touching Storage (concurrency lock point)
    const { data: intentData, error: intentErr } = await supabase.rpc(
      "create_expense_attachment_upload_intent",
      {
        p_org_id: orgId,
        p_expense_id: cleanExpenseId,
        p_storage_path: storagePath,
        p_file_name: parsedMeta.data.fileName,
        p_mime_type: parsedMeta.data.mimeType,
        p_file_size: parsedMeta.data.fileSize,
      }
    );

    const parsedIntent = intentData as { intent_id?: string } | null;
    if (intentErr || !parsedIntent?.intent_id) {
      const mapped = intentErr
        ? mapActionError(intentErr)
        : {
            code: "INTERNAL_ERROR",
            message: "Unable to initialize secure upload intent.",
          };
      return failResult(mapped.code, mapped.message);
    }
    intentId = parsedIntent.intent_id;

    // Step 2: Execute Storage upload and strictly classify outcome
    let uploadRes: { data?: { path?: string } | null; error?: unknown } | null = null;
    let uploadThrown: unknown = null;
    try {
      uploadRes = await supabase.storage
        .from(EXPENSE_ATTACHMENTS_BUCKET)
        .upload(storagePath, fileBytes, {
          contentType: parsedMeta.data.mimeType,
          upsert: false,
        });
    } catch (err: unknown) {
      uploadThrown = err;
    }

    const uploadOutcome = classifyStorageUploadOutcome(uploadRes, uploadThrown);

    if (uploadOutcome.kind === "definite_failure") {
      // Transition cleanly only if no object exists in Storage (no blind remove call)
      try {
        const resAuth = await supabase.rpc("resolve_expense_attachment_upload_intent", {
          p_org_id: orgId,
          p_intent_id: intentId,
          p_resolution_mode: "authorize_cleanup_uploaded",
        });
        const resolvedDef = resAuth?.data as {
          cleanup_authorized?: boolean;
          storage_path?: string;
        } | null;
        if (resolvedDef?.cleanup_authorized && typeof resolvedDef.storage_path === "string") {
          await compensateAuthorizedStorageObject(supabase, orgId, intentId, resolvedDef.storage_path);
        }
      } catch {
        // Intent stays recoverable in pending_upload until TTL recovery
      }
      return failResult("INVALID_ATTACHMENT", uploadOutcome.message);
    }

    if (uploadOutcome.kind === "ambiguous") {
      // Never assume timeout/network error prevented creation — preserve intent without deleting!
      try {
        await supabase.rpc("resolve_expense_attachment_upload_intent", {
          p_org_id: orgId,
          p_intent_id: intentId,
          p_resolution_mode: "inspect",
        });
      } catch {
        // Preserve intentId for caller recovery
      }
      return failResult(
        "ATTACHMENT_UPLOAD_INDETERMINATE",
        "The receipt upload status could not be confirmed due to a transient error. Recover or retry once the active upload window settles.",
        {
          recovery: ["indeterminate_upload"],
          intentId: [intentId],
        }
      );
    }

    uploadConfirmed = true;

    // Step 3: Register DB metadata bound atomically to the durable intent lock
    let regData: unknown = null;
    let regErr: unknown = null;
    let regThrown = false;
    try {
      const rpcRes = await supabase.rpc("register_expense_attachment_with_intent", {
        p_org_id: orgId,
        p_intent_id: intentId,
        p_expense_id: cleanExpenseId,
        p_storage_path: storagePath,
        p_file_name: parsedMeta.data.fileName,
        p_mime_type: parsedMeta.data.mimeType,
        p_file_size: parsedMeta.data.fileSize,
      });
      regData = rpcRes?.data ?? null;
      regErr = rpcRes?.error ?? null;
    } catch (err: unknown) {
      regErr = err;
      regThrown = true;
    }

    const parsedReg = regData as {
      success?: boolean;
      is_replay?: boolean;
      intent_id?: string;
      attachment_id?: string;
      expense_id?: string;
      storage_path?: string;
    } | null;

    const isValidReg =
      !regErr &&
      Boolean(parsedReg) &&
      typeof parsedReg?.attachment_id === "string" &&
      typeof parsedReg?.expense_id === "string" &&
      typeof parsedReg?.storage_path === "string";

    if (!isValidReg) {
      const mapped = regErr
        ? mapActionError(regErr)
        : {
            code: "INTERNAL_ERROR",
            message: "Failed to register attachment metadata.",
          };

      const isDefiniteRollback = isDefiniteRegistrationRejection(regErr, regThrown);

      // Both definite rollbacks and ambiguous registration outcomes serialize on the intent lock
      // before any Storage cleanup is ever authorized or attempted.
      let resData: unknown = null;
      let resErr: unknown = null;
      try {
        const resolveRes = await supabase.rpc("resolve_expense_attachment_upload_intent", {
          p_org_id: orgId,
          p_intent_id: intentId,
          p_resolution_mode: "authorize_cleanup_uploaded",
        });
        resData = resolveRes?.data ?? null;
        resErr = resolveRes?.error ?? null;
      } catch (err: unknown) {
        resErr = err;
      }

      const resolved = resData as {
        resolved?: boolean;
        status?: string;
        registered?: boolean;
        cleanup_authorized?: boolean;
        attachment_id?: string;
        expense_id?: string;
        storage_path?: string;
      } | null;

      if (
        !resErr &&
        resolved?.resolved === true &&
        resolved.registered === true &&
        typeof resolved.attachment_id === "string" &&
        typeof resolved.expense_id === "string" &&
        typeof resolved.storage_path === "string"
      ) {
        revalidateExpenseRoutes(slug);
        return {
          success: true,
          data: {
            success: true,
            intentId,
            attachmentId: resolved.attachment_id,
            expenseId: resolved.expense_id,
            storagePath: resolved.storage_path,
          },
        };
      }

      if (!resErr && resolved?.resolved === true && resolved.status === "cleaned_up") {
        return failResult(mapped.code, mapped.message);
      }

      if (
        !resErr &&
        resolved?.resolved === true &&
        resolved.cleanup_authorized === true &&
        typeof resolved.storage_path === "string"
      ) {
        const cleanup = await compensateAuthorizedStorageObject(
          supabase,
          orgId,
          intentId,
          resolved.storage_path
        );
        if (!cleanup.ok) {
          return failResult(
            mapped.code,
            `${mapped.message} Automatic cleanup of the uploaded storage file also failed (${cleanup.reason}); use recovery to finish cleanup.`,
            {
              storageCleanup: [cleanup.reason],
              intentId: [intentId],
            }
          );
        }
        return failResult(mapped.code, mapped.message);
      }

      // Resolver failed or returned indeterminate payload -> never delete potentially valid file!
      if (isDefiniteRollback) {
        return failResult(
          mapped.code,
          `${mapped.message} Cleanup authorization could not be completed due to a transient error; use recovery to check and clean up the upload.`,
          {
            recovery: ["cleanup_pending"],
            intentId: [intentId],
          }
        );
      }

      return failResult(
        "ATTACHMENT_REGISTRATION_INDETERMINATE",
        "The receipt upload outcome could not be confirmed due to a transient error. Refresh expense details or run upload recovery to verify whether it was saved.",
        {
          recovery: ["indeterminate_registration"],
          intentId: [intentId],
          expenseId: [cleanExpenseId],
        }
      );
    }

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(parsedReg?.success),
        isReplay: Boolean(parsedReg?.is_replay),
        intentId: parsedReg?.intent_id ?? intentId,
        attachmentId: parsedReg!.attachment_id!,
        expenseId: parsedReg!.expense_id!,
        storagePath: parsedReg!.storage_path!,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    if (supabase && orgId && intentId && uploadConfirmed) {
      try {
        const resolveRes = await supabase.rpc("resolve_expense_attachment_upload_intent", {
          p_org_id: orgId,
          p_intent_id: intentId,
          p_resolution_mode: "authorize_cleanup_uploaded",
        });
        const resolved = resolveRes?.data as {
          resolved?: boolean;
          registered?: boolean;
          cleanup_authorized?: boolean;
          attachment_id?: string;
          expense_id?: string;
          storage_path?: string;
        } | null;

        if (
          resolved?.resolved === true &&
          resolved.registered === true &&
          typeof resolved.attachment_id === "string" &&
          typeof resolved.expense_id === "string" &&
          typeof resolved.storage_path === "string"
        ) {
          revalidateExpenseRoutes(slug);
          return {
            success: true,
            data: {
              success: true,
              intentId,
              attachmentId: resolved.attachment_id,
              expenseId: resolved.expense_id,
              storagePath: resolved.storage_path,
            },
          };
        }

        if (
          resolved?.resolved === true &&
          resolved.cleanup_authorized === true &&
          typeof resolved.storage_path === "string"
        ) {
          const cleanup = await compensateAuthorizedStorageObject(
            supabase,
            orgId,
            intentId,
            resolved.storage_path
          );
          if (!cleanup.ok) {
            return failResult(
              mapped.code,
              `${mapped.message} Automatic cleanup also failed (${cleanup.reason}).`,
              { storageCleanup: [cleanup.reason], intentId: [intentId] }
            );
          }
        }
      } catch {
        return failResult(
          "ATTACHMENT_REGISTRATION_INDETERMINATE",
          "Upload registration state could not be verified. Check expense details or run upload recovery.",
          { recovery: ["indeterminate_registration"], intentId: [intentId] }
        );
      }
    }
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 12b. Recover Pending / Expired / Interrupted Expense Attachment Upload Intent
// ============================================================================
export async function recoverExpenseAttachmentUploadAction(
  slug: string,
  intentId: string
): Promise<ActionResult<RecoverExpenseAttachmentUploadResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:create", "expenses:update"],
      "Insufficient permissions to recover expense attachment uploads.",
      true
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const uuidErr = validateUuidParam(intentId, "intentId");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { intentId: [uuidErr] });
    }
    const cleanIntentId = intentId.trim().toLowerCase();
    const orgId = context.organization.id;

    const supabase = await createClient();
    const { data: resData, error: resErr } = await supabase.rpc(
      "resolve_expense_attachment_upload_intent",
      {
        p_org_id: orgId,
        p_intent_id: cleanIntentId,
        p_resolution_mode: "authorize_cleanup_expired",
      }
    );

    if (resErr || !resData) {
      const mapped = resErr
        ? mapActionError(resErr)
        : {
            code: "INVALID_ATTACHMENT",
            message: "Unable to resolve upload intent state.",
          };
      return failResult(mapped.code, mapped.message, { intentId: [cleanIntentId] });
    }

    const resolved = resData as {
      resolved?: boolean;
      status?: string;
      registered?: boolean;
      cleanup_authorized?: boolean;
      attachment_id?: string;
      expense_id?: string;
      storage_path?: string;
    };

    if (resolved.registered === true) {
      revalidateExpenseRoutes(slug);
      return {
        success: true,
        data: {
          outcome: "registered",
          intentId: cleanIntentId,
          attachmentId: resolved.attachment_id,
          expenseId: resolved.expense_id,
        },
      };
    }

    if (resolved.status === "cleaned_up") {
      revalidateExpenseRoutes(slug);
      return {
        success: true,
        data: {
          outcome: "cleaned_up",
          intentId: cleanIntentId,
        },
      };
    }

    if (resolved.cleanup_authorized === true && typeof resolved.storage_path === "string") {
      const cleanup = await compensateAuthorizedStorageObject(
        supabase,
        orgId,
        cleanIntentId,
        resolved.storage_path
      );
      if (!cleanup.ok) {
        return failResult(
          "STORAGE_ERROR",
          `Recovery cleanup could not remove the temporary storage object: ${cleanup.reason}`,
          { storageCleanup: [cleanup.reason], intentId: [cleanIntentId] }
        );
      }

      revalidateExpenseRoutes(slug);
      return {
        success: true,
        data: {
          outcome: "cleaned_up",
          intentId: cleanIntentId,
        },
      };
    }

    return failResult(
      "ATTACHMENT_UPLOAD_INDETERMINATE",
      "Upload intent remains unresolved; retry recovery after the active upload window completes.",
      { intentId: [cleanIntentId] }
    );
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 13. Delete Expense Attachment (Two-Phase Storage-Safe Lifecycle) (T054, FR-032)
// ============================================================================
export async function deleteExpenseAttachmentAction(
  slug: string,
  attachmentId: string
): Promise<ActionResult<DeleteExpenseAttachmentResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:update"],
      "Insufficient permissions to remove expense attachments."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const uuidErr = validateUuidParam(attachmentId, "attachmentId");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { attachmentId: [uuidErr] });
    }
    const cleanAttachmentId = attachmentId.trim().toLowerCase();

    const supabase = await createClient();

    // Phase 1: Lock parent expense, enforce active parent (or allow pending-cleanup retry),
    // and mark deletion_requested_at WITHOUT destroying metadata before Storage deletion.
    const { data: beginData, error: beginErr } = await supabase.rpc(
      "begin_expense_attachment_delete",
      {
        p_org_id: context.organization.id,
        p_attachment_id: cleanAttachmentId,
      }
    );

    if (beginErr || !beginData) {
      const mapped = beginErr
        ? mapActionError(beginErr)
        : {
            code: "INVALID_ATTACHMENT",
            message: "Unable to initiate expense attachment removal.",
          };
      return failResult(mapped.code, mapped.message);
    }

    const began = beginData as {
      success: boolean;
      attachment_id: string;
      expense_id: string;
      storage_path: string;
    };

    const expectedPrefix = `${context.organization.id.toLowerCase()}/${began.expense_id.toLowerCase()}/`;
    if (
      typeof began.storage_path !== "string" ||
      !began.storage_path.startsWith(expectedPrefix)
    ) {
      try {
        await supabase.rpc("abort_expense_attachment_delete", {
          p_org_id: context.organization.id,
          p_attachment_id: cleanAttachmentId,
        });
      } catch {
        // Metadata row remains intact with storage_path reference if rollback RPC fails
      }
      return failResult(
        "INVALID_ATTACHMENT",
        "Attachment storage path failed tenant validation."
      );
    }

    // Helper to restore deletion_requested_at = NULL ONLY when Storage object was not deleted
    const tryAbortPendingDelete = async (): Promise<string | null> => {
      try {
        const abortRes = await supabase.rpc("abort_expense_attachment_delete", {
          p_org_id: context.organization.id,
          p_attachment_id: cleanAttachmentId,
        });
        if (abortRes?.error) {
          return abortRes.error.message || "Failed to clear pending deletion marker.";
        }
        return null;
      } catch (err: unknown) {
        return err instanceof Error && err.message
          ? err.message
          : "Failed to clear pending deletion marker.";
      }
    };

    // Phase 2: Attempt Storage deletion while metadata row still exists for RLS & recovery
    let removeErrMessage: string | null = null;
    let storageRmData: Array<{ name?: string }> | null | undefined = undefined;
    try {
      const rmRes = await supabase.storage
        .from(EXPENSE_ATTACHMENTS_BUCKET)
        .remove([began.storage_path]);
      storageRmData = rmRes?.data;
      if (rmRes?.error) {
        removeErrMessage =
          rmRes.error.message || "Failed to remove attachment file from storage.";
      }
    } catch (err: unknown) {
      removeErrMessage =
        err instanceof Error && err.message
          ? err.message
          : "Failed to remove attachment file from storage.";
    }

    if (removeErrMessage) {
      const abortErr = await tryAbortPendingDelete();
      return failResult(
        "STORAGE_ERROR",
        abortErr
          ? `${removeErrMessage} Metadata remains preserved for recovery (${abortErr}).`
          : removeErrMessage,
        abortErr ? { recovery: [abortErr] } : undefined
      );
    }

    // Also inspect returned Storage deletion payload (if an explicit non-matching non-empty
    // payload or empty list arrived, finalize RPC still checks storage.objects authoritatively).
    const storageConfirmedRemovedEntry =
      Array.isArray(storageRmData) &&
      storageRmData.some(
        (entry) =>
          typeof entry?.name === "string" &&
          (entry.name === began.storage_path || began.storage_path.endsWith(`/${entry.name}`))
      );
    if (
      Array.isArray(storageRmData) &&
      storageRmData.length > 0 &&
      !storageConfirmedRemovedEntry
    ) {
      const abortErr = await tryAbortPendingDelete();
      return failResult(
        "STORAGE_ERROR",
        abortErr
          ? `Storage remove response did not confirm deletion of target object. Metadata preserved (${abortErr}).`
          : "Storage remove response did not confirm deletion of target object. Original attachment preserved.",
        abortErr ? { recovery: [abortErr] } : undefined
      );
    }

    // Phase 3: Finalize DB metadata deletion ONLY if PostgreSQL confirms Storage object is gone.
    let finData: unknown = null;
    let finErr: unknown = null;
    try {
      const finRes = await supabase.rpc("finalize_expense_attachment_delete", {
        p_org_id: context.organization.id,
        p_attachment_id: cleanAttachmentId,
      });
      finData = finRes?.data ?? null;
      finErr = finRes?.error ?? null;
    } catch (err: unknown) {
      finErr = err;
    }

    if (finErr || !finData) {
      const mapped = finErr
        ? mapActionError(finErr)
        : {
            code: "DELETE_FINALIZATION_FAILED",
            message: "Failed to finalize expense attachment metadata removal.",
          };

      const rawMsg =
        finErr && typeof finErr === "object" && "message" in finErr
          ? String((finErr as { message?: unknown }).message ?? "")
          : "";

      // If finalize failed because Storage object still exists (e.g., Storage RLS blocked
      // deletion after parent transitioned to voided/corrected, or empty remove result),
      // restore deletion_requested_at = NULL so the attachment stays intact & read-only.
      if (
        mapped.code === "EXPENSE_VOIDED" ||
        mapped.code === "EXPENSE_NOT_ACTIVE" ||
        rawMsg.includes("ATTACHMENT_STORAGE_DELETE_INCOMPLETE")
      ) {
        const abortErr = await tryAbortPendingDelete();
        return failResult(
          mapped.code,
          abortErr ? `${mapped.message} (${abortErr})` : mapped.message,
          abortErr ? { recovery: [abortErr] } : undefined
        );
      }

      // Otherwise Storage deletion already ran; keep deletion_requested_at set so retry
      // can safely complete DB cleanup without masking the partial state.
      const failureCode =
        mapped.code === "DATABASE_OPERATION_FAILED"
          ? "DELETE_FINALIZATION_FAILED"
          : mapped.code;
      return failResult(
        failureCode,
        `${mapped.message} Storage object removal ran, but database metadata finalization failed. Retry removal to finish cleanup.`,
        { deletionState: ["pending_finalization"] }
      );
    }

    const finParsed = finData as {
      success: boolean;
      attachment_id: string;
      storage_path: string;
    };

    revalidateExpenseRoutes(slug);
    return {
      success: true,
      data: {
        success: Boolean(finParsed.success),
        attachmentId: finParsed.attachment_id,
        storagePath: finParsed.storage_path,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}

// ============================================================================
// 14. Get 60s Signed Download URL for Expense Attachment (T054, FR-032, NFR-006)
// ============================================================================
export async function getExpenseAttachmentDownloadUrlAction(
  slug: string,
  attachmentId: string
): Promise<ActionResult<AttachmentDownloadUrlResult>> {
  try {
    const auth = await authorizeExpenseAction(
      slug,
      ["expenses:read"],
      "Insufficient permissions to download expense attachments."
    );
    if (!auth.ok) return auth.failure;
    const { context } = auth;

    const uuidErr = validateUuidParam(attachmentId, "attachmentId");
    if (uuidErr) {
      return failResult("VALIDATION_ERROR", uuidErr, { attachmentId: [uuidErr] });
    }
    const cleanAttachmentId = attachmentId.trim().toLowerCase();

    const supabase = await createClient();
    const { data: attRow, error: attErr } = await supabase
      .from("expense_attachments")
      .select("id, organization_id, expense_id, storage_path, file_name, mime_type")
      .eq("organization_id", context.organization.id)
      .eq("id", cleanAttachmentId)
      .maybeSingle();

    if (attErr) {
      const mapped = mapActionError(attErr);
      return failResult(mapped.code, mapped.message);
    }

    if (!attRow) {
      return failResult(
        "INVALID_ATTACHMENT",
        "Expense attachment was not found in this organization."
      );
    }

    const expectedPrefix = `${context.organization.id.toLowerCase()}/${attRow.expense_id.toLowerCase()}/`;
    if (!attRow.storage_path.startsWith(expectedPrefix)) {
      return failResult(
        "FORBIDDEN",
        "Unauthorized attachment storage path: folder prefix mismatch."
      );
    }

    const { data: signedData, error: signedErr } = await supabase.storage
      .from(EXPENSE_ATTACHMENTS_BUCKET)
      .createSignedUrl(attRow.storage_path, SIGNED_URL_EXPIRES_SECONDS);

    if (signedErr || !signedData?.signedUrl) {
      return failResult(
        "STORAGE_ERROR",
        signedErr?.message || "Failed to generate attachment download link."
      );
    }

    return {
      success: true,
      data: {
        attachmentId: attRow.id,
        fileName: attRow.file_name,
        mimeType: attRow.mime_type as ExpenseAttachmentMimeType,
        signedUrl: signedData.signedUrl,
        expiresInSeconds: SIGNED_URL_EXPIRES_SECONDS,
      },
    };
  } catch (err: unknown) {
    const mapped = mapActionError(err);
    return failResult(mapped.code, mapped.message);
  }
}
