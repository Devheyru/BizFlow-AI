import { describe, expect, it } from "vitest";
import {
  buildAnalyticsCsvBuffer,
  formatTypedCsvCell,
  neutralizeCsvTextFormula,
} from "@/lib/analytics/csv-builder";
import { buildAnalyticsSummaryPdfBuffer } from "@/lib/analytics/pdf-summary-builder";
import type { ExportReportDataset } from "@/types/analytics";

function makeSampleDataset(overrides?: Partial<ExportReportDataset>): ExportReportDataset {
  return {
    reportKey: "sales",
    organizationName: "Acme (North) \\ Store",
    currency: "USD",
    timezone: "America/New_York",
    fromDate: "2026-03-01",
    toDate: "2026-03-31",
    asOfDate: "2026-03-31",
    totalCount: 2,
    columns: [
      { key: "documentNumber", label: "Document #", type: "text" },
      { key: "customerName", label: "Customer", type: "text" },
      { key: "quantity", label: "Qty", type: "quantity" },
      { key: "amount", label: "Amount", type: "money" },
      { key: "createdAt", label: "Timestamp", type: "date" },
    ],
    summaryTotals: {
      posGrossProfit: "150.2500",
      posNetSales: "-125.5000",
      netProfit: "999999.0000",
      accountingNetProfit: "999999.0000",
    },
    rows: [
      {
        documentNumber: "SAL-001",
        customerName: '=SUM(A1:A2), "Quoted"\nLine',
        quantity: "2.5000",
        amount: "120.5000",
        createdAt: "2026-03-10",
      },
      {
        documentNumber: "RET-001",
        customerName: "-2+3@calc",
        quantity: "-1.0000",
        amount: "-125.5000",
        createdAt: "2026-03-11",
      },
    ],
    ...overrides,
  };
}

describe("T047 (US6): CSV & PDF Summary Export Builders Unit Tests", () => {
  it("prepends UTF-8 BOM, preserves legitimate negative numeric decimals, and neutralizes formula-capable untrusted text", () => {
    expect(neutralizeCsvTextFormula("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(neutralizeCsvTextFormula("+1+1")).toBe("'+1+1");
    expect(neutralizeCsvTextFormula("-1+1")).toBe("'-1+1");
    expect(neutralizeCsvTextFormula("@SUM(1)")).toBe("'@SUM(1)");
    expect(neutralizeCsvTextFormula("\t=1")).toBe("'\t=1");
    expect(neutralizeCsvTextFormula("\r+1")).toBe("'\r+1");
    expect(neutralizeCsvTextFormula("  =HYPERLINK()")).toBe("'  =HYPERLINK()");
    expect(neutralizeCsvTextFormula("Safe Name")).toBe("Safe Name");

    // Numeric semantic types MUST keep negative sign unescaped!
    expect(formatTypedCsvCell("-125.5000", "money", "USD")).toBe("-125.50");
    expect(formatTypedCsvCell("-1.5000", "quantity", "USD")).toBe("-1.5");
    expect(formatTypedCsvCell("-42", "number", "USD")).toBe("-42");

    const buf = buildAnalyticsCsvBuffer(makeSampleDataset());
    expect(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);

    const text = buf.toString("utf8").slice(1);
    expect(text).toContain('"\'=SUM(A1:A2), ""Quoted""\nLine"');
    expect(text).toContain("'-2+3@calc,-1,-125.50,2026-03-11");
    expect(text).toContain("posNetSales,-125.50");
    expect(text).not.toContain("netProfit");
    expect(text).not.toContain("999999");
  });

  it("enforces JPY (0 decimals) and KWD (3 decimals) exponent formatting in CSV output", () => {
    const jpyBuf = buildAnalyticsCsvBuffer(
      makeSampleDataset({
        currency: "JPY",
        summaryTotals: { posNetSales: "1500.0000" },
        rows: [
          {
            documentNumber: "JP-1",
            customerName: "+cmd",
            quantity: "3.0000",
            amount: "-1500.0000",
            createdAt: "2026-03-10",
          },
        ],
      })
    );
    expect(jpyBuf.toString("utf8")).toContain("JP-1,'+cmd,3,-1500,2026-03-10");

    const kwdBuf = buildAnalyticsCsvBuffer(
      makeSampleDataset({
        currency: "KWD",
        summaryTotals: { posNetSales: "10.1250" },
        rows: [
          {
            documentNumber: "KW-1",
            customerName: "Normal",
            quantity: "1.0000",
            amount: "-10.1250",
            createdAt: "2026-03-10",
          },
        ],
      })
    );
    expect(kwdBuf.toString("utf8")).toContain("KW-1,Normal,1,-10.125,2026-03-10");
  });

  it("rejects >10,000 rows cleanly inside buildAnalyticsCsvBuffer", () => {
    const tooManyRows = Array.from({ length: 10_001 }, (_, idx) => ({
      documentNumber: `S-${idx}`,
      customerName: "Buyer",
      quantity: "1",
      amount: "1.00",
      createdAt: "2026-03-01",
    }));
    expect(() =>
      buildAnalyticsCsvBuffer(
        makeSampleDataset({ totalCount: 10_001, rows: tooManyRows })
      )
    ).toThrow(/10000|10,000/);
  });

  it("builds valid multi-page WinAnsi PDF 1.4 buffer omitting Accounting Net Profit", () => {
    const pdfBuf = buildAnalyticsSummaryPdfBuffer(makeSampleDataset({ reportKey: "profitability" }));
    const rawPdf = pdfBuf.toString("latin1");
    expect(rawPdf.startsWith("%PDF-1.4\n")).toBe(true);
    expect(rawPdf.endsWith("%%EOF\n")).toBe(true);
    expect(rawPdf).toContain("Page 1 of 1");
    expect(rawPdf).toContain("Acme \\(North\\) \\\\ Store");
    expect(rawPdf).not.toContain("accountingNetProfit");
    expect(rawPdf).not.toContain("999999");
  });
});
