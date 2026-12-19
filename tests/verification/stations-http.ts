import assert from "node:assert/strict";
import { type SQL } from "bun";
import type {
  BoothClaimInput, BoothTicketInput, KitchenTransitionInput, PrizePayoutInput,
  StationMutationResponse, StationReadResponse,
} from "../../src/lib/station-contract";
import { stationsOrigin, VerificationHttp } from "./isolated";
import { json } from "./runner";
import { stationsPassword } from "./stations-fixture";

export const anonymousStation = () => new VerificationHttp(stationsOrigin);

export async function stationSignIn(actor: { email: string; name: string }, org?: string) {
  const jar = anonymousStation();
  let response = await jar.signIn(actor.email, stationsPassword);
  if (response.status === 429) {
    const retry = Number(response.headers.get("X-Retry-After"));
    assert.ok(Number.isInteger(retry) && retry > 0 && retry <= 10, "unexpected station sign-in throttle");
    await response.body?.cancel();
    await Bun.sleep(retry * 1000 + 100);
    response = await jar.signIn(actor.email, stationsPassword);
  }
  await json(response, 200, `sign in as ${actor.name}`);
  assert.ok(jar.sessionHeaders.has("Cookie"));
  if (org) await json(await jar.setActive(org), 200, `${actor.name} selects event`);
  return jar;
}

type StationRead = "booth/options" | "booth/tickets" | "prize-desk/options" | "prize-desk/claims" | "kitchen/orders";
type StationWrite = "booth/check-ins" | "booth/claims" | "booth/complete" | "prize-desk/payouts" | "kitchen/transitions";
export function stationRead(jar: VerificationHttp, resource: StationRead, org: string, params: Record<string, string> = {}) {
  const query = new URLSearchParams(params).toString();
  return jar.request(`/api/${resource}${query ? `?${query}` : ""}`, undefined, { "X-Carnival-Organization": org });
}

export function stationWrite(
  jar: VerificationHttp,
  resource: StationWrite,
  org: string,
  key: string,
  body: object,
  extra: Record<string, string | null> = {},
) {
  return jar.request(`/api/${resource}`, body, {
    "X-Carnival-Organization": org,
    "Idempotency-Key": key,
    ...extra,
  });
}

export async function stationOk<T>(response: Response, status: number, label: string, replayed = false) {
  assert.equal(response.headers.get("cache-control"), "no-store", `${label} cache policy`);
  const data = await json<StationMutationResponse<T>>(response, status, label);
  assert.equal(data.replayed, replayed, `${label} replay flag`);
  return data.data;
}

export async function stationReadOk<T>(response: Response, label: string) {
  assert.equal(response.headers.get("cache-control"), "no-store", `${label} cache policy`);
  return (await json<StationReadResponse<T>>(response, 200, label)).data;
}

export const checkIn = (jar: VerificationHttp, org: string, key: string, body: BoothTicketInput) =>
  stationWrite(jar, "booth/check-ins", org, key, body);
export const completePlay = (jar: VerificationHttp, org: string, key: string, body: BoothTicketInput) =>
  stationWrite(jar, "booth/complete", org, key, body);
export const issueClaim = (jar: VerificationHttp, org: string, key: string, body: BoothClaimInput) =>
  stationWrite(jar, "booth/claims", org, key, body);
export const payout = (jar: VerificationHttp, org: string, key: string, body: PrizePayoutInput) =>
  stationWrite(jar, "prize-desk/payouts", org, key, body);
export const kitchenTransition = (jar: VerificationHttp, org: string, key: string, body: KitchenTransitionInput) =>
  stationWrite(jar, "kitchen/transitions", org, key, body);

export async function stationGraph(db: SQL, org: string, code: string) {
  const [row] = await db`
    SELECT to_jsonb(t) AS ticket,
           (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id),'[]')
            FROM carnival.ticket_events e WHERE (e.org_id,e.ticket_id)=(t.org_id,t.id)) AS events,
           (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.id),'[]')
            FROM carnival.prize_claims c WHERE (c.org_id,c.winning_ticket_id)=(t.org_id,t.id)) AS claims,
           (SELECT coalesce(jsonb_agg(to_jsonb(k) ORDER BY k.id),'[]')
            FROM carnival.kitchen_orders k WHERE (k.org_id,k.ticket_id)=(t.org_id,t.id)) AS orders,
           (SELECT coalesce(jsonb_agg(to_jsonb(child) ORDER BY child.id),'[]')
            FROM carnival.tickets child WHERE (child.org_id,child.parent_ticket_id)=(t.org_id,t.id)) AS children
    FROM carnival.tickets t WHERE t.org_id=${org} AND t.display_code=${code}
  `;
  assert.ok(row?.ticket, `station source ticket not found: ${code}`);
  return row;
}

export async function stationReceipts(db: SQL, org: string, key: string) {
  return db`
    SELECT actor_user_id,operation,request_hash,response FROM carnival.mutation_receipts
    WHERE org_id=${org} AND idempotency_key=${key} ORDER BY actor_user_id
  `;
}

async function stationSnapshot(db: SQL) {
  const [snapshot] = await db`
    SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM carnival.tickets t) AS tickets,
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM carnival.prize_claims c) AS claims,
      (SELECT jsonb_agg(to_jsonb(k) ORDER BY k.id) FROM carnival.kitchen_orders k) AS orders,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM carnival.ticket_events e) AS events,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.org_id,r.actor_user_id,r.idempotency_key)
       FROM carnival.mutation_receipts r) AS receipts
  `;
  return snapshot;
}

/** Compare both organizations, including dependent orders, claims, audit and receipts. */
export async function noStationWrites(db: SQL, label: string, request: () => Promise<void>) {
  const before = await stationSnapshot(db);
  await request();
  assert.ok(Bun.deepEquals(before, await stationSnapshot(db)), `unexpected station side effect: ${label}`);
}
