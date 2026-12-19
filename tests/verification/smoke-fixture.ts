import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import type { SQL } from "bun";
import { adminChange, writeOk } from "./admin-http";
import { connectVerificationDb, smokeOrigin, VerificationHttp } from "./isolated";
import { assertEmpty, json, reset, run } from "./runner";

export const smokePassword = "Carnival-smoke-verification-only-71!";
export const smokeOrgs = {
  north: { slug: "verification-smoke-north", name: "Smoke North Carnival" },
  south: { slug: "verification-smoke-south", name: "Smoke South Carnival" },
} as const;
export type SmokeTenant = keyof typeof smokeOrgs;

export const smokeActors = {
  northOwner: { email: "north-owner@smoke.example.test", name: "Smoke North Owner" },
  southOwner: { email: "south-owner@smoke.example.test", name: "Smoke South Owner" },
  seller: { email: "seller@smoke.example.test", name: "Smoke North Seller" },
  otherSeller: { email: "other-seller@smoke.example.test", name: "Smoke Other Seller" },
  dualSeller: { email: "dual-seller@smoke.example.test", name: "Smoke Dual Seller" },
  ringA: { email: "ring-a@smoke.example.test", name: "Smoke Ring A" },
  ringB: { email: "ring-b@smoke.example.test", name: "Smoke Ring B" },
  wheel: { email: "wheel@smoke.example.test", name: "Smoke Wheel Operator" },
  desk: { email: "desk@smoke.example.test", name: "Smoke Prize Desk" },
  kitchen: { email: "kitchen@smoke.example.test", name: "Smoke Kitchen" },
} as const;
export type SmokeActor = keyof typeof smokeActors;

export const smokeNames = {
  ring: "Smoke Ring Toss", wheel: "Smoke Lucky Wheel", kitchen: "Smoke Main Kitchen", photo: "Smoke Photo Booth",
  south: "South-Only Smoke Stage", tea: "Smoke Tea", photoEntry: "Smoke Photo Entry",
  foreignBuyer: "South-Only Smoke Buyer 6Q", privateBuyer: "North Private Queue Buyer 8L",
} as const;

export async function smokeOrgIds(db: SQL): Promise<Record<SmokeTenant, string>> {
  const [org] = await db`
    SELECT (SELECT id FROM neon_auth.organization WHERE slug=${smokeOrgs.north.slug}) AS north,
           (SELECT id FROM neon_auth.organization WHERE slug=${smokeOrgs.south.slug}) AS south
  `;
  assert.ok(org.north && org.south && org.north !== org.south);
  return { north: org.north, south: org.south };
}

/** Only the first owners require CLI bootstrap. All remaining setup uses deployed admin endpoints. */
export async function seedSmokeOwners(allowReset = false) {
  if (allowReset) await reset("smoke");
  const db = await connectVerificationDb("smoke");
  try {
    await assertEmpty(db);
    await run("smoke", ["bun", "run", "db:migrate", "--apply"]);
    for (const tenant of ["north", "south"] as const) {
      const actor = smokeActors[`${tenant}Owner`];
      const org = smokeOrgs[tenant];
      await run("smoke", [
        "bun", "run", "operator:bootstrap", "--email", actor.email, "--org-slug", org.slug,
        "--org-name", org.name, "--provision", "--name", actor.name,
      ], `${smokePassword}\n`);
    }
    await smokeOrgIds(db);
    const [counts] = await db`
      SELECT (SELECT count(*)::int FROM neon_auth.account WHERE "providerId"='credential') AS credentials,
             (SELECT count(*)::int FROM neon_auth.member WHERE role='owner') AS owners,
             (SELECT count(*)::int FROM carnival.tickets) AS tickets
    `;
    assert.deepEqual({ ...counts }, { credentials: 2, owners: 2, tickets: 0 });
  } finally {
    await db.close();
  }
}

type Session = { session: { id: string; activeOrganizationId: string | null }; user: { id: string; email: string; name: string } };
export async function signInSmoke(actor: SmokeActor, org: string) {
  const jar = new VerificationHttp(smokeOrigin);
  const identity = smokeActors[actor];
  let response = await jar.signIn(identity.email, smokePassword);
  if (response.status === 429) {
    const seconds = Number(response.headers.get("X-Retry-After"));
    assert.ok(seconds > 0 && seconds <= 10, "unexpected sign-in rate limit window");
    await response.body?.cancel();
    await Bun.sleep(seconds * 1000 + 100);
    response = await jar.signIn(identity.email, smokePassword);
  }
  await json(response, 200, `sign in as ${identity.name}`);
  await json(await jar.setActive(org), 200, `select event as ${identity.name}`);
  const session = await json<Session>(await jar.getSession(), 200, `verified Better Auth session for ${identity.name}`);
  assert.equal(session.user.email, identity.email);
  assert.equal(session.session.activeOrganizationId, org);
  return { jar, session };
}

