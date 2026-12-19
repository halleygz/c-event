import assert from "node:assert/strict";
import { type SQL } from "bun";
import type { SellerOptions, SellerTickets } from "../../src/lib/seller-contract";
import type { VerificationHttp } from "./isolated";
import { opError } from "./runner";
import { boothDefs, foreignBuyer, restrictedBuyer, sellerActors, type SellerFixture } from "./seller-fixture";
import {
  anonymousSellerRequest, noSellerWrites, postSale, postVoid, sellerLookup, sellerMutation, sellerOptions,
  sellerReadOk, sellerSignIn,
} from "./seller-http";

/** Foundation errors are already pinned independently of the new seller response shapes. */
export async function sellerAccessDenials(db: SQL, f: SellerFixture, allowed: VerificationHttp) {
  const org = f.org.north;
  const anon = anonymousSellerRequest();
  const noOrg = await sellerSignIn(sellerActors.sellerA);
  const inactive = await sellerSignIn(sellerActors.inactive, org);
  const kitchen = await sellerSignIn(sellerActors.wrongRole, org);
  const dual = await sellerSignIn(sellerActors.dual, org);
  const select = await dual.setActive(f.org.south);
  assert.equal(select.status, 200, "dual member can select their south organization");
  await select.body?.cancel();
  const responses = [
    { jar: anon, status: 401, code: "UNAUTHENTICATED", org },
    { jar: noOrg, status: 403, code: "NO_ACTIVE_ORGANIZATION", org },
    { jar: inactive, status: 403, code: "FORBIDDEN", org },
    { jar: kitchen, status: 403, code: "FORBIDDEN", org },
    { jar: dual, status: 403, code: "FORBIDDEN", org: f.org.south },
  ];
  await noSellerWrites(db, "anonymous/no-org/inactive/role seller denials", async () => {
    for (const [i, item] of responses.entries()) {
      const forbiddenBooth = i === 4 ? f.booths.foreign : f.booths.ring;
      await opError(await sellerOptions(item.jar), item.status, item.code);
      await opError(await sellerLookup(item.jar, "code", "HIST-0001"), item.status, item.code);
      await opError(await postSale(item.jar, item.org, `verify-seller-forbidden-${i}`,
        { mode: "exact", code: "EXACT-0004", boothId: forbiddenBooth, buyerName: "Forbidden Seller", cashAmountCents: 1250 }),
      item.status, item.code);
      await opError(await postVoid(item.jar, item.org, `verify-forbidden-void-${i}`,
        { code: "HIST-0004", reason: "Forbidden seller void" }), item.status, item.code);
    }
  });

  await noSellerWrites(db, "seller origin and active-org guards", async () => {
    const request = { mode: "exact", code: "EXACT-0004", boothId: f.booths.ring, buyerName: "Do Not Sell", cashAmountCents: 1250 };
    await opError(await sellerMutation(allowed, "sales", org, "verify-seller-invalid-origin", request,
      { Origin: "https://untrusted.example.test" }), 403, "INVALID_ORIGIN");
    await opError(await sellerMutation(allowed, "sales", f.org.south, "verify-seller-mismatched-org", request),
      409, "ACTIVE_ORGANIZATION_CHANGED");
    await opError(await sellerOptions(allowed, f.org.south), 409, "ACTIVE_ORGANIZATION_CHANGED");
    await opError(await sellerLookup(allowed, "code", "HIST-0001", f.org.south), 409, "ACTIVE_ORGANIZATION_CHANGED");
  });
}

