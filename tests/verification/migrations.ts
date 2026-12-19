import assert from "node:assert/strict";
import { type SQL } from "bun";
import { betterAuth } from "better-auth";
import { Pool } from "pg";
import { authOptions } from "../../src/server/auth-config";
import {
  appOrigin, dumpVerificationDb, VerificationHttp, verificationEnv,
} from "./isolated";
import { assertPortFree, command, json, opError, run, withNext } from "./runner";

const files = ["001_auth_core.sql", "002_auth_organization.sql", "003_operations.sql"];
export const password = "Carnival-verification-fixture-only-71!";
export type AuthSession = {
  user: { id: string; email: string };
  session: { id: string; activeOrganizationId?: string | null };
};

async function ledger(db: SQL, adopted: boolean[]) {
  const rows = await db<{ version: string; checksum: string; adopted: boolean }[]>`
    SELECT version, checksum, adopted FROM carnival.schema_migrations ORDER BY version
  `;
  assert.deepEqual(rows.map((r) => r.version), files);
  assert.deepEqual(rows.map((r) => r.adopted), adopted);
  for (const row of rows) {
    const file = Bun.file(new URL(`../../migrations/${row.version}`, import.meta.url));
    const expected = new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex");
    assert.equal(row.checksum, expected, `checksum of ${row.version}`);
  }
}

