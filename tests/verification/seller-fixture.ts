import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { type SQL } from "bun";
import { Pool } from "pg";
import { createCarnivalAuth } from "../../src/server/auth-config";
import { connectVerificationDb, sellerOrigin, verificationEnv } from "./isolated";
import { assertEmpty, reset, run } from "./runner";

export const sellerPassword = "Carnival-seller-verification-only-71!";
export const sellerActors = {
  northOwner: { name: "Seller Verification North Owner", email: "north-owner@phase3.example.test" },
  southOwner: { name: "Seller Verification South Owner", email: "south-owner@phase3.example.test" },
  sellerA: { name: "Seller Verification A", email: "seller-a@phase3.example.test" },
  sellerB: { name: "Seller Verification B", email: "seller-b@phase3.example.test" },
  scoped: { name: "Seller Verification Scoped", email: "scoped@phase3.example.test" },
  inactive: { name: "Seller Verification Inactive", email: "inactive@phase3.example.test" },
  wrongRole: { name: "Seller Verification Kitchen", email: "wrong-role@phase3.example.test" },
  dual: { name: "Seller Verification Dual", email: "dual@phase3.example.test" },
  southSeller: { name: "Seller Verification South", email: "south-seller@phase3.example.test" },
} as const;

export const sellerOrgs = {
  north: { slug: "verification-seller-north", name: "Seller Verification North" },
  south: { slug: "verification-seller-south", name: "Seller Verification South" },
} as const;

export const boothDefs = {
  ring: { name: "Fixture Ring Toss", type: "game", active: true },
  kitchen: { name: "Fixture Tea Counter", type: "food", active: true },
  photo: { name: "Fixture Photo Booth", type: "photo", active: true },
  closed: { name: "Fixture Closed Booth", type: "game", active: false },
  foreign: { name: "South Private Stage", type: "game", active: true },
} as const;

export const itemDefs = {
  ringEntry: { name: "Fixture Ring Entry", category: "game_entry", cents: 1250, booth: "ring", active: true },
  tea: { name: "Fixture Tea", category: "drink", cents: 475, booth: "kitchen", active: true },
  popcorn: { name: "Fixture Popcorn", category: "food", cents: 300, booth: "kitchen", active: true },
  prizeOnly: { name: "Fixture Prize Only", category: "prize", cents: 525, booth: "ring", active: true },
  wrongMenuCategory: { name: "Fixture Not Food", category: "game_entry", cents: 225, booth: "kitchen", active: true },
  discontinued: { name: "Fixture Retired Tea", category: "drink", cents: 650, booth: "kitchen", active: false },
  foreignEntry: { name: "South Private Entry", category: "game_entry", cents: 8510, booth: "foreign", active: true },
} as const;

const batchDefs = {
  EXACT: [1, 4],
  NEXT: [1, 3],
  BUSY: [1, 1],
  REPLAY: [1, 3],
  DIFFER: [1, 2],
  MENU: [1, 4],
  PHONE: [1, 4],
  HIST: [1, 5],
  "": [9, 10],
} as const;
const southBatches = { HIST: [1, 2], SOUTH: [1, 2] } as const;
export const restrictedBuyer = "North Private Kitchen Buyer 91%_Z";
export const foreignBuyer = "South Private Buyer 91%_Z";

type Actors = Record<keyof typeof sellerActors, string>;
type Ids<T> = Record<keyof T, string>;
type OrgIds = Ids<typeof sellerOrgs>;
type BatchRanges = Record<string, readonly [number, number]>;

function mustGet(value: string | undefined, label: string) {
  assert.ok(value, `missing seller fixture ${label}`);
  return value;
}

async function organizationIds(db: SQL): Promise<OrgIds> {
  const rows = await db<{ slug: string; id: string }[]>`SELECT slug, id FROM neon_auth.organization`;
  const find = (key: keyof OrgIds) => mustGet(rows.find((row) => row.slug === sellerOrgs[key].slug)?.id, key);
  return { north: find("north"), south: find("south") };
}

