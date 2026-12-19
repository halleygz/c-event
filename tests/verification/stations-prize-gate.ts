import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { BoothClaimInput, BoothClaimReceipt, BoothTicketReceipt, PrizeClaims, PrizePayoutReceipt } from "../../src/lib/station-contract";
import type { SellerVoidReceipt } from "../../src/lib/seller-contract";
import { reconciliation } from "./admin-report-gate";
import type { VerificationHttp } from "./isolated";
import { opError } from "./runner";
import { postVoid, sellerMutationOk } from "./seller-http";
import { boothLabel, publicStationFields } from "./stations-expect";
import { stationActors, stationSales, type StationsFixture } from "./stations-fixture";
import {
  checkIn, issueClaim, noStationWrites, payout, stationGraph, stationOk, stationRead, stationReadOk, stationReceipts,
} from "./stations-http";
import { raceStationWrites, withStationReceiptFault } from "./stations-locks";

export async function startPlay(jar: VerificationHttp, org: string, boothId: string, code: string) {
  const play = await stationOk<BoothTicketReceipt>(
    await checkIn(jar, org, `verify-station-play-${code}`, { code, boothId }), 200, `check in ${code}`,
  );
  assert.equal(play.status, "in_use");
  assert.equal(play.code, code);
  return play;
}

