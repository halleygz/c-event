import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { SellerMutationResponse, SellerSaleReceipt } from "../../src/lib/seller-contract";
import { type VerificationHttp } from "./isolated";
import { json, opError } from "./runner";
import { sellerActors, type SellerFixture } from "./seller-fixture";
import { type SellerSale, noSellerWrites, postSale, readTicketGraph, sellerReceipts } from "./seller-http";
import { mustFinishWhileLocked, parkedBuyer, waitForBlockedBy, withParkedSellerSale, withSellerStockLocked } from "./seller-locks";

type SignedSellers = { one: VerificationHttp; two: VerificationHttp; oneAgain: VerificationHttp };

async function successful(response: Response, label: string, replayed = false) {
  const result = await json<SellerMutationResponse<SellerSaleReceipt>>(response, replayed ? 200 : 201, label);
  assert.equal(result.replayed, replayed, label);
  return result.data;
}

async function batchTicketSummary(db: SQL, org: string, batch: string) {
  return await db<{ code: string; status: string; sold: number }[]>`
    SELECT t.display_code AS code,t.status,
      (SELECT count(*)::int FROM carnival.ticket_events e
       WHERE (e.org_id,e.ticket_id)=(t.org_id,t.id) AND e.event_type='sold') AS sold
    FROM carnival.tickets t WHERE t.org_id=${org} AND t.batch_id=${batch} ORDER BY t.serial_number
  `;
}

/** Both competing requests run real HTTP; the second must commit during the first transaction. */
export async function concurrentNextSales(db: SQL, f: SellerFixture, jars: SignedSellers) {
  const org = f.org.north;
  const batchId = f.batches.NEXT;
  const common = { mode: "next", batchId, boothId: f.booths.ring, catalogItemId: f.items.ringEntry } as const;
  const race = await withParkedSellerSale(db,
    () => postSale(jars.one, org, "verify-next-first", { ...common, buyerName: parkedBuyer("next") }),
    async (_pid, launch) => {
      const other = await mustFinishWhileLocked(
        launch(() => postSale(jars.two, org, "verify-next-second", { ...common, buyerName: "Next Contender" })),
        "SKIP LOCKED sale of NEXT-0002",
      );
      assert.equal((await successful(other, "second next sale")).code, "NEXT-0002");
      const partial = await batchTicketSummary(db, org, batchId);
      assert.deepEqual(partial.map((r) => [r.code, r.status, r.sold]), [
        ["NEXT-0001", "available", 0], ["NEXT-0002", "sold", 1], ["NEXT-0003", "available", 0],
      ], "contender must skip the minimum locked row while retaining batch scope");
    });
  assert.equal((await successful(race.first, "parked first next sale")).code, "NEXT-0001");
  const committed = await batchTicketSummary(db, org, batchId);
  assert.deepEqual(committed.map((row) => [row.status, row.sold]), [["sold", 1], ["sold", 1], ["available", 0]]);
  assert.equal((await readTicketGraph(db, org, "NEXT-0001")).ticket.sold_by, f.actors.sellerA);
  assert.equal((await readTicketGraph(db, org, "NEXT-0002")).ticket.sold_by, f.actors.sellerB);
}

export async function concurrentExactSales(db: SQL, f: SellerFixture, jars: SignedSellers) {
  const org = f.org.north;
  const common = { mode: "exact", code: "EXACT-0001", boothId: f.booths.ring, catalogItemId: f.items.ringEntry } as const;
  const race = await withParkedSellerSale(db,
    () => postSale(jars.one, org, "verify-exact-first", { ...common, buyerName: parkedBuyer("exact") }),
    async (firstPid, launch) => {
      const other = launch(() => postSale(jars.two, org, "verify-exact-second", { ...common, buyerName: "Exact Contender" }));
      assert.notEqual(await waitForBlockedBy(db, firstPid, "second exact sale waits on first ticket transaction"), firstPid);
      // Do not await the (blocked) response until after releasing the holder.
      return { other };
    });
  const confirmed = await successful(race.first, "first exact sale");
  assert.equal(confirmed.code, "EXACT-0001");
  const denied = await opError(await race.whileParked.other, 409, "TICKET_NOT_AVAILABLE");
  assert.deepEqual(denied.details, { code: "EXACT-0001", status: "sold", actorName: sellerActors.sellerA.name, at: confirmed.soldAt });
  const summary = await batchTicketSummary(db, org, f.batches.EXACT);
  assert.deepEqual(summary.map((row) => [row.status, row.sold]), [["sold", 1], ["available", 0], ["available", 0], ["available", 0]]);
  assert.equal((await sellerReceipts(db, org, "verify-exact-second")).length, 0);
}

