import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { SellerSaleReceipt, SellerVoidReceipt } from "../../src/lib/seller-contract";
import type { BoothClaimReceipt, BoothTicketReceipt, KitchenTransitionReceipt, PrizePayoutReceipt } from "../../src/lib/station-contract";
import { csvCells, pdfText } from "./admin-exports";
import { exportRoute } from "./admin-http";
import { assertPdfSummary, audit, reconciliation } from "./admin-report-gate";
import { opError } from "./runner";
import { postSale, postVoid, sellerMutationOk } from "./seller-http";
import { smokeActors, smokeJar, smokeNames, type SmokeFixture } from "./smoke-fixture";
import {
  checkIn, issueClaim, kitchenTransition, noStationWrites, payout, stationGraph, stationOk, stationReceipts,
} from "./stations-http";
import { raceStationWrites } from "./stations-locks";

export const smokeTotals = {
  cashTicketsSold: "4", prizeTicketsIssued: "1", voided: "1", redeemed: "3",
  grossCashCents: "2925", refundsCents: "200", netCashCents: "2725",
};
export const smokePdfLabels = {
  "Cash tickets sold": "4", "Prize tickets issued": "1", "Voided tickets": "1", "Redeemed tickets": "3",
  "Gross cash": "29.25", "Cash refunds": "2.00", "Net cash": "27.25",
};

