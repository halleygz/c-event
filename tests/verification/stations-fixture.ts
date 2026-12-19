import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { type SQL } from "bun";
import { Pool } from "pg";
import { createCarnivalAuth } from "../../src/server/auth-config";
import type { SellerSaleReceipt, SellerVoidReceipt } from "../../src/lib/seller-contract";
import { connectVerificationDb, stationsOrigin, verificationEnv, type VerificationHttp } from "./isolated";
import { assertEmpty, reset, run } from "./runner";
import { postSale, postVoid, sellerMutationOk } from "./seller-http";

export const stationsPassword = "Carnival-stations-verification-only-71!";
export const stationOrgs = {
  north: { slug: "verification-stations-north", name: "Stations Verification North" },
  south: { slug: "verification-stations-south", name: "Stations Verification South" },
} as const;
type Tenant = keyof typeof stationOrgs;

export const stationBoothDefs = {
  ring: { name: "North Ring Toss", type: "game", tenant: "north", prizes: false, active: true },
  wheel: { name: "North Lucky Wheel", type: "lucky_wheel", tenant: "north", prizes: true, active: true },
  photo: { name: "North Photo Booth", type: "photo", tenant: "north", prizes: false, active: true },
  kitchen: { name: "North Main Kitchen", type: "food", tenant: "north", prizes: false, active: true },
  satellite: { name: "North Satellite Kitchen", type: "food", tenant: "north", prizes: false, active: true },
  closed: { name: "North Closed Booth", type: "game", tenant: "north", prizes: false, active: false },
  southWheel: { name: "South Private Lucky Wheel", type: "lucky_wheel", tenant: "south", prizes: true, active: true },
  southKitchen: { name: "South Private Kitchen", type: "food", tenant: "south", prizes: false, active: true },
} as const;
type BoothKey = keyof typeof stationBoothDefs;

export const stationItemDefs = {
  ring: { name: "North Ring Entry", booth: "ring", category: "game_entry", cents: 500, active: true },
  wheel: { name: "North Wheel Entry", booth: "wheel", category: "game_entry", cents: 1250, active: true },
  photo: { name: "North Photo Entry", booth: "photo", category: "game_entry", cents: 750, active: true },
  plush: { name: "North Plush Prize", booth: "wheel", category: "prize", cents: 250, active: true },
  retiredPrize: { name: "North Inactive Prize", booth: "wheel", category: "prize", cents: 250, active: false },
  coffee: { name: "North Coffee", booth: "kitchen", category: "drink", cents: 475, active: true },
  popcorn: { name: "North Popcorn", booth: "kitchen", category: "food", cents: 325, active: true },
  satellite: { name: "North Satellite Tea", booth: "satellite", category: "drink", cents: 700, active: true },
  southEntry: { name: "South Private Wheel Entry", booth: "southWheel", category: "game_entry", cents: 8150, active: true },
  southFood: { name: "South Private Tea", booth: "southKitchen", category: "drink", cents: 8250, active: true },
} as const;
type ItemKey = keyof typeof stationItemDefs;

function stationActor<T extends Tenant>(name: string, tenant: T, role: string, booth: BoothKey | null = null, active = true) {
  return { name, email: `${name.toLowerCase().replaceAll(" ", "-")}@phase4.example.test`, tenant, role, booth, active };
}

export const stationActors = {
  northOwner: stationActor("Stations North Owner", "north", "owner"),
  southOwner: stationActor("Stations South Owner", "south", "owner"),
  seller: stationActor("Stations Seller", "north", "seller"),
  ringA: stationActor("Stations Ring A", "north", "booth_staff", "ring"),
  ringB: stationActor("Stations Ring B", "north", "booth_staff", "ring"),
  wheelA: stationActor("Stations Wheel A", "north", "booth_staff", "wheel"),
  wheelB: stationActor("Stations Wheel B", "north", "booth_staff", "wheel"),
  unassigned: stationActor("Stations Unassigned Booth", "north", "booth_staff"),
  closed: stationActor("Stations Inactive Booth Worker", "north", "booth_staff", "closed"),
  inactive: stationActor("Stations Inactive Profile", "north", "booth_staff", "wheel", false),
  deskA: stationActor("Stations Desk A", "north", "prize_desk"),
  deskB: stationActor("Stations Desk B", "north", "prize_desk"),
  deskScoped: stationActor("Stations Ring Prize Desk", "north", "prize_desk", "ring"),
  kitchenA: stationActor("Stations Kitchen A", "north", "kitchen", "kitchen"),
  kitchenB: stationActor("Stations Kitchen B", "north", "kitchen", "kitchen"),
  satellite: stationActor("Stations Satellite", "north", "kitchen", "satellite"),
  southBooth: stationActor("Stations South Booth", "south", "booth_staff", "southWheel"),
  southDesk: stationActor("Stations South Desk", "south", "prize_desk"),
  southKitchen: stationActor("Stations South Kitchen", "south", "kitchen", "southKitchen"),
  dual: stationActor("Stations Multi Tenant", "north", "booth_staff", "wheel"),
} as const;