export async function setupLiveSmoke(db: SQL) {
  const org = await smokeOrgIds(db);
  const north = await signInSmoke("northOwner", org.north);
  const south = await signInSmoke("southOwner", org.south);
  const addBooth = async (tenant: SmokeTenant, key: string, name: string, type: string, hasPrizes = false) => {
    const jar = tenant === "north" ? north.jar : south.jar;
    return (await writeOk<{ id: string }>(adminChange(jar, org[tenant], "booths", `smoke-booth-${key}`,
      { name, type, hasPrizes }), 201, `create ${name}`)).id;
  };
  const booths = {
    ring: await addBooth("north", "ring", smokeNames.ring, "game"),
    wheel: await addBooth("north", "wheel", smokeNames.wheel, "lucky_wheel", true),
    kitchen: await addBooth("north", "kitchen", smokeNames.kitchen, "food"),
    photo: await addBooth("north", "photo", smokeNames.photo, "photo"),
    south: await addBooth("south", "south", smokeNames.south, "game"),
  };
  const addItem = async (key: string, boothId: string, name: string, priceCents: number, category: string) =>
    (await writeOk<{ id: string }>(adminChange(north.jar, org.north, "catalog", `smoke-item-${key}`,
      { boothId, name, priceCents, category }), 201, `create ${name}`)).id;
  const items = {
    tea: await addItem("tea", booths.kitchen, smokeNames.tea, 475, "drink"),
    photo: await addItem("photo", booths.photo, smokeNames.photoEntry, 750, "game_entry"),
  };
  const roleAssignments = [
    ["seller", "seller", null], ["otherSeller", "seller", null], ["dualSeller", "seller", null],
    ["ringA", "booth_staff", booths.ring], ["ringB", "booth_staff", booths.ring],
    ["wheel", "booth_staff", booths.wheel], ["desk", "prize_desk", null], ["kitchen", "kitchen", booths.kitchen],
  ] as const;
  const people: Partial<Record<SmokeActor, string>> = {
    northOwner: north.session.user.id, southOwner: south.session.user.id,
  };
  for (const [actor, role, boothId] of roleAssignments) {
    const created = await writeOk<{ userId: string; role: string; boothId: string | null }>(adminChange(
      north.jar, org.north, "staff", `smoke-staff-${actor}`,
      { mode: "provision", ...smokeActors[actor], password: smokePassword, role, boothId },
    ), 201, `provision ${actor}`);
    assert.deepEqual([created.role, created.boothId], [role, boothId]);
    people[actor] = created.userId;
  }
  const dual = await writeOk<{ userId: string }>(adminChange(south.jar, org.south, "staff", "smoke-staff-attach-dual",
    { mode: "existing", email: smokeActors.dualSeller.email, role: "seller", boothId: null }), 201, "attach dual seller");
  assert.equal(dual.userId, people.dualSeller);

  const addBatch = async (tenant: SmokeTenant, prefix: string, endSerial: number) => {
    const jar = tenant === "north" ? north.jar : south.jar;
    const data = await writeOk<{ batchId: string; ticketCount: number }>(adminChange(jar, org[tenant], "batches",
      `smoke-${tenant}-batch-${prefix}`,
      { prefix, startSerial: 1, endSerial, description: `Smoke ${tenant} printed ${prefix}` }), 201,
    `generate ${tenant} ${prefix} 1–${endSerial}`);
    assert.equal(data.ticketCount, endSerial);
    const [rows] = await db`
      SELECT count(*)::int AS available,count(e.id)::int AS creation_events
      FROM carnival.tickets t LEFT JOIN carnival.ticket_events e
      ON (t.org_id,t.id)=(e.org_id,e.ticket_id) AND e.event_type='created'
      WHERE t.org_id=${org[tenant]} AND t.batch_id=${data.batchId} AND t.status='available'
    `;
    assert.deepEqual({ ...rows }, { available: endSerial, creation_events: endSerial });
    return data.batchId;
  };
  const batches = {
    main: await addBatch("north", "E2E", 100),
    queue: await addBatch("north", "QUEUE", 12),
    foreignMain: await addBatch("south", "E2E", 3),
    foreignQueue: await addBatch("south", "QUEUE", 12),
  };
  const jars = new Map<SmokeActor, VerificationHttp>([["northOwner", north.jar], ["southOwner", south.jar]]);
  return { org, booths, items, batches, people: people as Record<SmokeActor, string>, jars };
}

export type SmokeFixture = Awaited<ReturnType<typeof setupLiveSmoke>>;

/** Keep production sign-ins serialized; the shared loopback IP is throttled. */
export async function smokeJar(f: SmokeFixture, actor: SmokeActor) {
  const exists = f.jars.get(actor);
  if (exists) return exists;
  const { jar, session } = await signInSmoke(actor, actor === "southOwner" ? f.org.south : f.org.north);
  assert.equal(session.user.id, f.people[actor]);
  f.jars.set(actor, jar);
  return jar;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { reset: { type: "boolean", default: false } } });
  await seedSmokeOwners(values.reset);
  console.log("PASS fresh Phase 5 local PostgreSQL migration and real Better Auth owner bootstrap (no sales or printed stock seeded)");
}
