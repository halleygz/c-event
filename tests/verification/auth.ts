import assert from "node:assert/strict";
import { type SQL } from "bun";
import { Pool } from "pg";
import { createCarnivalAuth } from "../../src/server/auth-config";
import { appOrigin, VerificationHttp, verificationEnv } from "./isolated";
import { type AuthSession, password } from "./migrations";
import { expectSqlState, json, opError, run } from "./runner";

type Identity = { id: string; email: string; name: string };
type Actor = { orgId: string; userId: string; role: string; boothId: string | null; name: string };
type BatchInput = { prefix: string; startSerial: number; endSerial: number; description?: string };

const roles = [
  "admin", "seller", "booth_staff", "prize_desk", "kitchen",
  "disabled", "no_profile", "default_member", "composite", "revoked",
] as const;
type FixtureRole = (typeof roles)[number];
export type FreshFixtures = {
  org: string;
  otherOrg: string;
  assigned: string;
  otherBooth: string;
  outsideBooth: string;
  closedBooth: string;
  owner: Identity;
  identities: Map<FixtureRole, Identity>;
};

export async function makeFreshFixtures(db: SQL): Promise<FreshFixtures> {
  const owner = { email: "owner@example.test", name: "Verification Owner" };
  await run("fresh", [
    "bun", "run", "operator:bootstrap", "--email", owner.email, "--org-slug", "north",
    "--org-name", "North Carnival", "--provision", "--name", owner.name,
  ], `${password}\n`);
  const [{ id: ownerId }] = await db`SELECT id FROM neon_auth."user" WHERE email=${owner.email}`;
  const [{ id: org }] = await db`SELECT id FROM neon_auth.organization WHERE slug='north'`;
  const [{ id: otherOrg }] = await db`
    INSERT INTO neon_auth.organization (name, slug, "createdAt")
    VALUES ('South Carnival', 'south', now()) RETURNING id
  `;
  const [{ id: assigned }] = await db`
    INSERT INTO carnival.booths (org_id, name, type) VALUES (${org}, 'Ring Toss', 'game') RETURNING id
  `;
  const [{ id: otherBooth }] = await db`
    INSERT INTO carnival.booths (org_id, name, type) VALUES (${org}, 'Main Kitchen', 'food') RETURNING id
  `;
  const [{ id: outsideBooth }] = await db`
    INSERT INTO carnival.booths (org_id, name, type) VALUES (${otherOrg}, 'South Secret Booth', 'game') RETURNING id
  `;
  const [{ id: closedBooth }] = await db`
    INSERT INTO carnival.booths (org_id, name, type, active)
    VALUES (${org}, 'Closed Booth', 'game', false) RETURNING id
  `;
  await db`INSERT INTO neon_auth.member ("organizationId", "userId", role, "createdAt")
           VALUES (${otherOrg}, ${ownerId}, 'admin', now())`;
  await db`INSERT INTO carnival.staff_profiles (org_id, user_id) VALUES (${otherOrg}, ${ownerId})`;

  const env = verificationEnv("fresh");
  const pool = new Pool({ connectionString: env.DB_URL });
  const auth = createCarnivalAuth(pool, appOrigin, env.BETTER_AUTH_SECRET, true);
  const identities = new Map<FixtureRole, Identity>();
  try {
    for (const fixture of roles) {
      const email = `${fixture.replaceAll("_", "-")}@example.test`;
      const name = `Phase 1 ${fixture}`;
      const { user } = await auth.api.signUpEmail({ body: { email, name, password } });
      identities.set(fixture, { id: user.id, email, name });
      const role = fixture === "default_member" ? "member" : fixture === "composite" ? "admin,seller"
        : fixture === "no_profile" || fixture === "disabled" || fixture === "revoked" ? "admin" : fixture;
      const booth = fixture === "booth_staff" || fixture === "admin" ? assigned
        : fixture === "kitchen" ? otherBooth : null;
      await db`INSERT INTO neon_auth.member ("organizationId", "userId", role, "createdAt")
               VALUES (${org}, ${user.id}, ${role}, now())`;
      if (fixture !== "no_profile") {
        await db`INSERT INTO carnival.staff_profiles (org_id, user_id, active, booth_id)
                 VALUES (${org}, ${user.id}, ${fixture !== "disabled"}, ${booth})`;
      }
    }
  } finally {
    await pool.end();
  }
  return { org, otherOrg, assigned, otherBooth, outsideBooth, closedBooth, owner: { ...owner, id: ownerId }, identities };
}

