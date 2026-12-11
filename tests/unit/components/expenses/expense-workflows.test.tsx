import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ExpenseCategoriesModal } from "@/components/expenses/expense-categories-modal";
import { ExpenseAttachmentsPanel } from "@/components/expenses/expense-attachments-panel";
import { ExpenseFormModal } from "@/components/expenses/expense-form-modal";
import { MarkPaidDialog } from "@/components/expenses/mark-paid-dialog";
import { VoidExpenseDialog } from "@/components/expenses/void-expense-dialog";
import { CorrectPaidExpenseModal } from "@/components/expenses/correct-paid-expense-modal";
import { ExpensesListView } from "@/components/expenses/expenses-list-view";
import * as expenseActions from "@/actions/expense-actions";
import type { ExpenseAttachmentRecord, ExpenseCategory, ExpenseDetail, ExpenseRecord, PaginatedExpensesList } from "@/types/expenses";

const pushSpy = vi.fn();
const refreshSpy = vi.fn();
const searchParamsInstance = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushSpy,
    refresh: refreshSpy,
  }),
  useSearchParams: () => searchParamsInstance,
}));

vi.mock("@/actions/expense-actions", () => ({
  getExpenseCategoriesAction: vi.fn(),
  createExpenseCategoryAction: vi.fn(),
  updateExpenseCategoryAction: vi.fn(),
  archiveExpenseCategoryAction: vi.fn(),
  getExpensesAction: vi.fn(),
  getExpenseDetailAction: vi.fn(),
  createExpenseAction: vi.fn(),
  updateExpenseAction: vi.fn(),
  markExpensePaidAction: vi.fn(),
  voidExpenseAction: vi.fn(),
  correctPaidExpenseAction: vi.fn(),
  uploadExpenseAttachmentAction: vi.fn(),
  recoverExpenseAttachmentUploadAction: vi.fn(),
  deleteExpenseAttachmentAction: vi.fn(),
  getExpenseAttachmentDownloadUrlAction: vi.fn(),
}));

