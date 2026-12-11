import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as authContext from "@/lib/auth/context";
import * as supabaseServer from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import {
  archiveExpenseCategoryAction,
  correctPaidExpenseAction,
  createExpenseAction,
  createExpenseCategoryAction,
  deleteExpenseAttachmentAction,
  getExpenseAttachmentDownloadUrlAction,
  getExpenseCategoriesAction,
  getExpenseDetailAction,
  getExpensesAction,
  markExpensePaidAction,
  recoverExpenseAttachmentUploadAction,
  updateExpenseAction,
  updateExpenseCategoryAction,
  uploadExpenseAttachmentAction,
  voidExpenseAction,
} from "@/actions/expense-actions";
import type { TenantContext } from "@/types/auth";

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
}));

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const MEMBERSHIP_ID = "33333333-3333-4333-8333-333333333333";
const CATEGORY_ID = "44444444-4444-4444-8444-444444444444";
const EXPENSE_ID = "55555555-5555-4555-8555-555555555555";
const REPLACEMENT_ID = "66666666-6666-4666-8666-666666666666";
const ATTACHMENT_ID = "77777777-7777-4777-8777-777777777777";
const INTENT_ID = "99999999-9999-4999-8999-999999999999";
const IDEMPOTENCY_KEY = "88888888-8888-4888-8888-888888888888";
const SLUG = "demo-store";

async function buildRealTenantContext(options?: {
  role?: "owner" | "admin" | "manager" | "cashier";
  permissions?: string[];
  currency?: string;
  timezone?: string;
}): Promise<TenantContext> {
  const role = options?.role ?? "owner";
  const currency = options?.currency ?? "USD";
  const timezone = options?.timezone ?? "America/New_York";
  const permissions = options?.permissions ?? [
    "expenses:read",
    "expenses:create",
    "expenses:update",
    "expenses:pay",
    "expenses:void",
    "expense_categories:read",
    "expense_categories:manage",
  ];

  const mockDiClient = {
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: USER_ID,
            email: "owner@example.com",
            email_confirmed_at: "2026-11-01T00:00:00Z",
          },
        },
        error: null,
      }),
    },
    from: (table: string) => {
      if (table === "organizations") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: ORG_ID,
                    name: "Demo Store",
                    slug: SLUG,
                    business_type: "Retail",
                    country: "US",
                    currency,
                    timezone,
                    is_active: true,
                  },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === "organization_memberships") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: MEMBERSHIP_ID,
                      organization_id: ORG_ID,
                      user_id: USER_ID,
                      role,
                      status: "active",
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === "permissions") {
        return {
          select: async () => ({
            data: permissions.map((id) => ({ id })),
            error: null,
          }),
        };
      }
      if (table === "role_permissions") {
        return {
          select: () => ({
            eq: async () => ({
              data: permissions.map((permission_id) => ({ permission_id })),
              error: null,
            }),
          }),
        };
      }
      return {};
    },
  } as unknown as SupabaseClient;

  const res = await authContext.resolveTenantContext(SLUG, {
    supabaseClient: mockDiClient,
    getUserActiveOrganizations: async () => [
      {
        id: ORG_ID,
        name: "Demo Store",
        slug: SLUG,
        businessType: "Retail",
        country: "US",
        currency,
        timezone,
        isActive: true,
        role,
      },
    ],
  });
  if (!res.ok) {
    throw new Error(`Failed to resolve test tenant context: ${res.error}`);
  }
  return res.context;
}

