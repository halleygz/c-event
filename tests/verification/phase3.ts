import { parseArgs } from "node:util";
import { connectVerificationDb } from "./isolated";
import { withNext } from "./runner";
import { readSellerScope, sellerAccessDenials } from "./seller-access-gate";
import { assertSellerFixture, seedSellerFixtures, sellerActors, sellerFixture } from "./seller-fixture";
import { foodSaleAndVoid } from "./seller-food-gate";
import { multiFoodGate } from "./food-multi-gate";
import { sellerSignIn } from "./seller-http";
import { pricingAndReplayScope, unsoldVoidGate } from "./seller-policy-gate";
import { allocationBusyVsExhausted, concurrentExactSales, concurrentNextSales, sameKeySaleRaces } from "./seller-race-gate";

const checks = ["auth", "read", "next", "exact", "idempotency", "busy", "pricing", "food", "multifood", "unsold", "browser"];
const { values, positionals } = parseArgs({
  options: {
    reset: { type: "boolean", default: false },
    handlers: { type: "boolean", default: false },
    "use-seeded": { type: "boolean", default: false },
  },
  allowPositionals: true,
});
if (positionals.some((key) => !checks.includes(key)) || (values.reset && values["use-seeded"]) ||
  (values.handlers && positionals.includes("browser"))) {
  throw new Error(`Usage: bun tests/verification/phase3.ts [--reset|--use-seeded] [--handlers] [${checks.join("|")}]...`);
}
const selected = new Set(positionals.length ? positionals : checks);
let passed = 0;
let failed = 0;
async function check(key: string, label: string, run: () => Promise<void>) {
  if (!selected.has(key)) return;
  try {
    await run();
    console.log(`PASS ${label}`);
    passed++;
  } catch (error) {
    console.error(`FAIL ${label}\n`, error);
    failed++;
  }
}

if (!values["use-seeded"]) await seedSellerFixtures(values.reset);
const db = await connectVerificationDb("seller");
try {
  const f = await sellerFixture(db);
  await assertSellerFixture(db, f);
  const serverChecks = async () => {
    const org = f.org.north;
    const one = await sellerSignIn(sellerActors.sellerA, org);
    const two = selected.has("next") || selected.has("exact") || selected.has("food")
      ? await sellerSignIn(sellerActors.sellerB, org) : one;
    const oneAgain = selected.has("idempotency") ? await sellerSignIn(sellerActors.sellerA, org) : one;
    const jars = { one, two, oneAgain };
    await check("auth", "seller signed session, active organization, role and same-origin denials", () => sellerAccessDenials(db, f, one));
    const scoped = selected.has("read") || selected.has("pricing") ? await sellerSignIn(sellerActors.scoped, org) : one;
    await check("read", "seller options, literal buyer search, code statuses, wrong-booth redaction and tenant isolation",
      async () => readSellerScope(db, f, one, scoped, await sellerSignIn(sellerActors.southSeller, f.org.south)));
    await check("next", "concurrent next sales skip locked stock and confirm distinct physical codes", () => concurrentNextSales(db, f, jars));
    await check("exact", "concurrent exact sales yield one winner, authorized conflict details and no substitution",
      () => concurrentExactSales(db, f, jars));
    await check("idempotency", "concurrent same-key replay and changed input serialize through the receipt",
      () => sameKeySaleRaces(db, f, jars));
    await check("busy", "locked stock is BATCH_BUSY, retry with same key succeeds, empty stock is BATCH_EXHAUSTED",
      () => allocationBusyVsExhausted(db, f, one));
    await check("pricing", "pricing rules, zero cash, replay reauthorization and inactive assigned booth",
      () => pricingAndReplayScope(db, f, one, scoped));
    await check("multifood", "multi-item food minimum, pricing, replay and void", async () => multiFoodGate(db, f, one, await sellerSignIn(sellerActors.wrongRole, org), await sellerSignIn(sellerActors.northOwner, org)));
    await check("food", "food order, late rollback of sale and cancellation, historical price, reasoned partial refund, no reuse",
      async () => foodSaleAndVoid(db, f, one, two, await sellerSignIn(sellerActors.northOwner, org)));
    await check("unsold", "reasoned unsold void without refund and redeemed-history protection", () => unsoldVoidGate(db, f, one));
    if (!values.handlers) {
      await check("browser", "Chrome phone: exact/next handoff, lost-response replay, buyer lookup, reasoned void, wrong-booth redaction and logout", async () => {
        const { sellerBrowserGate } = await import("./seller-browser");
        await sellerBrowserGate(db, f);
      });
    }
  };
  if (values.handlers) {
    const { withSellerRouteHandlers } = await import("./seller-route-harness");
    await withSellerRouteHandlers(serverChecks);
  } else {
    await withNext("seller", serverChecks);
  }
} finally {
  await db.close();
}
console.log(`${values.handlers ? "Preliminary exported route-handler" : "Production Next server"} checks: ${passed} passed, ${failed} failed`);
if (values.handlers) console.log("NOT RUN: Next production entry point or browser");
if (positionals.length) console.log(`Not selected: ${checks.filter((key) => !selected.has(key)).join(", ")}`);
if (failed) process.exitCode = 1;
