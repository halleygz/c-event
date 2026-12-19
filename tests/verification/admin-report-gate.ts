import assert from "node:assert/strict";
import { assertFormulaCellEscaped, csvCells, pdfText } from "./admin-exports";
import { adminActors, history } from "./admin-fixture";
import { exportRoute } from "./admin-http";
import { type VerificationHttp } from "./isolated";
import { json } from "./runner";

type Totals = Record<"cashTicketsSold" | "prizeTicketsIssued" | "voided" | "redeemed" |
  "grossCashCents" | "refundsCents" | "netCashCents", string>;
type Ticket = {
  code: string; buyer: string | null; catalogItem: string | null; provenance: string;
  status: string; parentCode: string | null; grossCashCents: number | null;
  refundsCents: number | null; netCashCents: number | null;
};
type Event = {
  code: string; buyer: string | null; createdAt: string; eventId: string; eventType: string;
  actorName: string; metadata: Record<string, unknown>;
};

function expected(tenant: "north" | "south"): Totals {
  const t = history[tenant];
  return {
    cashTicketsSold: String(t.cashCount), prizeTicketsIssued: String(t.prizeCount),
    voided: String(t.voided), redeemed: String(t.redeemed),
    grossCashCents: String(t.grossCents), refundsCents: String(t.refundsCents), netCashCents: String(t.netCents),
  };
}

export async function reconciliation(http: VerificationHttp, filters: Record<string, string> = {}) {
  const response = await http.request(`/api/admin/reconciliation?${new URLSearchParams(filters)}`);
  const { data } = await json<{ data: { totals: Totals; totalRows: string; orgId: string; tickets: Ticket[] } }>(
    response, 200, "reconciliation JSON",
  );
  return data;
}

export async function audit(http: VerificationHttp, filters: Record<string, string> = {}) {
  const response = await http.request(`/api/admin/audit?${new URLSearchParams(filters)}`);
  const { data } = await json<{ data: { orgId: string; totalRows: string; events: Event[] } }>(response, 200, "audit JSON");
  return data;
}

export async function auditGate(north: VerificationHttp, south: VerificationHttp, org: { north: string; south: string }) {
  const full = await audit(north, { sort: "oldest" });
  assert.equal(full.orgId, org.north);
  assert.equal(full.totalRows, String(history.north.eventCount));
  assert.ok(full.events.every((event) => event.actorName === adminActors.north.name));
  const newest = await audit(north);
  assert.deepEqual(newest.events.map((event) => event.eventId).reverse(), full.events.map((event) => event.eventId));
  for (let i = 1; i < full.events.length; i++) {
    const prev = full.events[i - 1];
    const curr = full.events[i];
    assert.ok(Date.parse(curr.createdAt) > Date.parse(prev.createdAt)
      || (curr.createdAt === prev.createdAt && BigInt(curr.eventId) > BigInt(prev.eventId)), "audit ordering");
  }
  const exact = await audit(north, { q: "0001", sort: "oldest" });
  assert.equal(exact.totalRows, "6");
  assert.deepEqual(exact.events.map((event) => event.eventType), [
    "created", "sold", "checked_in", "prize_issued", "prize_redeemed", "redeemed",
  ]);
  assert.ok(exact.events.every((event) => event.code === "HIST-0001"));

  const buyer = await audit(north, { q: "MaRA RI" });
  assert.equal(buyer.totalRows, "8");
  assert.deepEqual([...new Set(buyer.events.map((event) => event.code))].sort(), history.northBuyerMatches);
  assert.ok(buyer.events.every((event) => event.buyer === "Mara River"));
  assert.equal((await audit(north, { q: history.otherTenantMarker })).totalRows, "0");
  const foreign = await audit(south, { q: "MaRA RI" });
  assert.equal(foreign.orgId, org.south);
  assert.equal(foreign.totalRows, "3");
  assert.ok(foreign.events.every((event) => event.buyer === "Mara River South-Only"));

  for (const q of ["%", "_", "100%_tea"]) {
    const literal = await audit(north, { q });
    assert.equal(literal.totalRows, "5", `audit literal search ${q}`);
    assert.ok(literal.events.every((event) => event.code === "HIST-0003"));
    assert.equal(literal.events.find((event) => event.eventType === "voided")?.metadata.refundAmountCents, 250);
  }
  assert.equal((await audit(north, { q: "100%Xtea" })).totalRows, "0");
}

