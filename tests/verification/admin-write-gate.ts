import assert from "node:assert/strict";
import { type SQL } from "bun";
import { adminActors, adminPassword, history } from "./admin-fixture";
import { adminChange, adminList, adminResources, adminSignIn, exportRoute, unchanged, writeOk } from "./admin-http";
import { reconciliation } from "./admin-report-gate";
import { adminOrigin, VerificationHttp } from "./isolated";
import { json, opError } from "./runner";

type Staff = { id: string; userId: string; name: string; email: string; role: string; editable: boolean };
type Entry = { id: string; name: string };
type Orgs = { north: string; south: string };

async function member(http: VerificationHttp, org: string, email: string) {
  const found = (await adminList<Staff>(http, "staff", org)).find((row) => row.email === email);
  assert.ok(found, `staff record not found: ${email}`);
  return found;
}

export async function apiIsolation(
  db: SQL, north: VerificationHttp, south: VerificationHttp, org: Orgs,
) {
  const anon = new VerificationHttp(adminOrigin);
  const noOrg = await adminSignIn(adminActors.north);
  const seller = await adminSignIn(adminActors.seller, org.north);
  const inactive = await adminSignIn(adminActors.inactive, org.north);
  const switcher = await adminSignIn(adminActors.switcher, org.north);
  for (const jar of [anon, noOrg, seller, inactive]) {
    const status = jar === anon ? 401 : 403;
    const code = jar === anon ? "UNAUTHENTICATED" : jar === noOrg ? "NO_ACTIVE_ORGANIZATION" : "FORBIDDEN";
    for (const resource of adminResources) {
      await opError(await jar.request(`/api/admin/${resource}`, undefined, { "X-Carnival-Organization": org.north }), status, code);
    }
    await opError(await jar.request("/api/admin/audit"), status, code);
    await opError(await jar.request("/api/admin/reconciliation"), status, code);
    for (const format of ["csv", "pdf"] as const) {
      await opError(await jar.request(exportRoute(format, { org: org.north })), status, code);
    }
  }
  await json(await seller.setActive(org.south), 403, "seller is not a south member");
  await json(await seller.setActive(org.north), 200, "restore seller selection");
  await adminList(switcher, "staff", org.north);
  await json(await switcher.setActive(org.south), 200, "dual member switches to lower role");
  await opError(await switcher.request("/api/admin/staff"), 403, "FORBIDDEN");
  await opError(await switcher.request(exportRoute("csv", { org: org.north })), 403, "FORBIDDEN");

  const northBooths = await adminList<Entry>(north, "booths", org.north);
  assert.ok(northBooths.some((r) => r.name === history.formulaBooth));
  assert.ok(northBooths.every((row) => !row.name.includes(history.otherTenantMarker)));
  const [otherBooth] = await adminList<Entry>(south, "booths", org.south);
  const [otherCatalog] = await adminList<Entry>(south, "catalog", org.south);
  const [otherBatch] = await adminList<{ id: string }>(south, "batches", org.south);
  const otherMember = await member(south, org.south, adminActors.south.email);
  const localStaff = await adminList<Staff>(north, "staff", org.north);
  assert.ok(!localStaff.some((row) => row.email === adminActors.south.email));

  await unchanged(db, "unauthorized and cross-org writes", async () => {
    for (const [jar, status, code] of [
      [anon, 401, "UNAUTHENTICATED"], [noOrg, 403, "NO_ACTIVE_ORGANIZATION"],
      [seller, 403, "FORBIDDEN"], [inactive, 403, "FORBIDDEN"], [switcher, 403, "FORBIDDEN"],
    ] as const) {
      await opError(await adminChange(jar, org.north, "booths", `deny-admin-${code}`, { name: "Forbidden Booth", type: "game" }),
        status, code);
    }
    await opError(await adminChange(north, org.north, "booths", "deny-origin-admin", { name: "Foreign origin", type: "game" },
      "POST", { Origin: "https://foreign.example.test" }), 403, "INVALID_ORIGIN");
    await opError(await adminChange(north, org.south, "booths", "deny-active-org", { name: "Not south", type: "game" }),
      409, "ACTIVE_ORGANIZATION_CHANGED");
    for (const [path, body, code] of [
      [`booths/${otherBooth.id}`, { active: false }, "BOOTH_NOT_FOUND"],
      [`catalog/${otherCatalog.id}`, { priceCents: 0 }, "CATALOG_ITEM_NOT_FOUND"],
      [`staff/${otherMember.id}`, { active: false }, "MEMBER_NOT_FOUND"],
      [`batches/${otherBatch.id}`, { description: "Not authorized" }, "BATCH_NOT_FOUND"],
    ] as const) {
      const error = await opError(await adminChange(north, org.north, path, `deny-foreign-${code}`, body, "PATCH"), 404, code);
      assert.equal(error.details, undefined);
    }
    await opError(await adminChange(north, org.north, `batches/${otherBatch.id}/retire`, "deny-retire-other", { reason: "Not authorized" }),
      404, "BATCH_NOT_FOUND");
    await opError(await adminChange(north, org.north, "catalog", "deny-cross-booth-product",
      { name: "Other org item", boothId: otherBooth.id, category: "game_entry", priceCents: 1 }), 404, "BOOTH_NOT_FOUND");
    await opError(await adminChange(north, org.north, "staff", "deny-cross-booth-staff",
      { mode: "provision", email: "norows@phase2.example.test", name: "No Rows", password: adminPassword,
        boothId: otherBooth.id, role: "booth_staff" }), 404, "BOOTH_NOT_FOUND");
  });
  for (const format of ["csv", "pdf"] as const) {
    await opError(await south.request(exportRoute(format, { org: org.north })), 409, "ACTIVE_ORGANIZATION_CHANGED");
    await opError(await north.request(exportRoute(format, { org: org.south })), 409, "ACTIVE_ORGANIZATION_CHANGED");
  }
  const scopedSouth = await json<{ data: { orgId: string; totalRows: string } }>(
    await south.request("/api/admin/reconciliation?q=North%20Carnival"), 200, "south filtered read",
  );
  assert.equal(scopedSouth.data.orgId, org.south);
  assert.equal(scopedSouth.data.totalRows, "0");
}