const northStock = { RING: 8, WHEEL: 11, FOOD: 9, BONUS: 5, SPARE: 4, CHAIN: 3 } as const;
const southStock = { RING: 1, SOUTH: 5 } as const;
type Stock = Record<string, number>;
type IdMap<T> = Record<keyof T, string>;

const sale = (code: string, item: ItemKey, buyer: string, tenant: Tenant = "north") => ({ code, item, buyer, tenant });
export const stationSales = {
  redemptionRace: sale("RING-0001", "ring", "Same Ticket Scan Buyer"),
  voidedAtBooth: sale("RING-0003", "ring", "Voided Game Buyer"),
  wrongBooth: sale("RING-0004", "photo", "North Private Photo Buyer 43%_Z"),
  wrongType: sale("RING-0005", "coffee", "Private Food At Game Buyer"),
  phoneBooth: sale("RING-0006", "ring", "Phone Booth Buyer"),
  redemptionRollback: sale("RING-0007", "ring", "Rollback Scan Buyer"),
  physicalClaim: sale("WHEEL-0001", "wheel", "Physical Reward Buyer"),
  bonusClaim: sale("WHEEL-0002", "wheel", "Bonus Winner Buyer"),
  foodClaim: sale("WHEEL-0003", "wheel", "Food Voucher Buyer 73%_Z"),
  claimRollback: sale("WHEEL-0004", "wheel", "Rollback Claim Buyer"),
  payoutRollback: sale("WHEEL-0005", "wheel", "Rollback Payout Buyer"),
  completion: sale("WHEEL-0006", "wheel", "Wheel Nonwinner Buyer"),
  phoneWinner: sale("WHEEL-0007", "wheel", "Phone Station Prize Buyer"),
  phoneVoucher: sale("WHEEL-0008", "wheel", "Phone Station Voucher Buyer"),
  pendingVoidClaim: sale("WHEEL-0009", "wheel", "Pending Claim Void Buyer"),
  cancelledByKitchen: sale("WHEEL-0010", "wheel", "Unneeded Pending Food Voucher"),
  chainRoot: sale("WHEEL-0011", "wheel", "Two Generation Bonus Winner"),
  directRace: sale("FOOD-0001", "coffee", "Direct Delivery Buyer"),
  voidWins: sale("FOOD-0002", "coffee", "Void Wins Buyer"),
  deliveryWins: sale("FOOD-0003", "popcorn", "Delivery Wins Buyer"),
  wrongKitchen: sale("FOOD-0004", "satellite", "North Private Satellite Buyer 19%_Z"),
  kitchenRollback: sale("FOOD-0005", "coffee", "Rollback Kitchen Buyer"),
  phoneKitchen: sale("FOOD-0006", "popcorn", "Phone Kitchen Buyer"),
  southSameCode: sale("RING-0001", "southEntry", "South Private Buyer 43%_Z", "south"),
  southGame: sale("SOUTH-0001", "southEntry", "South Private Winner", "south"),
  southOrder: sale("SOUTH-0002", "southFood", "South Private Order", "south"),
} as const;

async function assertStationsDb(db: SQL) {
  const [row] = await db`SELECT current_database() AS db, current_user AS role`;
  assert.deepEqual({ ...row }, { db: "carnival_verify_stations", role: "carnival_test" });
}

function locate(defs: readonly string[], rows: { id: string; label: string }[]): Record<string, string> {
  return Object.fromEntries(defs.map((key) => {
    const id = rows.find((row) => row.label === key)?.id;
    assert.ok(id, `missing stations fixture ID for ${key}`);
    return [key, id];
  }));
}

async function orgIds(db: SQL): Promise<IdMap<typeof stationOrgs>> {
  const rows = await db<{ id: string; label: string }[]>`SELECT id,slug AS label FROM neon_auth.organization`;
  const ids = locate(Object.values(stationOrgs).map((x) => x.slug), rows);
  return { north: ids[stationOrgs.north.slug], south: ids[stationOrgs.south.slug] };
}