function idsBy<T extends Record<string, { name: string }>>(defs: T, rows: { id: string; name: string }[]): Ids<T> {
  return Object.fromEntries(Object.entries(defs).map(([key, def]) => [
    key, mustGet(rows.find((row) => row.name === def.name)?.id, def.name),
  ])) as Ids<T>;
}

function batchIdsBy<T extends BatchRanges>(defs: T, rows: { id: string; prefix: string }[]): Ids<T> {
  return Object.fromEntries(Object.keys(defs).map((key) => [
    key, mustGet(rows.find((row) => row.prefix === key)?.id, key || "<bare>"),
  ])) as Ids<T>;
}

export async function sellerFixture(db: SQL) {
  const org = await organizationIds(db);
  const booths = idsBy(boothDefs, await db`SELECT id, name FROM carnival.booths WHERE org_id IN (${org.north}, ${org.south})`);
  const items = idsBy(itemDefs, await db`SELECT id, name FROM carnival.catalog_items WHERE org_id IN (${org.north}, ${org.south})`);
  const batches = batchIdsBy(batchDefs, await db`SELECT id,prefix FROM carnival.ticket_batches WHERE org_id=${org.north}`);
  const foreignBatches = batchIdsBy(southBatches, await db`SELECT id,prefix FROM carnival.ticket_batches WHERE org_id=${org.south}`);
  const rows = await db<{ id: string; email: string }[]>`SELECT id,email FROM neon_auth."user"`;
  const actors = Object.fromEntries(Object.entries(sellerActors).map(([key, actor]) => [
    key, mustGet(rows.find((row) => row.email === actor.email)?.id, actor.email),
  ])) as Actors;
  return { org, booths, items, batches, foreignBatches, actors };
}

export type SellerFixture = Awaited<ReturnType<typeof sellerFixture>>;

async function bootstrapSellerOrgs() {
  for (const tenant of ["north", "south"] as const) {
    const org = sellerOrgs[tenant];
    const actor = sellerActors[`${tenant}Owner`];
    await run("seller", [
      "bun", "run", "operator:bootstrap", "--email", actor.email, "--org-slug", org.slug,
      "--org-name", org.name, "--provision", "--name", actor.name,
    ], `${sellerPassword}\n`);
  }
}

async function seedSellerActors(db: SQL, org: OrgIds, booths: Ids<typeof boothDefs>) {
  const env = verificationEnv("seller");
  const pool = new Pool({ connectionString: env.DB_URL });
  const auth = createCarnivalAuth(pool, sellerOrigin, env.BETTER_AUTH_SECRET, true);
  try {
    for (const key of ["sellerA", "sellerB", "scoped", "inactive", "wrongRole", "dual", "southSeller"] as const) {
      const { user } = await auth.api.signUpEmail({
        body: { ...sellerActors[key], password: sellerPassword },
      });
      const orgId = key === "southSeller" ? org.south : org.north;
      const role = key === "wrongRole" ? "kitchen" : "seller";
      const booth = key === "scoped" ? booths.ring : null;
      await db.begin(async (tx) => {
        await tx`INSERT INTO neon_auth.member ("organizationId", "userId", role, "createdAt") VALUES (${orgId}, ${user.id}, ${role}, now())`;
        await tx`INSERT INTO carnival.staff_profiles (org_id,user_id,booth_id,active) VALUES (${orgId},${user.id},${booth},${key !== "inactive"})`;
        if (key === "dual") {
          await tx`INSERT INTO neon_auth.member ("organizationId","userId",role,"createdAt") VALUES (${org.south},${user.id},'kitchen',now())`;
          await tx`INSERT INTO carnival.staff_profiles (org_id,user_id) VALUES (${org.south},${user.id})`;
        }
      });
    }
  } finally {
    await pool.end();
  }
}

