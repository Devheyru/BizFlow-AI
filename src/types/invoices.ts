/**
 * Invoices, Invoice Items, Invoice Payments, and Receipts Domain Types (Feature 006)
 * Authoritative Sources:
 * - specs/006-invoices-expenses/spec.md (§6, §8, §10)
 * - specs/006-invoices-expenses/data-model.md
 * - specs/006-invoices-expenses/contracts/database-rpcs.md
 */

export type InvoiceStatus = "draft" | "issued" | "partially_paid" | "paid" | "cancelled";
export type InvoicePaymentStatus = "recorded" | "reversed";
export type InvoicePaymentMethod = "cash" | "card" | "bank_transfer" | "other";

export interface InvoiceItemInput {
  sortOrder?: number;
  productId?: string | null;
  description: string;
  quantity: number;
  unitPrice: number;
  lineDiscountAmount?: number;
  isTaxable?: boolean;
}

export interface InvoiceItemRecord {
  id: string;
  sortOrder: number;
  productId: string | null;
  skuSnapshot: string | null;
  unitOfMeasureSnapshot: string | null;
  description: string;
  quantity: number;
  unitPrice: number;
  lineDiscountAmount: number;
  allocatedInvoiceDisc: number;
  isTaxable: boolean;
  taxableAmount: number;
  allocatedTaxAmount: number;
  totalPrice: number;
}

export interface InvoicePaymentRecord {
  id: string;
  paymentNumber: string;
  paymentMethod: InvoicePaymentMethod;
  amount: number;
  /**
   * Immutable invoice remaining balance captured atomically when this payment was recorded (FR-020, FR-023).
   */
  balanceAfterPayment: number;
  paymentDate: string;
  referenceNo: string | null;
  notes: string | null;
  status: InvoicePaymentStatus;
  reversedAt: string | null;
  reversedBy: string | null;
  reversalReason: string | null;
  createdBy: string;
  createdAt: string;
}

export interface InvoiceOrganizationInfo {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  email: string | null;
  taxId: string | null;
  currency: string;
  timezone: string;
}

export interface InvoiceHeader {
  id: string;
  organizationId: string;
  invoiceNumber: string | null;
  customerId: string;
  customerNameSnapshot: string;
  customerEmailSnapshot: string | null;
  customerPhoneSnapshot: string | null;
  issueDate: string;
  dueDate: string;
  status: InvoiceStatus;
  isOverdue: boolean;
  currency: string;
  taxName: string;
  taxRate: number;
  isTaxInclusive: boolean;
  isTaxExempt: boolean;
  subtotal: number;
  invoiceDiscountAmount: number;
  taxableAmount: number;
  taxAmount: number;
  totalAmount: number;
  paidAmount: number;
  outstandingBalance: number;
  notes: string | null;
  paymentInstructions: string | null;
  issuedAt: string | null;
  issuedBy: string | null;
  paidAt: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancellationReason: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceDetail {
  invoice: InvoiceHeader;
  organization: InvoiceOrganizationInfo;
  items: InvoiceItemRecord[];
  payments: InvoicePaymentRecord[];
}

export interface PaymentReceipt {
  payment: InvoicePaymentRecord;
  invoice: {
    id: string;
    invoiceNumber: string | null;
    issueDate: string;
    dueDate: string;
    totalAmount: number;
    currency: string;
    customerNameSnapshot: string;
    customerEmailSnapshot: string | null;
    customerPhoneSnapshot: string | null;
  };
  organization: InvoiceOrganizationInfo;
}

export interface CustomerInvoice {
  id: string;
  invoiceNumber: string | null;
  customerId: string;
  issueDate: string;
  dueDate: string;
  status: InvoiceStatus;
  isOverdue: boolean;
  currency: string;
  totalAmount: number;
  paidAmount: number;
  outstandingBalance: number;
  issuedAt: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface CustomerInvoicesSummary {
  billedCount: number;
  billedTotal: number;
  paidTotal: number;
  outstandingBalanceTotal: number;
  overdueCount: number;
  overdueBalanceTotal: number;
  draftCount: number;
  cancelledCount: number;
}

export interface CustomerInvoicesResult {
  customerId: string;
  currency: string;
  summary: CustomerInvoicesSummary;
  invoices: CustomerInvoice[];
}

export interface InvoiceListItem {
  id: string;
  invoiceNumber: string | null;
  customerId: string;
  customerNameSnapshot: string;
  issueDate: string;
  dueDate: string;
  status: InvoiceStatus;
  isOverdue: boolean;
  currency: string;
  totalAmount: number;
  paidAmount: number;
  outstandingBalance: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaginatedInvoicesList {
  items: InvoiceListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface InvoiceListQuery {
  search?: string;
  status?: "all" | InvoiceStatus;
  overdueOnly?: boolean;
  customerId?: string | null;
  issueFrom?: string | null;
  issueTo?: string | null;
  dueFrom?: string | null;
  dueTo?: string | null;
  sortBy?: "created_at" | "issue_date" | "due_date" | "invoice_number" | "total_amount" | "outstanding_balance";
  sortOrder?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

export interface CreateInvoiceResult {
  success: boolean;
  isReplay: boolean;
  invoiceId: string;
  invoiceNumber: string | null;
  status: InvoiceStatus;
  currency: string;
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  outstandingBalance: number;
}

export interface UpdateInvoiceResult {
  success: boolean;
  invoiceId: string;
  status: InvoiceStatus;
  currency: string;
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  outstandingBalance: number;
}

export interface DeleteDraftInvoiceResult {
  success: boolean;
  invoiceId: string;
  deleted: boolean;
}

export interface IssueInvoiceResult {
  success: boolean;
  isReplay: boolean;
  invoiceId: string;
  invoiceNumber: string;
  status: InvoiceStatus;
  currency: string;
  totalAmount: number;
  outstandingBalance: number;
  issuedAt: string;
}

export interface CancelInvoiceResult {
  success: boolean;
  isReplay: boolean;
  invoiceId: string;
  invoiceNumber: string | null;
  status: InvoiceStatus;
  cancelledAt: string;
}

export interface RecordInvoicePaymentResult {
  success: boolean;
  isReplay: boolean;
  paymentId: string;
  paymentNumber: string;
  balanceAfterPayment: number;
  invoiceStatus: InvoiceStatus;
  outstandingBalance: number;
}

export interface ReverseInvoicePaymentResult {
  success: boolean;
  isReplay: boolean;
  paymentId: string;
  paymentNumber: string;
  status: InvoicePaymentStatus;
  invoiceId: string;
  invoiceStatus: InvoiceStatus;
  outstandingBalance: number;
  reversedAt: string;
}