export async function signedIn(identity: Identity, org?: string): Promise<VerificationHttp> {
  const http = new VerificationHttp();
  let response = await http.signIn(identity.email, password);
  // All synthetic operators share one loopback IP. Honor Better Auth's real
  // production throttle instead of changing app config or spoofing client IPs.
  if (response.status === 429) {
    const retry = Number(response.headers.get("X-Retry-After"));
    assert.ok(Number.isInteger(retry) && retry > 0 && retry <= 10, "unexpected sign-in throttle");
    await response.body?.cancel();
    await Bun.sleep(retry * 1_000 + 50);
    response = await http.signIn(identity.email, password);
  }
  await json(response, 200, `${identity.name} sign-in`);
  assert.ok(http.sessionHeaders.has("Cookie"));
  const session = await json<AuthSession>(await http.getSession(), 200, `${identity.name} get-session`);
  assert.equal(session.user.id, identity.id);
  if (org) await json(await http.setActive(org), 200, `${identity.name} select organization`);
  return http;
}

export function batch(
  jar: VerificationHttp,
  prefix: string,
  key: string,
  options: Partial<BatchInput> = {},
  extras: Record<string, string | null> = {},
) {
  return jar.request("/api/phase1/batches", {
    prefix, startSerial: 1, endSerial: 3, ...options,
  }, { "Idempotency-Key": key, ...extras });
}

function context(jar: VerificationHttp, booth?: string) {
  return jar.request(booth ? `/api/phase1/context?boothId=${encodeURIComponent(booth)}` : "/api/phase1/context");
}

async function scoped(jar: VerificationHttp, identity: Identity, orgId: string, role: string, boothId: string | null) {
  const { data } = await json<{ data: Actor }>(await context(jar), 200, `${role} context`);
  assert.deepEqual(data, { orgId, role, userId: identity.id, name: identity.name, boothId });
}

export async function httpAuth(db: SQL, fixtures: FreshFixtures) {
  const { owner, org, otherOrg, identities } = fixtures;
  const anon = new VerificationHttp();
  assert.equal(await json(await anon.getSession(), 200, "anonymous session"), null);
  await opError(await context(anon), 401, "UNAUTHENTICATED");
  await opError(await batch(anon, "DENY", "verify-unauth"), 401, "UNAUTHENTICATED");

  await json(await anon.signIn(owner.email, "wrong-local-password-415"), 401, "wrong password");
  assert.equal(await json(await anon.getSession(), 200, "wrong password cannot create a session"), null);
  await opError(await anon.request("/api/auth/sign-in/email", { email: owner.email, password },
    { Origin: "https://outside.example.test" }), 403, "INVALID_ORIGIN");
  await opError(await anon.request("/api/auth/sign-up/email", {
    email: "public-new-account@example.test", password, name: "Untrusted Signup",
  }), 404, "NOT_FOUND");
  const [{ n: signups }] = await db`
    SELECT count(*)::int AS n FROM neon_auth."user" WHERE email='public-new-account@example.test'
  `;
  assert.equal(signups, 0);

  const seller = identities.get("seller")!;
  const jar = await signedIn(seller);
  await opError(await context(jar), 403, "NO_ACTIVE_ORGANIZATION");
  await opError(await batch(jar, "DENY", "verify-header-not-selector", {},
    { "X-Carnival-Organization": org }), 403, "NO_ACTIVE_ORGANIZATION");
  const list = await json<{ id: string }[]>(await jar.request("/api/auth/organization/list"), 200, "seller org list");
  assert.deepEqual(list.map((o) => o.id), [org]);
  await json(await jar.setActive(org), 200, "seller selects member organization");
  await opError(await jar.request("/api/auth/organization/set-active", { organizationId: "not-a-uuid" }),
    400, "INVALID_INPUT");
  await opError(await jar.request("/api/auth/organization/set-active", { organizationSlug: "south", organizationId: org }),
    400, "INVALID_INPUT");
  await opError(await jar.request("/api/auth/organization/set-active", { organizationId: otherOrg }, { Origin: null }),
    403, "INVALID_ORIGIN");
  await scoped(jar, seller, org, "seller", null);
  await json(await jar.setActive(otherOrg), 403, "seller cannot select non-member organization");
  const rejected = await json<AuthSession>(await jar.getSession(), 200, "session after rejected switch");
  assert.ok([org, null].includes(rejected.session.activeOrganizationId ?? null),
    "a rejected switch chose an unauthorized organization");
  await json(await jar.setActive(org), 200, "seller selects authorized organization again");

  const [{ id: member }] = await db`
    SELECT id FROM neon_auth.member WHERE "userId"=${seller.id} AND "organizationId"=${org}
  `;
  for (const [path, body] of [
    ["/api/auth/organization/create", { name: "No", slug: "not-a-public-org" }],
    ["/api/auth/organization/update-member-role", { memberId: member, role: "owner", organizationId: org }],
    ["/api/auth/organization/invite-member", { email: "invite@example.test", role: "admin", organizationId: org }],
    ["/api/auth/organization/remove-member", { memberIdOrEmail: member, organizationId: org }],
    ["/api/auth/delete-user", { password }],
  ] as const) {
    await opError(await jar.request(path, body), 404, "NOT_FOUND");
  }
  const [state] = await db`
    SELECT (SELECT role FROM neon_auth.member WHERE id=${member}) AS role,
           (SELECT count(*)::int FROM neon_auth.organization) AS orgs,
           (SELECT count(*)::int FROM neon_auth.invitation) AS invites
  `;
  assert.deepEqual({ ...state }, { role: "seller", orgs: 2, invites: 0 });
  await opError(await batch(jar, "DENY", "verify-self-escalation"), 403, "FORBIDDEN");
  const existingCookie = jar.sessionHeaders.get("Cookie");
  assert.ok(existingCookie);
  await json(await jar.request("/api/auth/sign-out", {}), 200, "sign-out");
  assert.equal(await json(await jar.getSession(), 200, "signed-out get-session"), null);
  await opError(await context(jar), 401, "UNAUTHENTICATED");
  await opError(await jar.request("/api/phase1/context", undefined, { Cookie: existingCookie }),
    401, "UNAUTHENTICATED");
}

