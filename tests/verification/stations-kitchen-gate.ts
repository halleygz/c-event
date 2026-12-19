import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { SellerVoidReceipt } from "../../src/lib/seller-contract";
import type {
  BoothClaimReceipt, KitchenOrders, KitchenStatus, KitchenTransitionReceipt, PrizeClaims, PrizePayoutReceipt,
} from "../../src/lib/station-contract";
import type { VerificationHttp } from "./isolated";
import { opError } from "./runner";
import { postVoid, sellerMutationOk } from "./seller-http";
import { boothLabel, peekStation, publicStationFields } from "./stations-expect";
import { stationActors, stationSales, type StationsFixture } from "./stations-fixture";
import {
  issueClaim, kitchenTransition, noStationWrites, payout, stationGraph, stationOk, stationRead, stationReadOk, stationReceipts,
} from "./stations-http";
import { raceStationWrites, withStationReceiptFault } from "./stations-locks";
import { startPlay } from "./stations-prize-gate";

function transition(jar: VerificationHttp, org: string, key: string, orderId: string, expectedStatus: KitchenStatus, nextStatus: KitchenStatus) {
  return kitchenTransition(jar, org, key, { orderId, expectedStatus, nextStatus });
}

async function advance(jar: VerificationHttp, org: string, key: string, id: string, from: KitchenStatus, to: KitchenStatus) {
  const receipt = await stationOk<KitchenTransitionReceipt>(await transition(jar, org, key, id, from, to), 200, `${from} → ${to}`);
  assert.deepEqual([receipt.orderId, receipt.previousStatus, receipt.status], [id, from, to]);
  assert.ok(Number.isFinite(Date.parse(receipt.at)) && receipt.actorName);
  publicStationFields(receipt);
  return receipt;
}

async function ready(jar: VerificationHttp, org: string, orderId: string, tag: string) {
  await advance(jar, org, `verify-station-${tag}-prep`, orderId, "queued", "preparing");
  return await advance(jar, org, `verify-station-${tag}-ready`, orderId, "preparing", "ready");
}

async function kitchenLookup(jar: VerificationHttp, org: string, code: string) {
  const result = await stationReadOk<KitchenOrders>(await stationRead(jar, "kitchen/orders", org, { code }), `lookup kitchen order ${code}`);
  assert.equal(result.orgId, org);
  assert.equal(result.orders.length, 1);
  assert.equal(result.orders[0].code, code);
  publicStationFields(result);
  return result.orders[0];
}

async function deliveryRace(db: SQL, org: string, id: string, tag: string, primary: VerificationHttp, secondary: VerificationHttp) {
  const key = `verify-station-${tag}-delivery`;
  const loser = `verify-station-${tag}-other-delivery`;
  const race = await raceStationWrites(db, { kind: "delivery", id },
    () => transition(primary, org, key, id, "ready", "delivered"),
    () => transition(secondary, org, loser, id, "ready", "delivered"));
  const won = await stationOk<KitchenTransitionReceipt>(race.first, 200, "one delivery");
  assert.deepEqual([won.orderId, won.previousStatus, won.status, won.actorName], [id, "ready", "delivered", stationActors.kitchenA.name]);
  const denied = await opError(race.second, 409, "ORDER_STATUS_CHANGED");
  assert.deepEqual(denied.details, { orderId: id, status: "delivered", actorName: won.actorName, at: won.at });
  assert.equal((await stationReceipts(db, org, loser)).length, 0);
  await noStationWrites(db, "historical delivery replay and closed-order guard", async () => {
    assert.deepEqual(await stationOk(await transition(primary, org, key, id, "ready", "delivered"), 200, "delivery replay", true), won);
    await opError(await transition(primary, org, `verify-station-${tag}-reopen`, id, "delivered", "preparing"), 400, "INVALID_KITCHEN_TRANSITION");
  });
  return won;
}

