import { getAuthoritativeCurrencyExponent } from "@/lib/invoices/financial-calc";
import {
  normalizeExactDecimalInput,
  scaledBigIntToDecimalString,
  validateAndScaleBigInt,
} from "@/lib/invoices/print-formatters";
import type { ExportColumnDefinition, ExportReportDataset } from "@/types/analytics";

export const MAX_EXPORT_ROWS = 10_000;
const FORMULA_PREFIX_CHARS = new Set(["=", "+", "-", "@", "\t", "\r"]);

/**
 * Neutralizes spreadsheet formula injection strictly for untrusted text fields.
 * Inspects both raw leading character and trimStart() leading character against `=`, `+`, `-`, `@`, `\t`, `\r`.
 */
export function neutralizeCsvTextFormula(rawText: string): string {
  if (rawText.length === 0) return "";
  const firstRaw = rawText[0] ?? "";
  const firstTrimmed = rawText.trimStart()[0] ?? "";
  if (FORMULA_PREFIX_CHARS.has(firstRaw) || FORMULA_PREFIX_CHARS.has(firstTrimmed)) {
    return `'${rawText}`;
  }
  return rawText;
}

/**
 * Formats a typed CSV cell value according to its column semantic type:
 * - Validated numeric types (`money`, `quantity`, `number`, `percent`) preserve legitimate
 *   negative values (e.g. `-125.50`) without `'`.
 * - `date` preserves strict calendar/timestamp strings cleanly when valid, falling back to safe text neutralization.
 * - `text` applies formula-injection neutralization before RFC 4180 quoting.
 */
export function formatTypedCsvCell(
  rawValue: unknown,
  colType: ExportColumnDefinition["type"],
  currency: string
): string {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return "";
  }

  switch (colType) {
    case "money": {
      const exponent = getAuthoritativeCurrencyExponent(currency);
      const normalized = normalizeExactDecimalInput(rawValue, "csv.money");
      const scaled = validateAndScaleBigInt(normalized, exponent, "csv.money");
      return scaledBigIntToDecimalString(scaled, exponent);
    }
    case "quantity": {
      const normalized = normalizeExactDecimalInput(rawValue, "csv.quantity");
      const scaled = validateAndScaleBigInt(normalized, 4, "csv.quantity");
      return scaledBigIntToDecimalString(scaled, 4, { trimTrailingZeros: true });
    }
    case "number": {
      const str = String(rawValue).trim();
      if (/^-?\d+(\.\d+)?$/.test(str)) {
        return str;
      }
      return neutralizeCsvTextFormula(String(rawValue));
    }
    case "percent": {
      const normalized = normalizeExactDecimalInput(rawValue, "csv.percent");
      const scaled = validateAndScaleBigInt(normalized, 1, "csv.percent");
      return scaledBigIntToDecimalString(scaled, 1);
    }
    case "date": {
      const str = String(rawValue).trim();
      if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?.*)?$/.test(str)) {
        return str;
      }
      return neutralizeCsvTextFormula(String(rawValue));
    }
    case "text":
    default:
      return neutralizeCsvTextFormula(String(rawValue));
  }
}

export function quoteRfc4180Field(value: string): string {
  if (
    value.includes(",") ||
    value.includes('"') ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * T042 (US6): Zero-dependency RFC 4180 CSV serializer (`FR-032`, `FR-033`, `SEC-008`):
 * - UTF-8 BOM `\uFEFF`
 * - Strict column semantic typing (never corrupts legitimate negative numbers with `'`)
 * - Formula neutralization on untrusted text beginning with `=`, `+`, `-`, `@`, `\t`, `\r`
 * - Exact `get_currency_exponent` monetary decimals
 * - Summary totals footer rows
 */
export function buildAnalyticsCsvBuffer(dataset: ExportReportDataset): Buffer {
  if (dataset.rows.length > MAX_EXPORT_ROWS || dataset.totalCount > MAX_EXPORT_ROWS) {
    throw new Error(`Export row count exceeds ${MAX_EXPORT_ROWS} limit.`);
  }

  const lines: string[] = [];

  // Metadata header comment lines (safe neutralized text)
  lines.push(
    [
      quoteRfc4180Field(neutralizeCsvTextFormula("BizFlow AI Analytics Export")),
      quoteRfc4180Field(neutralizeCsvTextFormula(dataset.organizationName)),
      quoteRfc4180Field(dataset.reportKey),
      quoteRfc4180Field(dataset.currency),
      quoteRfc4180Field(dataset.timezone),
      quoteRfc4180Field(`${dataset.fromDate} to ${dataset.toDate}`),
    ].join(",")
  );

  // Column header row
  lines.push(
    dataset.columns
      .map((col) => quoteRfc4180Field(neutralizeCsvTextFormula(col.label)))
      .join(",")
  );

  // Data rows
  for (const row of dataset.rows) {
    const cells = dataset.columns.map((col) => {
      const formatted = formatTypedCsvCell(row[col.key], col.type, dataset.currency);
      return quoteRfc4180Field(formatted);
    });
    lines.push(cells.join(","));
  }

  // Summary totals footer section
  const summaryEntries = Object.entries(dataset.summaryTotals).filter(
    ([key, val]) =>
      key !== "netProfit" &&
      key !== "accountingNetProfit" &&
      val !== null &&
      val !== undefined
  );
  if (summaryEntries.length > 0) {
    lines.push("");
    lines.push("Summary Totals,Value");
    for (const [key, val] of summaryEntries) {
      const isMoneyLike =
        typeof val === "string" && /^-?\d+(\.\d{1,4})$/.test(val.trim());
      const cellVal = isMoneyLike
        ? formatTypedCsvCell(val, "money", dataset.currency)
        : neutralizeCsvTextFormula(String(val));
      lines.push(
        `${quoteRfc4180Field(neutralizeCsvTextFormula(key))},${quoteRfc4180Field(cellVal)}`
      );
    }
  }

  const csvBody = "\uFEFF" + lines.join("\r\n") + "\r\n";
  return Buffer.from(csvBody, "utf8");
}