function namedIds<T extends Record<string, { name: string }>>(defs: T, rows: { label: string; id: string }[]) {
  const ids = locate(Object.values(defs).map((def) => def.name), rows);
  return Object.fromEntries(Object.entries(defs).map(([key, def]) => [key, ids[def.name]])) as IdMap<T>;
}

export async function stationsFixture(db: SQL) {
  await assertStationsDb(db);
  const org = await orgIds(db);
  const booths = namedIds(stationBoothDefs, await db`SELECT id,name AS label FROM carnival.booths`);
  const items = namedIds(stationItemDefs, await db`SELECT id,name AS label FROM carnival.catalog_items`);
  const actors = namedIds(stationActors, await db`SELECT id,name AS label FROM neon_auth."user"`);
  const northRows = await db`SELECT id,prefix AS label FROM carnival.ticket_batches WHERE org_id=${org.north}`;
  const southRows = await db`SELECT id,prefix AS label FROM carnival.ticket_batches WHERE org_id=${org.south}`;
  const northBatches = locate(Object.keys(northStock), northRows) as IdMap<typeof northStock>;
  const southBatches = locate(Object.keys(southStock), southRows) as IdMap<typeof southStock>;
  return { org, booths, items, actors, northBatches, southBatches };
}

export type StationsFixture = Awaited<ReturnType<typeof stationsFixture>>;

async function bootstrapOwners() {
  for (const tenant of ["north", "south"] as const) {
    const actor = stationActors[`${tenant}Owner`];
    const org = stationOrgs[tenant];
    await run("stations", [
      "bun", "run", "operator:bootstrap", "--email", actor.email, "--org-slug", org.slug,
      "--org-name", org.name, "--provision", "--name", actor.name,
    ], `${stationsPassword}\n`);
  }
}

async function provisionStaff(db: SQL, org: IdMap<typeof stationOrgs>, booths: IdMap<typeof stationBoothDefs>) {
  const env = verificationEnv("stations");
  const pool = new Pool({ connectionString: env.DB_URL });
  const auth = createCarnivalAuth(pool, stationsOrigin, env.BETTER_AUTH_SECRET, true);
  try {
    for (const [key, actor] of Object.entries(stationActors)) {
      if (actor.role === "owner") continue;
      const { user } = await auth.api.signUpEmail({
        body: { name: actor.name, email: actor.email, password: stationsPassword },
      });
      const orgId = org[actor.tenant];
      const boothId = actor.booth ? booths[actor.booth] : null;
      await db.begin(async (tx) => {
        await tx`
          INSERT INTO neon_auth.member ("organizationId","userId",role,"createdAt")
          VALUES (${orgId},${user.id},${actor.role},now())
        `;
        await tx`
          INSERT INTO carnival.staff_profiles (org_id,user_id,booth_id,active)
          VALUES (${orgId},${user.id},${boothId},${actor.active})
        `;
        if (key === "dual") {
          await tx`INSERT INTO neon_auth.member ("organizationId","userId",role,"createdAt") VALUES (${org.south},${user.id},'seller',now())`;
          await tx`INSERT INTO carnival.staff_profiles (org_id,user_id) VALUES (${org.south},${user.id})`;
        }
      });
    }
  } finally {
    await pool.end();
  }
}

async function stock(tx: SQL, org: string, owner: string, stationStock: Stock) {
  for (const [prefix, end] of Object.entries(stationStock)) {
    const [{ id }] = await tx`
      INSERT INTO carnival.ticket_batches (org_id,prefix,start_serial,end_serial,description,created_by)
      VALUES (${org},${prefix},1,${end},${`Stations fixture ${prefix}`},${owner}) RETURNING id
    `;
    await tx`
      WITH inserted AS (
        INSERT INTO carnival.tickets (org_id,batch_id,prefix,serial_number)
        SELECT ${org}::uuid,${id}::uuid,${prefix},n FROM generate_series(1,${end}::int) n
        RETURNING id,display_code
      )
      INSERT INTO carnival.ticket_events (org_id,ticket_id,event_type,actor_user_id,metadata)
      SELECT ${org}::uuid,id,'created',${owner}::uuid,jsonb_build_object('batchId',${id}::uuid,'displayCode',display_code)
      FROM inserted
    `;
  }
}