const t0 = "2026-05-23T10:00:00.000Z";
async function insertStock(
  tx: SQL, org: string, owner: string, definitions: BatchRanges,
) {
  for (const [prefix, [start, end]] of Object.entries(definitions)) {
    const [{ id }] = await tx`
      INSERT INTO carnival.ticket_batches (org_id,prefix,start_serial,end_serial,description,created_by,created_at)
      VALUES (${org},${prefix},${start},${end},${`Fixture ${prefix || "bare"}`},${owner},${t0}::timestamptz) RETURNING id
    `;
    await tx`
      WITH stock AS (
        INSERT INTO carnival.tickets (org_id,batch_id,prefix,serial_number,updated_at)
        SELECT ${org}::uuid,${id}::uuid,${prefix},s,${t0}::timestamptz
        FROM generate_series(${start}::int,${end}::int) s RETURNING id,display_code
      )
      INSERT INTO carnival.ticket_events (org_id,ticket_id,event_type,actor_user_id,metadata,created_at)
      SELECT ${org}::uuid,id,'created',${owner}::uuid,jsonb_build_object('batchId',${id}::uuid,'displayCode',display_code),
             ${t0}::timestamptz FROM stock
    `;
  }
}

async function installSellerHistory(db: SQL, data: SellerFixture) {
  const { org, actors, booths, items } = data;
  await db.begin(async (tx) => {
    await tx`
      UPDATE carnival.tickets SET status='sold',buyer_name=${restrictedBuyer},booth_id=${booths.kitchen},
        catalog_item_id=${items.tea},cash_amount_cents=475,sold_by=${actors.northOwner},sold_at=${t0}::timestamptz+interval '1 minute'
      WHERE org_id=${org.north} AND display_code='HIST-0001'
    `;
    await tx`
      UPDATE carnival.tickets SET status='sold',buyer_name='Local Game Buyer',booth_id=${booths.ring},
        catalog_item_id=${items.ringEntry},cash_amount_cents=1250,sold_by=${actors.northOwner},
        sold_at=${t0}::timestamptz+interval '2 minutes'
      WHERE org_id=${org.north} AND display_code IN ('HIST-0002','HIST-0005')
    `;
    await tx`
      UPDATE carnival.tickets SET status='redeemed',redeemed_by=${actors.northOwner},redeemed_at=${t0}::timestamptz+interval '3 minutes'
      WHERE org_id=${org.north} AND display_code='HIST-0002'
    `;
    await tx`
      UPDATE carnival.tickets SET status='voided',voided_by=${actors.northOwner},voided_at=${t0}::timestamptz+interval '3 minutes',
        void_reason='Fixture unsold printing error' WHERE org_id=${org.north} AND display_code='HIST-0003'
    `;
    await tx`
      UPDATE carnival.tickets SET status='sold',buyer_name=${foreignBuyer},booth_id=${booths.foreign},
        catalog_item_id=${items.foreignEntry},cash_amount_cents=8510,sold_by=${actors.southOwner},
        sold_at=${t0}::timestamptz+interval '1 minute'
      WHERE org_id=${org.south} AND display_code IN ('HIST-0001','SOUTH-0001')
    `;
    await tx`
      INSERT INTO carnival.kitchen_orders (org_id,ticket_id,booth_id,buyer_name,catalog_item_id,created_at)
      SELECT org_id,id,booth_id,buyer_name,catalog_item_id,sold_at FROM carnival.tickets
      WHERE org_id=${org.north} AND display_code='HIST-0001'
    `;
    await tx`
      INSERT INTO carnival.ticket_events (org_id,ticket_id,event_type,actor_user_id,booth_id,metadata,created_at)
      SELECT org_id,id,'sold'::carnival.ticket_event_type,sold_by,booth_id,jsonb_build_object('displayCode',display_code,'cashAmountCents',cash_amount_cents),sold_at
      FROM carnival.tickets WHERE sold_at IS NOT NULL
      UNION ALL
      SELECT org_id,id,'redeemed',redeemed_by,booth_id,jsonb_build_object('displayCode',display_code),redeemed_at
      FROM carnival.tickets WHERE redeemed_at IS NOT NULL
      UNION ALL
      SELECT org_id,id,'voided',voided_by,booth_id,jsonb_build_object('displayCode',display_code,'reason',void_reason),voided_at
      FROM carnival.tickets WHERE voided_at IS NOT NULL
      UNION ALL
      SELECT t.org_id,t.id,'kitchen_ordered',t.sold_by,t.booth_id,jsonb_build_object('orderId',k.id),k.created_at
      FROM carnival.tickets t JOIN carnival.kitchen_orders k ON (t.org_id,t.id)=(k.org_id,k.ticket_id)
    `;
  });
}

