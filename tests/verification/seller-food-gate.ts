import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { SellerSaleReceipt, SellerVoidReceipt } from "../../src/lib/seller-contract";
import { adminChange, writeOk } from "./admin-http";
import { type VerificationHttp } from "./isolated";
import { opError } from "./runner";
import { itemDefs, sellerActors, type SellerFixture } from "./seller-fixture";
import {
  noSellerWrites, postSale, postVoid, readTicketGraph, sellerMutationOk, sellerReceipts, type SellerSale,
} from "./seller-http";
import { failFoodReceiptKey, failVoidReceiptKey, withFailingSellerReceipt } from "./seller-locks";

export async function foodSaleAndVoid(
  db: SQL, f: SellerFixture, actor: VerificationHttp, remediator: VerificationHttp, owner: VerificationHttp,
) {
  const org = f.org.north;
  const code = "MENU-0001";
  const buyerName = "Phase 3 Food Sale Fixture";
  const body: SellerSale = { mode: "exact", code, buyerName, boothId: f.booths.kitchen, items: [{ catalogItemId: f.items.tea, quantity: 1 }, { catalogItemId: f.items.popcorn, quantity: 2 }] };
  await withFailingSellerReceipt(db, failFoodReceiptKey, () => noSellerWrites(db, "food sale rollback late in receipt transaction", async () => {
    await opError(await postSale(actor, org, failFoodReceiptKey, body), 503, "RETRY_LATER");
  }));
  const untouched = await readTicketGraph(db, org, code);
  assert.equal(untouched.ticket.status, "available");
  assert.equal(untouched.orders.length, 0);
  assert.equal(untouched.events.length, 1);
  assert.equal((await sellerReceipts(db, org, failFoodReceiptKey)).length, 0);

  const confirmed = await sellerMutationOk<SellerSaleReceipt>(await postSale(actor, org, failFoodReceiptKey, body), 201);
  const sold = await readTicketGraph(db, org, code);
  assert.deepEqual({
    status: sold.ticket.status, actor: sold.ticket.sold_by, buyer: sold.ticket.buyer_name, booth: sold.ticket.booth_id,
    cents: sold.ticket.cash_amount_cents, item: sold.ticket.catalog_item_id, isPrize: sold.ticket.is_prize_ticket,
  }, {
    status: "sold", actor: f.actors.sellerA, buyer: buyerName, booth: f.booths.kitchen,
    cents: (itemDefs.tea.cents + 2 * itemDefs.popcorn.cents), item: f.items.tea, isPrize: false,
  });
  assert.ok(sold.ticket.sold_at, "sold timestamp not recorded");
  assert.equal(sold.orders.length, 1);
  const [order] = sold.orders;
  assert.deepEqual({
    status: order.status, quantity: order.quantity, buyer: order.buyer_name, item: order.catalog_item_id,
    booth: order.booth_id, claim: order.prize_claim_id, completed: order.completed_at, ticket: order.ticket_id,
  }, {
    status: "queued", quantity: 1, buyer: buyerName, item: f.items.tea,
    booth: f.booths.kitchen, claim: null, completed: null, ticket: sold.ticket.id,
  });
  assert.deepEqual(sold.events.map((row: { event_type: string }) => row.event_type),
    ["created", "sold", "booth_assigned", "kitchen_ordered"]);
  assert.deepEqual([
    confirmed.code, confirmed.status, confirmed.soldByName, confirmed.ticketId, confirmed.batchId, confirmed.serialNumber,
    confirmed.kitchenOrderId, confirmed.cashAmountCents, Date.parse(confirmed.soldAt),
  ], [code, "sold", sellerActors.sellerA.name, sold.ticket.id, f.batches.MENU, 1, order.id, (itemDefs.tea.cents + 2 * itemDefs.popcorn.cents), Date.parse(sold.ticket.sold_at)]);
  const [receipt] = await sellerReceipts(db, org, failFoodReceiptKey);
  assert.deepEqual(receipt.response, confirmed);
  await noSellerWrites(db, "successful food sale retry", async () => {
    const normalized: SellerSale = { ...body, code: " menu-1 ", buyerName: ` ${buyerName} ` };
    assert.deepEqual(await sellerMutationOk(await postSale(actor, org, failFoodReceiptKey, normalized), 200, true), confirmed);
  });

  await writeOk(adminChange(owner, org, `catalog/${f.items.tea}`, "verify-seller-catalog-reprice", { priceCents: 875 }, "PATCH"),
    200, "edit current tea price after recording sale");
  const afterReprice = await readTicketGraph(db, org, code);
  assert.equal(afterReprice.ticket.cash_amount_cents, (itemDefs.tea.cents + 2 * itemDefs.popcorn.cents));
  assert.deepEqual(await sellerMutationOk(await postSale(actor, org, failFoodReceiptKey, body), 200, true), confirmed);
  await noSellerWrites(db, "invalid sold ticket voids", async () => {
    await opError(await postVoid(remediator, org, "verify-seller-missing-void-reason", { code, reason: " " }),
      400, "INVALID_INPUT");
    await opError(await postVoid(remediator, org, "verify-seller-excess-refund",
      { code, reason: "Above recorded price, below current price", refundAmountCents: 1200 }), 409, "INVALID_REFUND");
  });
  const key = failVoidReceiptKey;
  const voidInput = { code, reason: "Guest returned an unserved tea ticket", refundAmountCents: 250 };
  await withFailingSellerReceipt(db, key, () => noSellerWrites(db, "void and order cancellation rollback at receipt completion", async () => {
    await opError(await postVoid(remediator, org, key, voidInput), 503, "RETRY_LATER");
  }));
  const voidedResponse = await sellerMutationOk<SellerVoidReceipt>(await postVoid(remediator, org, key, voidInput), 200);
  const voided = await readTicketGraph(db, org, code);
  assert.deepEqual({
    status: voided.ticket.status, amount: voided.ticket.cash_amount_cents, buyer: voided.ticket.buyer_name,
    soldAt: voided.ticket.sold_at, actor: voided.ticket.voided_by, reason: voided.ticket.void_reason,
    refund: voided.ticket.refund_amount_cents,
  }, {
    status: "voided", amount: (itemDefs.tea.cents + 2 * itemDefs.popcorn.cents), buyer: buyerName, soldAt: sold.ticket.sold_at,
    actor: f.actors.sellerB, reason: voidInput.reason, refund: 250,
  });
  assert.ok(voided.ticket.voided_at);
  assert.equal(voided.orders.length, 1);
  assert.equal(voided.orders[0].id, order.id);
  assert.equal(voided.orders[0].status, "cancelled");
  assert.ok(voided.orders[0].completed_at);
  const recorded = voided.events.filter((row: { event_type: string }) => row.event_type === "voided");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].actor_user_id, f.actors.sellerB);
  assert.deepEqual(recorded[0].metadata, {
    code, status: "voided", previousStatus: "sold", reason: voidInput.reason,
    cashAmountCents: (itemDefs.tea.cents + 2 * itemDefs.popcorn.cents), refundAmountCents: 250, cancelledKitchenOrderId: order.id,
    actorName: sellerActors.sellerB.name, cancelledClaimIds: [], cancelledKitchenOrderIds: [order.id], voidedBonusCodes: [],
  });
  const cancellation = voided.events.find((row: { event_type: string }) => row.event_type === "kitchen_status_changed");
  assert.deepEqual(cancellation?.metadata, {
    orderId: order.id, previousStatus: "queued", status: "cancelled", kind: "ticket_void", reason: voidInput.reason, actorName: sellerActors.sellerB.name, claimId: null,
  });
  assert.deepEqual([
    voidedResponse.code, voidedResponse.status, voidedResponse.voidedByName, voidedResponse.previousStatus,
    voidedResponse.cashAmountCents, voidedResponse.refundAmountCents, voidedResponse.reason,
    voidedResponse.cancelledKitchenOrderId, Date.parse(voidedResponse.voidedAt),
  ], [code, "voided", sellerActors.sellerB.name, "sold", 1075, 250, voidInput.reason, order.id, Date.parse(voided.ticket.voided_at)]);
  await noSellerWrites(db, "void replay and resale attempt", async () => {
    assert.deepEqual(await sellerMutationOk(await postVoid(remediator, org, key, voidInput), 200, true), voidedResponse);
    const refused = await opError(await postSale(actor, org, "verify-seller-resale-void", body), 409, "TICKET_NOT_AVAILABLE");
    assert.deepEqual(refused.details, { code, status: "voided", actorName: sellerActors.sellerB.name, at: voidedResponse.voidedAt });
    const already = await opError(await postVoid(remediator, org, "verify-seller-double-void-other-key", voidInput), 409, "TICKET_ALREADY_VOIDED");
    assert.deepEqual(already.details, refused.details);
  });
  await sellerMutationOk(await postSale(actor, org, "verify-seller-next-skips-void",
    { mode: "next", batchId: f.batches.MENU, buyerName: "After void", boothId: f.booths.ring, catalogItemId: f.items.ringEntry }),
  201);
  assert.equal((await readTicketGraph(db, org, code)).ticket.status, "voided");
  assert.equal((await readTicketGraph(db, org, "MENU-0002")).ticket.status, "sold");
}