export async function boothAndCatalog(db: SQL, north: VerificationHttp, org: Orgs) {
  const key = "verify-api-create-booth";
  const request = { name: "API Workshop Booth", type: "food" };
  const booth = await writeOk<Entry>(adminChange(north, org.north, "booths", key, request), 201, "create booth");
  await unchanged(db, "booth replay and failed writes", async () => {
    assert.deepEqual(await writeOk(adminChange(north, org.north, "booths", key,
      { ...request, name: " API Workshop Booth ", hasPrizes: false, active: true }), 200, "booth replay", true), booth);
    await opError(await adminChange(north, org.north, "booths", key, { ...request, type: "game" }),
      409, "IDEMPOTENCY_KEY_REUSED");
    await opError(await adminChange(north, org.north, "booths", "verify-duplicate-booth", { ...request, name: "api workshop booth" }),
      409, "BOOTH_NAME_IN_USE");
  });
  await writeOk(adminChange(north, org.north, `booths/${booth.id}`, "verify-api-edit-booth", { hasPrizes: true }, "PATCH"),
    200, "edit booth");
  const catalog = await writeOk<Entry>(adminChange(north, org.north, "catalog", "verify-api-create-item",
    { name: "API Test Tea", boothId: booth.id, category: "drink", priceCents: 110 }), 201, "create item");
  await writeOk(adminChange(north, org.north, `catalog/${catalog.id}`, "verify-api-edit-item", { priceCents: 120, active: false }, "PATCH"),
    200, "edit/deactivate item");
  const [{ price_cents, active }] = await db`
    SELECT price_cents, active FROM carnival.catalog_items WHERE id=${catalog.id} AND org_id=${org.north}
  `;
  assert.deepEqual([price_cents, active], [120, false]);

  const tea = (await adminList<Entry>(north, "catalog", org.north)).find((row) => row.name === history.formulaCatalog);
  assert.ok(tea);
  const before = (await reconciliation(north, { q: "HIST" })).totals;
  await writeOk(adminChange(north, org.north, `catalog/${tea.id}`, "verify-reprice-history", { priceCents: 999 }, "PATCH"),
    200, "reprice historically sold item");
  assert.deepEqual((await reconciliation(north, { q: "HIST" })).totals, before);
  await unchanged(db, "failed history catalog move", async () => {
    await opError(await adminChange(north, org.north, `catalog/${tea.id}`, "verify-deny-history-item-move", { boothId: booth.id }, "PATCH"),
      409, "CATALOG_ITEM_REFERENCED");
  });
}