describe("Phase 7 (T053 & T054) Expense Server Actions Unit Tests", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("denies category & expense mutations cleanly when unauthenticated or lacking permissions", async () => {
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
      ok: false,
      error: "unauthenticated",
    });
    const unauthRes = await getExpenseCategoriesAction(SLUG);
    expect(unauthRes.success).toBe(false);
    if (!unauthRes.success) expect(unauthRes.error.code).toBe("UNAUTHENTICATED");

    const cashierCtx = await buildRealTenantContext({
      role: "cashier",
      permissions: ["sales:create"],
    });
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: cashierCtx,
    });

    const catRes = await getExpenseCategoriesAction(SLUG);
    expect(catRes.success).toBe(false);
    if (!catRes.success) expect(catRes.error.code).toBe("FORBIDDEN");

    const listRes = await getExpensesAction(SLUG, {});
    expect(listRes.success).toBe(false);
    if (!listRes.success) expect(listRes.error.code).toBe("FORBIDDEN");

    const createRes = await createExpenseAction(SLUG, {});
    expect(createRes.success).toBe(false);
    if (!createRes.success) expect(createRes.error.code).toBe("FORBIDDEN");

    const uploadRes = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, new FormData());
    expect(uploadRes.success).toBe(false);
    if (!uploadRes.success) expect(uploadRes.error.code).toBe("FORBIDDEN");
  });

  it("seeds default expense categories idempotently only when organization has zero categories", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const rpcSpy = vi.fn(async () => ({
      data: { success: true, inserted_count: 8 },
      error: null,
    }));

    const orderChain = {
      order: vi.fn(() => ({
        order: vi.fn(() => ({
          order: vi.fn(async () => ({
            data: [
              {
                id: CATEGORY_ID,
                organization_id: ORG_ID,
                name: "Rent & Utilities",
                description: null,
                status: "active",
                is_system_default: true,
                created_by: USER_ID,
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            ],
            error: null,
          })),
        })),
      })),
    };

    const mockSupabase = {
      rpc: rpcSpy,
      from: vi.fn(() => ({
        select: vi.fn((_cols: string, opts?: { count?: string; head?: boolean }) => {
          if (opts?.head) {
            return {
              eq: vi.fn(async () => ({ count: 0, error: null })),
            };
          }
          return {
            eq: vi.fn(() => ({
              eq: vi.fn(() => orderChain),
            })),
          };
        }),
      })),
    } as unknown as SupabaseClient;

    vi.mocked(supabaseServer.createClient).mockResolvedValue(mockSupabase);

    const res = await getExpenseCategoriesAction(SLUG, false);
    expect(res.success).toBe(true);
    expect(rpcSpy).toHaveBeenCalledWith("seed_default_expense_categories", {
      p_org_id: ORG_ID,
    });
    if (res.success) {
      expect(res.data).toHaveLength(1);
      expect(res.data[0]?.name).toBe("Rent & Utilities");
      expect(res.data[0]?.isSystemDefault).toBe(true);
    }
  });

  it("handles create, update, and archive category RPCs using server-verified org_id", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const rpcSpy = vi
      .fn()
      .mockResolvedValueOnce({
        data: { success: true, category_id: CATEGORY_ID, name: "Office Pantry", status: "active" },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { success: true, category_id: CATEGORY_ID, name: "Office Supplies", status: "active" },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { success: true, category_id: CATEGORY_ID, status: "archived", is_noop: false },
        error: null,
      });

    vi.mocked(supabaseServer.createClient).mockResolvedValue({
      rpc: rpcSpy,
    } as unknown as SupabaseClient);

    const created = await createExpenseCategoryAction(SLUG, {
      name: "  Office Pantry  ",
      description: "Coffee & water",
    });
    expect(created.success).toBe(true);
    expect(rpcSpy).toHaveBeenNthCalledWith(1, "create_expense_category", {
      p_org_id: ORG_ID,
      p_name: "Office Pantry",
      p_description: "Coffee & water",
    });

    const updated = await updateExpenseCategoryAction(SLUG, {
      categoryId: CATEGORY_ID,
      name: "Office Supplies",
      description: null,
    });
    expect(updated.success).toBe(true);
    expect(rpcSpy).toHaveBeenNthCalledWith(2, "update_expense_category", {
      p_org_id: ORG_ID,
      p_category_id: CATEGORY_ID,
      p_name: "Office Supplies",
      p_description: null,
    });

    const archived = await archiveExpenseCategoryAction(SLUG, CATEGORY_ID);
    expect(archived.success).toBe(true);
    if (archived.success) {
      expect(archived.data.status).toBe("archived");
      expect(archived.data.isNoop).toBe(false);
    }
    expect(revalidatePath).toHaveBeenCalledWith(`/${SLUG}/expenses`);
  });

  it("validates createExpenseAction against authoritative currency exponent and forwards p_is_paid", async () => {
    const jpyCtx = await buildRealTenantContext({ currency: "JPY" });
    const usdCtx = await buildRealTenantContext({ currency: "USD" });

    vi.spyOn(authContext, "resolveTenantContext")
      .mockResolvedValueOnce({ ok: true, context: jpyCtx })
      .mockResolvedValueOnce({ ok: true, context: usdCtx });

    const badCurrencyRes = await createExpenseAction(SLUG, {
      categoryId: CATEGORY_ID,
      title: "Freight",
      netAmount: 100.5, // JPY requires 0 decimal places
      taxAmount: 0,
      expenseDate: "2026-12-08",
      paymentStatus: "unpaid",
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(badCurrencyRes.success).toBe(false);
    if (!badCurrencyRes.success) {
      expect(badCurrencyRes.error.code).toBe("VALIDATION_ERROR");
    }

    const rpcSpy = vi.fn(async () => ({
      data: {
        success: true,
        is_replay: false,
        expense_id: EXPENSE_ID,
        expense_number: "EXP-20261208-0001",
        lifecycle_status: "active",
        payment_status: "paid",
        total_amount: "110.0000",
        currency: "USD",
      },
      error: null,
    }));
    vi.mocked(supabaseServer.createClient).mockResolvedValue({
      rpc: rpcSpy,
    } as unknown as SupabaseClient);

    const okRes = await createExpenseAction(SLUG, {
      categoryId: CATEGORY_ID,
      title: "Internet Fiber",
      payeeName: "ISP Corp",
      netAmount: 100,
      taxAmount: 10,
      expenseDate: "2026-12-08",
      paymentStatus: "paid",
      paymentDate: "2026-12-08",
      paymentMethod: "card",
      referenceNo: "AUTH-991",
      idempotencyKey: IDEMPOTENCY_KEY,
    });

    expect(okRes.success).toBe(true);
    if (okRes.success) {
      expect(okRes.data.expenseNumber).toBe("EXP-20261208-0001");
      expect(okRes.data.paymentStatus).toBe("paid");
      expect(okRes.data.totalAmount).toBe(110);
    }
    expect(rpcSpy).toHaveBeenCalledWith(
      "create_expense",
      expect.objectContaining({
        p_org_id: ORG_ID,
        p_payment_status: "paid",
        p_payment_method: "card",
        p_reference_no: "AUTH-991",
      })
    );
  });

  it("maps update, markPaid, void, and correctPaid RPC errors & success payloads cleanly", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const rpcSpy = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: {
          code: "P0084",
          message: "PAID_EXPENSE_AMOUNT_LOCKED: Cannot modify amounts or expense date",
        },
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          is_replay: false,
          expense_id: EXPENSE_ID,
          expense_number: "EXP-20261208-0001",
          payment_status: "paid",
          paid_at: "2026-12-08T10:00:00Z",
          paid_by: USER_ID,
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: null,
        error: {
          code: "P0087",
          message: "PAID_EXPENSE_CANNOT_VOID: Paid expenses cannot be voided directly",
        },
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          is_replay: false,
          original_expense_id: EXPENSE_ID,
          replacement_expense_id: REPLACEMENT_ID,
          replacement_expense_number: "EXP-20261208-0002",
          total_amount: "135.0000",
        },
        error: null,
      });

    vi.mocked(supabaseServer.createClient).mockResolvedValue({
      rpc: rpcSpy,
    } as unknown as SupabaseClient);

    const updErr = await updateExpenseAction(SLUG, {
      expenseId: EXPENSE_ID,
      categoryId: CATEGORY_ID,
      title: "Updated",
      netAmount: 120,
      taxAmount: 10,
      expenseDate: "2026-12-08",
    });
    expect(updErr.success).toBe(false);
    if (!updErr.success) {
      expect(updErr.error.code).toBe("PAID_EXPENSE_AMOUNT_LOCKED");
    }

    const paidOk = await markExpensePaidAction(SLUG, {
      expenseId: EXPENSE_ID,
      paymentDate: "2026-12-08",
      paymentMethod: "bank_transfer",
      referenceNo: "WT-778",
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(paidOk.success).toBe(true);
    if (paidOk.success) {
      expect(paidOk.data.paymentStatus).toBe("paid");
    }

    const voidBlocked = await voidExpenseAction(SLUG, {
      expenseId: EXPENSE_ID,
      reason: "Entered wrong vendor",
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(voidBlocked.success).toBe(false);
    if (!voidBlocked.success) {
      expect(voidBlocked.error.code).toBe("PAID_EXPENSE_VOID_BLOCKED");
    }

    const corrected = await correctPaidExpenseAction(SLUG, {
      expenseId: EXPENSE_ID,
      reason: "Overstated freight tax amount",
      categoryId: CATEGORY_ID,
      title: "Corrected Freight",
      netAmount: 125,
      taxAmount: 10,
      expenseDate: "2026-12-08",
      paymentDate: "2026-12-08",
      paymentMethod: "bank_transfer",
      referenceNo: "WT-778",
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(corrected.success).toBe(true);
    if (corrected.success) {
      expect(corrected.data.replacementExpenseId).toBe(REPLACEMENT_ID);
      expect(corrected.data.replacementExpenseNumber).toBe("EXP-20261208-0002");
      expect(corrected.data.totalAmount).toBe(135);
    }
  });

  it("queries paginated expenses and expense detail with attachmentCount and linked references", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const rangeSpy = vi.fn(async () => ({
      data: [
        {
          id: EXPENSE_ID,
          expense_number: "EXP-20261208-0001",
          category_id: CATEGORY_ID,
          title: "Warehouse Power",
          payee_name: "GridCo",
          net_amount: "200.0000",
          tax_amount: "20.0000",
          total_amount: "220.0000",
          currency: "USD",
          expense_date: "2026-12-08",
          lifecycle_status: "active",
          payment_status: "unpaid",
          payment_date: null,
          payment_method: null,
          reference_no: null,
          supersedes_expense_id: null,
          corrected_by_expense_id: null,
          created_at: "2026-12-08T10:00:00Z",
          category: { name: "Rent & Utilities", status: "active" },
          expense_attachments: [{ count: 2 }],
        },
      ],
      error: null,
      count: 1,
    }));

    const listChain = {
      eq: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      lte: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: rangeSpy,
    };

    vi.mocked(supabaseServer.createClient).mockResolvedValue({
      from: vi.fn(() => ({
        select: vi.fn(() => listChain),
      })),
    } as unknown as SupabaseClient);

    const listRes = await getExpensesAction(SLUG, {
      search: "Grid",
      lifecycleStatus: "active",
      paymentStatus: "unpaid",
      page: 1,
      pageSize: 20,
    });
    expect(listRes.success).toBe(true);
    if (listRes.success) {
      expect(listRes.data.totalCount).toBe(1);
      expect(listRes.data.items[0]?.attachmentCount).toBe(2);
      expect(listRes.data.items[0]?.totalAmount).toBe(220);
    }

    const mockDetailClient = {
      from: vi.fn((table: string) => {
        if (table === "expenses") {
          return {
            select: vi.fn((cols: string) => {
              if (cols.includes("supersedes_expense_id")) {
                return {
                  eq: vi.fn(() => ({
                    eq: vi.fn(() => ({
                      maybeSingle: async () => ({
                        data: {
                          id: REPLACEMENT_ID,
                          organization_id: ORG_ID,
                          expense_number: "EXP-20261208-0002",
                          category_id: CATEGORY_ID,
                          title: "Corrected Grid Bill",
                          description: "Updated meter",
                          payee_name: "GridCo",
                          net_amount: "180.0000",
                          tax_amount: "18.0000",
                          total_amount: "198.0000",
                          currency: "USD",
                          expense_date: "2026-12-08",
                          lifecycle_status: "active",
                          payment_status: "paid",
                          payment_date: "2026-12-08",
                          payment_method: "bank_transfer",
                          reference_no: "WT-1",
                          paid_at: "2026-12-08T11:00:00Z",
                          paid_by: USER_ID,
                          voided_at: null,
                          voided_by: null,
                          void_reason: null,
                          supersedes_expense_id: EXPENSE_ID,
                          corrected_by_expense_id: null,
                          correction_reason: "Meter read error",
                          created_by: USER_ID,
                          updated_by: null,
                          created_at: "2026-12-08T11:00:00Z",
                          updated_at: "2026-12-08T11:00:00Z",
                          category: { name: "Rent & Utilities", status: "active" },
                        },
                        error: null,
                      }),
                    })),
                  })),
                };
              }
              return {
                eq: vi.fn(() => ({
                  in: vi.fn(async () => ({
                    data: [
                      {
                        id: EXPENSE_ID,
                        expense_number: "EXP-20261208-0001",
                        lifecycle_status: "corrected",
                        total_amount: "220.0000",
                      },
                    ],
                    error: null,
                  })),
                })),
              };
            }),
          };
        }

        if (table === "expense_attachments") {
          return {
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn(() => ({
                  order: vi.fn(async () => ({
                    data: [
                      {
                        id: ATTACHMENT_ID,
                        organization_id: ORG_ID,
                        expense_id: REPLACEMENT_ID,
                        storage_path: `${ORG_ID}/${REPLACEMENT_ID}/abc-receipt.pdf`,
                        file_name: "receipt.pdf",
                        mime_type: "application/pdf",
                        file_size: 4096,
                        uploaded_by: USER_ID,
                        created_at: "2026-12-08T11:05:00Z",
                      },
                    ],
                    error: null,
                  })),
                })),
              })),
            })),
          };
        }

        return {};
      }),
    } as unknown as SupabaseClient;

    vi.mocked(supabaseServer.createClient).mockResolvedValue(mockDetailClient);

    const detailRes = await getExpenseDetailAction(SLUG, REPLACEMENT_ID);
    expect(detailRes.success).toBe(true);
    if (detailRes.success) {
      expect(detailRes.data.expense.expenseNumber).toBe("EXP-20261208-0002");
      expect(detailRes.data.supersedesExpense?.expenseNumber).toBe("EXP-20261208-0001");
      expect(detailRes.data.attachments).toHaveLength(1);
    }
  });

  function buildPdfFormData(name = "utility bill (dec).pdf"): FormData {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const pdfFile = new File([pdfBytes], name, { type: "application/pdf" });
    if (typeof pdfFile.arrayBuffer !== "function") {
      Object.defineProperty(pdfFile, "arrayBuffer", {
        value: async () => pdfBytes.buffer,
      });
    }
    const form = new FormData();
    form.set("file", pdfFile);
    return form;
  }

  it("validates attachment upload success and compensates cleanly across RPC errors/rejections & Storage failures", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const badForm = new FormData();
    badForm.set("file", new File(["hello"], "notes.txt", { type: "text/plain" }));
    const badMime = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, badForm);
    expect(badMime.success).toBe(false);
    if (!badMime.success) expect(badMime.error.code).toBe("INVALID_ATTACHMENT");

    const makeUploadSupabase = (opts: {
      uploadFn: ReturnType<typeof vi.fn>;
      removeFn: ReturnType<typeof vi.fn>;
      rpcFn: ReturnType<typeof vi.fn>;
    }) =>
      ({
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: async () => ({
                  data: { id: EXPENSE_ID, lifecycle_status: "active" },
                  error: null,
                }),
              })),
            })),
          })),
        })),
        storage: {
          from: vi.fn(() => ({
            upload: opts.uploadFn,
            remove: opts.removeFn,
          })),
        },
        rpc: opts.rpcFn,
      }) as unknown as SupabaseClient;

    // Case 1: Successful intent -> upload -> registration -> cleanup never called
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn(async () => ({ data: [], error: null }));
      const rpcSpy = vi.fn(async (fnName: string, params: Record<string, unknown>) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return {
            data: {
              success: true,
              intent_id: INTENT_ID,
              status: "pending_upload",
              storage_path: params.p_storage_path,
            },
            error: null,
          };
        }
        return {
          data: {
            success: true,
            is_replay: false,
            intent_id: INTENT_ID,
            attachment_id: ATTACHMENT_ID,
            expense_id: EXPENSE_ID,
            storage_path: params.p_storage_path,
          },
          error: null,
        };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const okRes = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(okRes.success).toBe(true);
      expect(removeSpy).not.toHaveBeenCalled();
      expect(rpcSpy).toHaveBeenNthCalledWith(
        1,
        "create_expense_attachment_upload_intent",
        expect.objectContaining({ p_org_id: ORG_ID, p_expense_id: EXPENSE_ID })
      );
      expect(rpcSpy).toHaveBeenNthCalledWith(
        2,
        "register_expense_attachment_with_intent",
        expect.objectContaining({ p_org_id: ORG_ID, p_intent_id: INTENT_ID })
      );
      if (okRes.success) {
        expect(okRes.data.intentId).toBe(INTENT_ID);
        expect(okRes.data.attachmentId).toBe(ATTACHMENT_ID);
        expect(okRes.data.storagePath).toMatch(new RegExp(`^${ORG_ID}/${EXPENSE_ID}/.+\\.pdf$`));
      }
    }

    // Case 2: Successful upload + definite RPC error (23514) -> resolver authorizes cleanup -> Storage remove + complete_cleanup
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn(async (paths: string[]) => ({
        data: paths.map((name) => ({ name })),
        error: null,
      }));
      const rpcSpy = vi.fn(async (fnName: string, params: Record<string, unknown>) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return {
            data: null,
            error: { code: "23514", message: "INVALID_ATTACHMENT: Attachment validation failed" },
          };
        }
        if (fnName === "resolve_expense_attachment_upload_intent") {
          return {
            data: {
              resolved: true,
              status: "cleanup_authorized",
              registered: false,
              cleanup_authorized: true,
              storage_path: (uploadSpy.mock.calls[0] as unknown[] | undefined)?.[0] as string,
            },
            error: null,
          };
        }
        return { data: { success: true, intent_id: params.p_intent_id, status: "cleaned_up" }, error: null };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("CONSTRAINT_VIOLATION");
        expect(res.error.details?.storageCleanup).toBeUndefined();
      }
      const uploadedPath = (uploadSpy.mock.calls[0] as unknown[] | undefined)?.[0] as string;
      expect(removeSpy).toHaveBeenCalledWith([uploadedPath]);
      expect(rpcSpy).toHaveBeenCalledWith("complete_expense_attachment_upload_cleanup", {
        p_org_id: ORG_ID,
        p_intent_id: INTENT_ID,
      });
    }

    // Case 3: Successful upload + definite RPC error + Storage removal fails -> leaves intent in cleanup_authorized (never marks cleaned_up)
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn(async () => ({
        data: null,
        error: { message: "Bucket remove permission failure" },
      }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return {
            data: null,
            error: { code: "P0083", message: "EXPENSE_VOIDED" },
          };
        }
        if (fnName === "resolve_expense_attachment_upload_intent") {
          return {
            data: {
              resolved: true,
              status: "cleanup_authorized",
              registered: false,
              cleanup_authorized: true,
              storage_path: (uploadSpy.mock.calls[0] as unknown[] | undefined)?.[0] as string,
            },
            error: null,
          };
        }
        throw new Error("complete_expense_attachment_upload_cleanup must not be called on failed remove");
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("EXPENSE_VOIDED");
        expect(res.error.message).toContain("Bucket remove permission failure");
        expect(res.error.details?.storageCleanup?.[0]).toContain("Bucket remove permission failure");
        expect(res.error.details?.intentId).toEqual([INTENT_ID]);
      }
      expect(removeSpy).toHaveBeenCalledTimes(1);
    }

    // Case 4A: Ambiguous RPC rejection (socket reset / class 08) -> resolver authorizes cleanup -> compensates Storage & completes cleanup
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn(async (paths: string[]) => ({
        data: paths.map((name) => ({ name })),
        error: null,
      }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          throw new Error("RPC socket reset");
        }
        if (fnName === "resolve_expense_attachment_upload_intent") {
          return {
            data: {
              resolved: true,
              status: "cleanup_authorized",
              registered: false,
              cleanup_authorized: true,
              storage_path: (uploadSpy.mock.calls[0] as unknown[] | undefined)?.[0] as string,
            },
            error: null,
          };
        }
        return { data: { success: true, status: "cleaned_up" }, error: null };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      const uploadedPath = (uploadSpy.mock.calls[0] as unknown[] | undefined)?.[0] as string;
      expect(rpcSpy).toHaveBeenNthCalledWith(3, "resolve_expense_attachment_upload_intent", {
        p_org_id: ORG_ID,
        p_intent_id: INTENT_ID,
        p_resolution_mode: "authorize_cleanup_uploaded",
      });
      expect(removeSpy).toHaveBeenCalledWith([uploadedPath]);
      expect(rpcSpy).toHaveBeenCalledWith("complete_expense_attachment_upload_cleanup", {
        p_org_id: ORG_ID,
        p_intent_id: INTENT_ID,
      });
    }

    // Case 4B: Ambiguous RPC rejection (504 Gateway Timeout / no SQLSTATE) -> resolver confirms REGISTERED -> preserves Storage & succeeds
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn();
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return { data: null, error: { message: "504 Gateway Timeout" } };
        }
        return {
          data: {
            resolved: true,
            status: "registered",
            registered: true,
            cleanup_authorized: false,
            attachment_id: ATTACHMENT_ID,
            expense_id: EXPENSE_ID,
            storage_path: (uploadSpy.mock.calls[0] as unknown[] | undefined)?.[0] as string,
          },
          error: null,
        };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(true);
      expect(removeSpy).not.toHaveBeenCalled();
      if (res.success) {
        expect(res.data.attachmentId).toBe(ATTACHMENT_ID);
        expect(res.data.intentId).toBe(INTENT_ID);
      }
    }

    // Case 4C: SQLSTATE class 08 (08006 connection failure) + resolver fails -> INDETERMINATE (never treated as definite rollback, never deletes file)
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn();
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return { data: null, error: { code: "08006", message: "connection_failure" } };
        }
        return { data: null, error: { message: "Resolver unreachable" } };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      expect(removeSpy).not.toHaveBeenCalled();
      if (!res.success) {
        expect(res.error.code).toBe("ATTACHMENT_REGISTRATION_INDETERMINATE");
        expect(res.error.details?.recovery).toEqual(["indeterminate_registration"]);
        expect(res.error.details?.intentId).toEqual([INTENT_ID]);
      }
    }

    // Case 4D: Definite SQLSTATE (P0083) + resolver fails -> keeps P0083 and cleanup_pending without deleting
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn();
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return { data: null, error: { code: "P0083", message: "EXPENSE_VOIDED" } };
        }
        return { data: null, error: { message: "Temporary RPC failure" } };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      expect(removeSpy).not.toHaveBeenCalled();
      if (!res.success) {
        expect(res.error.code).toBe("EXPENSE_VOIDED");
        expect(res.error.details?.recovery).toEqual(["cleanup_pending"]);
        expect(res.error.details?.intentId).toEqual([INTENT_ID]);
      }
    }

    // Case 5: Storage compensation itself throws/rejects -> caught and accurately reported
    {
      const uploadSpy = vi.fn(async () => ({ data: { path: "ok" }, error: null }));
      const removeSpy = vi.fn(async () => {
        throw new Error("Storage service unavailable");
      });
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return {
            data: null,
            error: { code: "P0088", message: "EXPENSE_NOT_ACTIVE" },
          };
        }
        return {
          data: {
            resolved: true,
            status: "cleanup_authorized",
            registered: false,
            cleanup_authorized: true,
            storage_path: (uploadSpy.mock.calls[0] as unknown[] | undefined)?.[0] as string,
          },
          error: null,
        };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("EXPENSE_NOT_ACTIVE");
        expect(res.error.message).toContain("Storage service unavailable");
        expect(res.error.details?.storageCleanup?.[0]).toContain("Storage service unavailable");
      }
    }

    // Case 6A: Ambiguous Storage upload (thrown error / 504 / data === null) -> calls inspect ONLY, never cleanup_authorized, never remove
    for (const uploadMock of [
      vi.fn(async () => {
        throw new Error("Upload stream aborted");
      }),
      vi.fn(async () => ({ data: null, error: { statusCode: 504, message: "Gateway Timeout" } })),
      vi.fn(async () => ({ data: null, error: null })),
    ]) {
      const removeSpy = vi.fn();
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        return { data: { resolved: true, status: "pending_upload", registered: false }, error: null };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadMock, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("ATTACHMENT_UPLOAD_INDETERMINATE");
        expect(res.error.details?.intentId).toEqual([INTENT_ID]);
      }
      expect(rpcSpy).toHaveBeenNthCalledWith(2, "resolve_expense_attachment_upload_intent", {
        p_org_id: ORG_ID,
        p_intent_id: INTENT_ID,
        p_resolution_mode: "inspect",
      });
      expect(rpcSpy).toHaveBeenCalledTimes(2);
      expect(removeSpy).not.toHaveBeenCalled();
    }

    // Case 6B: Definite Storage 4xx rejection (HTTP 413) -> closes intent cleanly without blind remove
    {
      const uploadSpy = vi.fn(async () => ({
        data: null,
        error: { statusCode: 413, message: "Payload too large" },
      }));
      const removeSpy = vi.fn();
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        return {
          data: {
            resolved: true,
            status: "cleaned_up",
            registered: false,
            cleanup_authorized: false,
          },
          error: null,
        };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: uploadSpy, removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("INVALID_ATTACHMENT");
      expect(rpcSpy).toHaveBeenNthCalledWith(2, "resolve_expense_attachment_upload_intent", {
        p_org_id: ORG_ID,
        p_intent_id: INTENT_ID,
        p_resolution_mode: "authorize_cleanup_uploaded",
      });
      expect(removeSpy).not.toHaveBeenCalled();
    }

    // Case 6C: recoverExpenseAttachmentUploadAction handles deferred TTL, registered, cleaned_up, and cleanup execution
    {
      const recoveryPath = `${ORG_ID}/${EXPENSE_ID}/orphan.pdf`;
      const removeSpy = vi.fn(async () => ({ data: [{ name: recoveryPath }], error: null }));
      let phase = 0;
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "resolve_expense_attachment_upload_intent") {
          phase += 1;
          if (phase === 1) {
            return {
              data: null,
              error: { code: "P0085", message: "UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED" },
            };
          }
          if (phase === 2) {
            return {
              data: {
                resolved: true,
                status: "registered",
                registered: true,
                cleanup_authorized: false,
                attachment_id: ATTACHMENT_ID,
                expense_id: EXPENSE_ID,
              },
              error: null,
            };
          }
          return {
            data: {
              resolved: true,
              status: "cleanup_authorized",
              registered: false,
              cleanup_authorized: true,
              storage_path: recoveryPath,
            },
            error: null,
          };
        }
        return { data: { success: true, status: "cleaned_up" }, error: null };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: vi.fn(), removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const deferredRes = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(deferredRes.success).toBe(false);
      if (!deferredRes.success) {
        expect(deferredRes.error.code).toBe("UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED");
      }

      const registeredRes = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(registeredRes.success).toBe(true);
      if (registeredRes.success) {
        expect(registeredRes.data.outcome).toBe("registered");
        expect(registeredRes.data.attachmentId).toBe(ATTACHMENT_ID);
      }

      const cleanedRes = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(cleanedRes.success).toBe(true);
      if (cleanedRes.success) {
        expect(cleanedRes.data.outcome).toBe("cleaned_up");
      }
      expect(removeSpy).toHaveBeenCalledWith([recoveryPath]);
      expect(rpcSpy).toHaveBeenLastCalledWith("complete_expense_attachment_upload_cleanup", {
        p_org_id: ORG_ID,
        p_intent_id: INTENT_ID,
      });
    }

    // Case 6D: Pending unresolved upload intent cap rejects with UPLOAD_INTENT_LIMIT_EXCEEDED
    {
      const rpcSpy = vi.fn(async () => ({
        data: null,
        error: { code: "P0085", message: "UPLOAD_INTENT_LIMIT_EXCEEDED" },
      }));
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: vi.fn(), removeFn: vi.fn(), rpcFn: rpcSpy })
      );

      const res = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("UPLOAD_INTENT_LIMIT_EXCEEDED");
      }
    }

    // Case 6E (F006-P7-06): Empty Storage remove() response { data: [], error: null } proceeds to complete_expense_attachment_upload_cleanup in BOTH upload compensation & recovery
    {
      const recoveryPath = `${ORG_ID}/${EXPENSE_ID}/already-gone.pdf`;
      const callOrder: string[] = [];
      const removeSpy = vi.fn(async () => {
        callOrder.push("storage.remove");
        return { data: [], error: null };
      });
      const rpcSpy = vi.fn(async (fnName: string) => {
        callOrder.push(`rpc:${fnName}`);
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return { data: null, error: { code: "P0083", message: "EXPENSE_VOIDED" } };
        }
        if (fnName === "resolve_expense_attachment_upload_intent") {
          return {
            data: {
              resolved: true,
              status: "cleanup_authorized",
              registered: false,
              cleanup_authorized: true,
              storage_path: recoveryPath,
            },
            error: null,
          };
        }
        return { data: { success: true, intent_id: INTENT_ID, status: "cleaned_up" }, error: null };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: vi.fn(), removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const recRes = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(recRes.success).toBe(true);
      if (recRes.success) {
        expect(recRes.data.outcome).toBe("cleaned_up");
        expect(recRes.data.intentId).toBe(INTENT_ID);
      }
      expect(callOrder).toEqual([
        "rpc:resolve_expense_attachment_upload_intent",
        "storage.remove",
        "rpc:complete_expense_attachment_upload_cleanup",
      ]);

      // Upload compensation path with empty remove() + successful finalization
      callOrder.length = 0;
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({
          uploadFn: vi.fn(async () => ({ data: { path: "ok" }, error: null })),
          removeFn: removeSpy,
          rpcFn: rpcSpy,
        })
      );
      const upRes = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(upRes.success).toBe(false);
      if (!upRes.success) {
        expect(upRes.error.code).toBe("EXPENSE_VOIDED");
        expect(upRes.error.details?.storageCleanup).toBeUndefined();
      }
      expect(callOrder).toEqual([
        "rpc:create_expense_attachment_upload_intent",
        "rpc:register_expense_attachment_with_intent",
        "rpc:resolve_expense_attachment_upload_intent",
        "storage.remove",
        "rpc:complete_expense_attachment_upload_cleanup",
      ]);
    }

    // Case 6F (F006-P7-06): Empty Storage remove() + DB finalization rejection (object still exists) preserves failure & recovery state
    {
      const recoveryPath = `${ORG_ID}/${EXPENSE_ID}/still-present.pdf`;
      const removeSpy = vi.fn(async () => ({ data: [], error: null }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return { data: null, error: { code: "P0083", message: "EXPENSE_VOIDED" } };
        }
        if (fnName === "resolve_expense_attachment_upload_intent") {
          return {
            data: {
              resolved: true,
              status: "cleanup_authorized",
              registered: false,
              cleanup_authorized: true,
              storage_path: recoveryPath,
            },
            error: null,
          };
        }
        return {
          data: null,
          error: { code: "P0085", message: "ATTACHMENT_STORAGE_DELETE_INCOMPLETE" },
        };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({ uploadFn: vi.fn(), removeFn: removeSpy, rpcFn: rpcSpy })
      );

      const recFail = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(recFail.success).toBe(false);
      if (!recFail.success) {
        expect(recFail.error.code).toBe("STORAGE_ERROR");
        expect(recFail.error.message).toContain("ATTACHMENT_STORAGE_DELETE_INCOMPLETE");
        expect(recFail.error.details?.intentId).toEqual([INTENT_ID]);
      }

      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({
          uploadFn: vi.fn(async () => ({ data: { path: "ok" }, error: null })),
          removeFn: removeSpy,
          rpcFn: rpcSpy,
        })
      );
      const upFail = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(upFail.success).toBe(false);
      if (!upFail.success) {
        expect(upFail.error.code).toBe("EXPENSE_VOIDED");
        expect(upFail.error.details?.storageCleanup?.[0]).toContain("ATTACHMENT_STORAGE_DELETE_INCOMPLETE");
        expect(upFail.error.details?.intentId).toEqual([INTENT_ID]);
      }
    }

    // Case 6G (F006-P7-06): Pass 1 Storage remove succeeds + finalization RPC fails -> Pass 2 retry gets empty remove() and finalizes cleanly
    {
      const retryPath = `${ORG_ID}/${EXPENSE_ID}/retry-finalize.pdf`;
      let attempt = 0;
      const removeSpy = vi.fn(async () => {
        attempt += 1;
        return attempt === 1
          ? { data: [{ name: retryPath }], error: null }
          : { data: [], error: null };
      });
      let completeCalls = 0;
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "create_expense_attachment_upload_intent") {
          return { data: { success: true, intent_id: INTENT_ID }, error: null };
        }
        if (fnName === "register_expense_attachment_with_intent") {
          return { data: null, error: { code: "P0088", message: "EXPENSE_NOT_ACTIVE" } };
        }
        if (fnName === "resolve_expense_attachment_upload_intent") {
          return {
            data: {
              resolved: true,
              status: "cleanup_authorized",
              registered: false,
              cleanup_authorized: true,
              storage_path: retryPath,
            },
            error: null,
          };
        }
        completeCalls += 1;
        if (completeCalls === 1) {
          return { data: null, error: { message: "Transient finalization DB error" } };
        }
        return { data: { success: true, intent_id: INTENT_ID, status: "cleaned_up" }, error: null };
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({
          uploadFn: vi.fn(async () => ({ data: { path: "ok" }, error: null })),
          removeFn: removeSpy,
          rpcFn: rpcSpy,
        })
      );
      const pass1 = await uploadExpenseAttachmentAction(SLUG, EXPENSE_ID, buildPdfFormData());
      expect(pass1.success).toBe(false);
      if (!pass1.success) {
        expect(pass1.error.details?.storageCleanup?.[0]).toContain("Transient finalization DB error");
        expect(pass1.error.details?.intentId).toEqual([INTENT_ID]);
      }

      const pass2 = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(pass2.success).toBe(true);
      if (pass2.success) {
        expect(pass2.data.outcome).toBe("cleaned_up");
      }
      expect(removeSpy).toHaveBeenCalledTimes(2);
      expect(completeCalls).toBe(2);
    }

    // Case 6H (F006-P7-06): In recoverExpenseAttachmentUploadAction, explicit Storage error, thrown remove(), and thrown/non-confirmed complete RPC all fail safely
    {
      const recPath = `${ORG_ID}/${EXPENSE_ID}/rec-errors.pdf`;
      const makeResolveRpc = (onComplete?: () => unknown) =>
        vi.fn(async (fnName: string) => {
          if (fnName === "resolve_expense_attachment_upload_intent") {
            return {
              data: {
                resolved: true,
                status: "cleanup_authorized",
                registered: false,
                cleanup_authorized: true,
                storage_path: recPath,
              },
              error: null,
            };
          }
          if (!onComplete) {
            throw new Error("complete_expense_attachment_upload_cleanup must not be called");
          }
          return onComplete();
        });

      // Explicit Storage error -> complete RPC NOT called
      const errRpcSpy = makeResolveRpc();
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({
          uploadFn: vi.fn(),
          removeFn: vi.fn(async () => ({ data: null, error: { message: "Explicit storage error" } })),
          rpcFn: errRpcSpy,
        })
      );
      const resErr = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(resErr.success).toBe(false);
      expect(errRpcSpy).toHaveBeenCalledTimes(1);
      if (!resErr.success) {
        expect(resErr.error.code).toBe("STORAGE_ERROR");
        expect(resErr.error.message).toContain("Explicit storage error");
        expect(resErr.error.details?.intentId).toEqual([INTENT_ID]);
      }

      // Thrown Storage remove() -> complete RPC NOT called
      const throwRpcSpy = makeResolveRpc();
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({
          uploadFn: vi.fn(),
          removeFn: vi.fn(async () => {
            throw new Error("Storage socket hung up");
          }),
          rpcFn: throwRpcSpy,
        })
      );
      const resThrowRm = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(resThrowRm.success).toBe(false);
      expect(throwRpcSpy).toHaveBeenCalledTimes(1);
      if (!resThrowRm.success) {
        expect(resThrowRm.error.code).toBe("STORAGE_ERROR");
        expect(resThrowRm.error.message).toContain("Storage socket hung up");
        expect(resThrowRm.error.details?.intentId).toEqual([INTENT_ID]);
      }

      // Thrown complete_expense_attachment_upload_cleanup RPC -> failure preserved
      const throwCompleteRpc = makeResolveRpc(() => {
        throw new Error("Finalize connection lost");
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({
          uploadFn: vi.fn(),
          removeFn: vi.fn(async () => ({ data: [], error: null })),
          rpcFn: throwCompleteRpc,
        })
      );
      const resThrowComp = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(resThrowComp.success).toBe(false);
      if (!resThrowComp.success) {
        expect(resThrowComp.error.code).toBe("STORAGE_ERROR");
        expect(resThrowComp.error.message).toContain("Finalize connection lost");
        expect(resThrowComp.error.details?.intentId).toEqual([INTENT_ID]);
      }

      // Non-confirmed complete_expense_attachment_upload_cleanup payload -> failure preserved
      const unconfirmedRpc = makeResolveRpc(() => ({
        data: { success: false, status: "cleanup_authorized" },
        error: null,
      }));
      vi.mocked(supabaseServer.createClient).mockResolvedValue(
        makeUploadSupabase({
          uploadFn: vi.fn(),
          removeFn: vi.fn(async () => ({ data: [], error: null })),
          rpcFn: unconfirmedRpc,
        })
      );
      const resUnconfirmed = await recoverExpenseAttachmentUploadAction(SLUG, INTENT_ID);
      expect(resUnconfirmed.success).toBe(false);
      if (!resUnconfirmed.success) {
        expect(resUnconfirmed.error.code).toBe("STORAGE_ERROR");
        expect(resUnconfirmed.error.details?.intentId).toEqual([INTENT_ID]);
      }
    }
  });

  it("handles two-phase attachment deletion, Storage/DB failure recovery, retry, and 60s signed URLs", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const expectedPath = `${ORG_ID}/${EXPENSE_ID}/uuid-receipt.pdf`;

    // Case 6 & 10: Successful two-phase deletion + 60s signed download URL
    {
      const removeSpy = vi.fn(async () => ({ data: [{ name: expectedPath }], error: null }));
      const createSignedUrlSpy = vi.fn(async () => ({
        data: { signedUrl: "https://storage.local/signed/token-60s" },
        error: null,
      }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "begin_expense_attachment_delete") {
          return {
            data: {
              success: true,
              attachment_id: ATTACHMENT_ID,
              expense_id: EXPENSE_ID,
              storage_path: expectedPath,
            },
            error: null,
          };
        }
        return {
          data: {
            success: true,
            attachment_id: ATTACHMENT_ID,
            storage_path: expectedPath,
          },
          error: null,
        };
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValue({
        rpc: rpcSpy,
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: async () => ({
                  data: {
                    id: ATTACHMENT_ID,
                    organization_id: ORG_ID,
                    expense_id: EXPENSE_ID,
                    storage_path: expectedPath,
                    file_name: "receipt.pdf",
                    mime_type: "application/pdf",
                  },
                  error: null,
                }),
              })),
            })),
          })),
        })),
        storage: {
          from: vi.fn(() => ({
            remove: removeSpy,
            createSignedUrl: createSignedUrlSpy,
          })),
        },
      } as unknown as SupabaseClient);

      const delRes = await deleteExpenseAttachmentAction(SLUG, ATTACHMENT_ID);
      expect(delRes.success).toBe(true);
      expect(rpcSpy).toHaveBeenNthCalledWith(1, "begin_expense_attachment_delete", {
        p_org_id: ORG_ID,
        p_attachment_id: ATTACHMENT_ID,
      });
      expect(removeSpy).toHaveBeenCalledWith([expectedPath]);
      expect(rpcSpy).toHaveBeenNthCalledWith(2, "finalize_expense_attachment_delete", {
        p_org_id: ORG_ID,
        p_attachment_id: ATTACHMENT_ID,
      });

      const dlRes = await getExpenseAttachmentDownloadUrlAction(SLUG, ATTACHMENT_ID);
      expect(dlRes.success).toBe(true);
      expect(createSignedUrlSpy).toHaveBeenCalledWith(expectedPath, 60);
      if (dlRes.success) {
        expect(dlRes.data.signedUrl).toBe("https://storage.local/signed/token-60s");
        expect(dlRes.data.expiresInSeconds).toBe(60);
      }
    }

    // Case 7: Storage deletion error/rejection aborts pending deletion and preserves DB reference
    {
      const removeSpy = vi.fn(async () => ({
        data: null,
        error: { message: "Storage remove temporary outage" },
      }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "begin_expense_attachment_delete") {
          return {
            data: {
              success: true,
              attachment_id: ATTACHMENT_ID,
              expense_id: EXPENSE_ID,
              storage_path: expectedPath,
            },
            error: null,
          };
        }
        return { data: { success: true }, error: null };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue({
        rpc: rpcSpy,
        storage: { from: vi.fn(() => ({ remove: removeSpy })) },
      } as unknown as SupabaseClient);

      const res = await deleteExpenseAttachmentAction(SLUG, ATTACHMENT_ID);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("STORAGE_ERROR");
        expect(res.error.message).toContain("Storage remove temporary outage");
      }
      expect(rpcSpy).toHaveBeenNthCalledWith(2, "abort_expense_attachment_delete", {
        p_org_id: ORG_ID,
        p_attachment_id: ATTACHMENT_ID,
      });
    }

    // Case 8: Database finalization fails AFTER Storage removal -> keeps pending_finalization & retry heals cleanly
    {
      let finalizeAttempt = 0;
      const removeSpy = vi.fn(async () => ({ data: [{ name: expectedPath }], error: null }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "begin_expense_attachment_delete") {
          return {
            data: {
              success: true,
              attachment_id: ATTACHMENT_ID,
              expense_id: EXPENSE_ID,
              storage_path: expectedPath,
            },
            error: null,
          };
        }
        if (fnName === "finalize_expense_attachment_delete") {
          finalizeAttempt += 1;
          if (finalizeAttempt === 1) {
            return { data: null, error: { code: "40001", message: "serialization timeout" } };
          }
          return {
            data: {
              success: true,
              attachment_id: ATTACHMENT_ID,
              storage_path: expectedPath,
            },
            error: null,
          };
        }
        throw new Error(`abort should not be called after Storage deletion succeeded (${fnName})`);
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValue({
        rpc: rpcSpy,
        storage: { from: vi.fn(() => ({ remove: removeSpy })) },
      } as unknown as SupabaseClient);

      const firstAttempt = await deleteExpenseAttachmentAction(SLUG, ATTACHMENT_ID);
      expect(firstAttempt.success).toBe(false);
      if (!firstAttempt.success) {
        expect(firstAttempt.error.code).toBe("DELETE_FINALIZATION_FAILED");
        expect(firstAttempt.error.details?.deletionState).toEqual(["pending_finalization"]);
      }

      const retryAttempt = await deleteExpenseAttachmentAction(SLUG, ATTACHMENT_ID);
      expect(retryAttempt.success).toBe(true);
    }

    // Case 9 (Action level): Concurrent voided/corrected blocks Storage RLS -> finalize detects intact object -> abort restores state
    {
      const removeSpy = vi.fn(async () => ({ data: [], error: null }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "begin_expense_attachment_delete") {
          return {
            data: {
              success: true,
              attachment_id: ATTACHMENT_ID,
              expense_id: EXPENSE_ID,
              storage_path: expectedPath,
            },
            error: null,
          };
        }
        if (fnName === "finalize_expense_attachment_delete") {
          return {
            data: null,
            error: { code: "P0083", message: "EXPENSE_VOIDED" },
          };
        }
        return { data: { success: true }, error: null };
      });

      vi.mocked(supabaseServer.createClient).mockResolvedValue({
        rpc: rpcSpy,
        storage: { from: vi.fn(() => ({ remove: removeSpy })) },
      } as unknown as SupabaseClient);

      const voidedRaceRes = await deleteExpenseAttachmentAction(SLUG, ATTACHMENT_ID);
      expect(voidedRaceRes.success).toBe(false);
      if (!voidedRaceRes.success) {
        expect(voidedRaceRes.error.code).toBe("EXPENSE_VOIDED");
      }
      expect(rpcSpy).toHaveBeenNthCalledWith(3, "abort_expense_attachment_delete", {
        p_org_id: ORG_ID,
        p_attachment_id: ATTACHMENT_ID,
      });
    }

    // Case 10: Mismatched Storage remove response entry aborts pending delete without finalizing
    {
      const removeSpy = vi.fn(async () => ({
        data: [{ name: `${ORG_ID}/${EXPENSE_ID}/different-object.pdf` }],
        error: null,
      }));
      const rpcSpy = vi.fn(async (fnName: string) => {
        if (fnName === "begin_expense_attachment_delete") {
          return {
            data: {
              success: true,
              attachment_id: ATTACHMENT_ID,
              expense_id: EXPENSE_ID,
              storage_path: expectedPath,
            },
            error: null,
          };
        }
        return { data: { success: true }, error: null };
      });
      vi.mocked(supabaseServer.createClient).mockResolvedValue({
        rpc: rpcSpy,
        storage: { from: vi.fn(() => ({ remove: removeSpy })) },
      } as unknown as SupabaseClient);

      const mismatchRes = await deleteExpenseAttachmentAction(SLUG, ATTACHMENT_ID);
      expect(mismatchRes.success).toBe(false);
      if (!mismatchRes.success) {
        expect(mismatchRes.error.code).toBe("STORAGE_ERROR");
        expect(mismatchRes.error.message).toContain("did not confirm deletion");
      }
      expect(rpcSpy).toHaveBeenNthCalledWith(2, "abort_expense_attachment_delete", {
        p_org_id: ORG_ID,
        p_attachment_id: ATTACHMENT_ID,
      });
      expect(rpcSpy).not.toHaveBeenCalledWith("finalize_expense_attachment_delete", expect.anything());
    }
  });
});
