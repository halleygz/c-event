import { parseArgs } from "node:util";
import { connectVerificationDb, type VerificationHttp } from "./isolated";
import { withNext } from "./runner";
import { boothRaceGate, stationAuthGate, stationReadGate } from "./stations-booth-gate";
import { seedLiveStationSales, seedStationsStock, stationActors, stationsFixture, validateStationStock } from "./stations-fixture";
import { stationSignIn } from "./stations-http";
import { directKitchenGate, foodVoucherGate, kitchenRollbackAndCancel, voidDeliveryRaces } from "./stations-kitchen-gate";
import { bonusPrizeGate, multiGenerationVoidGate, physicalPrizeGate, prizeRollbackAndTenant } from "./stations-prize-gate";

const checks = [
  "auth", "read", "booth", "physical", "bonus", "chain", "prize-rollback", "direct", "voucher",
  "void-races", "kitchen-rollback", "browser",
];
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
  throw new Error(`Usage: bun tests/verification/phase4.ts [--reset|--use-seeded] [--handlers] [${checks.join("|")}]...`);
}
const selected = new Set(positionals.length ? positionals : checks);
let passed = 0;
let failed = 0;
async function check(key: string, name: string, run: () => Promise<void>) {
  if (!selected.has(key)) return;
  try {
    await run();
    console.log(`PASS ${name}`);
    passed++;
  } catch (error) {
    console.error(`FAIL ${name}\n`, error);
    failed++;
  }
}

if (!values["use-seeded"]) await seedStationsStock(values.reset);
const db = await connectVerificationDb("stations");
try {
  const f = await stationsFixture(db);
  await validateStationStock(db, f);
  const runHttp = async () => {
    const jars = new Map<keyof typeof stationActors, VerificationHttp>();
    async function get(actor: keyof typeof stationActors) {
      const existing = jars.get(actor);
      if (existing) return existing;
      const def = stationActors[actor];
      const jar = await stationSignIn(def, f.org[def.tenant]);
      jars.set(actor, jar);
      return jar;
    }
    await seedLiveStationSales(f, { north: await get("seller"), south: await get("southOwner") });
    console.log("Fixture cash tickets and direct food orders created through live seller routes.");
    await check("auth", "signed sessions, inactive users/booths, roles, org guard, and malformed requests",
      async () => stationAuthGate(db, f, await get("ringA"), await get("seller")));
    await check("read", "scoped booth/desk/kitchen reads, status cases, wrong destination/type, and tenant privacy",
      async () => stationReadGate(db, f, {
        ring: await get("ringA"), wheel: await get("wheelA"), northOwner: await get("northOwner"),
        south: await get("southBooth"), desk: await get("deskA"), kitchen: await get("kitchenA"),
      }));
    await check("booth", "same-ticket redemption race, prior actor/time, replay, rollback and no-prize completion",
      async () => boothRaceGate(db, f, await get("ringA"), await get("ringB"), await get("wheelA")));
    await check("physical", "one physical claim and payout on racing connections, replay, award validation and desk scope",
      async () => physicalPrizeGate(db, f, {
        wheelA: await get("wheelA"), wheelB: await get("wheelB"), deskA: await get("deskA"), deskB: await get("deskB"),
        deskScoped: await get("deskScoped"),
      }));
    await check("bonus", "one exact bonus with parent/provenance, excluded cash, replay and cascaded void",
      async () => bonusPrizeGate(db, f, {
        wheel: await get("wheelA"), deskA: await get("deskA"), deskB: await get("deskB"),
        owner: await get("northOwner"), seller: await get("seller"),
      }));
    await check("chain", "two paid bonus generations: root void keeps completed history, voids unused grandchild and blocks replay",
      async () => multiGenerationVoidGate(db, f, await get("wheelA"), await get("deskA"), await get("northOwner")));
    await check("prize-rollback", "food issuance and bonus payout rollback/retry, no foreign claim or payout",
      async () => prizeRollbackAndTenant(db, f, {
        wheel: await get("wheelA"), desk: await get("deskA"), southBooth: await get("southBooth"), southDesk: await get("southDesk"),
      }));
    await check("direct", "direct kitchen progression and one concurrent delivery; closed lookup and prior actor/time",
      async () => directKitchenGate(db, f, await get("kitchenA"), await get("kitchenB")));
    await check("voucher", "one food order, no delivery before authorization, single handoff, replay and revoked pending voucher",
      async () => foodVoucherGate(db, f, {
        kitchenA: await get("kitchenA"), kitchenB: await get("kitchenB"), wheel: await get("wheelA"),
        desk: await get("deskA"), owner: await get("northOwner"),
      }));
    await check("void-races", "seller-void-first and delivery-first races, admin void preserves completed history",
      async () => voidDeliveryRaces(db, f, await get("kitchenA"), await get("seller"), await get("northOwner")));
    await check("kitchen-rollback", "late delivery rollback and retry; closed kitchen cancellation blocks payout",
      async () => kitchenRollbackAndCancel(db, f, await get("kitchenA"), await get("deskA"), await get("wheelA")));
    if (!values.handlers) {
      await check("browser", "mobile booth, prize desk and kitchen, exact handoff, food authorization gate and lost-delivery replay",
        async () => {
          const { stationBrowserGate } = await import("./stations-browser");
          await stationBrowserGate(db, f);
        });
    }
  };
  if (values.handlers) {
    const { withStationHandlers } = await import("./stations-route-harness");
    await withStationHandlers(runHttp);
  } else {
    await withNext("stations", runHttp);
  }
} finally {
  await db.close();
}
console.log(`${values.handlers ? "Preliminary exported-handler" : "Production Next and mobile Chrome"} checks: ${passed} passed, ${failed} failed`);
if (values.handlers) console.log("NOT RUN: production Next and mobile Chrome");
if (positionals.length) console.log(`Not selected: ${checks.filter((key) => !selected.has(key)).join(", ")}`);
if (failed) process.exitCode = 1;
