"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Edit2,
  FolderKanban,
  Loader2,
  Plus,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  archiveExpenseCategoryAction,
  createExpenseCategoryAction,
  getExpenseCategoriesAction,
  updateExpenseCategoryAction,
} from "@/actions/expense-actions";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";
import { getExpenseCategoryStatusBadge } from "@/lib/expenses/formatters";
import { expenseCategorySchema } from "@/lib/validations/expense-schemas";
import type { ExpenseCategory } from "@/types/expenses";

export interface ExpenseCategoriesModalProps {
  isOpen: boolean;
  onClose: () => void;
  slug: string;
  canManage: boolean;
  onCategoriesChanged: () => void;
}

export function ExpenseCategoriesModal({
  isOpen,
  onClose,
  slug,
  canManage,
  onCategoriesChanged,
}: ExpenseCategoriesModalProps) {
  const { invalidateOrgQueries } = useInvalidateAnalyticsQueries();
  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Create form
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");

  // Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");

  // Archive confirm state
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);

  const loadCategories = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const res = await getExpenseCategoriesAction(slug, true);
      if (!res.success) {
        setErrorMessage(res.error.message);
        setCategories([]);
      } else {
        setCategories(res.data);
      }
    } catch {
      setErrorMessage("Failed to load expense categories.");
    } finally {
      setIsLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    if (!isOpen) return;
    setNewName("");
    setNewDesc("");
    setEditingId(null);
    setConfirmArchiveId(null);
    setSuccessMessage(null);
    setErrorMessage(null);
    void loadCategories();
  }, [isOpen, loadCategories]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isMutating) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isMutating, onClose]);

  if (!isOpen) return null;

  async function handleCreateCategory(e: React.FormEvent) {
    e.preventDefault();
    if (!canManage || isMutating) return;

    setErrorMessage(null);
    setSuccessMessage(null);

    const parsed = expenseCategorySchema.safeParse({
      name: newName,
      description: newDesc.trim() ? newDesc : null,
    });
    if (!parsed.success) {
      setErrorMessage(parsed.error.issues[0]?.message || "Invalid category inputs.");
      return;
    }

    setIsMutating(true);
    try {
      const res = await createExpenseCategoryAction(slug, parsed.data);
      if (!res.success) {
        setErrorMessage(res.error.message);
        return;
      }
      setNewName("");
      setNewDesc("");
      setSuccessMessage(`Category "${res.data.name}" created.`);
      invalidateOrgQueries();
      await loadCategories();
      onCategoriesChanged();
    } catch {
      setErrorMessage("An unexpected error occurred while creating category.");
    } finally {
      setIsMutating(false);
    }
  }

  function startEdit(cat: ExpenseCategory) {
    setErrorMessage(null);
    setSuccessMessage(null);
    setConfirmArchiveId(null);
    setEditingId(cat.id);
    setEditName(cat.name);
    setEditDesc(cat.description ?? "");
  }

  async function handleSaveEdit(categoryId: string) {
    if (!canManage || isMutating) return;

    setErrorMessage(null);
    setSuccessMessage(null);

    const parsed = expenseCategorySchema.safeParse({
      name: editName,
      description: editDesc.trim() ? editDesc : null,
    });
    if (!parsed.success) {
      setErrorMessage(parsed.error.issues[0]?.message || "Invalid category inputs.");
      return;
    }

    setIsMutating(true);
    try {
      const res = await updateExpenseCategoryAction(slug, {
        categoryId,
        ...parsed.data,
      });
      if (!res.success) {
        setErrorMessage(res.error.message);
        return;
      }
      setEditingId(null);
      setSuccessMessage(`Category "${res.data.name}" updated.`);
      invalidateOrgQueries();
      await loadCategories();
      onCategoriesChanged();
    } catch {
      setErrorMessage("An unexpected error occurred while updating category.");
    } finally {
      setIsMutating(false);
    }
  }

  async function handleConfirmArchive(categoryId: string) {
    if (!canManage || isMutating) return;

    setErrorMessage(null);
    setSuccessMessage(null);
    setIsMutating(true);
    try {
      const res = await archiveExpenseCategoryAction(slug, categoryId);
      if (!res.success) {
        setErrorMessage(res.error.message);
        return;
      }
      setConfirmArchiveId(null);
      setSuccessMessage("Category archived cleanly. Historical expenses remain preserved.");
      invalidateOrgQueries();
      await loadCategories();
      onCategoriesChanged();
    } catch {
      setErrorMessage("An unexpected error occurred while archiving category.");
    } finally {
      setIsMutating(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Expense Categories"
    >
      <div className="relative flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl bg-white dark:bg-zinc-900 shadow-2xl border border-gray-200 dark:border-zinc-800">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-zinc-800 px-6 py-4">
          <div className="flex items-center gap-2">
            <FolderKanban className="h-5 w-5 text-blue-600 dark:text-blue-400" />
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-100">
                Expense Categories
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                Organize store expenses. Archived categories cannot be assigned to new records.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isMutating}
            onClick={onClose}
            aria-label="Close categories modal"
            className="h-8 w-8 p-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {errorMessage && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300 flex items-center gap-2"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {successMessage && (
            <div
              role="status"
              className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300 flex items-center gap-2"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{successMessage}</span>
            </div>
          )}

          {/* Create Category Form (expense_categories:manage) */}
          {canManage && (
            <form
              onSubmit={handleCreateCategory}
              className="rounded-lg border border-gray-200 dark:border-zinc-800 bg-gray-50/70 dark:bg-zinc-950/40 p-4 space-y-3"
            >
              <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-700 dark:text-zinc-300">
                Add New Category
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="new-category-name" className="text-xs">
                    Category Name *
                  </Label>
                  <Input
                    id="new-category-name"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="e.g. Courier & Shipping"
                    maxLength={100}
                    disabled={isMutating}
                    required
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="new-category-desc" className="text-xs">
                    Description (optional)
                  </Label>
                  <Input
                    id="new-category-desc"
                    value={newDesc}
                    onChange={(e) => setNewDesc(e.target.value)}
                    placeholder="Optional notes"
                    maxLength={500}
                    disabled={isMutating}
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={isMutating || !newName.trim()}>
                  {isMutating ? (
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5 mr-1.5" />
                  )}
                  Create Category
                </Button>
              </div>
            </form>
          )}

          {/* Categories List */}
          {isLoading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-sm text-gray-500 dark:text-zinc-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading expense categories...</span>
            </div>
          ) : categories.length === 0 ? (
            <div className="py-8 text-center text-sm text-gray-500 dark:text-zinc-400">
              No expense categories found.
            </div>
          ) : (
            <ul className="divide-y divide-gray-200 dark:divide-zinc-800 rounded-lg border border-gray-200 dark:border-zinc-800">
              {categories.map((cat) => {
                const isArchived = cat.status === "archived";
                const badge = getExpenseCategoryStatusBadge(cat.status);
                const isEditing = editingId === cat.id;
                const isConfirmingArchive = confirmArchiveId === cat.id;

                return (
                  <li key={cat.id} className="p-3.5 space-y-2.5">
                    {isEditing ? (
                      <div className="space-y-2.5">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <Input
                            aria-label={`Edit name for ${cat.name}`}
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            maxLength={100}
                            disabled={isMutating}
                          />
                          <Input
                            aria-label={`Edit description for ${cat.name}`}
                            value={editDesc}
                            onChange={(e) => setEditDesc(e.target.value)}
                            placeholder="Description"
                            maxLength={500}
                            disabled={isMutating}
                          />
                        </div>
                        <div className="flex justify-end gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isMutating}
                            onClick={() => setEditingId(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={isMutating || !editName.trim()}
                            onClick={() => void handleSaveEdit(cat.id)}
                          >
                            Save
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`font-medium text-sm ${
                                isArchived
                                  ? "text-gray-500 dark:text-zinc-500 line-through"
                                  : "text-gray-900 dark:text-zinc-100"
                              }`}
                            >
                              {cat.name}
                            </span>
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium ring-1 ring-inset ${
                                isArchived
                                  ? "bg-gray-100 text-gray-600 ring-gray-300 dark:bg-zinc-800 dark:text-zinc-400 dark:ring-zinc-700"
                                  : "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-500/30"
                              }`}
                            >
                              {badge.label}
                            </span>
                            {cat.isSystemDefault && (
                              <span className="text-[11px] text-gray-500 dark:text-zinc-400">
                                Default
                              </span>
                            )}
                          </div>
                          {cat.description && (
                            <p className="text-xs text-gray-500 dark:text-zinc-400 truncate">
                              {cat.description}
                            </p>
                          )}
                        </div>

                        {canManage && !isArchived && (
                          <div className="flex items-center gap-1.5 shrink-0">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={isMutating}
                              aria-label={`Edit category ${cat.name}`}
                              onClick={() => startEdit(cat)}
                              className="h-7 px-2.5 text-xs"
                            >
                              <Edit2 className="h-3 w-3 mr-1" />
                              Edit
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={isMutating}
                              aria-label={`Archive category ${cat.name}`}
                              onClick={() => {
                                setEditingId(null);
                                setConfirmArchiveId(cat.id);
                              }}
                              className="h-7 px-2.5 text-xs text-amber-700 border-amber-200 hover:bg-amber-50 dark:text-amber-300 dark:border-amber-900/50 dark:hover:bg-amber-950/30"
                            >
                              <Archive className="h-3 w-3 mr-1" />
                              Archive
                            </Button>
                          </div>
                        )}
                      </div>
                    )}

                    {isConfirmingArchive && (
                      <div className="rounded-md border border-amber-200 bg-amber-50/70 dark:border-amber-900/50 dark:bg-amber-950/20 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <p className="text-xs text-amber-900 dark:text-amber-200">
                          Archive <strong>{cat.name}</strong>? Archived categories cannot be
                          reactivated or assigned to new expenses.
                        </p>
                        <div className="flex items-center gap-2 shrink-0">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isMutating}
                            onClick={() => setConfirmArchiveId(null)}
                            className="h-7 text-xs"
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            disabled={isMutating}
                            onClick={() => void handleConfirmArchive(cat.id)}
                            className="h-7 text-xs"
                          >
                            Confirm Archive
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="border-t border-gray-200 dark:border-zinc-800 px-6 py-3 flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
