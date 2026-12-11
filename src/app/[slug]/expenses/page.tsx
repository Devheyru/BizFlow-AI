import React from "react";
import { notFound } from "next/navigation";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import {
  getExpenseCategoriesAction,
  getExpensesAction,
} from "@/actions/expense-actions";
import { ExpensesListView } from "@/components/expenses/expenses-list-view";
import type { ActionResult } from "@/types/auth";
import type { ExpenseCategory } from "@/types/expenses";

interface ExpensesPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function pickString(val: string | string[] | undefined): string | undefined {
  return typeof val === "string" ? val : Array.isArray(val) ? val[0] : undefined;
}

function pickOptionalTrimmed(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export default async function ExpensesPage({ params, searchParams }: ExpensesPageProps) {
  const { slug } = await params;
  const resolvedSearchParams = await searchParams;

  const context = await getTenantContext(slug);
  if (!hasPermission(context, "expenses:read")) {
    notFound();
  }

  const canCreate = hasPermission(context, "expenses:create");
  const canUpdate = hasPermission(context, "expenses:update");
  const canPay = hasPermission(context, "expenses:pay");
  const canVoid = hasPermission(context, "expenses:void");
  const canViewCategories =
    hasPermission(context, "expense_categories:read") ||
    hasPermission(context, "expense_categories:manage");
  const canManageCategories = hasPermission(context, "expense_categories:manage");

  const currency = context.organization.currency;
  const defaultExpenseDate = getOrgLocalDateString(context.organization.timezone);

  const pageParam = pickOptionalTrimmed(pickString(resolvedSearchParams.page));
  const pageSizeParam = pickOptionalTrimmed(pickString(resolvedSearchParams.pageSize));
  const initialExpenseId = pickOptionalTrimmed(pickString(resolvedSearchParams.expenseId)) ?? null;

  const query = {
    search: pickString(resolvedSearchParams.search),
    categoryId: pickOptionalTrimmed(pickString(resolvedSearchParams.categoryId)),
    lifecycleStatus: pickString(resolvedSearchParams.lifecycleStatus) ?? "all",
    paymentStatus: pickString(resolvedSearchParams.paymentStatus) ?? "all",
    fromDate: pickOptionalTrimmed(pickString(resolvedSearchParams.fromDate)),
    toDate: pickOptionalTrimmed(pickString(resolvedSearchParams.toDate)),
    sortBy: pickString(resolvedSearchParams.sortBy) ?? "expense_date",
    sortOrder: pickString(resolvedSearchParams.sortOrder) ?? "desc",
    page: pageParam !== undefined ? Number(pageParam) : 1,
    pageSize: pageSizeParam !== undefined ? Number(pageSizeParam) : 20,
  };

  const categoriesPromise: Promise<ActionResult<ExpenseCategory[]>> = canViewCategories
    ? getExpenseCategoriesAction(slug, true)
    : Promise.resolve({ success: true, data: [] });

  const [expensesResult, categoriesResult] = await Promise.all([
    getExpensesAction(slug, query),
    categoriesPromise,
  ]);

  const initialData = expensesResult.success
    ? expensesResult.data
    : {
        items: [],
        totalCount: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      };

  const initialCategories = categoriesResult.success ? categoriesResult.data : [];

  const errorMessage = !expensesResult.success
    ? expensesResult.error.message
    : !categoriesResult.success
      ? categoriesResult.error.message
      : null;

  return (
    <div className="container mx-auto py-6 px-4 max-w-7xl">
      <ExpensesListView
        slug={slug}
        initialData={initialData}
        initialCategories={initialCategories}
        currency={currency}
        defaultExpenseDate={defaultExpenseDate}
        canCreate={canCreate}
        canUpdate={canUpdate}
        canPay={canPay}
        canVoid={canVoid}
        canViewCategories={canViewCategories}
        canManageCategories={canManageCategories}
        initialExpenseId={initialExpenseId}
        errorMessage={errorMessage}
      />
    </div>
  );
}