/** Use two cookies belonging to the same actor to contend on the durable receipt scope. */
export async function sameKeySaleRaces(db: SQL, f: SellerFixture, jars: SignedSellers) {
  const org = f.org.north;
  for (const changed of [false, true]) {
    const key = changed ? "verify-same-key-different-payload" : "verify-same-key-concurrent-retry";
    const batchId = changed ? f.batches.DIFFER : f.batches.REPLAY;
    const first: SellerSale = {
      mode: "next", batchId, boothId: f.booths.ring, catalogItemId: f.items.ringEntry,
      buyerName: parkedBuyer(changed ? "same key changed" : "same key retry"),
    };
    const attempt = changed ? { ...first, buyerName: "Different Key Payload" } : first;
    const race = await withParkedSellerSale(db,
      () => postSale(jars.one, org, key, first),
      async (firstPid, launch) => {
        const other = launch(() => postSale(jars.oneAgain, org, key, attempt));
        assert.notEqual(await waitForBlockedBy(db, firstPid, "same-key contender waits on first receipt transaction"), firstPid);
        return { other };
      });
    const original = await successful(race.first, "original same-key sale");
    assert.equal(original.code, changed ? "DIFFER-0001" : "REPLAY-0001");
    if (changed) {
      await opError(await race.whileParked.other, 409, "IDEMPOTENCY_KEY_REUSED");
    } else {
      assert.deepEqual(await successful(await race.whileParked.other, "same-key concurrent response", true), original);
      await noSellerWrites(db, "post-commit retry", async () => {
        assert.deepEqual(await successful(await postSale(jars.oneAgain, org, key, first), "same-key post-commit", true), original);
      });
    }
    const summary = await batchTicketSummary(db, org, batchId);
    assert.deepEqual(summary.filter((row) => row.status === "sold").map((row) => row.sold), [1]);
    const receipts = await sellerReceipts(db, org, key);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].actor_user_id, f.actors.sellerA);
    assert.deepEqual(receipts[0].response, original);
  }
}

export async function allocationBusyVsExhausted(db: SQL, f: SellerFixture, seller: VerificationHttp) {
  const org = f.org.north;
  const batchId = f.batches.BUSY;
  const key = "verify-seller-busy-retry";
  const sale: SellerSale = { mode: "next", batchId, boothId: f.booths.ring,
    catalogItemId: f.items.ringEntry, buyerName: "Wait for stock" };
  await noSellerWrites(db, "temporarily locked stock", async () => {
    let pending: Promise<Response> | undefined;
    try {
      await withSellerStockLocked(org, batchId, async (_pid, count) => {
        assert.equal(count, 1);
        pending = postSale(seller, org, key, sale);
        const error = await opError(await mustFinishWhileLocked(pending, "temporary contention"), 409, "BATCH_BUSY");
        assert.deepEqual(error.details, { batchId });
      });
    } finally {
      await pending?.catch(() => {});
    }
  });
  assert.equal((await sellerReceipts(db, org, key)).length, 0);
  const retried = await successful(await postSale(seller, org, key, sale), "same key succeeds after stock lock releases");
  assert.equal(retried.code, "BUSY-0001");
  await noSellerWrites(db, "true exhaustion", async () => {
    const error = await opError(await postSale(seller, org, "verify-seller-truly-exhausted", sale), 409, "BATCH_EXHAUSTED");
    assert.deepEqual(error.details, { batchId });
  });
}
