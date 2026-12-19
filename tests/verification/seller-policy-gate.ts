import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { SellerSaleReceipt, SellerVoidReceipt } from "../../src/lib/seller-contract";
import type { VerificationHttp } from "./isolated";
import { opError } from "./runner";
import { boothDefs, sellerActors, type SellerFixture } from "./seller-fixture";
import {
  noSellerWrites, postSale, postVoid, readTicketGraph, sellerLookup, sellerMutation, sellerMutationOk, sellerOptions,
} from "./seller-http";

export async function pricingAndReplayScope(
  db: SQL, f: SellerFixture, eventWide: VerificationHttp, scoped: VerificationHttp,
) {
  const org = f.org.north;
  const base = { mode: "exact", code: "MENU-0004", buyerName: "Invalid price boundary", boothId: f.booths.kitchen } as const;
  const matrices: [object, number, string][] = [
    [base, 400, "INVALID_INPUT"],
    [{ ...base, catalogItemId: f.items.tea, cashAmountCents: 1 }, 400, "INVALID_INPUT"],
    [{ ...base, catalogItemId: null, cashAmountCents: 1 }, 400, "INVALID_INPUT"],
    [{ ...base, boothId: f.booths.ring, cashAmountCents: -1 }, 400, "INVALID_INPUT"],
    [{ ...base, cashAmountCents: 1.01 }, 400, "INVALID_INPUT"],
    [{ ...base, buyerName: "  ", catalogItemId: f.items.tea }, 400, "INVALID_INPUT"],
    [{ ...base, cashAmountCents: 0 }, 409, "FOOD_ITEM_REQUIRED"],
    [{ ...base, boothId: f.booths.closed, cashAmountCents: 0 }, 403, "INACTIVE_BOOTH"],
    [{ ...base, catalogItemId: f.items.foreignEntry }, 404, "CATALOG_ITEM_NOT_FOUND"],
    [{ ...base, catalogItemId: f.items.ringEntry }, 404, "CATALOG_ITEM_NOT_FOUND"],
    [{ ...base, catalogItemId: f.items.discontinued }, 409, "INACTIVE_CATALOG_ITEM"],
    [{ ...base, catalogItemId: f.items.wrongMenuCategory }, 409, "CATALOG_ITEM_NOT_SELLABLE"],
    [{ ...base, boothId: f.booths.ring, catalogItemId: f.items.prizeOnly }, 409, "CATALOG_ITEM_NOT_SELLABLE"],
  ];
  await noSellerWrites(db, "invalid pricing, seller input, and idempotency key", async () => {
    for (const [i, [body, status, code]] of matrices.entries()) {
      await opError(await sellerMutation(eventWide, "sales", org, `verify-seller-invalid-price-${i}`, body), status, code);
    }
    await opError(await sellerMutation(eventWide, "sales", org, "short", { ...base, catalogItemId: f.items.tea }),
      400, "INVALID_IDEMPOTENCY_KEY");
  });

  const key = "verify-seller-scope-replay";
  const sale = { mode: "exact", code: "0009", buyerName: "Zero Price Fixture", boothId: f.booths.ring, cashAmountCents: 0 } as const;
  const original = await sellerMutationOk<SellerSaleReceipt>(await postSale(scoped, org, key, sale), 201);
  assert.deepEqual([original.code, original.cashAmountCents, original.catalogItemId, original.kitchenOrderId],
    ["0009", 0, null, null]);
  const snapshot = await readTicketGraph(db, org, sale.code);
  assert.equal(snapshot.ticket.cash_amount_cents, 0);
  assert.equal(snapshot.ticket.sold_by, f.actors.scoped);
  await db`UPDATE carnival.staff_profiles SET booth_id=${f.booths.photo}
           WHERE org_id=${org} AND user_id=${f.actors.scoped}`;
  try {
    await noSellerWrites(db, "replay with a now-out-of-scope booth", async () => {
      const replay = await opError(await postSale(scoped, org, key, sale), 409, "WRONG_BOOTH");
      assert.deepEqual(replay.details, { boothId: f.booths.ring, boothName: boothDefs.ring.name });
      assert.ok(!JSON.stringify(replay).includes(sale.buyerName));
      const read = await opError(await sellerLookup(scoped, "code", sale.code), 409, "WRONG_BOOTH");
      assert.deepEqual(read.details, replay.details);
    });
  } finally {
    await db`UPDATE carnival.staff_profiles SET booth_id=${f.booths.ring}
             WHERE org_id=${org} AND user_id=${f.actors.scoped}`;
  }
  assert.deepEqual(await sellerMutationOk(await postSale(scoped, org, key, sale), 200, true), original);
  await db`UPDATE carnival.booths SET active=false WHERE org_id=${org} AND id=${f.booths.ring}`;
  try {
    await noSellerWrites(db, "inactive assigned booth", async () => {
      await opError(await sellerOptions(scoped, org), 403, "INACTIVE_BOOTH");
      await opError(await postSale(scoped, org, key, sale), 403, "INACTIVE_BOOTH");
    });
  } finally {
    await db`UPDATE carnival.booths SET active=true WHERE org_id=${org} AND id=${f.booths.ring}`;
  }
}

export async function unsoldVoidGate(db: SQL, f: SellerFixture, seller: VerificationHttp) {
  const org = f.org.north;
  const code = "MENU-0004";
  await noSellerWrites(db, "refund on an unsold ticket and void of a redeemed ticket", async () => {
    await opError(await postVoid(seller, org, "verify-seller-unsold-refund",
      { code, reason: "Cannot refund unsold stock", refundAmountCents: 1 }), 409, "INVALID_REFUND");
    const redeemed = await opError(await postVoid(seller, org, "verify-seller-redeemed-void",
      { code: "HIST-0002", reason: "Must keep redeemed history" }), 409, "TICKET_NOT_VOIDABLE");
    assert.deepEqual(redeemed.details, {
      code: "HIST-0002", status: "redeemed", actorName: sellerActors.northOwner.name, at: "2026-05-23T10:03:00.000Z",
    });
  });
  const reason = "Unusable printed inventory";
  const voided = await sellerMutationOk<SellerVoidReceipt>(
    await postVoid(seller, org, "verify-seller-unsold-void", { code, reason }), 200,
  );
  assert.deepEqual([
    voided.code, voided.status, voided.previousStatus, voided.reason,
    voided.cashAmountCents, voided.refundAmountCents, voided.cancelledKitchenOrderId,
  ], [code, "voided", "available", reason, null, 0, null]);
  const stored = await readTicketGraph(db, org, code);
  assert.deepEqual([
    stored.ticket.status, stored.ticket.void_reason, stored.ticket.sold_at,
    stored.ticket.cash_amount_cents, stored.ticket.refund_amount_cents,
  ], ["voided", reason, null, null, 0]);
  assert.equal(stored.orders.length, 0);
  assert.deepEqual(stored.events.map((row: { event_type: string }) => row.event_type), ["created", "voided"]);
  await noSellerWrites(db, "reselling voided unsold stock", async () => {
    const conflict = await opError(await postSale(seller, org, "verify-seller-unsold-no-reuse",
      { mode: "exact", code, buyerName: "No substitute", boothId: f.booths.ring, cashAmountCents: 0 }),
    409, "TICKET_NOT_AVAILABLE");
    assert.deepEqual(conflict.details, {
      code, status: "voided", actorName: voided.voidedByName, at: voided.voidedAt,
    });
  });
}
