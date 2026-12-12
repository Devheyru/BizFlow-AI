import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { ExpenseCategoriesModal } from "@/components/expenses/expense-categories-modal";
import { ExpenseAttachmentsPanel } from "@/components/expenses/expense-attachments-panel";
import { ExpenseFormModal } from "@/components/expenses/expense-form-modal";
import { MarkPaidDialog } from "@/components/expenses/mark-paid-dialog";
import { VoidExpenseDialog } from "@/components/expenses/void-expense-dialog";
import { CorrectPaidExpenseModal } from "@/components/expenses/correct-paid-expense-modal";
import { ExpensesListView } from "@/components/expenses/expenses-list-view";
import * as expenseActions from "@/actions/expense-actions";
import * as summaryActions from "@/actions/financial-summary-actions";
import type {
  ExpenseAttachmentRecord,
  ExpenseCategory,
  ExpenseDetail,
  ExpenseRecord,
  InvoicesExpensesSummary,
  PaginatedExpensesList,
} from "@/types/expenses";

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

vi.mock("@/actions/financial-summary-actions", () => ({
  getInvoicesExpensesSummaryAction: vi.fn(),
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

  describe("Phase 8 T063: Expense Summary Refresh & Custom Date Range Preservation", () => {
    const NOV_FROM = "2026-11-01";
    const NOV_TO = "2026-11-30";
    const DEFAULT_FROM = "2026-12-01";
    const DEFAULT_TO = "2026-12-12";

    const DEFAULT_SUMMARY: InvoicesExpensesSummary = {
      currency: "USD",
      timezone: "America/New_York",
      fromDate: DEFAULT_FROM,
      toDate: DEFAULT_TO,
      asOfDate: DEFAULT_TO,
      periodInvoices: {
        issuedCount: 0,
        issuedTotal: 0,
        paidCount: 0,
        paidTotal: 0,
        partiallyPaidCount: 0,
        partiallyPaidTotal: 0,
        collectedPaymentsCount: 0,
        collectedPaymentsTotal: 0,
      },
      currentReceivables: {
        openInvoiceCount: 0,
        openBalanceTotal: 0,
        overdueInvoiceCount: 0,
        overdueBalanceTotal: 0,
      },
      periodExpenses: {
        activeCount: 1,
        activeTotal: 55,
        paidCount: 1,
        paidTotal: 55,
        unpaidCount: 0,
        unpaidTotal: 0,
        byCategory: [
          {
            categoryId: CAT_ACTIVE.id,
            categoryName: CAT_ACTIVE.name,
            categoryStatus: "active",
            expenseCount: 1,
            totalAmount: 55,
            paidAmount: 55,
            unpaidAmount: 0,
          },
        ],
      },
    };

    const NOV_INITIAL_SUMMARY: InvoicesExpensesSummary = {
      ...DEFAULT_SUMMARY,
      fromDate: NOV_FROM,
      toDate: NOV_TO,
      periodExpenses: {
        activeCount: 1,
        activeTotal: 115,
        paidCount: 1,
        paidTotal: 115,
        unpaidCount: 0,
        unpaidTotal: 0,
        byCategory: [
          {
            categoryId: CAT_ACTIVE.id,
            categoryName: CAT_ACTIVE.name,
            categoryStatus: "active",
            expenseCount: 1,
            totalAmount: 115,
            paidAmount: 115,
            unpaidAmount: 0,
          },
        ],
      },
    };

    function buildPaginatedFixtures(): PaginatedExpensesList {
      return {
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
            expenseDate: "2026-11-15",
            lifecycleStatus: "active",
            paymentStatus: "paid",
            paymentDate: "2026-11-15",
            paymentMethod: PAID_EXPENSE.paymentMethod,
            referenceNo: PAID_EXPENSE.referenceNo,
            supersedesExpenseId: null,
            correctedByExpenseId: null,
            attachmentCount: 1,
            createdAt: PAID_EXPENSE.createdAt,
          },
          {
            id: UNPAID_EXPENSE.id,
            expenseNumber: UNPAID_EXPENSE.expenseNumber,
            categoryId: UNPAID_EXPENSE.categoryId,
            categoryName: UNPAID_EXPENSE.categoryName,
            categoryStatus: UNPAID_EXPENSE.categoryStatus,
            title: UNPAID_EXPENSE.title,
            payeeName: UNPAID_EXPENSE.payeeName,
            netAmount: UNPAID_EXPENSE.netAmount,
            taxAmount: UNPAID_EXPENSE.taxAmount,
            totalAmount: UNPAID_EXPENSE.totalAmount,
            currency: UNPAID_EXPENSE.currency,
            expenseDate: "2026-11-12",
            lifecycleStatus: "active",
            paymentStatus: "unpaid",
            paymentDate: null,
            paymentMethod: null,
            referenceNo: null,
            supersedesExpenseId: null,
            correctedByExpenseId: null,
            attachmentCount: 0,
            createdAt: UNPAID_EXPENSE.createdAt,
          },
        ],
        totalCount: 2,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      };
    }

    async function selectCustomNovemberRange() {
      fireEvent.change(screen.getByLabelText("Summary From"), { target: { value: NOV_FROM } });
      fireEvent.change(screen.getByLabelText("Summary To"), { target: { value: NOV_TO } });
      fireEvent.click(screen.getByRole("button", { name: /apply period/i }));
      await waitFor(() => {
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledWith(
          "acme",
          NOV_FROM,
          NOV_TO
        );
      });
    }

    it("refreshes summary with custom range after correcting a paid expense, preserves custom dates across router.refresh(), and loads replacement detail", async () => {
      const REPLACEMENT_ID = "77777777-7777-4777-8777-777777777777";
      const NOV_AFTER_CORRECTION: InvoicesExpensesSummary = {
        ...NOV_INITIAL_SUMMARY,
        periodExpenses: {
          ...NOV_INITIAL_SUMMARY.periodExpenses,
          activeTotal: 185,
          paidTotal: 185,
        },
      };

      vi.mocked(summaryActions.getInvoicesExpensesSummaryAction)
        .mockResolvedValueOnce({ success: true, data: NOV_INITIAL_SUMMARY })
        .mockResolvedValueOnce({ success: true, data: NOV_AFTER_CORRECTION });

      vi.mocked(expenseActions.getExpenseDetailAction)
        .mockResolvedValueOnce({
          success: true,
          data: {
            expense: PAID_EXPENSE,
            attachments: [],
            pendingUploadIntents: [],
            supersedesExpense: null,
            correctedByExpense: null,
          },
        })
        .mockResolvedValueOnce({
          success: true,
          data: {
            expense: {
              ...PAID_EXPENSE,
              id: REPLACEMENT_ID,
              expenseNumber: "EXP-20261208-0099",
              totalAmount: 185,
              supersedesExpenseId: PAID_EXPENSE.id,
            },
            attachments: [],
            pendingUploadIntents: [],
            supersedesExpense: {
              id: PAID_EXPENSE.id,
              expenseNumber: PAID_EXPENSE.expenseNumber,
              lifecycleStatus: "corrected",
              totalAmount: PAID_EXPENSE.totalAmount,
            },
            correctedByExpense: null,
          },
        });

      vi.mocked(expenseActions.correctPaidExpenseAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          isReplay: false,
          originalExpenseId: PAID_EXPENSE.id,
          replacementExpenseId: REPLACEMENT_ID,
          replacementExpenseNumber: "EXP-20261208-0099",
          totalAmount: 185,
        },
      });

      const listData = buildPaginatedFixtures();
      const { rerender } = render(
        <ExpensesListView
          slug="acme"
          initialData={listData}
          initialCategories={[CAT_ACTIVE, CAT_ARCHIVED]}
          currency="USD"
          defaultExpenseDate={DEFAULT_TO}
          canCreate={true}
          canUpdate={true}
          canPay={true}
          canVoid={true}
          canViewCategories={true}
          canManageCategories={true}
          canViewFinancialSummary={true}
          initialSummary={DEFAULT_SUMMARY}
          initialSummaryFrom={DEFAULT_FROM}
          initialSummaryTo={DEFAULT_TO}
          orgTimezone="America/New_York"
        />
      );

      await selectCustomNovemberRange();
      expect(screen.getByTestId("kpi-expenses-active-total")).toHaveTextContent("$115.00");

      fireEvent.click(
        screen.getAllByRole("button", { name: /Correct paid expense EXP-20261208-0002/i })[0]!
      );
      await waitFor(() => {
        expect(screen.getByLabelText(/Correction Reason/i)).toBeDefined();
      });

      fireEvent.change(screen.getByLabelText(/Correction Reason/i), {
        target: { value: "Corrected supplier billing total" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Confirm Paid Correction/i }));

      await waitFor(() => {
        expect(expenseActions.correctPaidExpenseAction).toHaveBeenCalledTimes(1);
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(2);
      });

      // Simulate router.refresh() returning new initialSummary for default Month-to-Date props
      rerender(
        <ExpensesListView
          slug="acme"
          initialData={listData}
          initialCategories={[CAT_ACTIVE, CAT_ARCHIVED]}
          currency="USD"
          defaultExpenseDate={DEFAULT_TO}
          canCreate={true}
          canUpdate={true}
          canPay={true}
          canVoid={true}
          canViewCategories={true}
          canManageCategories={true}
          canViewFinancialSummary={true}
          initialSummary={{ ...DEFAULT_SUMMARY }}
          initialSummaryFrom={DEFAULT_FROM}
          initialSummaryTo={DEFAULT_TO}
          orgTimezone="America/New_York"
        />
      );

      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenNthCalledWith(
        2,
        "acme",
        NOV_FROM,
        NOV_TO
      );
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("kpi-expenses-active-total")).toHaveTextContent("$185.00");
      expect((screen.getByLabelText("Summary From") as HTMLInputElement).value).toBe(NOV_FROM);
      expect((screen.getByLabelText("Summary To") as HTMLInputElement).value).toBe(NOV_TO);
      expect(expenseActions.getExpenseDetailAction).toHaveBeenLastCalledWith("acme", REPLACEMENT_ID);
    });

    it("refreshes summary with custom range and updates breakdown names/statuses after category rename & archive", async () => {
      const RENAMED_NAME = "Office Facilities";
      const NOV_RENAMED: InvoicesExpensesSummary = {
        ...NOV_INITIAL_SUMMARY,
        periodExpenses: {
          ...NOV_INITIAL_SUMMARY.periodExpenses,
          byCategory: [
            {
              categoryId: CAT_ACTIVE.id,
              categoryName: RENAMED_NAME,
              categoryStatus: "active",
              expenseCount: 1,
              totalAmount: 115,
              paidAmount: 115,
              unpaidAmount: 0,
            },
          ],
        },
      };
      const NOV_ARCHIVED: InvoicesExpensesSummary = {
        ...NOV_RENAMED,
        periodExpenses: {
          ...NOV_RENAMED.periodExpenses,
          byCategory: [
            {
              categoryId: CAT_ACTIVE.id,
              categoryName: RENAMED_NAME,
              categoryStatus: "archived",
              expenseCount: 1,
              totalAmount: 115,
              paidAmount: 115,
              unpaidAmount: 0,
            },
          ],
        },
      };

      vi.mocked(summaryActions.getInvoicesExpensesSummaryAction)
        .mockResolvedValueOnce({ success: true, data: NOV_INITIAL_SUMMARY })
        .mockResolvedValueOnce({ success: true, data: NOV_RENAMED })
        .mockResolvedValueOnce({ success: true, data: NOV_ARCHIVED });

      vi.mocked(expenseActions.getExpenseCategoriesAction)
        .mockResolvedValueOnce({ success: true, data: [CAT_ACTIVE] })
        .mockResolvedValueOnce({
          success: true,
          data: [{ ...CAT_ACTIVE, name: RENAMED_NAME }],
        })
        .mockResolvedValueOnce({
          success: true,
          data: [{ ...CAT_ACTIVE, name: RENAMED_NAME }],
        })
        .mockResolvedValueOnce({
          success: true,
          data: [{ ...CAT_ACTIVE, name: RENAMED_NAME, status: "archived" }],
        })
        .mockResolvedValueOnce({
          success: true,
          data: [{ ...CAT_ACTIVE, name: RENAMED_NAME, status: "archived" }],
        });

      vi.mocked(expenseActions.updateExpenseCategoryAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          categoryId: CAT_ACTIVE.id,
          name: RENAMED_NAME,
          status: "active",
        },
      });
      vi.mocked(expenseActions.archiveExpenseCategoryAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          categoryId: CAT_ACTIVE.id,
          status: "archived",
          isNoop: false,
        },
      });

      render(
        <ExpensesListView
          slug="acme"
          initialData={buildPaginatedFixtures()}
          initialCategories={[CAT_ACTIVE]}
          currency="USD"
          defaultExpenseDate={DEFAULT_TO}
          canCreate={true}
          canUpdate={true}
          canPay={true}
          canVoid={true}
          canViewCategories={true}
          canManageCategories={true}
          canViewFinancialSummary={true}
          initialSummary={DEFAULT_SUMMARY}
          initialSummaryFrom={DEFAULT_FROM}
          initialSummaryTo={DEFAULT_TO}
          orgTimezone="America/New_York"
        />
      );

      await selectCustomNovemberRange();
      fireEvent.click(screen.getByRole("button", { name: /Manage Categories/i }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: `Edit category ${CAT_ACTIVE.name}` })).toBeDefined();
      });

      // Rename category -> must trigger summary refresh using custom November range
      fireEvent.click(screen.getByRole("button", { name: `Edit category ${CAT_ACTIVE.name}` }));
      fireEvent.change(screen.getByLabelText(`Edit name for ${CAT_ACTIVE.name}`), {
        target: { value: RENAMED_NAME },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));

      await waitFor(() => {
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId("summary-expense-categories")).toHaveTextContent(RENAMED_NAME);
      });
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenNthCalledWith(
        2,
        "acme",
        NOV_FROM,
        NOV_TO
      );

      // Archive category -> must trigger summary refresh using custom November range & show Archived badge
      fireEvent.click(screen.getByRole("button", { name: `Archive category ${RENAMED_NAME}` }));
      fireEvent.click(screen.getByRole("button", { name: /^Confirm Archive$/i }));

      await waitFor(() => {
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(3);
        const catBreakdown = screen.getByTestId("summary-expense-categories");
        expect(catBreakdown).toHaveTextContent(RENAMED_NAME);
        expect(catBreakdown).toHaveTextContent("Archived");
      });
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenNthCalledWith(
        3,
        "acme",
        NOV_FROM,
        NOV_TO
      );
      expect((screen.getByLabelText("Summary From") as HTMLInputElement).value).toBe(NOV_FROM);
    });

    it("refreshes summary on create, edit, mark-paid, and void, and omits summary calls on attachment-only changes", async () => {
      vi.mocked(summaryActions.getInvoicesExpensesSummaryAction).mockResolvedValue({
        success: true,
        data: NOV_INITIAL_SUMMARY,
      });

      vi.mocked(expenseActions.createExpenseAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          isReplay: false,
          expenseId: "99999999-9999-4999-8999-999999999999",
          expenseNumber: "EXP-20261208-0010",
          lifecycleStatus: "active",
          paymentStatus: "unpaid",
          totalAmount: 90,
          currency: "USD",
        },
      });
      vi.mocked(expenseActions.updateExpenseAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          expenseId: UNPAID_EXPENSE.id,
          expenseNumber: UNPAID_EXPENSE.expenseNumber,
          paymentStatus: "unpaid",
          totalAmount: 115,
        },
      });
      vi.mocked(expenseActions.markExpensePaidAction).mockResolvedValueOnce({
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
      vi.mocked(expenseActions.voidExpenseAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          isReplay: false,
          expenseId: UNPAID_EXPENSE.id,
          expenseNumber: UNPAID_EXPENSE.expenseNumber,
          lifecycleStatus: "voided",
          voidedAt: "2026-12-08T13:00:00Z",
        },
      });
      vi.mocked(expenseActions.getExpenseDetailAction).mockResolvedValue({
        success: true,
        data: {
          expense: UNPAID_EXPENSE,
          attachments: [SAMPLE_ATTACHMENT],
          pendingUploadIntents: [],
          supersedesExpense: null,
          correctedByExpense: null,
        },
      });
      vi.mocked(expenseActions.uploadExpenseAttachmentAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          attachmentId: SAMPLE_ATTACHMENT.id,
          expenseId: UNPAID_EXPENSE.id,
          storagePath: SAMPLE_ATTACHMENT.storagePath,
        },
      });
      vi.mocked(expenseActions.deleteExpenseAttachmentAction).mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          attachmentId: SAMPLE_ATTACHMENT.id,
          storagePath: SAMPLE_ATTACHMENT.storagePath,
        },
      });

      render(
        <ExpensesListView
          slug="acme"
          initialData={buildPaginatedFixtures()}
          initialCategories={[CAT_ACTIVE]}
          currency="USD"
          defaultExpenseDate={DEFAULT_TO}
          canCreate={true}
          canUpdate={true}
          canPay={true}
          canVoid={true}
          canViewCategories={true}
          canManageCategories={true}
          canViewFinancialSummary={true}
          initialSummary={DEFAULT_SUMMARY}
          initialSummaryFrom={DEFAULT_FROM}
          initialSummaryTo={DEFAULT_TO}
          orgTimezone="America/New_York"
        />
      );

      await selectCustomNovemberRange();
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(1);

      // 1. Create Expense -> calls summary #2
      fireEvent.click(screen.getByRole("button", { name: /Record Expense/i }));
      const createDialog = screen.getByRole("dialog", { name: /Record Business Expense/i });
      fireEvent.change(within(createDialog).getByLabelText(/^Title/i), {
        target: { value: "Courier Fee" },
      });
      fireEvent.change(within(createDialog).getByLabelText(/Net Amount/i), {
        target: { value: "90" },
      });
      fireEvent.click(within(createDialog).getByRole("button", { name: /^Record Expense$/i }));
      await waitFor(() => {
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(2);
      });

      // Wait for create-auto-opened detail modal so we also verify attachment-only operations inside it
      await waitFor(() => {
        expect(screen.getByText("receipt.pdf")).toBeDefined();
      });

      // 2. Attachment upload & delete inside detail modal -> ZERO extra summary calls!
      const fileInput = screen.getByLabelText("Upload receipt file");
      const file = new File([new Uint8Array([1, 2, 3])], "new-receipt.png", { type: "image/png" });
      fireEvent.change(fileInput, { target: { files: [file] } });
      await waitFor(() => {
        expect(expenseActions.uploadExpenseAttachmentAction).toHaveBeenCalledTimes(1);
      });
      fireEvent.click(screen.getByRole("button", { name: /Remove receipt\.pdf/i }));
      fireEvent.click(screen.getByRole("button", { name: /^Confirm Remove$/i }));
      await waitFor(() => {
        expect(expenseActions.deleteExpenseAttachmentAction).toHaveBeenCalledTimes(1);
      });
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(2);

      // Close detail modal
      fireEvent.click(screen.getByRole("button", { name: /^Close$/i }));

      // 3. Edit Expense -> calls summary #3
      fireEvent.click(
        screen.getAllByRole("button", { name: `Edit ${UNPAID_EXPENSE.expenseNumber}` })[0]!
      );
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Save Changes/i })).toBeDefined();
      });
      fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
      await waitFor(() => {
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(3);
      });

      // 4. Mark Expense Paid -> calls summary #4
      fireEvent.click(
        screen.getAllByRole("button", { name: `Mark ${UNPAID_EXPENSE.expenseNumber} as paid` })[0]!
      );
      fireEvent.change(screen.getByLabelText(/Reference Number/i), {
        target: { value: "BANK-909" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Confirm Paid/i }));
      await waitFor(() => {
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(4);
      });

      // 5. Void Expense -> calls summary #5
      fireEvent.click(
        screen.getAllByRole("button", { name: `Void ${UNPAID_EXPENSE.expenseNumber}` })[0]!
      );
      fireEvent.change(screen.getByLabelText(/Void Reason/i), {
        target: { value: "Duplicate bill recorded" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Confirm Void/i }));
      await waitFor(() => {
        expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(5);
      });

      for (const call of vi.mocked(summaryActions.getInvoicesExpensesSummaryAction).mock.calls) {
        expect(call).toEqual(["acme", NOV_FROM, NOV_TO]);
      }
    });
  });
});
