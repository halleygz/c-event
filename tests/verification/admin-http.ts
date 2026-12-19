import assert from "node:assert/strict";
import { type SQL } from "bun";
import { adminPassword } from "./admin-fixture";
import { adminOrigin, VerificationHttp } from "./isolated";
import { json } from "./runner";

export const adminResources = ["booths", "catalog", "staff", "batches"] as const;
export type Resource = (typeof adminResources)[number];

export async function adminSignIn(
  actor: { email: string; name: string },
  org?: string,
  password = adminPassword,
): Promise<VerificationHttp> {
  const http = new VerificationHttp(adminOrigin);
  let response = await http.signIn(actor.email, password);
  if (response.status === 429) {
    const retry = Number(response.headers.get("X-Retry-After"));
    assert.ok(Number.isInteger(retry) && retry > 0 && retry <= 10, "unexpected sign-in throttle");
    await response.body?.cancel();
    await Bun.sleep(retry * 1000 + 100);
    response = await http.signIn(actor.email, password);
  }
  await json(response, 200, `sign in as ${actor.name}`);
  assert.ok(http.sessionHeaders.has("Cookie"), "Better Auth returned no session cookie");
  if (org) await json(await http.setActive(org), 200, `select organization as ${actor.name}`);
  return http;
}

export function adminChange(
  http: VerificationHttp,
  org: string,
  suffix: string,
  key: string,
  body: object,
  method: "POST" | "PATCH" = "POST",
  overrides: Record<string, string | null> = {},
) {
  return http.request(`/api/admin/${suffix}`, body, {
    "X-Carnival-Organization": org,
    "Idempotency-Key": key,
    ...overrides,
  }, method);
}

export async function writeOk<T>(request: Promise<Response>, status: number, label: string, replayed = false) {
  const response = await json<{ data: T; replayed: boolean }>(await request, status, label);
  assert.equal(response.replayed, replayed, `${label} replay status`);
  return response.data;
}

export function exportRoute(format: "csv" | "pdf", filters: Record<string, string> = {}) {
  return `/api/admin/reconciliation/export?${new URLSearchParams({ format, ...filters })}`;
}

export async function adminList<T>(http: VerificationHttp, resource: Resource, org: string) {
  const { data } = await json<{ data: { orgId: string; rows: T[] } }>(
    await http.request(`/api/admin/${resource}`), 200, `${resource} list`,
  );
  assert.equal(data.orgId, org);
  return data.rows;
}

/** Includes auth identities/accounts but excludes legitimate session changes. */
export async function mutationState(db: SQL) {
  const [state] = await db`
    SELECT
      (SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM neon_auth."user" u) AS identities,
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM neon_auth.account a) AS accounts,
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM neon_auth.member m) AS members,
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.org_id, p.user_id) FROM carnival.staff_profiles p) AS staff,
      (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM carnival.booths b) AS booths,
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM carnival.catalog_items c) AS catalog,
      (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM carnival.ticket_batches b) AS batches,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM carnival.tickets t) AS tickets,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM carnival.ticket_events e) AS audit,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.org_id,r.actor_user_id,r.idempotency_key)
       FROM carnival.mutation_receipts r) AS receipts
  `;
  return state;
}

export async function unchanged(db: SQL, expectation: string, action: () => Promise<void>) {
  const before = await mutationState(db);
  await action();
  assert.ok(Bun.deepEquals(before, await mutationState(db)), `unexpected side effect: ${expectation}`);
}