export async function assertSellerFixture(db: SQL, fixture: SellerFixture) {
  const rows = await db`
    SELECT prefix,count(*)::int AS tickets,count(*) FILTER (WHERE status='available')::int AS available
    FROM carnival.tickets WHERE org_id=${fixture.org.north} GROUP BY prefix ORDER BY prefix
  `;
  for (const [prefix, [start, end]] of Object.entries(batchDefs)) {
    const row = rows.find((entry: { prefix: string }) => entry.prefix === prefix);
    assert.ok(row);
    assert.equal(row.tickets, end - start + 1, `${prefix} fixture ticket count`);
    assert.equal(row.available, prefix === "HIST" ? 1 : row.tickets, `${prefix} fixture availability`);
  }
  const [cross] = await db`
    SELECT count(*)::int AS matches,count(DISTINCT buyer_name)::int AS buyers
    FROM carnival.tickets WHERE display_code='HIST-0001'
  `;
  assert.deepEqual({ ...cross }, { matches: 2, buyers: 2 });
  const [food] = await db`
    SELECT k.status, k.buyer_name, t.cash_amount_cents, t.catalog_item_id
    FROM carnival.kitchen_orders k JOIN carnival.tickets t ON (t.org_id,t.id)=(k.org_id,k.ticket_id)
    WHERE t.org_id=${fixture.org.north} AND t.display_code='HIST-0001'
  `;
  assert.deepEqual({ ...food }, {
    status: "queued", buyer_name: restrictedBuyer, cash_amount_cents: 475, catalog_item_id: fixture.items.tea,
  });
}

export async function seedSellerFixtures(allowReset = false) {
  if (allowReset) await reset("seller");
  const db = await connectVerificationDb("seller");
  try {
    await assertEmpty(db);
    await run("seller", ["bun", "run", "db:migrate", "--apply"]);
    await bootstrapSellerOrgs();
    const org = await organizationIds(db);
    const booths = {} as Ids<typeof boothDefs>;
    for (const key of Object.keys(boothDefs) as (keyof typeof boothDefs)[]) {
      const def = boothDefs[key];
      const [{ id }] = await db`
        INSERT INTO carnival.booths (org_id,name,type,active,created_at,price_cents)
        VALUES (${key === "foreign" ? org.south : org.north},${def.name},${def.type},${def.active},${t0}::timestamptz,1250) RETURNING id
      `;
      booths[key] = id;
    }
    for (const item of Object.values(itemDefs)) {
      await db`
        INSERT INTO carnival.catalog_items (org_id,booth_id,name,category,price_cents,active,created_at)
        VALUES (${item.booth === "foreign" ? org.south : org.north},${booths[item.booth]},${item.name},${item.category},
                ${item.cents},${item.active},${t0}::timestamptz)
      `;
    }
    await seedSellerActors(db, org, booths);
    const [{ north, south }] = await db`
      SELECT (SELECT id FROM neon_auth."user" WHERE email=${sellerActors.northOwner.email}) AS north,
             (SELECT id FROM neon_auth."user" WHERE email=${sellerActors.southOwner.email}) AS south
    `;
    await db.begin(async (tx) => {
      await insertStock(tx, org.north, north, batchDefs);
      await insertStock(tx, org.south, south, southBatches);
    });
    const fixture = await sellerFixture(db);
    await installSellerHistory(db, fixture);
    await assertSellerFixture(db, fixture);
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { reset: { type: "boolean", default: false } } });
  await seedSellerFixtures(values.reset);
  console.log("PASS Phase 3 seller stock, membership, booth/catalog, and history fixture in isolated PostgreSQL");
}