export async function permissionsAndIsolation(db: SQL, fixtures: FreshFixtures) {
  const { identities, owner, org, assigned, otherBooth, outsideBooth, closedBooth } = fixtures;
  const ownerJar = await signedIn(owner, org);
  await scoped(ownerJar, owner, org, "admin", null);
  await json(await context(ownerJar, otherBooth), 200, "owner can access active same-org booth");
  await opError(await context(ownerJar, closedBooth), 403, "INACTIVE_BOOTH");
  assert.equal((await opError(await context(ownerJar, outsideBooth), 404, "BOOTH_NOT_FOUND")).details, undefined);
  await opError(await context(ownerJar, "not-a-booth-id"), 404, "BOOTH_NOT_FOUND");

  for (const role of roles) {
    const identity = identities.get(role)!;
    const jar = await signedIn(identity, org);
    if (role === "admin" || role === "seller" || role === "booth_staff" || role === "prize_desk" || role === "kitchen") {
      await scoped(jar, identity, org, role, role === "booth_staff" ? assigned : role === "kitchen" ? otherBooth : null);
      if (role === "admin") {
        await json(await context(jar, otherBooth), 200, "admin is org-wide despite fixture assignment");
        continue;
      }
      if (role === "booth_staff") {
        await json(await context(jar, assigned), 200, "staff assigned booth");
        const { details } = await opError(await context(jar, otherBooth), 409, "WRONG_BOOTH");
        assert.deepEqual(details, { boothId: otherBooth, boothName: "Main Kitchen" });
        const { details: crossOrgDetails } = await opError(await context(jar, outsideBooth), 404, "BOOTH_NOT_FOUND");
        assert.equal(crossOrgDetails, undefined);
        await db`UPDATE carnival.booths SET active=false WHERE id=${assigned}`;
        try {
          await opError(await context(jar), 403, "INACTIVE_BOOTH");
        } finally {
          await db`UPDATE carnival.booths SET active=true WHERE id=${assigned}`;
        }
      }
      if (role === "kitchen") {
        await json(await context(jar, otherBooth), 200, "kitchen assigned booth");
        await opError(await context(jar, assigned), 409, "WRONG_BOOTH");
      }
    } else if (role === "revoked") {
      await scoped(jar, identity, org, "admin", null);
      await db`DELETE FROM neon_auth.member WHERE "userId"=${identity.id} AND "organizationId"=${org}`;
      const session = await json<AuthSession>(await jar.getSession(), 200, "revoked user's identity session still exists");
      assert.equal(session.session.activeOrganizationId, org);
      await opError(await context(jar), 403, "FORBIDDEN");
    } else {
      await opError(await context(jar), 403, "FORBIDDEN");
    }
    await opError(await batch(jar, "DENY", `verify-role-${role}`), 403, "FORBIDDEN");
  }
  await expectSqlState(() =>
    db`UPDATE carnival.staff_profiles SET booth_id=${outsideBooth}
       WHERE org_id=${org} AND user_id=${identities.get("booth_staff")!.id}`, "23503");
  const [totals] = await db`
    SELECT (SELECT count(*)::int FROM carnival.ticket_batches) AS batches,
           (SELECT count(*)::int FROM carnival.tickets) AS tickets,
           (SELECT count(*)::int FROM carnival.ticket_events) AS events,
           (SELECT count(*)::int FROM carnival.mutation_receipts) AS receipts
  `;
  assert.deepEqual({ ...totals }, { batches: 0, tickets: 0, events: 0, receipts: 0 });
}
