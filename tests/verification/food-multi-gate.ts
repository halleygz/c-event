import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { SellerSaleReceipt } from "../../src/lib/seller-contract";
import { type VerificationHttp } from "./isolated";
import { itemDefs, type SellerFixture } from "./seller-fixture";
import { postSale, postVoid, readTicketGraph, sellerMutationOk, noSellerWrites } from "./seller-http";

export async function multiFoodGate(db: SQL, f: SellerFixture, seller: VerificationHttp, kitchen: VerificationHttp, admin: VerificationHttp) {
  const org = f.org.north;
  const code = "MENU-0003";
  const body = { mode: "exact" as const, code, buyerName: "Multi food verification", boothId: f.booths.kitchen,
    items: [{ catalogItemId: f.items.popcorn, quantity: 2 }, { catalogItemId: f.items.tea, quantity: 1 }] };
  await noSellerWrites(db, "single food unit rejected", async () => {
    const response = await postSale(seller, org, "verify-food-minimum", { ...body,
      items: [{ catalogItemId: f.items.popcorn, quantity: 1 }, { catalogItemId: f.items.tea, quantity: 2 }] });
    assert.equal(response.status, 409);
  });
  const key = "verify-food-multiple";
  const receipt = await sellerMutationOk<SellerSaleReceipt>(await postSale(seller, org, key, body), 201);
  assert.equal(receipt.cashAmountCents, itemDefs.popcorn.cents * 2 + itemDefs.tea.cents);
  const report = await admin.request(`/api/admin/reconciliation?q=${code}`, undefined, { "X-Carnival-Organization": org });
  assert.equal(report.status, 200);
  const reportBody = await report.json() as { data: { tickets: { catalogItem: string; grossCashCents: number }[] } };
  assert.match(reportBody.data.tickets[0].catalogItem, /2 x Fixture Popcorn/);
  assert.match(reportBody.data.tickets[0].catalogItem, /1 x Fixture Tea/);
  assert.equal(reportBody.data.tickets[0].grossCashCents, itemDefs.popcorn.cents * 2 + itemDefs.tea.cents);
  const graph = await readTicketGraph(db, org, code);
  assert.equal(graph.orders.length, 1);
  const lines = await db`SELECT catalog_item_id, quantity, unit_price_cents FROM carnival.kitchen_order_lines
    WHERE order_id=${graph.orders[0].id} ORDER BY quantity DESC`;
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line: { catalog_item_id: string; quantity: number; unit_price_cents: number }) => [line.catalog_item_id, line.quantity, line.unit_price_cents]), [
    [f.items.popcorn, 2, itemDefs.popcorn.cents], [f.items.tea, 1, itemDefs.tea.cents],
  ]);
  await assert.rejects(async () => { await db`UPDATE carnival.kitchen_order_lines SET quantity=9 WHERE order_id=${graph.orders[0].id}`; });
  await assert.rejects(async () => { await db`DELETE FROM carnival.kitchen_order_lines WHERE order_id=${graph.orders[0].id}`; });
  await assert.rejects(async () => { await db`TRUNCATE carnival.kitchen_order_lines`; });
  await assert.rejects(async () => { await db`INSERT INTO carnival.kitchen_order_lines (order_id,catalog_item_id,item_name,quantity,unit_price_cents) VALUES (${graph.orders[0].id},${f.items.discontinued},'Unrecorded',1,1)`; });
  assert.equal((await db`SELECT count(*)::int AS n FROM carnival.kitchen_order_lines WHERE order_id=${graph.orders[0].id}`)[0].n, 2);
  await noSellerWrites(db, "multi-item replay", async () => {
    assert.deepEqual(await sellerMutationOk(await postSale(seller, org, key, body), 200, true), receipt);
  });
  await sellerMutationOk(await postVoid(seller, org, "verify-food-multiple-void", { code, reason: "Verification cancellation" }), 200);
  const after = await readTicketGraph(db, org, code);
  assert.equal(after.ticket.status, "voided");
  assert.equal(after.orders[0].status, "cancelled");
  const raceBody = { ...body, code: "PHONE-0001" };
  const responses = await Promise.all([
    postSale(seller, org, "food-race-one", raceBody), postSale(seller, org, "food-race-two", raceBody),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const raceGraph = await readTicketGraph(db, org, raceBody.code);
  assert.equal(raceGraph.orders.length, 1);
  const orderId = raceGraph.orders[0].id;
  const queue = await kitchen.request(`/api/kitchen/orders?code=${raceBody.code}`, undefined, { "X-Carnival-Organization": org });
  assert.equal(queue.status, 200);
  const queueBody = await queue.json() as { data: { orders: { itemName: string }[] } };
  assert.match(queueBody.data.orders[0].itemName, /2 x Fixture Popcorn/);
  assert.match(queueBody.data.orders[0].itemName, /1 x Fixture Tea/);
  const transition = (key: string, expectedStatus: string, nextStatus: string) => kitchen.request("/api/kitchen/transitions", { orderId, expectedStatus, nextStatus }, { "X-Carnival-Organization": org, "Idempotency-Key": key });
  assert.equal((await transition("food-preparing", "queued", "preparing")).status, 200);
  assert.equal((await transition("food-ready", "preparing", "ready")).status, 200);
  const deliveries = await Promise.all([transition("food-delivery-one", "ready", "delivered"), transition("food-delivery-two", "ready", "delivered")]);
  assert.deepEqual(deliveries.map((response) => response.status).sort(), [200, 409]);
  const delivered = await readTicketGraph(db, org, raceBody.code);
  assert.equal(delivered.ticket.status, "redeemed");
  assert.equal(delivered.orders[0].status, "delivered");
}

