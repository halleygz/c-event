import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { BoothOptions, BoothTicketReceipt, BoothTickets, KitchenOrders, PrizeDeskOptions } from "../../src/lib/station-contract";
import type { VerificationHttp } from "./isolated";
import { opError } from "./runner";
import { boothLabel, peekStation, publicStationFields } from "./stations-expect";
import { stationActors, stationSales, type StationsFixture } from "./stations-fixture";
import {
  anonymousStation, checkIn, completePlay, issueClaim, noStationWrites, stationGraph, stationOk, stationRead, stationReadOk,
  stationReceipts, stationSignIn, stationWrite,
} from "./stations-http";
import { raceStationWrites, withStationReceiptFault } from "./stations-locks";

export async function stationAuthGate(db: SQL, f: StationsFixture, ring: VerificationHttp, seller: VerificationHttp) {
  const north = f.org.north;
  const noOrg = await stationSignIn(stationActors.ringA);
  const inactive = await stationSignIn(stationActors.inactive, north);
  const closed = await stationSignIn(stationActors.closed, north);
  const dual = await stationSignIn(stationActors.dual, f.org.south);
  await noStationWrites(db, "protected stations and transport", async () => {
    for (const [jar, org, status, code] of [
      [anonymousStation(), north, 401, "UNAUTHENTICATED"], [noOrg, north, 403, "NO_ACTIVE_ORGANIZATION"],
      [seller, north, 403, "FORBIDDEN"], [inactive, north, 403, "FORBIDDEN"], [closed, north, 403, "INACTIVE_BOOTH"],
      [dual, f.org.south, 403, "FORBIDDEN"],
    ] as const) {
      for (const route of ["booth/options", "prize-desk/options", "kitchen/orders"] as const) {
        await opError(await stationRead(jar, route, org), status,
          jar === closed && route !== "booth/options" ? "FORBIDDEN" : code);
      }
      await opError(await checkIn(jar, org, "verify-station-auth-denial",
        { boothId: org === north ? f.booths.ring : f.booths.southWheel, code: stationSales.redemptionRace.code }), status, code);
    }
    for (const route of ["prize-desk/claims", "kitchen/orders"] as const) {
      await opError(await stationRead(ring, route, north, { q: stationSales.redemptionRace.code }), 403, "FORBIDDEN");
    }
    await opError(await stationWrite(seller, "prize-desk/payouts", north, "verify-seller-not-desk",
      { code: stationSales.physicalClaim.code }), 403, "FORBIDDEN");
    const order = await peekStation(db, north, stationSales.directRace.code, "orders");
    await opError(await stationWrite(ring, "kitchen/transitions", north, "verify-booth-not-kitchen",
      { orderId: order.id, expectedStatus: "queued", nextStatus: "preparing" }), 403, "FORBIDDEN");
    await opError(await stationRead(ring, "booth/options", f.org.south), 409, "ACTIVE_ORGANIZATION_CHANGED");
    await opError(await stationWrite(ring, "booth/check-ins", north, "verify-station-origin",
      { boothId: f.booths.ring, code: stationSales.redemptionRace.code }, { Origin: "https://wrong.example.test" }),
    403, "INVALID_ORIGIN");
    await opError(await stationWrite(ring, "booth/check-ins", north, "short",
      { boothId: f.booths.ring, code: stationSales.redemptionRace.code }), 400, "INVALID_IDEMPOTENCY_KEY");
    await opError(await stationWrite(ring, "booth/check-ins", north, "verify-malformed-station-code",
      { boothId: f.booths.ring, code: "ring-0" }), 400, "INVALID_INPUT");
  });
}

