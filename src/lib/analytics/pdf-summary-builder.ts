import { escapePdfLiteral, sanitizePdfInput } from "@/lib/invoices/pdf-builder";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { ExportColumnDefinition, ExportReportDataset } from "@/types/analytics";

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_LEFT = 36;
const MARGIN_RIGHT = PAGE_WIDTH - 36;
const TOP_START_Y = 802;
const BOTTOM_MARGIN_Y = 58;
const FOOTER_Y = 30;
const MAX_SUMMARY_PDF_ROWS = 250;

const REPORT_TITLES: Record<string, string> = {
  sales: "POS Sales Analytics Summary",
  revenue: "Revenue, Cash & Receivables Summary",
  expenses: "Active Operating Expenses Summary",
  inventory: "Inventory Health & Stock Movement Summary",
  customers: "Customer Purchase Analytics Summary",
  profitability: "Costed POS Profitability Summary (Excl. Net Profit)",
  executive_summary: "Executive Business Summary",
};

function formatPdfCellValue(
  rawVal: unknown,
  colType: ExportColumnDefinition["type"],
  currency: string
): string {
  if (rawVal === null || rawVal === undefined || rawVal === "") {
    return "—";
  }
  if (colType === "money") {
    try {
      return formatExactCurrency(String(rawVal), currency, "pdf.money");
    } catch {
      return String(rawVal);
    }
  }
  if (colType === "percent") {
    return `${String(rawVal)}%`;
  }
  return sanitizePdfInput(String(rawVal));
}

function estimateWidth(text: string, size: number): number {
  return text.length * size * 0.52;
}

class SummaryPdfCanvas {
  readonly pages: string[][] = [];
  private ops: string[] = [];
  cursorY = TOP_START_Y;

  constructor() {
    this.startPage();
  }

  startPage(): void {
    this.ops = [];
    this.pages.push(this.ops);
    this.cursorY = TOP_START_Y;
  }

  ensureSpace(requiredHeight: number, onNewPage?: () => void): void {
    if (this.cursorY - requiredHeight < BOTTOM_MARGIN_Y) {
      this.startPage();
      onNewPage?.();
    }
  }

  drawText(
    text: string,
    x: number,
    y: number,
    opts?: { font?: "F1" | "F2"; size?: number; rgb?: [number, number, number]; align?: "left" | "right" }
  ): void {
    const font = opts?.font ?? "F1";
    const size = opts?.size ?? 9;
    const [r, g, b] = opts?.rgb ?? [0.1, 0.12, 0.15];
    const clean = sanitizePdfInput(text).replace(/\n+/g, " ");
    const drawX = opts?.align === "right" ? x - estimateWidth(clean, size) : x;
    this.ops.push(
      "BT",
      `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`,
      `/${font} ${size} Tf`,
      `1 0 0 1 ${drawX.toFixed(2)} ${y.toFixed(2)} Tm`,
      `(${escapePdfLiteral(clean)}) Tj`,
      "ET"
    );
  }

  drawRule(y: number, weight = 0.6): void {
    this.ops.push(
      "q",
      "0.84 0.87 0.90 RG",
      `${weight.toFixed(2)} w`,
      `${MARGIN_LEFT.toFixed(2)} ${y.toFixed(2)} m`,
      `${MARGIN_RIGHT.toFixed(2)} ${y.toFixed(2)} l`,
      "S",
      "Q"
    );
  }
}

/**
 * T043 (US6): Deterministic multi-page A4 PDF 1.4 summary builder (`FR-034`, `NFR-007`).
 * Reuses `escapePdfLiteral`/`sanitizePdfInput`/`formatExactCurrency`, omits Accounting Net Profit,
 * and respects server-omitted permission blocks cleanly.
 */
