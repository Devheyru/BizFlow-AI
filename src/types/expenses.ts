/**
 * Expenses, Expense Categories, Attachments, and Financial Summary Domain Types (Feature 006)
 * Authoritative Sources:
 * - specs/006-invoices-expenses/spec.md (§7, §8, §9, §10)
 * - specs/006-invoices-expenses/data-model.md
 * - specs/006-invoices-expenses/contracts/database-rpcs.md
 */

import type { InvoicePaymentMethod } from "./invoices";

export type ExpenseLifecycleStatus = "active" | "voided" | "corrected";
export type ExpensePaymentStatus = "unpaid" | "paid";
export type ExpenseCategoryStatus = "active" | "archived";
export type ExpenseUploadIntentStatus =
  | "pending_upload"
  | "uploaded"
  | "registered"
  | "cleanup_authorized"
  | "cleaned_up";
export type ExpenseAttachmentMimeType =
  | "application/pdf"
  | "image/jpeg"
  | "image/png"
  | "image/webp";

export interface ExpenseCategory {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  status: ExpenseCategoryStatus;
  isSystemDefault: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface SeedDefaultExpenseCategoriesResult {
  success: boolean;
  insertedCount: number;
}

export interface CreateExpenseCategoryResult {
  success: boolean;
  categoryId: string;
  name: string;
  status: ExpenseCategoryStatus;
}

export interface UpdateExpenseCategoryResult {
  success: boolean;
  categoryId: string;
  name: string;
  status: ExpenseCategoryStatus;
}

export interface ArchiveExpenseCategoryResult {
  success: boolean;
  categoryId: string;
  status: ExpenseCategoryStatus;
  isNoop: boolean;
}

export interface ExpenseAttachmentRecord {
  id: string;
  organizationId: string;
  expenseId: string;
  storagePath: string;
  fileName: string;
  mimeType: ExpenseAttachmentMimeType;
  fileSize: number;
  uploadedBy: string;
  createdAt: string;
  deletionRequestedAt?: string | null;
}

export interface RegisterExpenseAttachmentResult {
  success: boolean;
  isReplay?: boolean;
  intentId?: string;
  attachmentId: string;
  expenseId: string;
  storagePath: string;
}

export interface ExpenseRecoverableUploadIntent {
  id: string;
  expenseId: string;
  fileName: string;
  mimeType: ExpenseAttachmentMimeType;
  fileSize: number;
  status: ExpenseUploadIntentStatus;
  uploadExpiresAt: string;
  createdAt: string;
}

export interface RecoverExpenseAttachmentUploadResult {
  outcome: "registered" | "cleaned_up";
  intentId: string;
  attachmentId?: string;
  expenseId?: string;
}

export interface DeleteExpenseAttachmentResult {
  success: boolean;
  attachmentId: string;
  storagePath: string;
}

export interface AttachmentDownloadUrlResult {
  attachmentId: string;
  fileName: string;
  mimeType: ExpenseAttachmentMimeType;
  signedUrl: string;
  expiresInSeconds: number;
}

export interface ExpenseLinkedReference {
  id: string;
  expenseNumber: string;
  lifecycleStatus: ExpenseLifecycleStatus;
  totalAmount: number;
}

export interface ExpenseRecord {
  id: string;
  organizationId: string;
  expenseNumber: string;
  categoryId: string;
  categoryName: string;
  categoryStatus: ExpenseCategoryStatus;
  title: string;
  description: string | null;
  payeeName: string | null;
  netAmount: number;
  taxAmount: number;
  totalAmount: number;
  currency: string;
  expenseDate: string;
  lifecycleStatus: ExpenseLifecycleStatus;
  paymentStatus: ExpensePaymentStatus;
  paymentDate: string | null;
  paymentMethod: InvoicePaymentMethod | null;
  referenceNo: string | null;
  paidAt: string | null;
  paidBy: string | null;
  voidedAt: string | null;
  voidedBy: string | null;
  voidReason: string | null;
  supersedesExpenseId: string | null;
  correctedByExpenseId: string | null;
  correctionReason: string | null;
  createdBy: string;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExpenseDetail {
  expense: ExpenseRecord;
  attachments: ExpenseAttachmentRecord[];
  pendingUploadIntents?: ExpenseRecoverableUploadIntent[];
  supersedesExpense: ExpenseLinkedReference | null;
  correctedByExpense: ExpenseLinkedReference | null;
}

export interface ExpenseListItem {
  id: string;
  expenseNumber: string;
  categoryId: string;
  categoryName: string;
  categoryStatus: ExpenseCategoryStatus;
  title: string;
  payeeName: string | null;
  netAmount: number;
  taxAmount: number;
  totalAmount: number;
  currency: string;
  expenseDate: string;
  lifecycleStatus: ExpenseLifecycleStatus;
  paymentStatus: ExpensePaymentStatus;
  paymentDate: string | null;
  paymentMethod: InvoicePaymentMethod | null;
  referenceNo: string | null;
  supersedesExpenseId: string | null;
  correctedByExpenseId: string | null;
  attachmentCount: number;
  createdAt: string;
}

export interface PaginatedExpensesList {
  items: ExpenseListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ExpenseListQuery {
  search?: string;
  categoryId?: string | null;
  lifecycleStatus?: "all" | ExpenseLifecycleStatus;
  paymentStatus?: "all" | ExpensePaymentStatus;
  fromDate?: string | null;
  toDate?: string | null;
  sortBy?: "expense_date" | "created_at" | "expense_number" | "total_amount";
  sortOrder?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

export interface CreateExpenseResult {
  success: boolean;
  isReplay: boolean;
  expenseId: string;
  expenseNumber: string;
  lifecycleStatus: ExpenseLifecycleStatus;
  paymentStatus: ExpensePaymentStatus;
  totalAmount: number;
  currency: string;
}

export interface UpdateExpenseResult {
  success: boolean;
  expenseId: string;
  expenseNumber: string;
  paymentStatus: ExpensePaymentStatus;
  totalAmount: number;
}

export interface MarkExpensePaidResult {
  success: boolean;
  isReplay: boolean;
  expenseId: string;
  expenseNumber: string;
  paymentStatus: ExpensePaymentStatus;
  paidAt: string;
  paidBy: string;
}

export interface VoidExpenseResult {
  success: boolean;
  isReplay: boolean;
  expenseId: string;
  expenseNumber: string;
  lifecycleStatus: ExpenseLifecycleStatus;
  voidedAt: string;
}

export interface CorrectPaidExpenseResult {
  success: boolean;
  isReplay: boolean;
  originalExpenseId: string;
  replacementExpenseId: string;
  replacementExpenseNumber: string;
  totalAmount: number;
}

export interface InvoicesExpensesSummaryPeriodInvoices {
  issuedCount: number;
  issuedTotal: number;
  paidCount: number;
  paidTotal: number;
  partiallyPaidCount: number;
  partiallyPaidTotal: number;
  collectedPaymentsCount: number;
  collectedPaymentsTotal: number;
}

export interface InvoicesExpensesSummaryReceivables {
  openInvoiceCount: number;
  openBalanceTotal: number;
  overdueInvoiceCount: number;
  overdueBalanceTotal: number;
}

export interface InvoicesExpensesSummaryCategoryBreakdown {
  categoryId: string;
  categoryName: string;
  categoryStatus: ExpenseCategoryStatus;
  expenseCount: number;
  totalAmount: number;
  paidAmount: number;
  unpaidAmount: number;
}

export interface InvoicesExpensesSummaryPeriodExpenses {
  activeCount: number;
  activeTotal: number;
  paidCount: number;
  paidTotal: number;
  unpaidCount: number;
  unpaidTotal: number;
  byCategory: InvoicesExpensesSummaryCategoryBreakdown[];
}

export interface InvoicesExpensesSummary {
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  asOfDate: string;
  periodInvoices: InvoicesExpensesSummaryPeriodInvoices;
  currentReceivables: InvoicesExpensesSummaryReceivables;
  periodExpenses: InvoicesExpensesSummaryPeriodExpenses;
}