export async function directKitchenGate(db: SQL, f: StationsFixture, primary: VerificationHttp, secondary: VerificationHttp) {
  const org = f.org.north;
  const code = stationSales.directRace.code;
  const start = await kitchenLookup(primary, org, code);
  assert.deepEqual([start.kind, start.status, start.claimStatus, start.handoffAuthorized], ["direct", "queued", null, true]);
  const [satellite, south] = await Promise.all([
    peekStation(db, org, stationSales.wrongKitchen.code, "orders"),
    peekStation(db, f.org.south, stationSales.southOrder.code, "orders"),
  ]);
  await noStationWrites(db, "kitchen type, wrong destination, and wrong tenant", async () => {
    const wrong = await opError(await transition(primary, org, "verify-station-kitchen-wrong-destination", satellite.id, "queued", "preparing"),
      409, "WRONG_BOOTH");
    assert.deepEqual(wrong.details, boothLabel(f, "satellite"));
    publicStationFields(wrong, stationSales.wrongKitchen.buyer);
    await opError(await transition(primary, org, "verify-station-kitchen-cross-org", south.id, "queued", "preparing"),
      404, "ORDER_NOT_FOUND");
    await opError(await transition(primary, org, "verify-station-kitchen-skip", start.orderId, "queued", "delivered"),
      400, "INVALID_KITCHEN_TRANSITION");
  });
  await ready(primary, org, start.orderId, "direct-race");
  const delivery = await deliveryRace(db, org, start.orderId, "direct-race", primary, secondary);
  const closed = await kitchenLookup(primary, org, code);
  assert.deepEqual([closed.status, closed.handoffAuthorized, closed.lastAction], [
    "delivered", false, { actorName: delivery.actorName, at: delivery.at },
  ]);
  const open = await stationReadOk<KitchenOrders>(await stationRead(primary, "kitchen/orders", org), "open orders after delivery");
  assert.ok(!open.orders.some((item) => item.orderId === start.orderId));
  const graph = await stationGraph(db, org, code);
  assert.equal(graph.orders.length, 1);
  assert.equal(graph.ticket.status, "redeemed");
  assert.equal(graph.ticket.redeemed_by, f.actors.kitchenA);
  assert.equal(graph.events.filter((e: { event_type: string }) => e.event_type === "redeemed").length, 1);
  assert.equal(graph.events.filter((e: { event_type: string; metadata: { status: string } }) =>
    e.event_type === "kitchen_status_changed" && e.metadata.status === "delivered").length, 1);
}