export async function staffGate(db: SQL, north: VerificationHttp, org: Orgs) {
  const standardAdmin = await adminSignIn(adminActors.switcher, org.north);
  const owner = await member(north, org.north, adminActors.north.email);
  const switcher = await member(north, org.north, adminActors.switcher.email);
  const inactive = await member(north, org.north, adminActors.inactive.email);
  const seller = await member(north, org.north, adminActors.seller.email);
  const account = { email: "api-new-staff@phase2.example.test", name: "API New Staff" };
  const input = { ...account, mode: "provision", password: adminPassword, boothId: null, role: "seller" };
  assert.equal(owner.editable, false);
  await unchanged(db, "protected staff and duplicate identity", async () => {
    await opError(await adminChange(north, org.north, `staff/${owner.id}`, "deny-owner-edit", { active: false }, "PATCH"),
      403, "PROTECTED_MEMBER");
    await opError(await adminChange(standardAdmin, org.north, `staff/${switcher.id}`, "deny-self-edit", { active: false }, "PATCH"),
      403, "PROTECTED_MEMBER");
    await opError(await adminChange(standardAdmin, org.north, `staff/${inactive.id}`, "deny-other-admin-edit", { active: true }, "PATCH"),
      403, "OWNER_REQUIRED");
    await opError(await adminChange(standardAdmin, org.north, `staff/${seller.id}`, "deny-grant-admin", { role: "admin" }, "PATCH"),
      403, "OWNER_REQUIRED");
    await opError(await adminChange(standardAdmin, org.north, "staff", "deny-provision-admin", { ...input, role: "admin" }),
      403, "OWNER_REQUIRED");
    await opError(await adminChange(north, org.north, "staff", "deny-reprovision", { ...input, email: adminActors.seller.email }),
      409, "IDENTITY_EXISTS");
    await opError(await adminChange(north, org.north, "staff", "deny-add-inactive-twice",
      { mode: "existing", email: adminActors.inactive.email, role: "admin" }), 409, "MEMBER_EXISTS");
  });

  const [identityBefore] = await db`
    SELECT to_jsonb(u) AS identity, to_jsonb(a) AS credential
    FROM neon_auth."user" u JOIN neon_auth.account a ON a."userId"=u.id
    WHERE u.email=${adminActors.south.email} AND a."providerId"='credential'
  `;
  assert.ok(identityBefore);
  await writeOk(adminChange(north, org.north, "staff", "verify-add-existing",
    { mode: "existing", email: adminActors.south.email, role: "seller", boothId: null }), 201, "attach south owner as north seller");
  const [identityAfter] = await db`
    SELECT to_jsonb(u) AS identity, to_jsonb(a) AS credential
    FROM neon_auth."user" u JOIN neon_auth.account a ON a."userId"=u.id
    WHERE u.email=${adminActors.south.email} AND a."providerId"='credential'
  `;
  assert.ok(Bun.deepEquals(identityBefore, identityAfter), "existing account or credentials were modified");
  const roles = await db<{ role: string }[]>`
    SELECT role FROM neon_auth.member WHERE "userId"=${identityBefore.identity.id} ORDER BY role
  `;
  assert.deepEqual(roles.map((row) => row.role), ["owner", "seller"]);

  // Fail after Better Auth created both account and org membership, before
  // the profile and receipt can commit, then prove the same key can retry.
  const provisionKey = "verify-provision-transaction";
  await db.unsafe(`
    CREATE FUNCTION carnival.verify_fail_admin_profile() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM neon_auth."user" WHERE id=NEW.user_id AND email='api-new-staff@phase2.example.test') THEN
        RAISE EXCEPTION 'Intentional Phase 2 profile failure' USING ERRCODE='40001';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER verify_fail_admin_profile BEFORE INSERT ON carnival.staff_profiles
      FOR EACH ROW EXECUTE FUNCTION carnival.verify_fail_admin_profile();
  `);
  try {
    await unchanged(db, "provision rollback", async () => {
      await opError(await adminChange(north, org.north, "staff", provisionKey, input), 503, "RETRY_LATER");
    });
  } finally {
    await db.unsafe(`
      DROP TRIGGER verify_fail_admin_profile ON carnival.staff_profiles;
      DROP FUNCTION carnival.verify_fail_admin_profile();
    `);
  }
  const provisioned = await writeOk<{ id: string; userId: string }>(
    adminChange(north, org.north, "staff", provisionKey, input), 201, "retry provision staff after rollback",
  );
  await unchanged(db, "staff replay", async () => {
    assert.deepEqual(await writeOk(adminChange(north, org.north, "staff", provisionKey, input), 200, "staff replay", true), provisioned);
  });
  const [receipt] = await db`
    SELECT request_hash, response::text AS response FROM carnival.mutation_receipts
    WHERE org_id=${org.north} AND idempotency_key=${provisionKey}
  `;
  assert.match(receipt.request_hash, /^[0-9a-f]{64}$/);
  assert.ok(!receipt.response.includes(adminPassword), "provisioning response in receipt stores a credential");
  const volunteer = await adminSignIn(account, org.north);
  await opError(await volunteer.request("/api/admin/staff"), 403, "FORBIDDEN");

  const [booth] = await db`
    SELECT id FROM carnival.booths WHERE org_id=${org.north} AND name='Fixture Photo Booth'
  `;
  await writeOk(adminChange(standardAdmin, org.north, `staff/${provisioned.id}`, "verify-staff-edit",
    { role: "booth_staff", boothId: booth.id }, "PATCH"), 200, "plain admin changes an operational staff role");
  const { data: context } = await json<{ data: { role: string; boothId: string; userId: string } }>(
    await volunteer.request("/api/phase1/context"), 200, "existing cookie observes current role and booth",
  );
  assert.deepEqual([context.role, context.boothId, context.userId], ["booth_staff", booth.id, provisioned.userId]);
  await writeOk(adminChange(north, org.north, `booths/${booth.id}`, "verify-booth-deactivate",
    { active: false }, "PATCH"), 200, "deactivate the assigned booth");
  await opError(await volunteer.request("/api/phase1/context"), 403, "INACTIVE_BOOTH");
  await unchanged(db, "inactive booth assignment", async () => {
    await opError(await adminChange(north, org.north, `staff/${seller.id}`, "verify-inactive-assignment", { boothId: booth.id }, "PATCH"),
      409, "INACTIVE_BOOTH");
  });
  await writeOk(adminChange(north, org.north, `staff/${provisioned.id}`, "verify-staff-disable", { active: false }, "PATCH"),
    200, "disable staff");
  await opError(await volunteer.request("/api/phase1/context"), 403, "FORBIDDEN");
  await writeOk(adminChange(north, org.north, `staff/${provisioned.id}`, "verify-staff-grant-admin",
    { active: true, role: "admin", boothId: null }, "PATCH"), 200, "owner grants admin");
  await adminList(volunteer, "staff", org.north);
}

