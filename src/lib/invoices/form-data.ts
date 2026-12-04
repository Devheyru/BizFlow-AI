import "server-only";

import { createClient } from "@/lib/supabase/server";
import type {
  InvoiceCatalogProduct,
  InvoiceTaxSettingsSnapshot,
} from "@/components/invoices/invoice-form";
import type { CustomerRecord } from "@/types/customers";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InvoiceFormDependencies {
  products: InvoiceCatalogProduct[];
  taxSettings: InvoiceTaxSettingsSnapshot;
}

/**
 * Loads active product catalog items (strictly without `product_costs` or `inventory`)
 * and organization tax settings for creating or editing a draft invoice.
 */
export async function loadInvoiceFormDependencies(
  organizationId: string
): Promise<InvoiceFormDependencies> {
  const supabase = await createClient();

  const [productsResult, taxSettingsResult] = await Promise.all([
    supabase
      .from("products")
      .select("id, name, sku, selling_price, unit_of_measure")
      .eq("organization_id", organizationId)
      .eq("status", "active")
      .order("name", { ascending: true }),
    supabase
      .from("organization_tax_settings")
      .select("tax_name, default_tax_rate, is_tax_inclusive")
      .eq("organization_id", organizationId)
      .maybeSingle(),
  ]);

  const products: InvoiceCatalogProduct[] = (productsResult.data ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    sku: row.sku,
    sellingPrice: Number(row.selling_price ?? 0),
    unitOfMeasure: row.unit_of_measure ?? "unit",
  }));

  const taxSettings: InvoiceTaxSettingsSnapshot = taxSettingsResult.data
    ? {
        taxName: taxSettingsResult.data.tax_name ?? "VAT",
        defaultTaxRate: Number(taxSettingsResult.data.default_tax_rate ?? 0),
        isTaxInclusive: Boolean(taxSettingsResult.data.is_tax_inclusive),
      }
    : {
        taxName: "VAT",
        defaultTaxRate: 0,
        isTaxInclusive: false,
      };

  return {
    products,
    taxSettings,
  };
}

/**
 * Fetches a single tenant-scoped customer record to prefill `CustomerPicker`.
 */
export async function loadInvoiceCustomerRecord(
  organizationId: string,
  customerId: string | null | undefined
): Promise<CustomerRecord | null> {
  if (!customerId || !UUID_REGEX.test(customerId)) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("customers")
    .select(
      "id, organization_id, name, phone, email, notes, status, created_at, updated_at"
    )
    .eq("organization_id", organizationId)
    .eq("id", customerId)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  return {
    id: data.id,
    organizationId: data.organization_id,
    name: data.name,
    phone: data.phone,
    email: data.email,
    notes: data.notes,
    status: data.status === "archived" ? "archived" : "active",
    createdAt: data.created_at,
    updatedAt: data.updated_at,
  };
}
