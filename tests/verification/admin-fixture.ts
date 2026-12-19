import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { type SQL } from "bun";
import { Pool } from "pg";
import { createCarnivalAuth } from "../../src/server/auth-config";
import {
  adminOrigin, connectVerificationDb, verificationEnv, verificationUrl,
} from "./isolated";
import { assertEmpty, reset, run } from "./runner";

export const adminPassword = "Carnival-admin-verification-only-71!";
export const adminActors = {
  north: { email: "north-admin@phase2.example.test", name: "North Verification Admin" },
  south: { email: "south-admin@phase2.example.test", name: "South Verification Admin" },
  seller: { email: "seller@phase2.example.test", name: "Verification Seller" },
  inactive: { email: "inactive@phase2.example.test", name: "Inactive Verification Admin" },
  switcher: { email: "switcher@phase2.example.test", name: "Dual Verification Admin" },
} as const;
export const fixtureOrgs = {
  north: { slug: "verification-north", name: '=2+3, "North Carnival"' },
  south: { slug: "verification-south", name: "South-Only Ledger Carnival" },
} as const;

export const history = {
  prefix: "HIST",
  date: "2026-05-23",
  formulaBooth: '=2+3, "Tea Counter"',
  formulaCatalog: '@SUM(1,2), "Fixture Tea"',
  formulaBuyer: '+2+3, "North"',
  buyerSearch: "mara ri",
  northBuyerMatches: ["HIST-0001", "HIST-0004"],
  otherTenantMarker: "South-Only",
  switchedCatalogPriceCents: 975,
  north: {
    cashCount: 4, prizeCount: 1, grossCents: 2325, refundsCents: 250, netCents: 2075,
    voided: 2, voidedCash: 1, voidedUnsold: 1, redeemed: 1, available: 2, eventCount: 22,
  },
  south: {
    cashCount: 2, prizeCount: 0, grossCents: 111110, refundsCents: 345, netCents: 110765,
    voided: 1, voidedCash: 1, voidedUnsold: 0, redeemed: 1, available: 1, eventCount: 8,
  },
} as const;

async function bootstrap() {
  for (const tenant of ["north", "south"] as const) {
    const org = fixtureOrgs[tenant];
    const actor = adminActors[tenant];
    await run("admin", [
      "bun", "run", "operator:bootstrap", "--email", actor.email, "--org-slug", org.slug,
      "--org-name", org.name, "--provision", "--name", actor.name,
    ], `${adminPassword}\n`);
  }
}

export async function adminOrgIds(db: SQL): Promise<{ north: string; south: string }> {
  const [row] = await db`
    SELECT
      (SELECT id FROM neon_auth.organization WHERE slug=${fixtureOrgs.north.slug}) AS north,
      (SELECT id FROM neon_auth.organization WHERE slug=${fixtureOrgs.south.slug}) AS south
  `;
  assert.ok(row.north && row.south && row.north !== row.south, "missing isolated admin fixture orgs");
  return { ...row } as { north: string; south: string };
}

async function staffFixtures(db: SQL) {
  const org = await adminOrgIds(db);
  const env = verificationEnv("admin");
  const pool = new Pool({ connectionString: verificationUrl("admin") });
  const auth = createCarnivalAuth(pool, adminOrigin, env.BETTER_AUTH_SECRET, true);
  try {
    for (const name of ["seller", "inactive", "switcher"] as const) {
      const identity = adminActors[name];
      const { user } = await auth.api.signUpEmail({ body: { ...identity, password: adminPassword } });
      const role = name === "seller" ? "seller" : "admin";
      const northActive = name !== "inactive";
      await db.begin(async (tx) => {
        await tx`
          INSERT INTO neon_auth.member ("organizationId", "userId", role, "createdAt")
          VALUES (${org.north}, ${user.id}, ${role}, now())
        `;
        await tx`
          INSERT INTO carnival.staff_profiles (org_id, user_id, active)
          VALUES (${org.north}, ${user.id}, ${northActive})
        `;
        // The same identity has different privileges across the two events.
        if (name === "switcher") {
          await tx`
            INSERT INTO neon_auth.member ("organizationId", "userId", role, "createdAt")
            VALUES (${org.south}, ${user.id}, 'seller', now())
          `;
          await tx`INSERT INTO carnival.staff_profiles (org_id, user_id) VALUES (${org.south}, ${user.id})`;
        }
      });
    }
  } finally {
    await pool.end();
  }
}