export async function validateStationStock(db: SQL, f: StationsFixture) {
  const totals = await db<{ org_id: string; prefix: string; n: number; available: number; events: number }[]>`
    SELECT t.org_id,t.prefix,count(*)::int AS n,count(*) FILTER (WHERE t.status='available')::int AS available,
           count(e.id)::int AS events
    FROM carnival.tickets t LEFT JOIN carnival.ticket_events e ON (t.org_id,t.id)=(e.org_id,e.ticket_id) AND e.event_type='created'
    GROUP BY t.org_id,t.prefix
  `;
  for (const [tenant, expected] of [["north", northStock], ["south", southStock]] as const) {
    for (const [prefix, count] of Object.entries(expected)) {
      const found = totals.find((row) => row.org_id === f.org[tenant] && row.prefix === prefix);
      assert.ok(found, `${tenant} stock unavailable: ${prefix}`);
      assert.deepEqual([found.n, found.available, found.events], [count, count, count], `${tenant} ${prefix} fixture`);
    }
  }
  const [sideEffects] = await db`
    SELECT (SELECT count(*)::int FROM carnival.prize_claims) AS claims,
           (SELECT count(*)::int FROM carnival.kitchen_orders) AS orders,
           (SELECT count(*)::int FROM carnival.mutation_receipts) AS receipts
  `;
  assert.deepEqual({ ...sideEffects }, { claims: 0, orders: 0, receipts: 0 });
}

export async function seedStationsStock(allowReset = false) {
  if (allowReset) await reset("stations");
  const db = await connectVerificationDb("stations");
  try {
    await assertEmpty(db);
    await run("stations", ["bun", "run", "db:migrate", "--apply"]);
    await bootstrapOwners();
    const org = await orgIds(db);
    const booths = {} as IdMap<typeof stationBoothDefs>;
    for (const key of Object.keys(stationBoothDefs) as BoothKey[]) {
      const def = stationBoothDefs[key];
      const [{ id }] = await db`
        INSERT INTO carnival.booths (org_id,name,type,has_prizes,active)
        VALUES (${org[def.tenant]},${def.name},${def.type},${def.prizes},${def.active}) RETURNING id
      `;
      booths[key] = id;
    }
    for (const item of Object.values(stationItemDefs)) {
      await db`
        INSERT INTO carnival.catalog_items (org_id,booth_id,name,category,price_cents,active)
        VALUES (${org[stationBoothDefs[item.booth].tenant]},${booths[item.booth]},${item.name},${item.category},${item.cents},${item.active})
      `;
    }
    await provisionStaff(db, org, booths);
    const owners = namedIds({ north: stationActors.northOwner, south: stationActors.southOwner },
      await db`SELECT id,name AS label FROM neon_auth."user"`);
    await db.begin(async (tx) => {
      await stock(tx, org.north, owners.north, northStock);
      await stock(tx, org.south, owners.south, southStock);
    });
    await validateStationStock(db, await stationsFixture(db));
  } finally {
    await db.close();
  }
}

/** Called after production Next starts; all paid source tickets are actual HTTP seller sales. */
export async function seedLiveStationSales(f: StationsFixture, sessions: Record<Tenant, VerificationHttp>) {
  const sold = new Map<keyof typeof stationSales, SellerSaleReceipt>();
  for (const key of Object.keys(stationSales) as (keyof typeof stationSales)[]) {
    const item = stationSales[key];
    const confirmed = await sellerMutationOk<SellerSaleReceipt>(await postSale(
      sessions[item.tenant], f.org[item.tenant], `verify-station-seed-${key}`,
      { mode: "exact", code: item.code, buyerName: item.buyer, catalogItemId: f.items[item.item],
        boothId: f.booths[stationItemDefs[item.item].booth] },
    ), 201);
    assert.equal(confirmed.code, item.code);
    assert.equal(confirmed.cashAmountCents, stationItemDefs[item.item].cents);
    assert.equal(Boolean(confirmed.kitchenOrderId), stationBoothDefs[stationItemDefs[item.item].booth].type === "food");
    sold.set(key, confirmed);
  }
  for (const code of [stationSales.voidedAtBooth.code, "BONUS-0001"]) {
    const voided = await sellerMutationOk<SellerVoidReceipt>(await postVoid(
      sessions.north, f.org.north, `verify-station-seed-void-${code}`, { code, reason: "Station gate rejected printed stock" },
    ), 200);
    assert.equal(voided.status, "voided");
    assert.equal(voided.code, code);
  }
  return sold;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { reset: { type: "boolean", default: false } } });
  await seedStationsStock(values.reset);
  console.log("PASS isolated Phase 4 stock, real credential fixtures, scope, and creation audit");
}