export async function physicalPrizeGate(
  db: SQL, f: StationsFixture,
  a: { wheelA: VerificationHttp; wheelB: VerificationHttp; deskA: VerificationHttp; deskB: VerificationHttp; deskScoped: VerificationHttp },
) {
  const org = f.org.north;
  const code = stationSales.physicalClaim.code;
  const boothId = f.booths.wheel;
  const input = { code, boothId, reward: { kind: "catalog", catalogItemId: f.items.plush } } as const;
  await noStationWrites(db, "claim on sold ticket not checked in", async () => {
    const result = await opError(await issueClaim(a.wheelA, org, "verify-station-claim-sold", input), 409, "TICKET_NOT_IN_USE");
    assert.equal((result.details as { status: string }).status, "sold");
  });
  await startPlay(a.wheelA, org, boothId, code);
  await noStationWrites(db, "invalid or foreign awards", async () => {
    for (const [catalogItemId, status, conflict] of [
      [f.items.retiredPrize, 409, "REWARD_NOT_AVAILABLE"], [f.items.ring, 409, "REWARD_NOT_AVAILABLE"],
      [f.items.southFood, 404, "CATALOG_ITEM_NOT_FOUND"],
    ] as const) {
      await opError(await issueClaim(a.wheelA, org, `verify-station-claim-bad-${catalogItemId}`,
        { ...input, reward: { kind: "catalog", catalogItemId } }), status, conflict);
    }
    await opError(await issueClaim(a.wheelA, org, "verify-station-food-bonus",
      { ...input, reward: { kind: "bonus", boothId: f.booths.kitchen } }), 409, "REWARD_NOT_AVAILABLE");
  });
  const { ticket } = await stationGraph(db, org, code);
  const claimKey = "verify-station-claim-winner";
  const claimLoser = "verify-station-claim-loser";
  const race = await raceStationWrites(db, { kind: "claim", id: ticket.id },
    () => issueClaim(a.wheelA, org, claimKey, input), () => issueClaim(a.wheelB, org, claimLoser, input));
  const issued = await stationOk<BoothClaimReceipt>(race.first, 201, "one physical claim");
  assert.deepEqual([issued.code, issued.claimStatus, issued.rewardKind, issued.status, issued.kitchenOrderId, issued.actorName],
    [code, "pending", "physical", "redeemed", null, stationActors.wheelA.name]);
  const claimError = await opError(race.second, 409, "CLAIM_ALREADY_ISSUED");
  assert.deepEqual(claimError.details, { code, claimId: issued.claimId, status: "pending", actorName: issued.actorName, at: issued.at });
  assert.equal((await stationReceipts(db, org, claimLoser)).length, 0);
  await noStationWrites(db, "claim replay and changed reward", async () => {
    assert.deepEqual(await stationOk(await issueClaim(a.wheelA, org, claimKey, input), 200, "historical claim receipt", true), issued);
    await opError(await issueClaim(a.wheelA, org, claimKey, { ...input, reward: { kind: "catalog", catalogItemId: f.items.popcorn } }),
      409, "IDEMPOTENCY_KEY_REUSED");
  });
  const graph = await stationGraph(db, org, code);
  assert.equal(graph.claims.length, 1);
  assert.equal(graph.orders.length, 0);
  assert.equal(graph.events.filter((e: { event_type: string }) => e.event_type === "prize_issued").length, 1);
  const scoped = await opError(await stationRead(a.deskScoped, "prize-desk/claims", org, { q: code }), 409, "WRONG_BOOTH");
  assert.deepEqual(scoped.details, boothLabel(f, "wheel"));
  publicStationFields(scoped, stationSales.physicalClaim.buyer);
  const scopedSearch = await stationReadOk<PrizeClaims>(await stationRead(a.deskScoped, "prize-desk/claims", org,
    { q: stationSales.physicalClaim.buyer, by: "buyer" }), "wrong scoped buyer search");
  assert.deepEqual(scopedSearch.claims, []);
  await opError(await payout(a.deskScoped, org, "verify-wrong-desk-payout", { code }), 409, "WRONG_BOOTH");
  const deskView = await stationReadOk<PrizeClaims>(await stationRead(a.deskA, "prize-desk/claims", org,
    { q: "physical reward", by: "buyer" }), "authorized physical buyer search");
  assert.deepEqual(deskView.claims.map((r) => [r.code, r.status, r.reward.kind]), [[code, "pending", "physical"]]);
  assert.deepEqual(deskView.claims[0].issued, { actorName: issued.actorName, at: issued.at });
  publicStationFields(deskView);
  await opError(await payout(a.deskA, org, "verify-station-physical-not-bonus",
    { code, batchId: f.northBatches.BONUS }), 409, "BATCH_NOT_APPLICABLE");

  const key = "verify-station-physical-winner";
  await db`UPDATE carnival.catalog_items SET active=false WHERE id=${f.items.plush}`;
  try {
    const paidRace = await raceStationWrites(db, { kind: "payout", id: issued.claimId },
      () => payout(a.deskA, org, key, { code }), () => payout(a.deskB, org, "verify-station-physical-loser", { code }));
    const paid = await stationOk<PrizePayoutReceipt>(paidRace.first, 200, "one physical payout even after catalog deactivation");
    assert.deepEqual([paid.rewardKind, paid.status, paid.bonusCode, paid.kitchenOrderId, paid.actorName],
      ["physical", "redeemed", null, null, stationActors.deskA.name]);
    const stale = await opError(paidRace.second, 409, "CLAIM_NOT_PENDING");
    assert.deepEqual(stale.details, { code, claimId: issued.claimId, status: "redeemed", actorName: paid.actorName, at: paid.at });
    assert.equal((await stationReceipts(db, org, "verify-station-physical-loser")).length, 0);
    await noStationWrites(db, "physical payout historical receipt", async () => {
      assert.deepEqual(await stationOk(await payout(a.deskA, org, key, { code }), 200, "physical replay", true), paid);
    });
    const final = await stationGraph(db, org, code);
    assert.equal(final.claims.length, 1);
    assert.equal(final.claims[0].redeemed_by, f.actors.deskA);
    assert.equal(new Date(final.claims[0].redeemed_at).toISOString(), paid.at);
    assert.equal(final.events.filter((e: { event_type: string }) => e.event_type === "prize_redeemed").length, 1);
    assert.equal(final.children.length, 0);
  } finally {
    await db`UPDATE carnival.catalog_items SET active=true WHERE id=${f.items.plush}`;
  }
}