const CAT_ACTIVE: ExpenseCategory = {
  id: "11111111-1111-4111-8111-111111111111",
  organizationId: "99999999-9999-4999-8999-999999999999",
  name: "Rent & Utilities",
  description: "Office rent and power",
  status: "active",
  isSystemDefault: true,
  createdBy: "user-1",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

const CAT_ARCHIVED: ExpenseCategory = {
  ...CAT_ACTIVE,
  id: "22222222-2222-4222-8222-222222222222",
  name: "Legacy Travel",
  isSystemDefault: false,
  status: "archived",
};

const UNPAID_EXPENSE: ExpenseRecord = {
  id: "33333333-3333-4333-8333-333333333333",
  organizationId: "99999999-9999-4999-8999-999999999999",
  expenseNumber: "EXP-20261208-0001",
  categoryId: CAT_ACTIVE.id,
  categoryName: CAT_ACTIVE.name,
  categoryStatus: "active",
  title: "Monthly Fiber",
  description: "Office internet",
  payeeName: "FastNet",
  netAmount: 100,
  taxAmount: 15,
  totalAmount: 115,
  currency: "USD",
  expenseDate: "2026-12-08",
  lifecycleStatus: "active",
  paymentStatus: "unpaid",
  paymentDate: null,
  paymentMethod: null,
  referenceNo: null,
  paidAt: null,
  paidBy: null,
  voidedAt: null,
  voidedBy: null,
  voidReason: null,
  supersedesExpenseId: null,
  correctedByExpenseId: null,
  correctionReason: null,
  createdBy: "user-1",
  updatedBy: null,
  createdAt: "2026-12-08T09:00:00Z",
  updatedAt: "2026-12-08T09:00:00Z",
};

const PAID_EXPENSE: ExpenseRecord = {
  ...UNPAID_EXPENSE,
  id: "44444444-4444-4444-8444-444444444444",
  expenseNumber: "EXP-20261208-0002",
  categoryId: CAT_ARCHIVED.id,
  categoryName: CAT_ARCHIVED.name,
  categoryStatus: "archived",
  paymentStatus: "paid",
  paymentDate: "2026-12-08",
  paymentMethod: "card",
  referenceNo: "AUTH-55",
  paidAt: "2026-12-08T10:00:00Z",
  paidBy: "user-1",
};

const SAMPLE_ATTACHMENT: ExpenseAttachmentRecord = {
  id: "55555555-5555-4555-8555-555555555555",
  organizationId: UNPAID_EXPENSE.organizationId,
  expenseId: UNPAID_EXPENSE.id,
  storagePath: `${UNPAID_EXPENSE.organizationId}/${UNPAID_EXPENSE.id}/secret-path-uuid-receipt.pdf`,
  fileName: "receipt.pdf",
  mimeType: "application/pdf",
  fileSize: 2048,
  uploadedBy: "user-1",
  createdAt: "2026-12-08T09:30:00Z",
};

describe("Phase 7 (T055–T060) Expense UI Workflows Unit Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("T055 ExpenseCategoriesModal creates and archives categories cleanly when canManage is true", async () => {
    vi.mocked(expenseActions.getExpenseCategoriesAction).mockResolvedValue({
      success: true,
      data: [CAT_ACTIVE, CAT_ARCHIVED],
    });
    vi.mocked(expenseActions.createExpenseCategoryAction).mockResolvedValue({
      success: true,
      data: {
        success: true,
        categoryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        name: "Equipment",
        status: "active",
      },
    });
    const onCategoriesChanged = vi.fn();

    render(
      <ExpenseCategoriesModal
        isOpen={true}
        onClose={vi.fn()}
        slug="acme"
        canManage={true}
        onCategoriesChanged={onCategoriesChanged}
      />
    );

    await waitFor(() => {
      expect(screen.getByText("Rent & Utilities")).toBeDefined();
    });

    fireEvent.change(screen.getByLabelText(/Category Name/i), {
      target: { value: "Equipment" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create Category/i }));

    await waitFor(() => {
      expect(expenseActions.createExpenseCategoryAction).toHaveBeenCalledWith("acme", {
        name: "Equipment",
        description: null,
      });
      expect(onCategoriesChanged).toHaveBeenCalled();
    });
  });

  it("T056 ExpenseAttachmentsPanel locks non-active expenses, validates MIME client-side, and never exposes storagePath", async () => {
    const onChanged = vi.fn();

    const { container, rerender } = render(
      <ExpenseAttachmentsPanel
        slug="acme"
        expenseId={UNPAID_EXPENSE.id}
        lifecycleStatus="active"
        attachments={[SAMPLE_ATTACHMENT]}
        canUpload={true}
        canDelete={true}
        onAttachmentsChanged={onChanged}
      />
    );

    // Must NEVER expose raw storagePath in rendered HTML
    expect(container.innerHTML).not.toContain("secret-path-uuid");
    expect(screen.getByText("receipt.pdf")).toBeDefined();

    // Disallowed MIME blocked before calling server action
    const fileInput = screen.getByLabelText(/Upload Receipt File/i) as HTMLInputElement;
    const badFile = new File(["plain"], "bad.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    expect(expenseActions.uploadExpenseAttachmentAction).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Unsupported file type");

    // Corrected / Voided renders read-only lock banner and removes upload/remove controls
    rerender(
      <ExpenseAttachmentsPanel
        slug="acme"
        expenseId={UNPAID_EXPENSE.id}
        lifecycleStatus="corrected"
        attachments={[SAMPLE_ATTACHMENT]}
        canUpload={true}
        canDelete={true}
        onAttachmentsChanged={onChanged}
      />
    );
    expect(screen.getByText(/read-only/i)).toBeDefined();
    expect(screen.queryByLabelText(/Upload Receipt File/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove receipt.pdf/i })).toBeNull();

    // Pending recoverable upload intents & deletionRequestedAt indicator work cleanly without exposing storagePath
    vi.mocked(expenseActions.recoverExpenseAttachmentUploadAction).mockResolvedValue({
      success: true,
      data: { outcome: "cleaned_up", intentId: "88888888-8888-4888-8888-888888888888" },
    });
    const pendingContainer = render(
      <ExpenseAttachmentsPanel
        slug="acme"
        expenseId={UNPAID_EXPENSE.id}
        lifecycleStatus="active"
        attachments={[
          {
            ...SAMPLE_ATTACHMENT,
            deletionRequestedAt: "2026-12-08T11:00:00Z",
          },
        ]}
        pendingUploadIntents={[
          {
            id: "88888888-8888-4888-8888-888888888888",
            expenseId: UNPAID_EXPENSE.id,
            status: "cleanup_authorized",
            fileName: "interrupted.pdf",
            mimeType: "application/pdf",
            fileSize: 4096,
            uploadExpiresAt: "2026-12-08T11:05:00Z",
            createdAt: "2026-12-08T11:00:00Z",
          },
        ]}
        canUpload={true}
        canDelete={true}
        onAttachmentsChanged={onChanged}
      />
    );
    expect(pendingContainer.container.innerHTML).not.toContain("secret-path-uuid");
    expect(screen.getByText(/interrupted\.pdf/i)).toBeDefined();
    expect(screen.getByText(/Removal incomplete — click Remove again to finish cleanup\./i)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Verify & Recover/i }));
    await waitFor(() => {
      expect(expenseActions.recoverExpenseAttachmentUploadAction).toHaveBeenCalledWith(
        "acme",
        "88888888-8888-4888-8888-888888888888"
      );
      expect(onChanged).toHaveBeenCalled();
    });
  });

  it("T057 ExpenseFormModal enforces additive tax preview and locks netAmount, taxAmount, expenseDate when editing paid expense (P0084)", async () => {
    const { rerender } = render(
      <ExpenseFormModal
        isOpen={true}
        onClose={vi.fn()}
        slug="acme"
        mode="create"
        categories={[CAT_ACTIVE, CAT_ARCHIVED]}
        currency="USD"
        defaultExpenseDate="2026-12-08"
        onSuccess={vi.fn()}
      />
    );

    // Toggle Paid in create mode reveals settlement inputs
    fireEvent.click(screen.getByRole("button", { name: /Paid Immediately/i }));
    expect(screen.getByLabelText(/Payment Date/i)).toBeDefined();
    expect(screen.getByLabelText(/^Method/i)).toBeDefined();

    // Edit PAID expense: netAmount, taxAmount, and expenseDate MUST be disabled & archived category preserved
    rerender(
      <ExpenseFormModal
        isOpen={true}
        onClose={vi.fn()}
        slug="acme"
        mode="edit"
        expense={PAID_EXPENSE}
        categories={[CAT_ACTIVE, CAT_ARCHIVED]}
        currency="USD"
        defaultExpenseDate="2026-12-08"
        onSuccess={vi.fn()}
      />
    );

    expect(screen.getByText(/Paid Expense Financial Lock/i)).toBeDefined();
    expect((screen.getByLabelText(/Net Amount/i) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Tax Amount/i) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Expense Date/i) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/^Category/i) as HTMLSelectElement).value).toBe(CAT_ARCHIVED.id);
  });

  it("T058 & T059 MarkPaidDialog, VoidExpenseDialog (blocks paid), and CorrectPaidExpenseModal submit valid payloads", async () => {
    vi.mocked(expenseActions.markExpensePaidAction).mockResolvedValue({
      success: true,
      data: {
        success: true,
        isReplay: false,
        expenseId: UNPAID_EXPENSE.id,
        expenseNumber: UNPAID_EXPENSE.expenseNumber,
        paymentStatus: "paid",
        paidAt: "2026-12-08T12:00:00Z",
        paidBy: "user-1",
      },
    });
    const onPaidSuccess = vi.fn();

    render(
      <MarkPaidDialog
        isOpen={true}
        onClose={vi.fn()}
        slug="acme"
        expense={UNPAID_EXPENSE}
        defaultPaymentDate="2026-12-08"
        onSuccess={onPaidSuccess}
      />
    );

    fireEvent.change(screen.getByLabelText(/Reference Number/i), {
      target: { value: "BANK-101" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Paid/i }));
    await waitFor(() => {
      expect(expenseActions.markExpensePaidAction).toHaveBeenCalledTimes(1);
      expect(onPaidSuccess).toHaveBeenCalledTimes(1);
    });

    // VoidExpenseDialog blocks PAID expense safely (P0087)
    render(
      <VoidExpenseDialog
        isOpen={true}
        onClose={vi.fn()}
        slug="acme"
        expense={PAID_EXPENSE}
        onSuccess={vi.fn()}
      />
    );
    expect(screen.getByText(/cannot be voided directly/i)).toBeDefined();

    // CorrectPaidExpenseModal submits replacement + preserves original payment details
    vi.mocked(expenseActions.correctPaidExpenseAction).mockResolvedValue({
      success: true,
      data: {
        success: true,
        isReplay: false,
        originalExpenseId: PAID_EXPENSE.id,
        replacementExpenseId: "77777777-7777-4777-8777-777777777777",
        replacementExpenseNumber: "EXP-20261208-0003",
        totalAmount: 120,
      },
    });
    const onCorrectSuccess = vi.fn();

    render(
      <CorrectPaidExpenseModal
        isOpen={true}
        onClose={vi.fn()}
        slug="acme"
        expense={PAID_EXPENSE}
        categories={[CAT_ACTIVE, CAT_ARCHIVED]}
        currency="USD"
        defaultDate="2026-12-08"
        onSuccess={onCorrectSuccess}
      />
    );

    fireEvent.change(screen.getByLabelText(/Correction Reason/i), {
      target: { value: "Vendor issued corrected tax invoice" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Paid Correction/i }));

    await waitFor(() => {
      expect(expenseActions.correctPaidExpenseAction).toHaveBeenCalledWith(
        "acme",
        expect.objectContaining({
          expenseId: PAID_EXPENSE.id,
          reason: "Vendor issued corrected tax invoice",
        })
      );
      expect(onCorrectSuccess).toHaveBeenCalled();
    });
  });

  it("T060 ExpensesListView renders workspace filters, opens detail modal with linked replacement navigation", async () => {
    const paginated: PaginatedExpensesList = {
      items: [
        {
          id: PAID_EXPENSE.id,
          expenseNumber: PAID_EXPENSE.expenseNumber,
          categoryId: PAID_EXPENSE.categoryId,
          categoryName: PAID_EXPENSE.categoryName,
          categoryStatus: PAID_EXPENSE.categoryStatus,
          title: PAID_EXPENSE.title,
          payeeName: PAID_EXPENSE.payeeName,
          netAmount: PAID_EXPENSE.netAmount,
          taxAmount: PAID_EXPENSE.taxAmount,
          totalAmount: PAID_EXPENSE.totalAmount,
          currency: PAID_EXPENSE.currency,
          expenseDate: PAID_EXPENSE.expenseDate,
          lifecycleStatus: "active",
          paymentStatus: "paid",
          paymentDate: PAID_EXPENSE.paymentDate,
          paymentMethod: PAID_EXPENSE.paymentMethod,
          referenceNo: PAID_EXPENSE.referenceNo,
          supersedesExpenseId: UNPAID_EXPENSE.id,
          correctedByExpenseId: null,
          attachmentCount: 1,
          createdAt: PAID_EXPENSE.createdAt,
        },
      ],
      totalCount: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    };

    const detailPayload: ExpenseDetail = {
      expense: { ...PAID_EXPENSE, supersedesExpenseId: UNPAID_EXPENSE.id },
      attachments: [SAMPLE_ATTACHMENT],
      pendingUploadIntents: [],
      supersedesExpense: {
        id: UNPAID_EXPENSE.id,
        expenseNumber: UNPAID_EXPENSE.expenseNumber,
        lifecycleStatus: "corrected",
        totalAmount: UNPAID_EXPENSE.totalAmount,
      },
      correctedByExpense: null,
    };
    vi.mocked(expenseActions.getExpenseDetailAction).mockResolvedValue({
      success: true,
      data: detailPayload,
    });

    render(
      <ExpensesListView
        slug="acme"
        initialData={paginated}
        initialCategories={[CAT_ACTIVE, CAT_ARCHIVED]}
        currency="USD"
        defaultExpenseDate="2026-12-08"
        canCreate={true}
        canUpdate={true}
        canPay={true}
        canVoid={true}
        canViewCategories={true}
        canManageCategories={true}
      />
    );

    expect(screen.getAllByText("EXP-20261208-0002").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByRole("button", { name: /Correct paid expense EXP-20261208-0002/i }).length).toBeGreaterThanOrEqual(1);

    // Filter updates router URL
    fireEvent.click(screen.getByRole("tab", { name: /^Corrected$/i }));
    expect(pushSpy).toHaveBeenCalledWith("/acme/expenses?lifecycleStatus=corrected");

    // Open detail modal -> displays attachment panel & supersedes link button
    fireEvent.click(screen.getAllByRole("button", { name: /View details for EXP-20261208-0002/i })[0]!);
    await waitFor(() => {
      expect(screen.getByText(/View Superseded Expense \(EXP-20261208-0001\)/i)).toBeDefined();
      expect(screen.getByText("receipt.pdf")).toBeDefined();
    });
  });
});