export async function onlineSmokeTransactions(db: SQL, f: SmokeFixture) {
  const org = f.org.north;
  const seller = await smokeJar(f, "seller");
  const south = await smokeJar(f, "southOwner");
  const hidden = await sellerMutationOk<SellerSaleReceipt>(await postSale(south, f.org.south, "smoke-south-sentinel-cash",
    { mode: "exact", code: "E2E-0001", boothId: f.booths.south, buyerName: smokeNames.foreignBuyer, cashAmountCents: 90000 }), 201);
  assert.equal(hidden.code, "E2E-0001");
  const ring = await sellerMutationOk<SellerSaleReceipt>(await postSale(seller, org, "smoke-ring-cash",
    { mode: "exact", code: "E2E-0001", boothId: f.booths.ring, buyerName: "Smoke Paid Ring Buyer", cashAmountCents: 500 }), 201);
  assert.deepEqual([ring.code, ring.cashAmountCents, ring.kitchenOrderId], ["E2E-0001", 500, null]);
  assert.notEqual(ring.ticketId, hidden.ticketId, "same code in distinct events used one row");

  const tea = await sellerMutationOk<SellerSaleReceipt>(await postSale(seller, org, "smoke-generate-direct-food",
    { mode: "next", batchId: f.batches.main, boothId: f.booths.kitchen, buyerName: "Smoke Paid Tea Buyer", catalogItemId: f.items.tea }), 201);
  assert.deepEqual([tea.code, tea.cashAmountCents], ["E2E-0002", 475]);
  assert.ok(tea.kitchenOrderId);
  const wheel = await sellerMutationOk<SellerSaleReceipt>(await postSale(seller, org, "smoke-wheel-cash",
    { mode: "exact", code: "E2E-0003", boothId: f.booths.wheel, buyerName: "Smoke Lucky Wheel Buyer", cashAmountCents: 1250 }), 201);
  const voidCandidate = await sellerMutationOk<SellerSaleReceipt>(await postSale(seller, org, "smoke-refund-cash",
    { mode: "exact", code: "E2E-0004", boothId: f.booths.ring, buyerName: "Smoke Return Buyer", cashAmountCents: 700 }), 201);
  assert.deepEqual([wheel.code, voidCandidate.code], ["E2E-0003", "E2E-0004"]);

  const ringA = await smokeJar(f, "ringA");
  const ringB = await smokeJar(f, "ringB");
  const input = { boothId: f.booths.ring, code: ring.code };
  const race = await raceStationWrites(db, { kind: "redemption", id: ring.ticketId, testTarget: "smoke" },
    () => checkIn(ringA, org, "smoke-race-redemption-a", input), () => checkIn(ringB, org, "smoke-race-redemption-b", input));
  const first = await stationOk<BoothTicketReceipt>(race.first, 200, "winning smoke check-in");
  assert.notEqual(race.backends[0], race.backends[1], "same PostgreSQL backend did not establish a real race");
  const second = await opError(race.second, 409, "TICKET_NOT_SOLD");
  assert.deepEqual(second.details, { code: ring.code, status: "redeemed", actorName: smokeActors.ringA.name, at: first.at });
  assert.equal((await stationReceipts(db, org, "smoke-race-redemption-b")).length, 0);

  const wheelOperator = await smokeJar(f, "wheel");
  const checked = await stationOk<BoothTicketReceipt>(await checkIn(wheelOperator, org, "smoke-wheel-play",
    { code: wheel.code, boothId: f.booths.wheel }), 200, "start Lucky Wheel play");
  assert.equal(checked.status, "in_use");
  const claim = await stationOk<BoothClaimReceipt>(await issueClaim(wheelOperator, org, "smoke-issue-bonus-prize",
    { code: wheel.code, boothId: f.booths.wheel, reward: { kind: "bonus", boothId: f.booths.photo } }), 201, "issue cross-booth prize claim");
  assert.deepEqual([claim.claimStatus, claim.rewardKind, claim.status], ["pending", "bonus", "redeemed"]);
  const desk = await smokeJar(f, "desk");
  const awarded = await stationOk<PrizePayoutReceipt>(await payout(desk, org, "smoke-award-physical-bonus-code",
    { code: wheel.code, batchId: f.batches.main }), 200, "pay out exact bonus from the selected physical batch");
  assert.deepEqual([awarded.bonusCode, awarded.claimId, awarded.rewardKind, awarded.kitchenOrderId], ["E2E-0005", claim.claimId, "bonus", null]);
  const bonus = await stationGraph(db, org, "E2E-0005");
  assert.deepEqual([
    bonus.ticket.id, bonus.ticket.is_prize_ticket, bonus.ticket.parent_ticket_id, bonus.ticket.booth_id, bonus.ticket.cash_amount_cents,
  ], [awarded.bonusTicketId, true, wheel.ticketId, f.booths.photo, null]);
  await noStationWrites(db, "historical Lucky Wheel payout", async () => {
    assert.deepEqual(await stationOk(await payout(desk, org, "smoke-award-physical-bonus-code",
      { code: "e2e-3", batchId: f.batches.main }), 200, "normalized historical payout", true), awarded);
  });

  const kitchen = await smokeJar(f, "kitchen");
  for (const [from, to] of [["queued", "preparing"], ["preparing", "ready"], ["ready", "delivered"]] as const) {
    const step: KitchenTransitionReceipt = await stationOk<KitchenTransitionReceipt>(await kitchenTransition(kitchen, org, `smoke-kitchen-${to}`,
      { orderId: tea.kitchenOrderId, expectedStatus: from, nextStatus: to }), 200, `cash food order ${from} → ${to}`);
    assert.deepEqual([step.code, step.previousStatus, step.status], [tea.code, from, to]);
  }

  const reason = "Smoke: guest returned unused paid ticket";
  const voided = await sellerMutationOk<SellerVoidReceipt>(await postVoid(seller, org, "smoke-reasoned-refund",
    { code: voidCandidate.code, reason, refundAmountCents: 200 }), 200);
  assert.deepEqual([
    voided.status, voided.previousStatus, voided.reason, voided.refundAmountCents, voided.cashAmountCents,
  ], ["voided", "sold", reason, 200, 700]);
  await noStationWrites(db, "never use refunded physical ticket", async () => {
    const denied = await opError(await checkIn(ringA, org, "smoke-check-void-conflict",
      { boothId: f.booths.ring, code: voidCandidate.code }), 409, "TICKET_VOIDED");
    assert.deepEqual(denied.details, {
      code: voidCandidate.code, status: "voided", actorName: smokeActors.seller.name, at: voided.voidedAt,
    });
  });

  const completed = await Promise.all(["E2E-0001", "E2E-0002", "E2E-0003", "E2E-0004", "E2E-0005"]
    .map((code) => stationGraph(db, org, code)));
  assert.deepEqual(completed.map((g) => g.ticket.status), ["redeemed", "redeemed", "redeemed", "voided", "sold"]);
  assert.deepEqual(completed.map((g) => g.events.map((e: { event_type: string }) => e.event_type)), [
    ["created", "sold", "booth_assigned", "redeemed"],
    ["created", "sold", "booth_assigned", "kitchen_ordered", "kitchen_status_changed", "kitchen_status_changed", "kitchen_status_changed", "redeemed"],
    ["created", "sold", "booth_assigned", "checked_in", "prize_issued", "redeemed", "prize_redeemed"],
    ["created", "sold", "booth_assigned", "voided"],
    ["created", "sold", "booth_assigned"],
  ]);
  assert.equal(completed[1].orders[0].status, "delivered");
  assert.equal(completed[2].claims[0].reward_bonus_ticket_id, awarded.bonusTicketId);
  assert.equal(completed[3].events.at(-1).metadata.reason, reason);
}