// Validate fixture shape against PostgreSQL and hand-calculated expected totals,
// not against the application's report calculation or export helpers.
export async function assertAdminHistory(db: SQL) {
  const org = await adminOrgIds(db);
  for (const tenant of ["north", "south"] as const) {
    const [{ returned }] = await db`
      SELECT jsonb_build_object(
        'cashCount', count(*) FILTER (WHERE NOT t.is_prize_ticket AND t.sold_at IS NOT NULL),
        'prizeCount', count(*) FILTER (WHERE t.is_prize_ticket),
        'grossCents', coalesce(sum(t.cash_amount_cents) FILTER (WHERE NOT t.is_prize_ticket), 0),
        'refundsCents', coalesce(sum(t.refund_amount_cents), 0),
        'netCents', coalesce(sum(t.cash_amount_cents), 0) - coalesce(sum(t.refund_amount_cents), 0),
        'voided', count(*) FILTER (WHERE t.status = 'voided'),
        'voidedCash', count(*) FILTER (WHERE t.status = 'voided' AND t.cash_amount_cents IS NOT NULL),
        'voidedUnsold', count(*) FILTER (WHERE t.status = 'voided' AND t.sold_at IS NULL),
        'redeemed', count(*) FILTER (WHERE t.status = 'redeemed'),
        'available', count(*) FILTER (WHERE t.status = 'available'),
        'eventCount', (SELECT count(*) FROM carnival.ticket_events e WHERE e.org_id=${org[tenant]})
      ) AS returned
      FROM carnival.tickets t WHERE t.org_id=${org[tenant]} AND t.prefix=${history.prefix}
    `;
    assert.deepEqual(returned, history[tenant], `${tenant} fixture totals`);
  }
  const tea = await db<{ charged: number; current: number }[]>`
    SELECT t.cash_amount_cents AS charged, i.price_cents AS current
    FROM carnival.tickets t JOIN carnival.catalog_items i ON i.org_id=t.org_id AND i.id=t.catalog_item_id
    WHERE t.org_id=${org.north} AND i.name=${history.formulaCatalog} ORDER BY t.serial_number
  `;
  assert.deepEqual(tea.map((row) => [row.charged, row.current]), [[475, 975], [600, 975]]);
  const buyer = await db<{ display_code: string }[]>`
    SELECT display_code FROM carnival.tickets
    WHERE org_id=${org.north} AND lower(buyer_name) LIKE 'mara ri%' ORDER BY display_code
  `;
  assert.deepEqual(buyer.map((row) => row.display_code), history.northBuyerMatches);
  const [bonus] = await db`
    SELECT b.display_code, p.display_code AS parent, b.cash_amount_cents, c.status::text AS claim_status
    FROM carnival.tickets b
    JOIN carnival.tickets p ON p.org_id=b.org_id AND p.id=b.parent_ticket_id
    JOIN carnival.prize_claims c ON c.org_id=b.org_id AND c.winning_ticket_id=p.id AND c.reward_bonus_ticket_id=b.id
    WHERE b.org_id=${org.north} AND b.is_prize_ticket
  `;
  assert.deepEqual({ ...bonus }, {
    display_code: "HIST-0004", parent: "HIST-0001", cash_amount_cents: null, claim_status: "redeemed",
  });
}

export async function seedAdminHistory(allowReset = false) {
  if (allowReset) await reset("admin");
  const db = await connectVerificationDb("admin");
  try {
    await assertEmpty(db);
    await run("admin", ["bun", "run", "db:migrate", "--apply"]);
    await bootstrap();
    await staffFixtures(db);
    await db.begin(async (tx) => {
      await tx.unsafe(await Bun.file(new URL("./admin-history.sql", import.meta.url)).text());
    });
    await assertAdminHistory(db);
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { reset: { type: "boolean", default: false } } });
  await seedAdminHistory(values.reset);
  console.log("PASS Phase 2 history fixture agreed with hand-calculated totals in isolated PostgreSQL");
}