export async function bonusPrizeGate(
  db: SQL, f: StationsFixture,
  a: { wheel: VerificationHttp; deskA: VerificationHttp; deskB: VerificationHttp; owner: VerificationHttp; seller: VerificationHttp },
) {
  const org = f.org.north;
  const code = stationSales.bonusClaim.code;
  await startPlay(a.wheel, org, f.booths.wheel, code);
  const issued = await stationOk<BoothClaimReceipt>(await issueClaim(a.wheel, org, "verify-station-bonus-claim",
    { code, boothId: f.booths.wheel, reward: { kind: "bonus", boothId: f.booths.photo } }), 201, "bonus claim");
  assert.equal(issued.rewardKind, "bonus");
  await noStationWrites(db, "required bonus batch, foreign batch, narrow seller void", async () => {
    await opError(await payout(a.deskA, org, "verify-station-no-bonus-batch", { code }), 409, "BONUS_BATCH_REQUIRED");
    await opError(await payout(a.deskA, org, "verify-station-foreign-bonus-batch",
      { code, batchId: f.southBatches.SOUTH }), 404, "BATCH_NOT_FOUND");
    await opError(await postVoid(a.seller, org, "verify-station-seller-no-prize-void",
      { code, reason: "Seller cannot cascade award" }), 409, "PRIZE_LINKED_TICKET");
  });
  await db`UPDATE carnival.booths SET active=false WHERE id=${f.booths.photo}`;
  try {
    await noStationWrites(db, "closed bonus destination", async () => {
      await opError(await payout(a.deskA, org, "verify-station-bonus-destination-closed",
        { code, batchId: f.northBatches.BONUS }), 409, "REWARD_NOT_AVAILABLE");
    });
  } finally {
    await db`UPDATE carnival.booths SET active=true WHERE id=${f.booths.photo}`;
  }
  const request = { code, batchId: f.northBatches.BONUS };
  const key = "verify-station-bonus-payout";
  const race = await raceStationWrites(db, { kind: "payout", id: issued.claimId },
    () => payout(a.deskA, org, key, request), () => payout(a.deskB, org, "verify-station-bonus-loser", request));
  const paid = await stationOk<PrizePayoutReceipt>(race.first, 200, "one bonus payout");
  const denied = await opError(race.second, 409, "CLAIM_NOT_PENDING");
  assert.deepEqual(denied.details, { code, claimId: issued.claimId, status: "redeemed", actorName: paid.actorName, at: paid.at });
  assert.equal(paid.bonusCode, "BONUS-0002");
  assert.equal(paid.rewardKind, "bonus");
  assert.equal(paid.actorName, stationActors.deskA.name);
  assert.equal((await stationReceipts(db, org, "verify-station-bonus-loser")).length, 0);
  const graph = await stationGraph(db, org, code);
  assert.equal(graph.children.length, 1);
  const [child] = graph.children;
  assert.deepEqual([
    child.id, child.parent_ticket_id, child.batch_id, child.status, child.booth_id, child.is_prize_ticket,
    child.cash_amount_cents, child.buyer_name,
  ], [paid.bonusTicketId, graph.ticket.id, f.northBatches.BONUS, "sold", f.booths.photo, true, null, stationSales.bonusClaim.buyer]);
  const bonusReport = await reconciliation(a.owner, { q: paid.bonusCode });
  assert.deepEqual([bonusReport.totals.cashTicketsSold, bonusReport.totals.prizeTicketsIssued, bonusReport.totals.grossCashCents],
    ["0", "1", "0"]);
  await noStationWrites(db, "bonus replay never allocates", async () => {
    assert.deepEqual(await stationOk(await payout(a.deskA, org, key, request), 200, "bonus replay", true), paid);
    await opError(await payout(a.deskA, org, key, { ...request, batchId: f.northBatches.SPARE }), 409, "IDEMPOTENCY_KEY_REUSED");
  });

  const voided = await sellerMutationOk<SellerVoidReceipt & { voidedBonusCodes: string[] }>(await postVoid(a.owner, org,
    "verify-station-cascade-bonus", { code, reason: "Invalidate winning source and unused voucher", refundAmountCents: 100 }), 200);
  assert.deepEqual(voided.voidedBonusCodes, [paid.bonusCode]);
  const after = await stationGraph(db, org, code);
  assert.equal(after.ticket.status, "voided");
  assert.equal(after.ticket.redeemed_at, graph.ticket.redeemed_at);
  assert.deepEqual(after.claims, graph.claims, "admin void altered redeemed claim history");
  assert.deepEqual([after.children[0].status, after.children[0].refund_amount_cents], ["voided", 0]);
  await noStationWrites(db, "voided source and unused bonus cannot be used or reissued", async () => {
    await opError(await payout(a.deskA, org, key, request), 409, "PAYOUT_NO_LONGER_ACTIONABLE");
    await opError(await checkIn(a.owner, org, "verify-station-cascaded-bonus-play",
      { code: paid.bonusCode!, boothId: f.booths.photo }), 409, "TICKET_VOIDED");
  });
}

