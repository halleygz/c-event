import { parseArgs } from "node:util";
import { browserAdminGate } from "./admin-browser";
import { adminActors, adminOrgIds, assertAdminHistory, seedAdminHistory } from "./admin-fixture";
import { adminSignIn } from "./admin-http";
import { auditGate, numericSearchGate, reportAndExports } from "./admin-report-gate";
import { apiIsolation, batchesGate, boothAndCatalog, staffGate } from "./admin-write-gate";
import { connectVerificationDb } from "./isolated";
import { withNext } from "./runner";

const checks = ["reports", "audit", "numeric", "browser", "scope", "inventory", "staff", "batches"];
const { values, positionals } = parseArgs({
  options: {
    reset: { type: "boolean", default: false },
    "use-seeded": { type: "boolean", default: false },
  },
  allowPositionals: true,
});
if (positionals.some((name) => !checks.includes(name)) || (values.reset && values["use-seeded"])) {
  throw new Error(`Usage: bun tests/verification/phase2.ts [--reset|--use-seeded] [${checks.join("|")}]...`);
}
const selection = new Set(positionals.length ? positionals : checks);
let passes = 0;
let fails = 0;
async function check(name: string, description: string, run: () => Promise<void>) {
  if (!selection.has(name)) return;
  try {
    await run();
    passes++;
    console.log(`PASS ${description}`);
  } catch (error) {
    fails++;
    console.error(`FAIL ${description}\n`, error);
  }
}

if (!values["use-seeded"]) await seedAdminHistory(values.reset);
const db = await connectVerificationDb("admin");
try {
  await assertAdminHistory(db);
  const org = await adminOrgIds(db);
  await withNext("admin", async () => {
    const north = await adminSignIn(adminActors.north, org.north);
    const south = await adminSignIn(adminActors.south, org.south);
    await check("reports", "JSON, deterministic scoped CSV/PDF, filtered totals and formula escapes",
      () => reportAndExports(north, south, org));
    await check("audit", "audit timeline order, literal buyer and serial search, tenant exclusion", () => auditGate(north, south, org));
    await check("numeric", "exact-serial regression: audit, JSON, CSV and PDF exclude numeric buyer matches",
      () => numericSearchGate(north));
    await check("browser", "Chrome sign-in, org select/switch, protected routes, admin forms/reports, downloads and sign-out",
      () => browserAdminGate(db, org.north));
    await check("scope", "real API anonymous/no-org/wrong-role/inactive/cross-org authorization and no side effects",
      () => apiIsolation(db, north, south, org));
    await check("inventory", "booth and catalog edits, replay/conflict, historical price immutability",
      () => boothAndCatalog(db, north, org));
    await check("staff", "staff existing and new identities, provision rollback/retry, role and booth enforcement",
      () => staffGate(db, north, org));
    await check("batches", "batch 1–100 and audit events, immutable range, retirement and retry without affecting sales",
      () => batchesGate(db, north, org));
  });
} finally {
  await db.close();
}
const skipped = checks.filter((name) => !selection.has(name));
console.log(`Phase 2 integration checks: ${passes} passed, ${fails} failed, ${skipped.length} intentionally not selected`);
if (skipped.length) console.log(`Not selected: ${skipped.join(", ")}`);
if (fails) process.exitCode = 1;
