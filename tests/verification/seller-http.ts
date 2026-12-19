import assert from "node:assert/strict";
import { type SQL } from "bun";
import type {
  SellerMutationResponse, SellerReadResponse, SellerSaleInput, SellerVoidInput,
} from "../../src/lib/seller-contract";
import { sellerOrigin, VerificationHttp } from "./isolated";
import { json } from "./runner";
import { sellerPassword } from "./seller-fixture";

export type SellerSale = SellerSaleInput;
export type SellerVoid = SellerVoidInput;

export const anonymousSellerRequest = () => new VerificationHttp(sellerOrigin);
export async function sellerSignIn(actor: { email: string; name: string }, org?: string): Promise<VerificationHttp> {
  const http = anonymousSellerRequest();
  let response = await http.signIn(actor.email, sellerPassword);
  if (response.status === 429) {
    const retry = Number(response.headers.get("X-Retry-After"));
    assert.ok(Number.isInteger(retry) && retry > 0 && retry <= 10, "unexpected seller sign-in throttle");
    await response.body?.cancel();
    await Bun.sleep(retry * 1000 + 100);
    response = await http.signIn(actor.email, sellerPassword);
  }
  await json(response, 200, `sign in as ${actor.name}`);
  assert.ok(http.sessionHeaders.has("Cookie"), "no signed Better Auth cookie");
  if (org) await json(await http.setActive(org), 200, `${actor.name} selects organization`);
  return http;
}

export function sellerOptions(http: VerificationHttp, org?: string) {
  return http.request("/api/seller/options", undefined, org ? { "X-Carnival-Organization": org } : {});
}

export function sellerLookup(http: VerificationHttp, by: "code" | "buyer", q: string, org?: string) {
  return http.request(`/api/seller/tickets?${new URLSearchParams({ by, q })}`, undefined,
    org ? { "X-Carnival-Organization": org } : {});
}

export function sellerMutation(
  http: VerificationHttp, endpoint: "sales" | "voids", org: string, key: string, body: object,
  overrides: Record<string, string | null> = {},
) {
  return http.request(`/api/seller/${endpoint}`, body, {
    "X-Carnival-Organization": org, "Idempotency-Key": key, ...overrides,
  });
}

export function postSale(http: VerificationHttp, org: string, key: string, body: SellerSale) {
  return sellerMutation(http, "sales", org, key, body);
}

export function postVoid(http: VerificationHttp, org: string, key: string, body: SellerVoid) {
  return sellerMutation(http, "voids", org, key, body);
}

export async function sellerMutationOk<T>(response: Response, status: number, replayed = false) {
  assert.equal(response.headers.get("cache-control"), "no-store", "seller mutation caching");
  const body = await json<SellerMutationResponse<T>>(response, status, "seller mutation");
  assert.equal(body.replayed, replayed);
  return body.data;
}

export async function sellerReadOk<T>(response: Response, label: string) {
  assert.equal(response.headers.get("cache-control"), "no-store", `${label} caching`);
  return (await json<SellerReadResponse<T>>(response, 200, label)).data;
}

export async function readTicketGraph(db: SQL, org: string, code: string) {
  const [row] = await db`
    SELECT to_jsonb(t) AS ticket,
           (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id),'[]')
            FROM carnival.ticket_events e WHERE (e.org_id,e.ticket_id)=(t.org_id,t.id)) AS events,
           (SELECT coalesce(jsonb_agg(to_jsonb(k) ORDER BY k.id),'[]')
            FROM carnival.kitchen_orders k WHERE (k.org_id,k.ticket_id)=(t.org_id,t.id)) AS orders
    FROM carnival.tickets t WHERE t.org_id=${org} AND t.display_code=${code}
  `;
  assert.ok(row?.ticket, `fixture ticket ${code} not found`);
  return row;
}

export async function sellerReceipts(db: SQL, org: string, key: string) {
  return await db`
    SELECT org_id,actor_user_id,idempotency_key,operation,request_hash,response
    FROM carnival.mutation_receipts WHERE org_id=${org} AND idempotency_key=${key}
    ORDER BY actor_user_id
  `;
}

/** Includes both events so excluded mutations cannot hide side effects in the other organization. */
export async function sellerState(db: SQL) {
  const [snapshot] = await db`
    SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM carnival.tickets t) AS tickets,
           (SELECT jsonb_agg(to_jsonb(k) ORDER BY k.id) FROM carnival.kitchen_orders k) AS orders,
           (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM carnival.ticket_events e) AS events,
           (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.org_id,r.actor_user_id,r.idempotency_key)
            FROM carnival.mutation_receipts r) AS receipts
  `;
  return snapshot;
}

export async function noSellerWrites(db: SQL, label: string, operation: () => Promise<void>) {
  const before = await sellerState(db);
  await operation();
  assert.ok(Bun.deepEquals(await sellerState(db), before), `unexpected database mutation: ${label}`);
}
