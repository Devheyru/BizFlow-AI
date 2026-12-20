"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  Users,
  Package,
  Warehouse,
  FileText,
  Receipt,
  BarChart3,
} from "lucide-react";
import type { AppRole } from "@/types/auth";

interface TenantNavProps {
  slug: string;
  role: AppRole;
  canViewProducts?: boolean;
  canViewInventory?: boolean;
  canViewInvoices?: boolean;
  canViewExpenses?: boolean;
  canViewReports?: boolean;
}

/**
 * Tenant Navigation Bar (T045, FR-001, Feature 003 T027, Feature 004 F004-UI-02, Feature 006 T062)
 * Displays navigation links for the active tenant workspace.
 * Gated by permission and role:
 * - Products navigation item is gated strictly by the authoritative canViewProducts boolean (products:read).
 * - Inventory navigation item is gated strictly by the authoritative canViewInventory boolean (inventory:read).
 * - Invoices navigation item is gated strictly by the authoritative canViewInvoices boolean (invoices:read).
 * - Expenses navigation item is gated strictly by the authoritative canViewExpenses boolean (expenses:read).
 * - Reports navigation item is gated strictly by the authoritative canViewReports boolean (reports:read).
 * - Employees navigation item is shown only for Owner, Admin, and Manager.
 */
export function TenantNav({
  slug,
  role,
  canViewProducts = false,
  canViewInventory = false,
  canViewInvoices = false,
  canViewExpenses = false,
  canViewReports = false,
}: TenantNavProps) {
  const pathname = usePathname();
  const currentPath = pathname ?? "";
  const canViewEmployees = role === "owner" || role === "admin" || role === "manager";

  const navItems = [
    {
      name: "Dashboard",
      href: `/${slug}/dashboard`,
      icon: LayoutDashboard,
      active: currentPath === `/${slug}/dashboard`,
    },
    ...(canViewProducts === true
      ? [
          {
            name: "Products",
            href: `/${slug}/products`,
            icon: Package,
            active: currentPath.startsWith(`/${slug}/products`),
          },
        ]
      : []),
    ...(canViewInventory === true
      ? [
          {
            name: "Inventory",
            href: `/${slug}/inventory`,
            icon: Warehouse,
            active: currentPath.startsWith(`/${slug}/inventory`),
          },
        ]
      : []),
    ...(canViewInvoices === true
      ? [
          {
            name: "Invoices",
            href: `/${slug}/invoices`,
            icon: FileText,
            active: currentPath.startsWith(`/${slug}/invoices`),
          },
        ]
      : []),
    ...(canViewExpenses === true
      ? [
          {
            name: "Expenses",
            href: `/${slug}/expenses`,
            icon: Receipt,
            active: currentPath.startsWith(`/${slug}/expenses`),
          },
        ]
      : []),
    ...(canViewReports === true
      ? [
          {
            name: "Reports",
            href: `/${slug}/reports`,
            icon: BarChart3,
            active: currentPath.startsWith(`/${slug}/reports`),
          },
        ]
      : []),
    ...(canViewEmployees
      ? [
          {
            name: "Employees",
            href: `/${slug}/employees`,
            icon: Users,
            active: currentPath.startsWith(`/${slug}/employees`),
          },
        ]
      : []),
  ];

  return (
    <nav
      className="flex items-center gap-1 sm:gap-2 overflow-x-auto"
      aria-label="Tenant Navigation"
    >
      {navItems.map((item) => {
        const Icon = item.icon;
        return (
          <Link
            key={item.href}
            href={item.href}
            className={`flex items-center gap-1.5 whitespace-nowrap px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
              item.active
                ? "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-semibold"
                : "text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800"
            }`}
          >
            <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{item.name}</span>
          </Link>
        );
      })}
    </nav>
  );
}
