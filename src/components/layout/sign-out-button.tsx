"use client";

import React from "react";
import { LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useInvalidateAnalyticsQueries } from "@/components/providers/analytics-query-provider";

/**
 * Client Sign-Out submit button that clears the tenant/role-isolated
 * TanStack Query cache before submitting the server signOutAction form.
 */
export function SignOutButton() {
  const { clearAllQueries } = useInvalidateAnalyticsQueries();

  return (
    <Button
      type="submit"
      variant="outline"
      size="sm"
      onClick={() => clearAllQueries()}
      className="gap-2 text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
      aria-label="Sign out of account"
    >
      <LogOut className="h-4 w-4" aria-hidden="true" />
      <span className="hidden sm:inline">Sign Out</span>
    </Button>
  );
}
