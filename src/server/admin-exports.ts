import "server-only";
import PDFDocument from "pdfkit";
import { formatCents, type readReconciliation } from "./admin-reports";

type Report = Awaited<ReturnType<typeof readReconciliation>>;
type Cell = string | number | null;
const whitespace = /^[\s\p{Cf}\p{Cc}]*/u;

/** CSV quoting is structural; the leading apostrophe is a separate spreadsheet formula safeguard. */
export function csvCell(cell: Cell) {
  if (cell === null) return "";
  if (typeof cell === "number") return String(cell);
  const leading = cell.match(whitespace)?.[0] ?? "";
  const dangerous = /^[=+\-@＝＋－＠−]/u.test(cell.slice(leading.length)) || /[\t\r\n]/u.test(leading);
  return `"${(dangerous ? "'" + cell : cell).replaceAll('"', '""')}"`;
}

export function reconciliationCsv(report: Report) {
  const columns = ["record_type", "code", "buyer", "booth", "status", "provenance", "parent_code",
    "gross_cash_cents", "refunds_cents", "net_cash_cents", "issued_at", "redeemed_at", "voided_at", "void_reason",
    "cash_tickets_sold", "prize_tickets_issued", "voided_count", "redeemed_count", "policy", "search", "sort", "org_id", "catalog_item", "score", "prize", "prize_status"];
  const t = report.totals;
  const rows: Cell[][] = [columns, ["summary", null, null, null, null, null, null,
    t.grossCashCents, t.refundsCents, t.netCashCents, null, null, null, null,
    t.cashTicketsSold, t.prizeTicketsIssued, t.voided, t.redeemed, report.policy, report.filter.q, report.filter.sort, report.orgId, null, null, null, null]];
  for (const ticket of report.tickets) {
    rows.push(["ticket", ticket.code, ticket.buyer, ticket.booth, ticket.status, ticket.provenance, ticket.parentCode,
      ticket.grossCashCents, ticket.refundsCents, ticket.netCashCents, ticket.issuedAt, ticket.redeemedAt,
      ticket.voidedAt, ticket.voidReason, null, null, null, null, null, null, null, report.orgId, ticket.catalogItem, ticket.score, ticket.prize, ticket.prizeStatus]);
  }
  return rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Built-in PDF fonts cover Latin-1. Render other code points explicitly rather than corrupting them. */
function pdfText(text: string) {
  return text.replace(/[^\x20-\x7e\xa0-\xff]/gu, (character) =>
    `\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`);
}

export async function reconciliationPdf(report: Report) {
  const doc = new PDFDocument({ size: "A4", margin: 42, info: { Title: "Carnival reconciliation" } });
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const t = report.totals;
  doc.font("Helvetica-Bold").fontSize(21).text("Carnival reconciliation");
  doc.font("Helvetica").fontSize(10).text(`Event ID: ${report.orgId}`);
  doc.text(`Search: ${pdfText(report.filter.q || "(all tickets)")} | Sort: ${report.filter.sort}`);
  doc.moveDown(0.5);
  doc.text(`Cash tickets sold: ${t.cashTicketsSold}   |   Prize tickets issued: ${t.prizeTicketsIssued}`);
  doc.text(`Voided: ${t.voided}   |   Redeemed: ${t.redeemed}`);
  doc.text(`Gross cash: ${formatCents(t.grossCashCents)}   |   Cash refunds: ${formatCents(t.refundsCents)}   |   Net cash: ${formatCents(t.netCashCents)}`);
  doc.moveDown(0.5).text(report.policy);
  doc.moveDown(0.5).fontSize(8).text("Amounts are shown in currency units. Unsupported text characters use Unicode escapes.");
  doc.moveDown(1).fontSize(13).font("Helvetica-Bold").text(`Matching tickets (${report.totalRows})`);
  for (const ticket of report.tickets) {
    if (doc.y > doc.page.maxY() - 100) doc.addPage();
    doc.moveDown(0.55).font("Helvetica-Bold").fontSize(10)
      .text(`${ticket.code} | ${ticket.status} | ${ticket.provenance}`);
    doc.font("Helvetica").fontSize(9)
      .text(`Buyer: ${pdfText(ticket.buyer ?? "-")} | Booth: ${pdfText(ticket.booth ?? "-")} | Parent: ${ticket.parentCode ?? "-"}`);
    if (ticket.score !== null) doc.text(`Score: ${ticket.score}`);
    if (ticket.prize) doc.text(`Prize: ${pdfText(ticket.prize)} | ${pdfText(ticket.prizeStatus ?? "-")}`);
    if (ticket.catalogItem) doc.text(`Catalog item: ${pdfText(ticket.catalogItem)}`);
    if (ticket.grossCashCents !== null) {
      doc.text(`Gross: ${formatCents(ticket.grossCashCents)} | Refund: ${formatCents(ticket.refundsCents!)} | Net: ${formatCents(ticket.netCashCents!)}`);
    }
    if (ticket.issuedAt) doc.text(`Issued: ${new Date(ticket.issuedAt).toISOString()}`);
    if (ticket.redeemedAt) doc.text(`Redeemed: ${new Date(ticket.redeemedAt).toISOString()}`);
    if (ticket.voidedAt) doc.text(`Voided: ${new Date(ticket.voidedAt).toISOString()} | ${pdfText(ticket.voidReason ?? "-")}`);
  }
  doc.end();
  return result;
}
