import assert from "node:assert/strict";
import type { SellerSaleReceipt } from "../../src/lib/seller-contract";
import { postSale, sellerMutationOk } from "./seller-http";
import { smokeJar, smokeNames, type SmokeFixture } from "./smoke-fixture";

/** Separate printed inventory so offline cases cannot silently change the E2E reconciliation totals. */
export const offlineTickets = {
  first: "QUEUE-0001", second: "QUEUE-0002", dropped: "QUEUE-0003", expires: "QUEUE-0004",
  otherActor: "QUEUE-0005", otherOrg: "QUEUE-0006", conflictingBooth: "QUEUE-0007", private: "QUEUE-0011",
} as const;

export async function seedOfflineInputs(f: SmokeFixture) {
  const north = await smokeJar(f, "seller");
  const south = await smokeJar(f, "southOwner");
  const boothConflict = await sellerMutationOk<SellerSaleReceipt>(await postSale(north, f.org.north, "smoke-queue-void-fixture",
    { mode: "exact", code: offlineTickets.conflictingBooth, boothId: f.booths.ring,
      buyerName: "Smoke Offline Counter Conflict", cashAmountCents: 550 }), 201);
  for (const [jar, org, boothId, name, key] of [
    [north, f.org.north, f.booths.ring, smokeNames.privateBuyer, "smoke-queue-private-north"],
    [south, f.org.south, f.booths.south, smokeNames.foreignBuyer, "smoke-queue-private-south"],
  ] as const) {
    const sale = await sellerMutationOk<SellerSaleReceipt>(await postSale(jar, org, key,
      { mode: "exact", code: offlineTickets.private, boothId, buyerName: name, cashAmountCents: 950 }), 201);
    assert.equal(sale.code, offlineTickets.private);
  }
  assert.equal(boothConflict.code, offlineTickets.conflictingBooth);
  return boothConflict;
}
