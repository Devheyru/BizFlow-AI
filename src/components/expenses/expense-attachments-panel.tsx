"use client";

import React, { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  Lock,
  Paperclip,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  deleteExpenseAttachmentAction,
  getExpenseAttachmentDownloadUrlAction,
  recoverExpenseAttachmentUploadAction,
  uploadExpenseAttachmentAction,
} from "@/actions/expense-actions";
import {
  ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES,
  MAX_EXPENSE_ATTACHMENT_BYTES,
} from "@/lib/expenses/formatters";
import type {
  ExpenseAttachmentRecord,
  ExpenseLifecycleStatus,
  ExpenseRecoverableUploadIntent,
} from "@/types/expenses";

export interface ExpenseAttachmentsPanelProps {
  slug: string;
  expenseId: string;
  lifecycleStatus: ExpenseLifecycleStatus;
  attachments: ExpenseAttachmentRecord[];
  pendingUploadIntents?: ExpenseRecoverableUploadIntent[];
  canUpload: boolean;
  canDelete: boolean;
  onAttachmentsChanged: () => void | Promise<void>;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMimeLabel(mime: string): string {
  switch (mime) {
    case "application/pdf":
      return "PDF";
    case "image/jpeg":
      return "JPEG";
    case "image/png":
      return "PNG";
    case "image/webp":
      return "WebP";
    default:
      return "File";
  }
}

/**
 * Expense Attachments Panel (`T056`, `FR-032`, `NFR-006`).
 * Strictly omits raw Storage object paths or public URLs from DOM, enforcing
 * 5 MB / MIME limits, 60-second signed downloads, and read-only lock when
 * parent `lifecycleStatus !== "active"`.
 */
export function ExpenseAttachmentsPanel({
  slug,
  expenseId,
  lifecycleStatus,
  attachments,
  pendingUploadIntents = [],
  canUpload,
  canDelete,
  onAttachmentsChanged,
}: ExpenseAttachmentsPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [recoveringIntentId, setRecoveringIntentId] = useState<string | null>(null);
  const [unlistedRecoveryIntentId, setUnlistedRecoveryIntentId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  const isActive = lifecycleStatus === "active";
  const allowUpload = isActive && canUpload;
  const allowDelete = isActive && canDelete;

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Reset input value so retrying the exact same file works cleanly
    e.target.value = "";
    if (!file || !allowUpload || isUploading) return;

    setErrorBanner(null);
    setStatusBanner(null);

    const normalizedMime = file.type.toLowerCase().trim();
    if (!ALLOWED_EXPENSE_ATTACHMENT_MIME_TYPES.has(normalizedMime)) {
      setErrorBanner(
        "Unsupported file type. Allowed formats: PDF, JPEG, PNG, or WebP."
      );
      return;
    }

    if (file.size <= 0 || file.size > MAX_EXPENSE_ATTACHMENT_BYTES) {
      setErrorBanner("Receipt attachment must be between 1 byte and 5 MB.");
      return;
    }

    setIsUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);

      const res = await uploadExpenseAttachmentAction(slug, expenseId, formData);
      if (!res.success) {
        setErrorBanner(res.error.message);
        const intentFromError = res.error.details?.intentId?.[0] ?? null;
        if (intentFromError) {
          setUnlistedRecoveryIntentId(intentFromError);
        }
        void onAttachmentsChanged();
        return;
      }

      setUnlistedRecoveryIntentId(null);
      setStatusBanner("Receipt uploaded and attached cleanly.");
      await onAttachmentsChanged();
    } catch {
      setErrorBanner("An unexpected error occurred while uploading the receipt.");
    } finally {
      setIsUploading(false);
    }
  }

  async function handleRecoverUpload(intentId: string) {
    if (recoveringIntentId) return;
    setErrorBanner(null);
    setStatusBanner(null);
    setRecoveringIntentId(intentId);
    try {
      const res = await recoverExpenseAttachmentUploadAction(slug, intentId);
      if (!res.success) {
        setErrorBanner(res.error.message);
        void onAttachmentsChanged();
        return;
      }

      setUnlistedRecoveryIntentId((prev) => (prev === intentId ? null : prev));
      setStatusBanner(
        res.data.outcome === "registered"
          ? "Recovery verified: attachment registration completed and preserved."
          : "Recovery completed: incomplete upload was safely cleaned up."
      );
      await onAttachmentsChanged();
    } catch {
      setErrorBanner("Failed to verify or recover pending upload.");
    } finally {
      setRecoveringIntentId(null);
    }
  }

  async function handleDownload(attachmentId: string) {
    if (downloadingId) return;
    setErrorBanner(null);
    setDownloadingId(attachmentId);
    try {
      const res = await getExpenseAttachmentDownloadUrlAction(slug, attachmentId);
      if (!res.success) {
        setErrorBanner(res.error.message);
        return;
      }
      window.open(res.data.signedUrl, "_blank", "noopener,noreferrer");
    } catch {
      setErrorBanner("Failed to generate temporary attachment download link.");
    } finally {
      setDownloadingId(null);
    }
  }

  async function handleConfirmDelete(attachmentId: string) {
    if (!allowDelete || deletingId) return;
    setErrorBanner(null);
    setDeletingId(attachmentId);
    try {
      const res = await deleteExpenseAttachmentAction(slug, attachmentId);
      if (!res.success) {
        setErrorBanner(res.error.message);
        setStatusBanner(null);
        setConfirmDeleteId(null);
        void onAttachmentsChanged();
        return;
      }
      setConfirmDeleteId(null);
      setStatusBanner("Attachment permanently removed.");
      await onAttachmentsChanged();
    } catch {
      setErrorBanner("An unexpected error occurred while removing the attachment.");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-gray-200 dark:border-zinc-800 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Paperclip className="h-4 w-4 text-gray-500 dark:text-zinc-400" />
          <h3 className="text-sm font-semibold text-gray-900 dark:text-zinc-100">
            Receipt Attachments
          </h3>
          <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-400">
            {attachments.length}
          </span>
        </div>

        {allowUpload && (
          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/webp"
              onChange={handleFileSelected}
              className="hidden"
              aria-label="Upload receipt file"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isUploading}
              onClick={() => fileInputRef.current?.click()}
            >
              {isUploading ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  Uploading...
                </>
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5 mr-1.5" />
                  Attach Receipt
                </>
              )}
            </Button>
          </div>
        )}
      </div>

      {!isActive && (
        <div className="rounded-md border border-amber-200 bg-amber-50/70 dark:border-amber-900/50 dark:bg-amber-950/20 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
          <Lock className="h-3.5 w-3.5 shrink-0" />
          <span>
            Attachments are read-only because this expense is{" "}
            <strong>{lifecycleStatus}</strong>.
          </span>
        </div>
      )}

      {allowUpload && (
        <p className="text-[11px] text-gray-500 dark:text-zinc-400">
          Accepted formats: PDF, JPEG, PNG, or WebP (max 5 MB). Stored in private tenant
          storage.
        </p>
      )}

      {statusBanner && (
        <div
          role="status"
          className="rounded-md border border-emerald-200 bg-emerald-50 dark:border-emerald-900/50 dark:bg-emerald-950/30 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{statusBanner}</span>
        </div>
      )}

      {errorBanner && (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 dark:border-red-900/50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{errorBanner}</span>
          </div>
          {unlistedRecoveryIntentId &&
            !pendingUploadIntents.some((i) => i.id === unlistedRecoveryIntentId) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={recoveringIntentId === unlistedRecoveryIntentId}
                onClick={() => void handleRecoverUpload(unlistedRecoveryIntentId)}
                className="h-7 px-2 text-[11px] shrink-0"
              >
                <RefreshCw className="h-3 w-3 mr-1" />
                {recoveringIntentId === unlistedRecoveryIntentId ? "Checking..." : "Recover"}
              </Button>
            )}
        </div>
      )}

      {pendingUploadIntents.length > 0 && (canUpload || canDelete) && (
        <div className="rounded-md border border-amber-200 bg-amber-50/70 dark:border-amber-900/50 dark:bg-amber-950/20 p-3 space-y-2">
          <p className="text-xs font-medium text-amber-900 dark:text-amber-200">
            Interrupted or pending receipt uploads ({pendingUploadIntents.length})
          </p>
          <ul className="space-y-1.5">
            {pendingUploadIntents.map((intent) => (
              <li
                key={intent.id}
                className="flex items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-300"
              >
                <span className="truncate">
                  {intent.fileName} ({formatMimeLabel(intent.mimeType)} ·{" "}
                  {formatFileSize(intent.fileSize)}) —{" "}
                  {intent.status === "cleanup_authorized"
                    ? "cleanup pending"
                    : "status unconfirmed"}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={recoveringIntentId === intent.id}
                  onClick={() => void handleRecoverUpload(intent.id)}
                  className="h-6 px-2 text-[11px] shrink-0"
                >
                  <RefreshCw className="h-3 w-3 mr-1" />
                  {recoveringIntentId === intent.id ? "Recovering..." : "Verify & Recover"}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {attachments.length === 0 ? (
        <p className="text-xs text-gray-500 dark:text-zinc-400 py-2">
          No receipt files attached yet.
        </p>
      ) : (
        <ul className="divide-y divide-gray-200 dark:divide-zinc-800 rounded-md border border-gray-200 dark:border-zinc-800">
          {attachments.map((att) => (
            <li key={att.id} className="p-3 space-y-2">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileText className="h-4 w-4 text-gray-400 shrink-0" />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-gray-900 dark:text-zinc-100 truncate">
                      {att.fileName}
                    </p>
                    <p className="text-[11px] text-gray-500 dark:text-zinc-400">
                      {formatMimeLabel(att.mimeType)} · {formatFileSize(att.fileSize)}
                    </p>
                    {att.deletionRequestedAt && (
                      <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
                        Removal incomplete — click Remove again to finish cleanup.
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={downloadingId === att.id}
                    aria-label={`Download ${att.fileName}`}
                    onClick={() => void handleDownload(att.id)}
                    className="h-7 px-2.5 text-xs"
                  >
                    {downloadingId === att.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <>
                        <Download className="h-3 w-3 mr-1" />
                        Download
                      </>
                    )}
                  </Button>

                  {allowDelete && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={deletingId === att.id}
                      aria-label={`Remove ${att.fileName}`}
                      onClick={() => setConfirmDeleteId(att.id)}
                      className="h-7 px-2.5 text-xs text-red-600 border-red-200 hover:bg-red-50 dark:text-red-400 dark:border-red-900/50 dark:hover:bg-red-950/30"
                    >
                      <Trash2 className="h-3 w-3 mr-1" />
                      Remove
                    </Button>
                  )}
                </div>
              </div>

              {confirmDeleteId === att.id && allowDelete && (
                <div className="rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 px-3 py-2 flex items-center justify-between gap-2 text-xs">
                  <span className="text-red-800 dark:text-red-200">
                    Remove <strong>{att.fileName}</strong> permanently?
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={deletingId === att.id}
                      onClick={() => setConfirmDeleteId(null)}
                      className="h-6 px-2 text-[11px]"
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={deletingId === att.id}
                      onClick={() => void handleConfirmDelete(att.id)}
                      className="h-6 px-2 text-[11px]"
                    >
                      {deletingId === att.id ? "Removing..." : "Confirm Remove"}
                    </Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