export async function numericSearchGate(north: VerificationHttp) {
  // The fixture has a buyer named "Rory 100%_Tea", but serial 100 is absent.
  // Documented numeric mode must match serial only, not a buyer substring.
  const filters = { q: "100" };
  const [events, report] = await Promise.all([audit(north, filters), reconciliation(north, filters)]);
  assert.deepEqual({
    audit: events.events.map((row) => row.code), reconciliation: report.tickets.map((row) => row.code),
  }, { audit: [], reconciliation: [] }, "q=100 should not match buyer text in exact-serial mode (docs/ADMIN.md:114)");
  assert.equal(events.totalRows, "0");
  assert.equal(report.totalRows, "0");
  const zero: Totals = {
    cashTicketsSold: "0", prizeTicketsIssued: "0", voided: "0", redeemed: "0",
    grossCashCents: "0", refundsCents: "0", netCashCents: "0",
  };
  assert.deepEqual(report.totals, zero);
  const { at, summary, details } = csvSummary(csvCells(await (await exportFile(north, "csv", filters)).text()), zero);
  assert.equal(summary[at("search")], "100");
  assert.equal(details.length, 0, "numeric CSV contains no ticket records");
  const pdf = await pdfText(new Uint8Array(await (await exportFile(north, "pdf", filters)).arrayBuffer()));
  assertPdfSummary(pdf, zero, "0");
  assert.ok(pdf.includes("Search: 100 | Sort: serial"));
  assert.doesNotMatch(pdf, /HIST-\d+|Rory 100%_Tea/);
  const matched = await reconciliation(north, { q: "0003" });
  assert.equal(matched.totalRows, "1");
  assert.deepEqual(matched.tickets.map((row) => row.code), ["HIST-0003"]);
}

function cents(value: string) {
  return `${Math.floor(Number(value) / 100)}.${String(Number(value) % 100).padStart(2, "0")}`;
}

export function assertPdfSummary(text: string, totals: Totals, rows: string) {
  for (const line of [
    `Cash tickets sold: ${totals.cashTicketsSold} | Prize tickets issued: ${totals.prizeTicketsIssued}`,
    `Voided: ${totals.voided} | Redeemed: ${totals.redeemed}`,
    `Gross cash: ${cents(totals.grossCashCents)} | Cash refunds: ${cents(totals.refundsCents)} | Net cash: ${cents(totals.netCashCents)}`,
    `Matching tickets (${rows})`,
  ]) assert.ok(text.includes(line), `PDF is missing expected line: ${line}`);
}

function csvSummary(records: string[][], totals: Totals) {
  const [head, summary, ...details] = records;
  const at = (name: string) => {
    const index = head.indexOf(name);
    assert.ok(index >= 0, `missing CSV column: ${name}`);
    return index;
  };
  assert.equal(summary[at("record_type")], "summary");
  assert.ok(details.every((row) => row.length === head.length && row[at("record_type")] === "ticket"));
  const mappings = {
    cashTicketsSold: "cash_tickets_sold", prizeTicketsIssued: "prize_tickets_issued", voided: "voided_count",
    redeemed: "redeemed_count", grossCashCents: "gross_cash_cents", refundsCents: "refunds_cents", netCashCents: "net_cash_cents",
  } as const;
  for (const key of Object.keys(mappings) as (keyof Totals)[]) {
    assert.equal(summary[at(mappings[key])], totals[key], `CSV total ${key}`);
  }
  return { at, summary, details };
}