export async function smokeReports(f: SmokeFixture) {
  const owner = await smokeJar(f, "northOwner");
  const south = await smokeJar(f, "southOwner");
  const filter = { q: "E2E", sort: "serial" };
  const report = await reconciliation(owner, filter);
  assert.equal(report.orgId, f.org.north);
  assert.equal(report.totalRows, "100");
  assert.deepEqual(report.totals, smokeTotals);
  assert.ok(report.tickets.every((t) => !t.buyer?.includes(smokeNames.foreignBuyer)));
  const bonus = report.tickets.find((t) => t.code === "E2E-0005");
  assert.deepEqual([bonus?.parentCode, bonus?.provenance, bonus?.grossCashCents, bonus?.netCashCents],
    ["E2E-0003", "prize", null, null]);
  const southReport = await reconciliation(south, filter);
  assert.equal(southReport.orgId, f.org.south);
  assert.deepEqual([southReport.totalRows, southReport.totals.grossCashCents, southReport.totals.prizeTicketsIssued], ["3", "90000", "0"]);
  const events = await audit(owner, { q: "E2E", sort: "newest" });
  assert.equal(events.totalRows, "121");
  assert.ok(events.events.some((e) => e.code === "E2E-0004" && e.eventType === "voided" && e.metadata.refundAmountCents === 200));
  assert.ok(events.events.some((e) => e.code === "E2E-0003" && e.eventType === "prize_redeemed" && e.metadata.bonusCode === "E2E-0005"));
  assert.ok(!events.events.some((e) => e.buyer === smokeNames.foreignBuyer));

  const csv = await owner.request(exportRoute("csv", { ...filter, org: f.org.north }));
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get("cache-control"), "no-store");
  assertSmokeCsv(await csv.text(), f.org.north);
  const pdf = await owner.request(exportRoute("pdf", { ...filter, org: f.org.north }));
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("cache-control"), "no-store");
  await assertSmokePdf(new Uint8Array(await pdf.arrayBuffer()));
  for (const kind of ["csv", "pdf"] as const) {
    await opError(await south.request(exportRoute(kind, { ...filter, org: f.org.north })), 409, "ACTIVE_ORGANIZATION_CHANGED");
  }
}

export function assertSmokeCsv(text: string, org: string) {
  const [header, summary, ...tickets] = csvCells(text);
  const fields = (row: string[]) => Object.fromEntries(header.map((key, i) => [key, row[i]]));
  const s = fields(summary);
  assert.deepEqual([
    s.record_type, s.org_id, s.cash_tickets_sold, s.prize_tickets_issued, s.voided_count, s.redeemed_count,
    s.gross_cash_cents, s.refunds_cents, s.net_cash_cents,
  ], ["summary", org, "4", "1", "1", "3", "2925", "200", "2725"]);
  assert.equal(tickets.length, 100);
  assert.ok(tickets.every((t) => t.length === header.length && fields(t).org_id === org));
  assert.deepEqual([fields(tickets[0]).code, fields(tickets[99]).code], ["E2E-0001", "E2E-0100"]);
  const bonus = fields(tickets[4]);
  assert.deepEqual([bonus.code, bonus.provenance, bonus.parent_code, bonus.gross_cash_cents], ["E2E-0005", "prize", "E2E-0003", ""]);
  assert.ok(!text.includes(smokeNames.foreignBuyer));
}

export async function assertSmokePdf(bytes: Uint8Array) {
  const text = await pdfText(bytes);
  assertPdfSummary(text, smokeTotals, "100");
  assert.ok(text.includes("E2E-0005 | sold | prize") && text.includes("Parent: E2E-0003"));
  assert.ok(!text.includes(smokeNames.foreignBuyer));
}