export async function stationReadGate(
  db: SQL, f: StationsFixture, actors: {
    ring: VerificationHttp; wheel: VerificationHttp; northOwner: VerificationHttp; south: VerificationHttp;
    desk: VerificationHttp; kitchen: VerificationHttp;
  },
) {
  const { ring, wheel, northOwner, south, desk, kitchen } = actors;
  const org = f.org.north;
  const base = { boothId: f.booths.ring };
  const scoped = await stationReadOk<BoothOptions>(await stationRead(ring, "booth/options", org), "ring options");
  assert.deepEqual(scoped.booths.map((b) => b.id), [f.booths.ring]);
  assert.deepEqual(scoped.catalogItems, []);
  assert.deepEqual(scoped.bonusBooths, []);
  const wheelMenu = await stationReadOk<BoothOptions>(await stationRead(wheel, "booth/options", org), "wheel reward options");
  assert.deepEqual(wheelMenu.booths.map((b) => b.id), [f.booths.wheel]);
  assert.deepEqual(wheelMenu.catalogItems.map((i) => i.id).sort(), [f.items.coffee, f.items.popcorn, f.items.plush, f.items.satellite].sort());
  assert.deepEqual(wheelMenu.bonusBooths.map((b) => b.id).sort(), [f.booths.photo, f.booths.ring, f.booths.wheel].sort());
  publicStationFields(wheelMenu);
  const deskStock = await stationReadOk<PrizeDeskOptions>(await stationRead(desk, "prize-desk/options", org), "desk options");
  assert.equal(deskStock.orgId, org);
  assert.equal(deskStock.boothId, null);
  assert.ok(deskStock.batches.some((batch) => batch.id === f.northBatches.BONUS && batch.availableCount === 4));
  assert.ok(!deskStock.batches.some((batch) => Object.values(f.southBatches).includes(batch.id)));

  for (const [q, code, status] of [
    [" ring-01 ", "RING-0001", "sold"], ["RING-0002", "RING-0002", "available"], ["RING-3", "RING-0003", "voided"],
  ]) {
    const data = await stationReadOk<BoothTickets>(await stationRead(ring, "booth/tickets", org, { ...base, q }), `booth lookup ${q}`);
    assert.deepEqual([data.orgId, data.boothId, data.hasMore], [org, f.booths.ring, false]);
    assert.deepEqual(data.tickets.map((t) => [t.code, t.status]), [[code, status]]);
    publicStationFields(data);
  }
  const [northCode, southCode] = await Promise.all([
    stationReadOk<BoothTickets>(await stationRead(ring, "booth/tickets", org, { ...base, q: "RING-0001" }), "north duplicate code"),
    stationReadOk<BoothTickets>(await stationRead(south, "booth/tickets", f.org.south, {
      boothId: f.booths.southWheel, q: "RING-0001",
    }), "south duplicate code"),
  ]);
  assert.equal(northCode.tickets[0].buyerName, stationSales.redemptionRace.buyer);
  assert.equal(southCode.tickets[0].buyerName, stationSales.southSameCode.buyer);
  assert.notEqual(northCode.tickets[0].ticketId, southCode.tickets[0].ticketId);
  await opError(await stationRead(ring, "booth/tickets", org, { ...base, q: "0001" }), 404, "TICKET_NOT_FOUND");
  await opError(await stationRead(ring, "booth/tickets", org, { ...base, q: stationSales.southGame.code }), 404, "TICKET_NOT_FOUND");
  const redacted = await opError(await stationRead(ring, "booth/tickets", org,
    { ...base, q: stationSales.wrongBooth.code }), 409, "WRONG_BOOTH");
  assert.deepEqual(redacted.details, boothLabel(f, "photo"));
  publicStationFields(redacted, stationSales.wrongBooth.buyer);
  const buyer = await stationReadOk<BoothTickets>(await stationRead(ring, "booth/tickets", org,
    { ...base, q: "43%_z", by: "buyer" }), "cross-scope literal buyer search");
  assert.deepEqual(buyer.tickets, []);
  const photo = await stationReadOk<BoothTickets>(await stationRead(northOwner, "booth/tickets", org,
    { boothId: f.booths.photo, q: "43%_z", by: "buyer" }), "authorized literal buyer search");
  assert.deepEqual(photo.tickets.map((t) => t.code), [stationSales.wrongBooth.code]);
  await opError(await stationRead(northOwner, "booth/tickets", org, {
    boothId: f.booths.kitchen, q: stationSales.wrongType.code,
  }), 409, "BOOTH_NOT_PLAYABLE");
  const deskWrong = await opError(await stationRead(desk, "prize-desk/claims", org,
    { q: stationSales.redemptionRace.code }), 409, "WRONG_BOOTH");
  assert.deepEqual(deskWrong.details, boothLabel(f, "ring"));
  publicStationFields(deskWrong, stationSales.redemptionRace.buyer);
  const queue = await stationReadOk<KitchenOrders>(await stationRead(kitchen, "kitchen/orders", org), "main kitchen queue");
  assert.ok(queue.orders.length > 0);
  assert.ok(queue.orders.every((x) => x.boothId === f.booths.kitchen && x.kind === "direct"));
  publicStationFields(queue, stationSales.wrongKitchen.buyer, stationSales.southOrder.buyer);
  for (const [code, booth] of [[stationSales.wrongKitchen.code, "satellite"], [stationSales.wrongBooth.code, "photo"]] as const) {
    const error = await opError(await stationRead(kitchen, "kitchen/orders", org, { code }), 409, "WRONG_BOOTH");
    assert.deepEqual(error.details, boothLabel(f, booth));
    publicStationFields(error, stationSales.wrongKitchen.buyer, stationSales.wrongBooth.buyer);
  }
  await opError(await stationRead(kitchen, "kitchen/orders", org, { code: stationSales.southOrder.code }), 404, "TICKET_NOT_FOUND");

  await noStationWrites(db, "booth wrong status and type", async () => {
    const unsold = await opError(await checkIn(ring, org, "verify-station-unsold", { ...base, code: "RING-0002" }), 409, "TICKET_NOT_SOLD");
    assert.deepEqual(unsold.details, { code: "RING-0002", status: "available" });
    const ticket = (await stationGraph(db, org, stationSales.voidedAtBooth.code)).ticket;
    const voided = await opError(await checkIn(ring, org, "verify-station-voided",
      { ...base, code: stationSales.voidedAtBooth.code }), 409, "TICKET_VOIDED");
    assert.deepEqual(voided.details, {
      code: stationSales.voidedAtBooth.code, status: "voided", actorName: stationActors.seller.name,
      at: new Date(ticket.voided_at).toISOString(),
    });
    const wrong = await opError(await checkIn(ring, org, "verify-station-wrong-booth",
      { ...base, code: stationSales.wrongBooth.code }), 409, "WRONG_BOOTH");
    assert.deepEqual(wrong.details, redacted.details);
    await opError(await checkIn(northOwner, org, "verify-station-food-check-in",
      { boothId: f.booths.kitchen, code: stationSales.wrongType.code }), 409, "BOOTH_NOT_PLAYABLE");
    await opError(await issueClaim(ring, org, "verify-station-non-prize-wheel",
      { ...base, code: stationSales.redemptionRace.code, reward: { kind: "catalog", catalogItemId: f.items.plush } }),
    409, "BOOTH_NOT_PRIZE_ENABLED");
  });
}