async function exportFile(http: VerificationHttp, type: "csv" | "pdf", options: Record<string, string>) {
  const response = await http.request(exportRoute(type, options));
  assert.equal(response.status, 200, `export ${type}`);
  assert.match(response.headers.get("content-type") ?? "", type === "csv" ? /^text\/csv\b/ : /^application\/pdf\b/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-disposition") ?? "", new RegExp(`^attachment;.*\\.${type}"$`));
  return response;
}

export async function reportAndExports(
  north: VerificationHttp, south: VerificationHttp, org: { north: string; south: string },
) {
  const report = await reconciliation(north);
  assert.equal(report.orgId, org.north);
  assert.deepEqual(report.totals, expected("north"));
  assert.equal(report.totalRows, "8");
  const bonus = report.tickets.find((row) => row.code === "HIST-0004");
  assert.ok(bonus);
  assert.deepEqual([bonus.provenance, bonus.parentCode, bonus.grossCashCents, bonus.refundsCents, bonus.netCashCents],
    ["prize", "HIST-0001", null, null, null]);
  assert.deepEqual(report.tickets.filter((row) => row.catalogItem === history.formulaCatalog)
    .map((row) => [row.grossCashCents, row.refundsCents]), [[475, 0], [600, 250]]);
  assert.deepEqual((await reconciliation(south)).totals, expected("south"));
  const page2 = await reconciliation(north, { page: "2" });
  assert.deepEqual(page2.totals, report.totals);
  assert.equal(page2.tickets.length, 0);

  const opts = { org: org.north, page: "2" };
  const csv = await (await exportFile(north, "csv", opts)).text();
  assert.equal(await (await exportFile(north, "csv", opts)).text(), csv, "repeatable CSV");
  const rows = csvCells(csv);
  const { details, at } = csvSummary(rows, report.totals);
  assert.deepEqual(details.map((row) => row[at("code")]), report.tickets.map((row) => row.code));
  assert.ok(details.every((row) => row[at("org_id")] === org.north));
  assert.ok(!csv.includes(history.otherTenantMarker));
  for (const formula of [history.formulaBuyer, history.formulaBooth, history.formulaCatalog, '@Partial refund, "original transaction"']) {
    assertFormulaCellEscaped(rows, formula);
  }
  const obscured = "\u200b=1+1";
  assertFormulaCellEscaped(csvCells(await (await exportFile(north, "csv", { q: obscured })).text()), obscured);
  const bonusCsv = details.find((row) => row[at("code")] === "HIST-0004")!;
  assert.deepEqual(["provenance", "parent_code", "gross_cash_cents", "refunds_cents", "net_cash_cents"]
    .map((k) => bonusCsv[at(k)]), ["prize", "HIST-0001", "", "", ""]);
  const extracted = await pdfText(new Uint8Array(await (await exportFile(north, "pdf", opts)).arrayBuffer()));
  assertPdfSummary(extracted, report.totals, report.totalRows);
  assert.equal(await pdfText(new Uint8Array(await (await exportFile(north, "pdf", opts)).arrayBuffer())), extracted,
    "repeatable extracted PDF");
  assert.ok(extracted.includes("HIST-0004 | sold | prize"));
  assert.ok(extracted.includes("Parent: HIST-0001"));
  assert.ok(extracted.includes("Gross: 6.00 | Refund: 2.50 | Net: 3.50"));
  assert.ok(!extracted.includes(history.otherTenantMarker));
  for (const ticket of report.tickets) assert.ok(extracted.includes(`${ticket.code} |`));

  const filtered = { q: history.buyerSearch, sort: "serial-desc" };
  const slice = await reconciliation(north, filtered);
  assert.deepEqual(slice.tickets.map((row) => row.code), ["HIST-0004", "HIST-0001"]);
  assert.deepEqual(slice.totals, {
    cashTicketsSold: "1", prizeTicketsIssued: "1", voided: "0", redeemed: "1",
    grossCashCents: "1250", refundsCents: "0", netCashCents: "1250",
  });
  const sliceCsv = csvSummary(csvCells(await (await exportFile(north, "csv", filtered)).text()), slice.totals);
  assert.deepEqual(sliceCsv.details.map((row) => row[sliceCsv.at("code")]), slice.tickets.map((row) => row.code));
  const slicePdf = await pdfText(new Uint8Array(await (await exportFile(north, "pdf", filtered)).arrayBuffer()));
  assertPdfSummary(slicePdf, slice.totals, slice.totalRows);
  assert.ok(slicePdf.indexOf("HIST-0004 |") < slicePdf.indexOf("HIST-0001 |"));
  assert.ok(!slicePdf.includes("HIST-0002 |"));
}