export async function foodVoucherGate(
  db: SQL, f: StationsFixture,
  a: { kitchenA: VerificationHttp; kitchenB: VerificationHttp; wheel: VerificationHttp; desk: VerificationHttp; owner: VerificationHttp },
) {
  const org = f.org.north;
  const code = stationSales.foodClaim.code;
  await startPlay(a.wheel, org, f.booths.wheel, code);
  const claim = await stationOk<BoothClaimReceipt>(await issueClaim(a.wheel, org, "verify-station-issue-voucher",
    { code, boothId: f.booths.wheel, reward: { kind: "catalog", catalogItemId: f.items.coffee } }), 201, "food voucher");
  assert.equal(claim.rewardKind, "food");
  assert.ok(claim.kitchenOrderId);
  const outstanding = await kitchenLookup(a.kitchenA, org, code);
  assert.deepEqual([outstanding.orderId, outstanding.kind, outstanding.status, outstanding.claimStatus, outstanding.handoffAuthorized],
    [claim.kitchenOrderId, "voucher", "queued", "pending", false]);
  await ready(a.kitchenA, org, outstanding.orderId, "voucher");
  const willDeliver = "verify-station-food-authorized-only";
  await noStationWrites(db, "food ready but not authorized", async () => {
    await opError(await transition(a.kitchenA, org, willDeliver, outstanding.orderId, "ready", "delivered"),
      409, "VOUCHER_NOT_AUTHORIZED");
  });
  assert.equal((await stationReceipts(db, org, willDeliver)).length, 0);
  const before = await stationGraph(db, org, code);
  const key = "verify-station-authorize-voucher";
  const paid = await stationOk<PrizePayoutReceipt>(await payout(a.desk, org, key, { code }), 200, "authorize food voucher only");
  assert.deepEqual([paid.rewardKind, paid.kitchenOrderId, paid.bonusCode, paid.bonusTicketId],
    ["food", outstanding.orderId, null, null]);
  const authorized = await kitchenLookup(a.kitchenA, org, code);
  assert.deepEqual([authorized.status, authorized.claimStatus, authorized.handoffAuthorized], ["ready", "redeemed", true]);
  const authorizedGraph = await stationGraph(db, org, code);
  assert.deepEqual(authorizedGraph.orders, before.orders, "desk authorization changed the stage or duplicated the food order");
  assert.equal(authorizedGraph.events.find((x: { event_type: string }) => x.event_type === "prize_redeemed")?.metadata.kitchenAuthorizationOnly, true);
  await noStationWrites(db, "food authorization replay before kitchen handoff", async () => {
    assert.deepEqual(await stationOk(await payout(a.desk, org, key, { code }), 200, "historical food authorization", true), paid);
  });
  const won = await deliveryRace(db, org, outstanding.orderId, "voucher", a.kitchenA, a.kitchenB);
  assert.equal(won.code, code);
  const final = await stationGraph(db, org, code);
  assert.equal(final.orders.length, 1);
  assert.equal(final.orders[0].status, "delivered");
  assert.equal(final.claims[0].status, "redeemed");
  assert.equal(final.ticket.redeemed_by, f.actors.wheelA, "voucher delivery replaced completed booth play");
  assert.equal(final.ticket.redeemed_at, before.ticket.redeemed_at);
  assert.equal(final.events.filter((e: { event_type: string }) => e.event_type === "redeemed").length, 1);
  await noStationWrites(db, "closed voucher no longer actionable", async () => {
    const stale = await opError(await payout(a.desk, org, key, { code }), 409, "PAYOUT_NO_LONGER_ACTIONABLE");
    assert.deepEqual(stale.details, { code });
  });

  const pending = stationSales.pendingVoidClaim.code;
  await startPlay(a.wheel, org, f.booths.wheel, pending);
  const issued = await stationOk<BoothClaimReceipt>(await issueClaim(a.wheel, org, "verify-station-void-pending-voucher",
    { code: pending, boothId: f.booths.wheel, reward: { kind: "catalog", catalogItemId: f.items.popcorn } }), 201, "pending voucher before admin void");
  assert.ok(issued.kitchenOrderId);
  await ready(a.kitchenA, org, issued.kitchenOrderId, "before-void");
  const voided = await sellerMutationOk<SellerVoidReceipt>(await postVoid(a.owner, org, "verify-station-void-voucher",
    { code: pending, reason: "Withdraw pending voucher before handoff", refundAmountCents: 125 }), 200);
  assert.deepEqual(voided.cancelledKitchenOrderIds, [issued.kitchenOrderId]);
  assert.deepEqual(voided.cancelledClaimIds, [issued.claimId]);
  const cancelled = await stationReadOk<PrizeClaims>(await stationRead(a.desk, "prize-desk/claims", org, { q: pending }),
    "cancelled claim preserved");
  assert.deepEqual(cancelled.claims.map((c) => [c.status, c.ticketStatus, c.lastAction.actorName]),
    [["cancelled", "voided", stationActors.northOwner.name]]);
  assert.equal((await kitchenLookup(a.kitchenA, org, pending)).status, "cancelled");
  await noStationWrites(db, "void blocks authorizing and handing off voucher", async () => {
    await opError(await payout(a.desk, org, "verify-station-void-voucher-payout", { code: pending }), 409, "CLAIM_NOT_PENDING");
    await opError(await transition(a.kitchenA, org, "verify-station-void-voucher-delivery", issued.kitchenOrderId!,
      "ready", "delivered"), 409, "ORDER_STATUS_CHANGED");
  });
}

