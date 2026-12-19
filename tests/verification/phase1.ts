import { type SQL } from "bun";
import { parseArgs } from "node:util";
import { httpAuth, makeFreshFixtures, permissionsAndIsolation } from "./auth";
import {
  batchRaces, batchRollback, createAndScopeBatches, prizeAndKitchenConstraints, rawConstraintsAndAudit,
} from "./batches";
import { connectVerificationDb, type Scenario } from "./isolated";
import { freshMigration, lateMigrationFailure, mismatchMigration, upgradeMigration } from "./migrations";
import { assertEmpty, reset, withNext } from "./runner";

const { positionals, values } = parseArgs({
  options: { reset: { type: "boolean", default: false } },
  allowPositionals: true,
});
const all = ["fresh", "upgrade", "mismatch"] as const;
if (positionals.some((name) => !all.includes(name as Scenario))) {
  throw new Error("Usage: bun tests/verification/phase1.ts [--reset] [fresh] [upgrade] [mismatch]");
}
const selected = all.filter((name) => !positionals.length || positionals.includes(name));
let failed = 0;
let passed = 0;
let blocked = 0;

async function check(label: string, run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    passed++;
    console.log(`PASS ${label}`);
    return true;
  } catch (error) {
    failed++;
    console.error(`FAIL ${label}\n`, error);
    return false;
  }
}

function skip(label: string, why: string) {
  blocked++;
  console.error(`BLOCKED ${label}: ${why}`);
}

async function fresh(db: SQL) {
  if (!await check("fresh migration, read-only plan, checksums, indexes, repeatability", () => freshMigration(db))) {
    skip("fresh HTTP and SQL tests", "fresh migration failed");
    return;
  }
  const fixtures = await makeFreshFixtures(db);
  await withNext("fresh", async () => {
    await check("HTTP sign-in/sign-out, session, org selection, no self-provision or escalation", () => httpAuth(db, fixtures));
    await check("HTTP current membership, five roles, inactive staff, same/cross-org booth scope", () => permissionsAndIsolation(db, fixtures));
    if (await check("HTTP 1–100 batch+audit, uniqueness, replay, print codes, org isolation", () => createAndScopeBatches(db, fixtures))) {
      await check("SQL constraints and append-only UPDATE/DELETE/TRUNCATE denial", () => rawConstraintsAndAudit(db, fixtures));
      await check("SQL-only prize-claim and kitchen-order constraints (rolled-back fixtures)", () => prizeAndKitchenConstraints(db, fixtures));
    } else {
      skip("SQL constraints and append-only audit tests", "initial batch fixture failed");
    }
    await check("HTTP audit insertion failure rolls back batch, tickets, audit and receipt", () => batchRollback(db, fixtures));
    await check("HTTP overlapping and same-key batch races proved with PG backend blockers", () => batchRaces(db, fixtures));
  });
}

for (const scenario of selected) {
  let db: SQL | undefined;
  try {
    if (values.reset) await reset(scenario);
    db = await connectVerificationDb(scenario);
    await assertEmpty(db);
    const connected = db;
    if (scenario === "fresh") await fresh(connected);
    if (scenario === "upgrade") {
      await check("legacy migration preserves records, real signed-session cookie and password", () => upgradeMigration(connected));
    }
    if (scenario === "mismatch") {
      if (await check("mismatched core schema rejected without mutation", () => mismatchMigration(connected))) {
        await check("mid-migration failure rolls back DDL and data", () => lateMigrationFailure(connected));
      } else {
        skip("mid-migration failure rolls back DDL and data", "core mismatch fixture not repaired");
      }
    }
  } catch (error) {
    failed++;
    console.error(`FAIL ${scenario} setup\n`, error);
  } finally {
    await db?.close();
  }
}
console.log(`Phase 1 integration checks: ${passed} passed, ${failed} failed, ${blocked} blocked`);
if (failed || blocked) process.exitCode = 1;