export function buildAnalyticsSummaryPdfBuffer(
  dataset: ExportReportDataset
): Buffer {
  const canvas = new SummaryPdfCanvas();
  const title = REPORT_TITLES[dataset.reportKey] ?? "Analytics Summary Report";

  // Header
  canvas.drawText(title, MARGIN_LEFT, canvas.cursorY, { font: "F2", size: 15 });
  canvas.cursorY -= 18;
  canvas.drawText(
    `${dataset.organizationName}  |  Currency: ${dataset.currency}  |  Timezone: ${dataset.timezone}`,
    MARGIN_LEFT,
    canvas.cursorY,
    { font: "F1", size: 9, rgb: [0.35, 0.39, 0.44] }
  );
  canvas.cursorY -= 14;
  canvas.drawText(
    `Period: ${dataset.fromDate} to ${dataset.toDate}  |  As of Today: ${dataset.asOfDate}  |  Rows: ${dataset.totalCount}`,
    MARGIN_LEFT,
    canvas.cursorY,
    { font: "F1", size: 9, rgb: [0.35, 0.39, 0.44] }
  );
  canvas.cursorY -= 10;
  canvas.drawRule(canvas.cursorY, 1.0);
  canvas.cursorY -= 18;

  // Authorized Summary KPIs (explicitly excluding any netProfit key)
  const summaryEntries = Object.entries(dataset.summaryTotals).filter(
    ([k, v]) =>
      k !== "netProfit" &&
      k !== "accountingNetProfit" &&
      v !== null &&
      v !== undefined
  );

  if (summaryEntries.length > 0) {
    canvas.drawText("Authorized Summary Metrics", MARGIN_LEFT, canvas.cursorY, {
      font: "F2",
      size: 11,
    });
    canvas.cursorY -= 14;

    for (const [key, val] of summaryEntries) {
      canvas.ensureSpace(14);
      const isMoneyStr =
        typeof val === "string" && /^-?\d+\.\d{2,4}$/.test(val.trim());
      const formattedVal = isMoneyStr
        ? formatPdfCellValue(val, "money", dataset.currency)
        : sanitizePdfInput(String(val));
      canvas.drawText(key, MARGIN_LEFT + 4, canvas.cursorY, {
        font: "F1",
        size: 9,
        rgb: [0.28, 0.32, 0.38],
      });
      canvas.drawText(formattedVal, MARGIN_RIGHT - 4, canvas.cursorY, {
        font: "F2",
        size: 9,
        align: "right",
      });
      canvas.cursorY -= 13;
    }

    canvas.cursorY -= 8;
    canvas.drawRule(canvas.cursorY, 0.6);
    canvas.cursorY -= 16;
  }

  // Tabular rows preview (up to MAX_SUMMARY_PDF_ROWS for PDF readability)
  const visibleColumns = dataset.columns.slice(0, 6);
  const rowsToRender = dataset.rows.slice(0, MAX_SUMMARY_PDF_ROWS);
  if (visibleColumns.length > 0 && rowsToRender.length > 0) {
    const colWidth = (MARGIN_RIGHT - MARGIN_LEFT) / visibleColumns.length;

    const drawTableHeader = () => {
      canvas.drawText("Report Detail Summary", MARGIN_LEFT, canvas.cursorY, {
        font: "F2",
        size: 11,
      });
      canvas.cursorY -= 15;
      visibleColumns.forEach((col, idx) => {
        const label =
          col.label.length > 20 ? `${col.label.slice(0, 18)}..` : col.label;
        canvas.drawText(label, MARGIN_LEFT + idx * colWidth, canvas.cursorY, {
          font: "F2",
          size: 8,
          rgb: [0.25, 0.29, 0.35],
        });
      });
      canvas.cursorY -= 6;
      canvas.drawRule(canvas.cursorY, 0.5);
      canvas.cursorY -= 12;
    };

    drawTableHeader();

    for (const row of rowsToRender) {
      canvas.ensureSpace(16, drawTableHeader);
      visibleColumns.forEach((col, idx) => {
        const rawText = formatPdfCellValue(
          row[col.key],
          col.type,
          dataset.currency
        );
        const clipped =
          rawText.length > 22 ? `${rawText.slice(0, 20)}..` : rawText;
        canvas.drawText(clipped, MARGIN_LEFT + idx * colWidth, canvas.cursorY, {
          font: "F1",
          size: 8,
        });
      });
      canvas.cursorY -= 13;
    }

    if (dataset.rows.length > MAX_SUMMARY_PDF_ROWS) {
      canvas.ensureSpace(16);
      canvas.drawText(
        `Note: Showing first ${MAX_SUMMARY_PDF_ROWS} of ${dataset.rows.length} rows. Use CSV export for full row-level ledger.`,
        MARGIN_LEFT,
        canvas.cursorY,
        { font: "F1", size: 8, rgb: [0.45, 0.48, 0.52] }
      );
    }
  }

  // Footers
  const totalPages = canvas.pages.length;
  canvas.pages.forEach((ops, idx) => {
    const pageNum = idx + 1;
    ops.push(
      "q",
      "0.85 0.87 0.90 RG",
      "0.50 w",
      `${MARGIN_LEFT.toFixed(2)} ${(FOOTER_Y + 12).toFixed(2)} m`,
      `${MARGIN_RIGHT.toFixed(2)} ${(FOOTER_Y + 12).toFixed(2)} l`,
      "S",
      "Q",
      "BT",
      "0.45 0.48 0.52 rg",
      "/F1 8 Tf",
      `1 0 0 1 ${MARGIN_LEFT.toFixed(2)} ${FOOTER_Y.toFixed(2)} Tm`,
      `(${escapePdfLiteral(`${dataset.organizationName} - ${title}`)}) Tj`,
      "ET",
      "BT",
      "0.45 0.48 0.52 rg",
      "/F1 8 Tf",
      `1 0 0 1 ${(MARGIN_RIGHT - 55).toFixed(2)} ${FOOTER_Y.toFixed(2)} Tm`,
      `(${escapePdfLiteral(`Page ${pageNum} of ${totalPages}`)}) Tj`,
      "ET"
    );
  });

  const objects: string[] = [];
  const pageObjIds = canvas.pages.map((_, i) => 6 + i * 2);

  objects[1] = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  objects[2] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds
    .map((id) => `${id} 0 R`)
    .join(" ")}] /Count ${totalPages} >>\nendobj\n`;
  objects[3] = `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`;
  objects[4] = `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`;
  objects[5] = `5 0 obj\n<< /Title (${escapePdfLiteral(title)}) /Producer (BizFlow AI Analytics PDF 1.4) >>\nendobj\n`;

  for (let i = 0; i < totalPages; i += 1) {
    const pageId = 6 + i * 2;
    const streamId = pageId + 1;
    const streamBody = (canvas.pages[i] ?? []).join("\n") + "\n";
    const len = Buffer.byteLength(streamBody, "latin1");
    objects[pageId] =
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamId} 0 R >>\nendobj\n`;
    objects[streamId] =
      `${streamId} 0 obj\n<< /Length ${len} >>\nstream\n${streamBody}endstream\nendobj\n`;
  }

  const headerBuf = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1");
  const chunks: Buffer[] = [headerBuf];
  const offsets: number[] = [0];
  let cursor = headerBuf.length;
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = cursor;
    const buf = Buffer.from(objects[id] ?? "", "latin1");
    chunks.push(buf);
    cursor += buf.length;
  }
  const xrefOffset = cursor;
  const xref = [`xref\n0 ${objects.length}\n0000000000 65535 f \n`];
  for (let id = 1; id < objects.length; id += 1) {
    xref.push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref.join("") + trailer, "latin1"));
  return Buffer.concat(chunks);
}