export async function readSellerScope(
  db: SQL, f: SellerFixture, north: VerificationHttp, scoped: VerificationHttp, south: VerificationHttp,
) {
  const org = f.org.north;
  const options = await sellerReadOk<SellerOptions>(await sellerOptions(north, org), "event-wide seller options");
  assert.equal(options.orgId, org);
  assert.deepEqual(options.booths.map((b) => b.id).sort(), [f.booths.ring, f.booths.kitchen, f.booths.photo].sort());
  assert.deepEqual(options.catalogItems.map((i) => i.id).sort(), [f.items.tea, f.items.popcorn, f.items.ringEntry].sort());
  assert.equal(options.catalogItems.find((i) => i.id === f.items.tea)?.priceCents, 475);
  assert.ok(options.batches.every((b) => b.availableCount > 0));
  assert.deepEqual(options.batches.map((b) => b.id).sort(), Object.values(f.batches).sort());
  const restricted = await sellerReadOk<SellerOptions>(await sellerOptions(scoped, org), "booth-scoped seller options");
  assert.deepEqual(restricted.booths.map((b) => b.id), [f.booths.ring]);
  assert.deepEqual(restricted.catalogItems.map((i) => i.id), [f.items.ringEntry]);
  assert.deepEqual(restricted.batches.map((b) => b.id), options.batches.map((b) => b.id));
  const foreign = await sellerReadOk<SellerOptions>(await sellerOptions(south, f.org.south), "south seller options");
  assert.equal(foreign.orgId, f.org.south);
  assert.deepEqual(foreign.booths.map((b) => b.id), [f.booths.foreign]);
  assert.deepEqual(foreign.batches.map((b) => b.id).sort(), Object.values(f.foreignBatches).sort());

  for (const [q, code, status] of [
    [" hist-01 ", "HIST-0001", "sold"], ["hist-0002", "HIST-0002", "redeemed"],
    ["hist-3", "HIST-0003", "voided"], ["HIST-0004", "HIST-0004", "available"], ["9", "0009", "available"],
  ] as const) {
    const result = await sellerReadOk<SellerTickets>(await sellerLookup(north, "code", q, org), `exact lookup ${q}`);
    assert.equal(result.orgId, org);
    assert.equal(result.hasMore, false);
    assert.deepEqual(result.tickets.map((t) => [t.code, t.status]), [[code, status]]);
  }
  await opError(await sellerLookup(north, "code", "0001", org), 404, "TICKET_NOT_FOUND");
  await opError(await sellerLookup(north, "code", "HIST-0", org), 400, "INVALID_INPUT");
  const [nr, sr] = await Promise.all([
    sellerLookup(north, "code", "HIST-0001", org), sellerLookup(south, "code", "HIST-0001", f.org.south),
  ]);
  const [nt, st] = await Promise.all([
    sellerReadOk<SellerTickets>(nr, "north overlapping physical code"),
    sellerReadOk<SellerTickets>(sr, "south overlapping physical code"),
  ]);
  assert.equal(nt.tickets[0].buyerName, restrictedBuyer);
  assert.equal(st.tickets[0].buyerName, foreignBuyer);
  assert.notEqual(nt.tickets[0].ticketId, st.tickets[0].ticketId);
  const wrong = await opError(await sellerLookup(scoped, "code", "HIST-0001", org), 409, "WRONG_BOOTH");
  assert.deepEqual(Object.keys(wrong).sort(), ["code", "details", "message"]);
  assert.deepEqual(wrong.details, { boothId: f.booths.kitchen, boothName: boothDefs.kitchen.name });
  assert.ok(!JSON.stringify(wrong).includes(restrictedBuyer));
  const absent = await opError(await sellerLookup(north, "code", "SOUTH-0001", org), 404, "TICKET_NOT_FOUND");
  assert.equal(absent.details, undefined);
  assert.ok(!JSON.stringify(absent).includes(foreignBuyer));
  for (const [jar, query] of [[scoped, "North Private Kitchen"], [north, "South Private"], [north, "91XXZ"]] as const) {
    assert.deepEqual(await sellerReadOk<SellerTickets>(await sellerLookup(jar, "buyer", query, org), "scoped buyer search"),
      { orgId: org, tickets: [], hasMore: false });
  }
  const buyer = await sellerReadOk<SellerTickets>(await sellerLookup(north, "buyer", "91%_z", org), "literal buyer search");
  assert.deepEqual(buyer.tickets.map((t) => [t.code, t.buyerName]), [["HIST-0001", restrictedBuyer]]);
  const local = await sellerReadOk<SellerTickets>(await sellerLookup(scoped, "buyer", "LoCaL GaMe", org), "scoped positive search");
  assert.deepEqual(local.tickets.map((t) => t.code), ["HIST-0002", "HIST-0005"]);

  const body = { buyerName: "Cross-tenant attempt", cashAmountCents: 1250 };
  await noSellerWrites(db, "seller booth and tenant isolation", async () => {
    const badSale = await opError(await postSale(scoped, org, "verify-wrong-booth-sale",
      { ...body, mode: "exact", boothId: f.booths.ring, code: "HIST-0001" }), 409, "WRONG_BOOTH");
    assert.deepEqual(badSale.details, wrong.details);
    assert.ok(!JSON.stringify(badSale).includes(restrictedBuyer));
    const badVoid = await opError(await postVoid(scoped, org, "verify-wrong-booth-void",
      { code: "HIST-0001", reason: "No assignment" }), 409, "WRONG_BOOTH");
    assert.deepEqual(badVoid.details, wrong.details);
    await opError(await postSale(scoped, org, "verify-seller-wrong-destination",
      { mode: "exact", code: "EXACT-0004", buyerName: "Wrong destination", boothId: f.booths.kitchen, catalogItemId: f.items.tea }),
    409, "WRONG_BOOTH");
    await opError(await postSale(north, org, "verify-seller-foreign-booth",
      { ...body, mode: "exact", boothId: f.booths.foreign, code: "EXACT-0004" }), 404, "BOOTH_NOT_FOUND");
    await opError(await postSale(north, org, "verify-seller-foreign-batch",
      { ...body, mode: "next", boothId: f.booths.ring, batchId: f.foreignBatches.HIST }), 404, "BATCH_NOT_FOUND");
    await opError(await postSale(north, org, "verify-seller-foreign-ticket",
      { ...body, mode: "exact", boothId: f.booths.ring, code: "SOUTH-0002" }), 404, "TICKET_NOT_FOUND");
    await opError(await postVoid(north, org, "verify-seller-foreign-void",
      { code: "SOUTH-0001", reason: "Not a member" }), 404, "TICKET_NOT_FOUND");
  });
}