export async function voidDeliveryRaces(
  db: SQL, f: StationsFixture, kitchen: VerificationHttp, seller: VerificationHttp, owner: VerificationHttp,
) {
  const org = f.org.north;
  for (const voidFirst of [true, false]) {
    const code = (voidFirst ? stationSales.voidWins : stationSales.deliveryWins).code;
    const before = await stationGraph(db, org, code);
    const tag = voidFirst ? "void-wins" : "delivery-wins";
    const id = before.orders[0].id as string;
    await ready(kitchen, org, id, tag);
    const voidWrite = () => postVoid(seller, org, `verify-station-${tag}-void`, { code, reason: "Competing handoff at counter" });
    const deliver = () => transition(kitchen, org, `verify-station-${tag}-delivery`, id, "ready", "delivered");
    const race = await raceStationWrites(db, voidFirst ? { kind: "voidTicket", id: before.ticket.id }
      : { kind: "delivery", id }, voidFirst ? voidWrite : deliver, voidFirst ? deliver : voidWrite);
    const graph = await stationGraph(db, org, code);
    if (voidFirst) {
      const voided = await sellerMutationOk<SellerVoidReceipt>(race.first, 200);
      assert.equal(voided.cancelledKitchenOrderId, id);
      const error = await opError(race.second, 409, "ORDER_STATUS_CHANGED");
      assert.deepEqual([graph.ticket.status, graph.orders[0].status, graph.ticket.redeemed_at], ["voided", "cancelled", null]);
      const cancellation = graph.events.find((e: { event_type: string; metadata: { status: string } }) =>
        e.event_type === "kitchen_status_changed" && e.metadata.status === "cancelled");
      assert.deepEqual(error.details, {
        orderId: id, status: "cancelled", actorName: stationActors.seller.name, at: new Date(cancellation.created_at).toISOString(),
      });
    } else {
      const delivered = await stationOk<KitchenTransitionReceipt>(race.first, 200, "delivery wins against seller void");
      const error = await opError(race.second, 409, "TICKET_NOT_VOIDABLE");
      assert.deepEqual(error.details, {
        code, status: "redeemed", actorName: delivered.actorName, at: new Date(graph.ticket.redeemed_at).toISOString(),
      });
      assert.deepEqual([graph.ticket.status, graph.orders[0].status], ["redeemed", "delivered"]);
      const afterVoid = await sellerMutationOk<SellerVoidReceipt>(await postVoid(owner, org, "verify-station-admin-void-delivered-history",
        { code, reason: "Record closure without rewriting delivery" }), 200);
      assert.equal(afterVoid.cancelledKitchenOrderId, null);
      const closed = await stationGraph(db, org, code);
      assert.deepEqual(closed.orders, graph.orders);
      assert.equal(closed.ticket.redeemed_at, graph.ticket.redeemed_at);
      assert.equal(closed.ticket.redeemed_by, graph.ticket.redeemed_by);
    }
  }
}

export async function kitchenRollbackAndCancel(
  db: SQL, f: StationsFixture, kitchen: VerificationHttp, desk: VerificationHttp, wheel: VerificationHttp,
) {
  const org = f.org.north;
  const code = stationSales.kitchenRollback.code;
  const order = await peekStation(db, org, code, "orders");
  await ready(kitchen, org, order.id, "kitchen-rollback");
  const key = "verify-station-rollback-delivery";
  await withStationReceiptFault(db, key, () => noStationWrites(db, "delivery and direct redemption rollback", async () => {
    await opError(await transition(kitchen, org, key, order.id, "ready", "delivered"), 503, "RETRY_LATER");
  }));
  await advance(kitchen, org, key, order.id, "ready", "delivered");
  const source = stationSales.cancelledByKitchen.code;
  await startPlay(wheel, org, f.booths.wheel, source);
  await stationOk(await issueClaim(wheel, org, "verify-station-voucher-before-kitchen-cancel",
    { code: source, boothId: f.booths.wheel, reward: { kind: "catalog", catalogItemId: f.items.popcorn } }),
  201, "pending claim before kitchen cancellation");
  const pending = await kitchenLookup(kitchen, org, source);
  assert.deepEqual([pending.kind, pending.claimStatus, pending.status], ["voucher", "pending", "queued"]);
  await advance(kitchen, org, "verify-station-kitchen-cancels-voucher", pending.orderId, "queued", "cancelled");
  const closing = await stationGraph(db, org, source);
  assert.equal(closing.claims[0].status, "cancelled");
  assert.equal(closing.orders[0].status, "cancelled");
  const event = closing.events.find((entry: { event_type: string }) => entry.event_type === "prize_cancelled");
  await noStationWrites(db, "cancelled voucher cannot be paid later", async () => {
    const rejected = await opError(await payout(desk, org, "verify-station-kitchen-closed-stale-desk", { code: source }),
      409, "CLAIM_NOT_PENDING");
    assert.deepEqual(rejected.details, {
      code: source, claimId: closing.claims[0].id, status: "cancelled", actorName: stationActors.kitchenA.name,
      at: new Date(event.created_at).toISOString(),
    });
  });
}