export async function batchesGate(db: SQL, north: VerificationHttp, org: Orgs) {
  const create = { prefix: "ADMIN", startSerial: 1, endSerial: 100, description: "API batch" };
  const seeded = await writeOk<{ batchId: string; ticketCount: number }>(
    adminChange(north, org.north, "batches", "verify-seed-hundred", create), 201, "HTTP seed 1–100",
  );
  assert.equal(seeded.ticketCount, 100);
  const [numbers] = await db`
    SELECT count(*)::int AS count, min(t.display_code) AS first, max(t.display_code) AS last,
           count(e.id)::int AS events
    FROM carnival.tickets t LEFT JOIN carnival.ticket_events e ON e.org_id=t.org_id AND e.ticket_id=t.id AND e.event_type='created'
    WHERE t.org_id=${org.north} AND t.batch_id=${seeded.batchId} AND t.status='available'
  `;
  assert.deepEqual({ ...numbers }, { count: 100, first: "ADMIN-0001", last: "ADMIN-0100", events: 100 });
  await writeOk(adminChange(north, org.north, `batches/${seeded.batchId}`, "verify-batch-description",
    { description: "Updated API description" }, "PATCH"), 200, "edit batch description");
  const [edited] = await db`SELECT prefix, start_serial, end_serial, description FROM carnival.ticket_batches WHERE id=${seeded.batchId}`;
  assert.deepEqual({ ...edited }, { prefix: "ADMIN", start_serial: 1, end_serial: 100, description: "Updated API description" });
  await unchanged(db, "immutable printed range, overlap, creation replay", async () => {
    assert.deepEqual(await writeOk(adminChange(north, org.north, "batches", "verify-seed-hundred", create), 200, "batch replay", true), seeded);
    await opError(await adminChange(north, org.north, `batches/${seeded.batchId}`, "deny-printed-field-edit",
      { description: "no", prefix: "OTHER" }, "PATCH"), 400, "INVALID_INPUT");
    await opError(await adminChange(north, org.north, "batches", "deny-printed-overlap",
      { prefix: "ADMIN", startSerial: 100, endSerial: 102 }), 409, "BATCH_OVERLAP");
  });
  const [{ id: historyBatch }] = await db`
    SELECT id FROM carnival.ticket_batches WHERE org_id=${org.north} AND prefix=${history.prefix}
  `;
  const before = await db`
    SELECT to_jsonb(t) AS values FROM carnival.tickets t
    WHERE t.org_id=${org.north} AND t.batch_id=${historyBatch} AND t.status<>'available' ORDER BY serial_number
  `;
  const reason = { reason: "Unused historical stock" };
  const key = "verify-retire-historical";
  const retired = await writeOk<{ retiredCount: number }>(
    adminChange(north, org.north, `batches/${historyBatch}/retire`, key, reason), 200, "retire available-only historical stock",
  );
  assert.equal(retired.retiredCount, 2);
  const persisted = await db<{ code: string; amount: number; e: string }[]>`
    SELECT t.display_code AS code, t.refund_amount_cents AS amount, e.metadata->>'reason' AS e
    FROM carnival.tickets t JOIN carnival.ticket_events e ON e.org_id=t.org_id AND e.ticket_id=t.id
    WHERE t.org_id=${org.north} AND t.batch_id=${historyBatch} AND t.status='voided' AND e.metadata->>'kind'='batch_retirement'
    ORDER BY t.serial_number
  `;
  assert.deepEqual(persisted.map((row) => [row.code, row.amount, row.e]),
    [["HIST-0006", 0, reason.reason], ["HIST-0008", 0, reason.reason]]);
  const after = await db`
    SELECT to_jsonb(t) AS values FROM carnival.tickets t
    WHERE t.org_id=${org.north} AND t.batch_id=${historyBatch} AND t.serial_number NOT IN (6, 8) ORDER BY serial_number
  `;
  assert.deepEqual(after, before, "retirement changed non-available tickets");
  await unchanged(db, "retirement replay", async () => {
    assert.deepEqual(await writeOk(adminChange(north, org.north, `batches/${historyBatch}/retire`, key, reason),
      200, "retirement replay", true), retired);
  });
  const again = await writeOk<{ retiredCount: number }>(
    adminChange(north, org.north, `batches/${historyBatch}/retire`, "verify-retire-again", reason), 200, "retire already exhausted stock",
  );
  assert.equal(again.retiredCount, 0);
  await opError(await adminChange(north, org.north, "batches", "deny-recycle-serials",
    { prefix: "HIST", startSerial: 6, endSerial: 8 }), 409, "BATCH_OVERLAP");
  const totals = (await reconciliation(north, { q: "HIST" })).totals;
  assert.deepEqual([totals.voided, totals.redeemed, totals.grossCashCents, totals.refundsCents, totals.netCashCents],
    ["4", "1", "2325", "250", "2075"]);
}
