import assert from "node:assert/strict";
import { connectSyncDb, SyncHttp, syncEnv, syncPassword } from "./env";

export const actors = {
  northOwner: { email: "north-owner@sync.example.test", name: "Sync North Owner" },
  southOwner: { email: "south-owner@sync.example.test", name: "Sync South Owner" },
  seller: { email: "seller@sync.example.test", name: "Sync Seller" },
  otherSeller: { email: "other-seller@sync.example.test", name: "Sync Other Seller" },
  dualSeller: { email: "dual-seller@sync.example.test", name: "Sync Dual Seller" },
  ringA: { email: "ring-a@sync.example.test", name: "Sync Ring A" },
} as const;
export type SyncActor = keyof typeof actors;

async function cli(args: string[], input?: string) {
  const proc = Bun.spawn(args, { env: syncEnv(), stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  assert.equal(code, 0, `${args.join(" ")} failed:\n${out}${err}`);
}

/** Drops only app schemas in carnival_sync_local, then provisions through the live production admin API. */
export async function setupSyncFixture() {
  const db = await connectSyncDb();
  try {
    await db.begin(async (tx) => {
      await tx`DROP SCHEMA IF EXISTS carnival CASCADE`;
      await tx`DROP SCHEMA IF EXISTS neon_auth CASCADE`;
      await tx`DROP EXTENSION IF EXISTS btree_gist`;
    });
    await cli(["bun", "run", "db:migrate", "--apply"]);
    for (const tenant of ["north", "south"] as const) {
      const owner = actors[`${tenant}Owner`];
      await cli(["bun", "run", "operator:bootstrap", "--email", owner.email, "--org-slug", `sync-${tenant}`,
        "--org-name", `Sync ${tenant === "north" ? "North" : "South"} Carnival`, "--provision", "--name", owner.name], `${syncPassword}\n`);
    }
    const [orgs] = await db`SELECT (SELECT id FROM neon_auth.organization WHERE slug='sync-north') AS north,
      (SELECT id FROM neon_auth.organization WHERE slug='sync-south') AS south`;
    const org = { north: String(orgs.north), south: String(orgs.south) };
    const north = await new SyncHttp().signIn(actors.northOwner.email, org.north);
    const south = await new SyncHttp().signIn(actors.southOwner.email, org.south);
    const admin = async <T>(jar: SyncHttp, orgId: string, resource: string, key: string, body: object) =>
      (await jar.json<{ data: T }>(jar.request(`/api/admin/${resource}`, body,
        { "X-Carnival-Organization": orgId, "Idempotency-Key": key }), 201, `${resource} ${key}`)).data;
    const booths = {
      ring: (await admin<{ id: string }>(north, org.north, "booths", "sync-booth-ring", { name: "Sync Ring Toss", type: "game", hasPrizes: false })).id,
      kitchen: (await admin<{ id: string }>(north, org.north, "booths", "sync-booth-kitchen", { name: "Sync Kitchen", type: "food", hasPrizes: false })).id,
      south: (await admin<{ id: string }>(south, org.south, "booths", "sync-booth-south", { name: "Sync South Stage", type: "game", hasPrizes: false })).id,
    };
    await admin(north, org.north, "catalog", "sync-item-tea", { boothId: booths.kitchen, name: "Sync Tea", priceCents: 475, category: "drink" });
    const people: Record<string, string> = {};
    for (const [actor, role, boothId] of [
      ["seller", "seller", null], ["otherSeller", "seller", null], ["dualSeller", "seller", null], ["ringA", "booth_staff", booths.ring],
    ] as const) {
      const created = await admin<{ userId: string }>(north, org.north, "staff", `sync-staff-${actor}`,
        { mode: "provision", ...actors[actor], password: syncPassword, role, boothId });
      people[actor] = created.userId;
    }
    await admin(south, org.south, "staff", "sync-staff-dual-south", { mode: "existing", email: actors.dualSeller.email, role: "seller", boothId: null });
    const batches = {
      queue: (await admin<{ batchId: string }>(north, org.north, "batches", "sync-batch-queue",
        { prefix: "QUEUE", startSerial: 1, endSerial: 40, description: "Sync offline queue" })).batchId,
      south: (await admin<{ batchId: string }>(south, org.south, "batches", "sync-batch-south",
        { prefix: "QUEUE", startSerial: 1, endSerial: 10, description: "Sync south" })).batchId,
    };
    // Paid ticket assigned to the ring booth for the void-while-offline conflict.
    const sale = await north.json<{ data: { code: string } }>(north.request("/api/seller/sales",
      { mode: "exact", code: "QUEUE-0037", boothId: booths.ring, buyerName: "Sync Conflict Buyer", cashAmountCents: 550 },
      { "X-Carnival-Organization": org.north, "Idempotency-Key": "sync-fixture-conflict-sale" }), 201, "fixture sale");
    assert.equal(sale.data.code, "QUEUE-0037");
    return { org, booths, batches, people, ownerJar: north };
  } finally {
    await db.close();
  }
}

export type SyncFixture = Awaited<ReturnType<typeof setupSyncFixture>>;
