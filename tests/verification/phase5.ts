import { parseArgs } from "node:util";
import { connectVerificationDb } from "./isolated";
import { withNext } from "./runner";
import { seedSmokeOwners, setupLiveSmoke } from "./smoke-fixture";
import { seedOfflineInputs } from "./smoke-offline-fixture";
import { onlineSmokeTransactions, smokeReports } from "./smoke-online";

const { values } = parseArgs({
  options: {
    reset: { type: "boolean", default: false },
    handlers: { type: "boolean", default: false },
    "use-seeded": { type: "boolean", default: false },
  },
});
if (values.reset && values["use-seeded"]) throw new Error("Choose either --reset or --use-seeded");
let passed = 0;
let failed = 0;
async function check(label: string, test: () => Promise<void>) {
  try {
    await test();
    console.log(`PASS ${label}`);
    passed++;
    return true;
  } catch (error) {
    console.error(`FAIL ${label}\n`, error);
    failed++;
    return false;
  }
}
if (!values["use-seeded"]) await seedSmokeOwners(values.reset);
const db = await connectVerificationDb("smoke");
try {
  const online = async () => {
    const f = await setupLiveSmoke(db);
    console.log("PASS live admin setup, Better Auth staff provision/add, and 1–100 printed batch with creation audit");
    passed++;
    if (!await check("exact cash and next food, real redemption race, Lucky Wheel bonus, kitchen delivery, reasoned refund and immutable history",
      () => onlineSmokeTransactions(db, f))) {
      console.error("BLOCKED reconciliation: operational smoke did not establish expected history");
      return;
    }
    await check("scoped reconciliation and audit JSON, CSV/PDF totals exclude the linked bonus", () => smokeReports(f));
    if (!values.handlers) {
      await check("mobile admin summary, real CSV/PDF downloads and reasoned audit detail", async () => {
        const { smokeBrowserReports } = await import("./smoke-browser");
        await smokeBrowserReports(f);
      });
    }
    await check("isolated offline inputs: live paid booth ticket and same code with different private buyers in two organizations",
      async () => { await seedOfflineInputs(f); });
  };
  if (values.handlers) {
    const { withSmokeRouteHandlers } = await import("./smoke-route-harness");
    await withSmokeRouteHandlers(online);
  } else {
    await withNext("smoke", online);
  }
} finally {
  await db.close();
}
console.log(`${values.handlers ? "Preliminary exported-handler" : "Production Next online smoke"}: ${passed} passed, ${failed} failed`);
console.log(`NOT RUN: ${values.handlers ? "production Next, Chrome, " : ""}offline replays and scope switches pending sync handoff`);
if (failed) process.exitCode = 1;