export async function prizeRollbackAndTenant(
  db: SQL, f: StationsFixture,
  a: { wheel: VerificationHttp; desk: VerificationHttp; southBooth: VerificationHttp; southDesk: VerificationHttp },
) {
  const org = f.org.north;
  const code = stationSales.claimRollback.code;
  const input: BoothClaimInput = {
    code, boothId: f.booths.wheel, reward: { kind: "catalog", catalogItemId: f.items.popcorn },
  };
  await startPlay(a.wheel, org, f.booths.wheel, code);
  const failClaim = "verify-station-rollback-claim";
  await withStationReceiptFault(db, failClaim, () => noStationWrites(db, "food claim and kitchen issuance rollback", async () => {
    await opError(await issueClaim(a.wheel, org, failClaim, input), 503, "RETRY_LATER");
  }));
  const issued = await stationOk<BoothClaimReceipt>(await issueClaim(a.wheel, org, failClaim, input), 201, "claim retries after rollback");
  assert.ok(issued.kitchenOrderId);
  const bonusCode = stationSales.payoutRollback.code;
  await startPlay(a.wheel, org, f.booths.wheel, bonusCode);
  await stationOk(await issueClaim(a.wheel, org, "verify-station-rollback-bonus-claim",
    { code: bonusCode, boothId: f.booths.wheel, reward: { kind: "bonus", boothId: f.booths.photo } }), 201, "claim for faulted payout");
  const failPayout = "verify-station-rollback-payout";
  const request = { code: bonusCode, batchId: f.northBatches.SPARE };
  await withStationReceiptFault(db, failPayout, () => noStationWrites(db, "bonus stock and claim payout rollback", async () => {
    await opError(await payout(a.desk, org, failPayout, request), 503, "RETRY_LATER");
  }));
  const resolved = await stationOk<PrizePayoutReceipt>(await payout(a.desk, org, failPayout, request), 200, "same bonus receipt key after rollback");
  assert.equal(resolved.bonusCode, "SPARE-0001");

  const codeSouth = stationSales.southGame.code;
  await startPlay(a.southBooth, f.org.south, f.booths.southWheel, codeSouth);
  await stationOk(await issueClaim(a.southBooth, f.org.south, "verify-station-south-claim",
    { code: codeSouth, boothId: f.booths.southWheel, reward: { kind: "catalog", catalogItemId: f.items.southFood } }), 201,
  "south food claim");
  const south = await stationReadOk<PrizeClaims>(await stationRead(a.southDesk, "prize-desk/claims", f.org.south, { q: codeSouth }),
    "south can see its claim");
  assert.deepEqual(south.claims.map((claim) => [claim.code, claim.buyerName]), [[codeSouth, stationSales.southGame.buyer]]);
  await noStationWrites(db, "no cross-tenant claim lookup or payout", async () => {
    const missing = await opError(await stationRead(a.desk, "prize-desk/claims", org, { q: codeSouth }), 404, "TICKET_NOT_FOUND");
    assert.equal(missing.details, undefined);
    publicStationFields(missing, stationSales.southGame.buyer);
    await opError(await payout(a.desk, org, "verify-station-foreign-payout", { code: codeSouth }), 404, "TICKET_NOT_FOUND");
  });
}