export async function freshMigration(db: SQL) {
  const fresh = await dumpVerificationDb("fresh");
  const plan = await run("fresh", ["bun", "run", "db:migrate"]);
  for (const file of files) assert.ok(plan.includes(`apply ${file}`));
  assert.equal(await dumpVerificationDb("fresh"), fresh, "planning changed a fresh database");
  assert.match(await run("fresh", ["bun", "run", "db:migrate", "--apply"]), /Committed all migrations/);
  await ledger(db, [false, false, false]);
  const installed = await dumpVerificationDb("fresh");
  assert.match(await run("fresh", ["bun", "run", "db:migrate", "--apply"]), /up to date/);
  assert.equal(await dumpVerificationDb("fresh"), installed, "migration rerun changed the database");
  const tables = await db<{ name: string }[]>`
    SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
    WHERE table_schema IN ('carnival', 'neon_auth')
  `;
  for (const table of [
    "neon_auth.user", "neon_auth.session", "neon_auth.account", "neon_auth.verification",
    "neon_auth.organization", "neon_auth.member", "neon_auth.invitation",
    "carnival.staff_profiles", "carnival.booths", "carnival.catalog_items",
    "carnival.ticket_batches", "carnival.tickets", "carnival.prize_claims",
    "carnival.kitchen_orders", "carnival.ticket_events", "carnival.mutation_receipts",
  ]) assert.ok(tables.some((r) => r.name === table), `missing ${table}`);
  const indexes = await db<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE schemaname='carnival'`;
  for (const name of [
    "tickets_org_status_inventory_idx", "tickets_org_booth_status_idx",
    "ticket_batches_no_overlapping_serials", "prize_claims_org_status_idx",
    "kitchen_orders_org_status_created_idx", "ticket_events_ticket_timeline_idx",
  ]) assert.ok(indexes.some((r) => r.indexname === name), `missing ${name}`);
}

async function coreSetup(scenario: "upgrade" | "mismatch") {
  assert.match(await run(scenario, ["bun", "run", "db:test:setup", "--core-only"]), /core-only Better Auth fixture/);
}

async function coreRows(db: SQL) {
  const snapshot = await db`
    SELECT
      (SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM neon_auth."user" u) AS users,
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM neon_auth.account a) AS accounts,
      (SELECT jsonb_agg(to_jsonb(s) - 'activeOrganizationId' ORDER BY s.id) FROM neon_auth.session s) AS sessions,
      (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM neon_auth.verification v) AS verification
  `;
  return snapshot[0];
}

async function verificationRow(db: SQL) {
  await db`
    INSERT INTO neon_auth.verification (identifier, value, "expiresAt", "updatedAt")
    VALUES ('phase1-test-verification', 'unchanged-fixture', now() + interval '1 hour', now())
  `;
}

export async function upgradeMigration(db: SQL) {
  const scenario = "upgrade";
  await coreSetup(scenario);
  const jar = new VerificationHttp();
  const email = "legacy-operator@example.test";
  const env = verificationEnv(scenario);
  const pool = new Pool({ connectionString: env.DB_URL });
  const auth = betterAuth(authOptions(pool, appOrigin, env.BETTER_AUTH_SECRET, true));
  await assertPortFree();

  // Only the legacy seed uses this core-only adapter, with the same
  // origin, pinned settings and signing secret as the upgraded runtime.
  const core = Bun.serve({ hostname: "localhost", port: 4311, fetch: auth.handler });
  let legacy: AuthSession;
  try {
    const result = await auth.api.signUpEmail({ body: { email, password, name: "Legacy Operator" } });
    await json(await jar.signIn(email, password), 200, "real core-only sign-in");
    assert.ok(jar.sessionHeaders.has("Cookie"), "core-only sign-in issued no cookie");
    legacy = await json<AuthSession>(await jar.getSession(), 200, "real core-only get-session");
    assert.equal(legacy.user.id, result.user.id);
    assert.ok(legacy.session.id);
  } finally {
    await core.stop(true);
    await pool.end();
  }
  await verificationRow(db);
  const before = await coreRows(db);
  for (const name of ["users", "accounts", "sessions", "verification"]) {
    assert.equal(before[name]?.length, 1, `missing legacy ${name} row`);
  }
  assert.ok(before.accounts[0].password && before.accounts[0].password !== password);
  const plan = await run(scenario, ["bun", "run", "db:migrate"]);
  assert.match(plan, /adopt 001_auth_core\.sql\napply 002_auth_organization\.sql\napply 003_operations\.sql/);
  await run(scenario, ["bun", "run", "db:migrate", "--apply"]);
  await ledger(db, [true, false, false]);
  assert.ok(Bun.deepEquals(await coreRows(db), before), "a legacy core row changed during migration");

  await withNext(scenario, async () => {
    const upgraded = await json<AuthSession>(await jar.getSession(), 200, "legacy cookie in upgraded Next handler");
    assert.equal(upgraded.user.id, legacy.user.id);
    assert.equal(upgraded.session.id, legacy.session.id);
    assert.equal(upgraded.session.activeOrganizationId, null);
    await opError(await jar.request("/api/phase1/context"), 403, "NO_ACTIVE_ORGANIZATION");

    await run(scenario, [
      "bun", "run", "operator:bootstrap", "--email", email, "--org-slug",
      "legacy-venue", "--org-name", "Legacy Venue",
    ]);
    const [{ id: orgId }] = await db`SELECT id FROM neon_auth.organization WHERE slug='legacy-venue'`;
    await json(await jar.setActive(orgId), 200, "legacy cookie can select its new organization");
    const { data } = await json<{ data: { orgId: string; userId: string; role: string } }>(
      await jar.request("/api/phase1/context"), 200, "legacy cookie has protected operational access",
    );
    assert.equal(data.userId, legacy.user.id);
    assert.equal(data.role, "admin");
    assert.equal(data.orgId, orgId);

    const newJar = new VerificationHttp();
    await json(await newJar.signIn(email, password), 200, "legacy password works via upgraded Next handler");
    const { user, session } = await json<AuthSession>(await newJar.getSession(), 200, "new legacy-user session");
    assert.equal(user.id, legacy.user.id);
    assert.notEqual(session.id, legacy.session.id);
  });
}

async function mismatchDoesNotMutate(expected: RegExp) {
  const before = await dumpVerificationDb("mismatch");
  const result = await command("mismatch", ["bun", "run", "db:migrate", "--apply"]);
  assert.notEqual(result.code, 0, "incompatible migration unexpectedly succeeded");
  assert.match(result.output, expected);
  assert.equal(await dumpVerificationDb("mismatch"), before, "incompatible migration partially changed state");
}

export async function mismatchMigration(db: SQL) {
  await coreSetup("mismatch");
  await verificationRow(db);
  await db`ALTER TABLE neon_auth.verification ALTER COLUMN value TYPE varchar(64)`;
  await mismatchDoesNotMutate(/verification.*value|value.*verification/i);
  await db`ALTER TABLE neon_auth.verification ALTER COLUMN value TYPE text`;
}

export async function lateMigrationFailure(db: SQL) {
  // Start with an otherwise compatible hosted-shaped org schema, but force
  // migration 003 to fail *after* creating carnival and btree_gist.
  await db.unsafe(await Bun.file(new URL("../../migrations/002_auth_organization.sql", import.meta.url)).text());
  const [{ id: userId }] = await db`
    INSERT INTO neon_auth."user" (name, email, "emailVerified")
    VALUES ('Mismatch Fixture', 'mismatch@example.test', false) RETURNING id
  `;
  const [{ id: orgId }] = await db`
    INSERT INTO neon_auth.organization (name, slug, "createdAt")
    VALUES ('Mismatch Fixture', 'mismatch', now()) RETURNING id
  `;
  await db`
    INSERT INTO neon_auth.member ("userId", "organizationId", role, "createdAt")
    VALUES (${userId}, ${orgId}, 'seller', now()), (${userId}, ${orgId}, 'seller', now())
  `;
  await mismatchDoesNotMutate(/duplicate organization\/user memberships/);
}