export async function boothRaceGate(db: SQL, f: StationsFixture, one: VerificationHttp, two: VerificationHttp, wheel: VerificationHttp) {
  const org = f.org.north;
  const code = stationSales.redemptionRace.code;
  const input = { boothId: f.booths.ring, code };
  const { ticket } = await stationGraph(db, org, code);
  const key = "verify-station-redemption-wins";
  const bad = "verify-station-redemption-loses";
  const race = await raceStationWrites(db, { kind: "redemption", id: ticket.id },
    () => checkIn(one, org, key, input), () => checkIn(two, org, bad, input));
  const win = await stationOk<BoothTicketReceipt>(race.first, 200, "first same-ticket redemption");
  assert.deepEqual([win.code, win.status, win.actorName, win.ticketId], [code, "redeemed", stationActors.ringA.name, ticket.id]);
  const lost = await opError(race.second, 409, "TICKET_NOT_SOLD");
  assert.deepEqual(lost.details, { code, status: "redeemed", actorName: win.actorName, at: win.at });
  const graph = await stationGraph(db, org, code);
  assert.equal(new Date(graph.ticket.redeemed_at).toISOString(), win.at);
  assert.equal(graph.ticket.redeemed_by, f.actors.ringA);
  assert.equal(graph.events.filter((x: { event_type: string }) => x.event_type === "redeemed").length, 1);
  assert.equal((await stationReceipts(db, org, bad)).length, 0);
  await noStationWrites(db, "redemption replay", async () => {
    assert.deepEqual(await stationOk(await checkIn(one, org, key, { ...input, code: "ring-1" }), 200, "redeem replay", true), win);
    await opError(await checkIn(one, org, key, { ...input, code: stationSales.redemptionRollback.code }), 409, "IDEMPOTENCY_KEY_REUSED");
  });

  const rollbackCode = stationSales.redemptionRollback.code;
  const fail = "verify-station-rollback-redemption";
  await withStationReceiptFault(db, fail, () => noStationWrites(db, "redemption receipt failure", async () => {
    await opError(await checkIn(one, org, fail, { ...input, code: rollbackCode }), 503, "RETRY_LATER");
  }));
  const retried = await stationOk<BoothTicketReceipt>(await checkIn(one, org, fail, { ...input, code: rollbackCode }),
    200, "redemption retry after rollback");
  assert.equal(retried.status, "redeemed");

  const completion = { boothId: f.booths.wheel, code: stationSales.completion.code };
  const playing = await stationOk<BoothTicketReceipt>(await checkIn(wheel, org, "verify-station-play-start", completion),
    200, "start prize booth play");
  assert.equal(playing.status, "in_use");
  const inPlay = await stationReadOk<BoothTickets>(await stationRead(wheel, "booth/tickets", org,
    { q: completion.code, boothId: completion.boothId }), "in-use booth ticket");
  assert.deepEqual(inPlay.tickets[0].lastAction, { actorName: playing.actorName, at: playing.at });
  const finished = await stationOk<BoothTicketReceipt>(await completePlay(wheel, org, "verify-station-play-complete", completion),
    200, "complete without prize");
  const complete = await stationGraph(db, org, completion.code);
  assert.equal(complete.claims.length, 0);
  assert.equal(complete.events.find((x: { event_type: string }) => x.event_type === "redeemed")?.metadata.kind, "no_prize");
  const locked = await opError(await completePlay(wheel, org, "verify-station-play-complete-again", completion),
    409, "TICKET_NOT_IN_USE");
  assert.deepEqual(locked.details, { code: completion.code, status: "redeemed", actorName: finished.actorName, at: finished.at });
}