export async function multiGenerationVoidGate(
  db: SQL, f: StationsFixture, wheel: VerificationHttp, desk: VerificationHttp, owner: VerificationHttp,
) {
  const org = f.org.north;
  const root = stationSales.chainRoot.code;
  const allocations = [
    { source: root, target: f.booths.wheel, expected: "CHAIN-0001" },
    { source: "CHAIN-0001", target: f.booths.photo, expected: "CHAIN-0002" },
  ];
  const payoutKeys = ["verify-station-chain-root-payout", "verify-station-chain-child-payout"];
  for (const [index, step] of allocations.entries()) {
    await startPlay(wheel, org, f.booths.wheel, step.source);
    await stationOk<BoothClaimReceipt>(await issueClaim(wheel, org, `verify-station-chain-${index}-claim`,
      { boothId: f.booths.wheel, code: step.source, reward: { kind: "bonus", boothId: step.target } }),
    201, "multi-generation award");
    const paid = await stationOk<PrizePayoutReceipt>(
      await payout(desk, org, payoutKeys[index], { code: step.source, batchId: f.northBatches.CHAIN }), 200, "multi-generation payout",
    );
    assert.equal(paid.bonusCode, step.expected);
  }
  const [beforeRoot, beforeChild, beforeGrandchild] = await Promise.all(
    [root, "CHAIN-0001", "CHAIN-0002"].map((code) => stationGraph(db, org, code)),
  );
  assert.deepEqual([beforeRoot.ticket.status, beforeChild.ticket.status, beforeGrandchild.ticket.status],
    ["redeemed", "redeemed", "sold"]);
  assert.equal(beforeChild.ticket.parent_ticket_id, beforeRoot.ticket.id);
  assert.equal(beforeGrandchild.ticket.parent_ticket_id, beforeChild.ticket.id);
  assert.ok(beforeChild.ticket.is_prize_ticket && beforeGrandchild.ticket.is_prize_ticket);
  assert.deepEqual([beforeChild.ticket.cash_amount_cents, beforeGrandchild.ticket.cash_amount_cents], [null, null]);
  await noStationWrites(db, "payout replay on already played bonus", async () => {
    await opError(await payout(desk, org, payoutKeys[0], { code: root, batchId: f.northBatches.CHAIN }),
      409, "PAYOUT_NO_LONGER_ACTIONABLE");
  });

  const receipt = await sellerMutationOk<SellerVoidReceipt>(await postVoid(owner, org, "verify-station-chain-admin-root-void",
    { code: root, reason: "Withdraw winning ticket and unused descendants", refundAmountCents: 75 }), 200);
  assert.deepEqual(receipt.voidedBonusCodes, ["CHAIN-0002"]);
  const [afterRoot, afterChild, afterGrandchild] = await Promise.all(
    [root, "CHAIN-0001", "CHAIN-0002"].map((code) => stationGraph(db, org, code)),
  );
  assert.deepEqual(afterRoot.claims, beforeRoot.claims);
  assert.equal(afterRoot.ticket.redeemed_at, beforeRoot.ticket.redeemed_at);
  assert.deepEqual(afterChild.ticket, beforeChild.ticket, "cascade overwrote completed child play");
  assert.deepEqual(afterChild.claims, beforeChild.claims);
  assert.deepEqual(afterChild.events, beforeChild.events);
  assert.deepEqual([
    afterGrandchild.ticket.status, afterGrandchild.ticket.refund_amount_cents, afterGrandchild.ticket.parent_ticket_id,
  ], ["voided", 0, beforeChild.ticket.id]);
  assert.equal(afterGrandchild.events.filter((e: { event_type: string }) => e.event_type === "voided").length, 1);
  await noStationWrites(db, "stale paid generations and voided bonus cannot be used", async () => {
    for (const [index, step] of allocations.entries()) {
      await opError(await payout(desk, org, payoutKeys[index], { code: step.source, batchId: f.northBatches.CHAIN }),
        409, "PAYOUT_NO_LONGER_ACTIONABLE");
    }
    await opError(await checkIn(owner, org, "verify-station-chain-no-play",
      { boothId: f.booths.photo, code: "CHAIN-0002" }), 409, "TICKET_VOIDED");
  });
}
