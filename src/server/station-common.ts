import "server-only";
import { z } from "zod";
import type { BoothStation, ClaimStatus, KitchenStatus, StationAction } from "@/lib/station-contract";
import type { SellerTicketStatus } from "@/lib/seller-contract";
import type { Actor, OperationalRole } from "./authorization";
import { withAuthorizedTransaction } from "./authorization";
import type { Transaction } from "./db";
import type { JsonValue } from "./idempotency";
import { conflict, OperationError, operationErrorResponse, operationJson } from "./operation-error";
import { readOperationJson, requireSameOrigin } from "./request-guards";
import { checkSellerOrganization, printedCode, sellerText, ticketNotFound } from "./seller-scope";

export function stationRead<T>(headers: Headers, roles: readonly OperationalRole[], run: (tx: Transaction, actor: Actor) => Promise<T>) {
  return withAuthorizedTransaction(headers, roles, (tx, actor) => {
    checkSellerOrganization(headers, actor);
    return run(tx, actor);
  });
}

export function stationGet(run: (headers: Headers, params: URLSearchParams) => Promise<unknown>) {
  return async (request: Request) => {
    try { return operationJson({ data: await run(request.headers, new URL(request.url).searchParams) }); }
    catch (error) { return operationErrorResponse(error); }
  };
}

export function stationPost(run: (headers: Headers, body: unknown) => Promise<{ replayed: boolean }>, status = 200) {
  return async (request: Request) => {
    try {
      requireSameOrigin(request);
      const response = await run(request.headers, await readOperationJson(request));
      return operationJson(response, response.replayed ? 200 : status);
    } catch (error) { return operationErrorResponse(error); }
  };
}

export function stationSearch(params: URLSearchParams) {
  const by = z.enum(["code", "buyer"]).parse(params.get("by") ?? "code");
  return { by, q: (by === "code" ? printedCode : sellerText(160)).parse(params.get("q")) };
}

export const buyerLimit = 50;
export const activeOrder = (status: KitchenStatus) => status !== "delivered" && status !== "cancelled";

export function wrongStationBooth(boothId: string, boothName: string) {
  return conflict("WRONG_BOOTH", "This belongs to another booth in this event.", { boothId, boothName });
}

export type StationBoothRow = BoothStation & { active: boolean };

export async function stationBooth(tx: Transaction, orgId: string, boothId: string) {
  const { rows: [booth] } = await tx.query<StationBoothRow>(`
    SELECT id, name, type, has_prizes AS "hasPrizes", active
    FROM carnival.booths WHERE org_id = $1 AND id = $2 FOR SHARE`, [orgId, boothId]);
  if (!booth) throw new OperationError(404, "BOOTH_NOT_FOUND", "Booth not found.");
  return booth;
}

export type TicketRef = { ticketId: string; boothId: string | null; boothName: string | null };
export function requireTicketBooth(ref: TicketRef, boothId: string | null) {
  if (boothId && ref.boothId && ref.boothName && ref.boothId !== boothId) {
    throw wrongStationBooth(ref.boothId, ref.boothName);
  }
}

/** Identity alone may be inspected across booths for an exact-code warning. */
export async function ticketRef(tx: Transaction, orgId: string, code: string) {
  const { rows: [ref] } = await tx.query<TicketRef>(`
    SELECT t.id AS "ticketId", t.booth_id AS "boothId", b.name AS "boothName"
    FROM carnival.tickets t LEFT JOIN carnival.booths b ON b.org_id = t.org_id AND b.id = t.booth_id
    WHERE t.org_id = $1 AND t.display_code = $2`, [orgId, code]);
  if (!ref) throw ticketNotFound();
  return ref;
}

/** Read only immutable links, then lock individually, root first. No ancestor guest data is read. */
export async function lockTicketLineage(tx: Transaction, orgId: string, ticketId: string) {
  const { rows: line } = await tx.query<{ id: string; parentId: string | null; cycle: boolean }>(`
    WITH RECURSIVE chain (id, parent_id, depth) AS (
      SELECT id, parent_ticket_id, 0 FROM carnival.tickets WHERE org_id = $1 AND id = $2
      UNION ALL
      SELECT p.id, p.parent_ticket_id, c.depth + 1 FROM chain c
      JOIN carnival.tickets p ON p.org_id = $1 AND p.id = c.parent_id
      WHERE c.depth < 64
    ) CYCLE id SET cycle USING path
    SELECT id, parent_id AS "parentId", cycle FROM chain ORDER BY depth DESC`, [orgId, ticketId]);
  if (!line.length) throw ticketNotFound();
  if (line[0].parentId || line.some((node) => node.cycle)) throw dependencyBlocked();
  let ancestorVoided = false;
  for (const node of line) {
    const { rows: [locked] } = await tx.query<{ parentId: string | null; status: SellerTicketStatus }>(`
      SELECT parent_ticket_id AS "parentId", status FROM carnival.tickets WHERE org_id = $1 AND id = $2 FOR UPDATE`,
    [orgId, node.id]);
    if (!locked || locked.parentId !== node.parentId) throw dependencyBlocked();
    if (node.id === ticketId) return { ancestorVoided, status: locked.status, depth: line.length - 1 };
    ancestorVoided ||= locked.status === "voided";
  }
  throw dependencyBlocked();
}

export function dependencyBlocked() {
  return conflict("DEPENDENT_FULFILLMENT_BLOCKED", "The linked fulfillment cannot safely proceed. Ask a supervisor.");
}

export type StationTicketRow = TicketRef & {
  code: string; status: SellerTicketStatus; buyerName: string | null; isPrizeTicket: boolean;
  actionActor: string | null; actionAt: Date | null;
};

// The state is authoritative; the checked-in timestamp/actor live in its
// immutable event because the ticket has no check-in columns.
export const ticketActionFields = `
  CASE WHEN t.status = 'in_use' THEN check_in.at ELSE coalesce(t.voided_at, t.redeemed_at, t.sold_at) END AS "actionAt",
  CASE WHEN t.status = 'in_use' THEN check_in.name ELSE lifecycle_actor.name END AS "actionActor"`;
export const ticketActionJoins = `
  LEFT JOIN neon_auth."user" lifecycle_actor ON lifecycle_actor.id = coalesce(t.voided_by, t.redeemed_by, t.sold_by)
  LEFT JOIN LATERAL (
    SELECT coalesce(e.metadata->>'actorName', u.name) AS name, e.created_at AS at
    FROM carnival.ticket_events e JOIN neon_auth."user" u ON u.id = e.actor_user_id
    WHERE e.org_id = t.org_id AND e.ticket_id = t.id AND e.booth_id = t.booth_id
      AND e.event_type = 'checked_in' AND t.status = 'in_use'
    ORDER BY e.id DESC LIMIT 1
  ) check_in ON true`;
export const stationTicketFields = `
  t.id AS "ticketId", t.display_code AS code, t.status, t.booth_id AS "boothId",
  b.name AS "boothName", t.buyer_name AS "buyerName", t.is_prize_ticket AS "isPrizeTicket", ${ticketActionFields}`;

export async function loadStationTicket(tx: Transaction, orgId: string, id: string, scopeBoothId: string | null, code: string) {
  const { rows: [ticket] } = await tx.query<StationTicketRow>(`
    SELECT ${stationTicketFields}
    FROM carnival.tickets t LEFT JOIN carnival.booths b ON b.org_id = t.org_id AND b.id = t.booth_id
    ${ticketActionJoins}
    WHERE t.org_id = $1 AND t.id = $2 AND ($3::uuid IS NULL OR t.booth_id IS NULL OR t.booth_id = $3)`,
  [orgId, id, scopeBoothId]);
  if (ticket) return ticket;
  requireTicketBooth(await ticketRef(tx, orgId, code), scopeBoothId);
  throw ticketNotFound();
}

export function stamp(name: string | null, at: Date | null): StationAction | null {
  return name && at ? { actorName: name, at: at.toISOString() } : null;
}

export function stationTicketConflict(ticket: StationTicketRow, code: string, message: string) {
  return conflict(code, message, { code: ticket.code, status: ticket.status, ...stamp(ticket.actionActor, ticket.actionAt) });
}

export type ClaimRow = {
  claimId: string; ticketId: string; boothId: string; status: ClaimStatus;
  catalogItemId: string | null; bonusBoothId: string | null; bonusTicketId: string | null;
};

export async function lockStationClaim(tx: Transaction, orgId: string, ticketId: string) {
  const { rows: [claim] } = await tx.query<ClaimRow>(`
    SELECT id AS "claimId", winning_ticket_id AS "ticketId", source_booth_id AS "boothId", status,
      reward_catalog_item_id AS "catalogItemId", reward_bonus_booth_id AS "bonusBoothId",
      reward_bonus_ticket_id AS "bonusTicketId"
    FROM carnival.prize_claims WHERE org_id = $1 AND winning_ticket_id = $2 FOR UPDATE`, [orgId, ticketId]);
  return claim;
}

export async function claimConflict(tx: Transaction, orgId: string, ticketCode: string, claim: ClaimRow, errorCode: string) {
  const { rows: [action] } = await tx.query<{ name: string | null; at: Date | null }>(`
    SELECT CASE WHEN c.status = 'cancelled' THEN cancelled.name ELSE u.name END AS name,
      CASE WHEN c.status = 'cancelled' THEN cancelled.at ELSE coalesce(c.redeemed_at, c.issued_at) END AS at
    FROM carnival.prize_claims c JOIN neon_auth."user" u ON u.id = coalesce(c.redeemed_by, c.issued_by)
    LEFT JOIN LATERAL (
      SELECT coalesce(e.metadata->>'actorName', a.name) AS name, e.created_at AS at
      FROM carnival.ticket_events e JOIN neon_auth."user" a ON a.id = e.actor_user_id
      WHERE e.org_id = c.org_id AND e.ticket_id = c.winning_ticket_id AND e.booth_id = c.source_booth_id
        AND e.event_type = 'prize_cancelled' AND e.metadata->>'claimId' = c.id::text
      ORDER BY e.id DESC LIMIT 1
    ) cancelled ON c.status = 'cancelled'
    WHERE c.org_id = $1 AND c.id = $2`, [orgId, claim.claimId]);
  return conflict(errorCode, errorCode === "CLAIM_ALREADY_ISSUED" ? "This ticket already has a prize claim." : "This claim is no longer pending.",
    { code: ticketCode, claimId: claim.claimId, status: claim.status, ...stamp(action?.name, action?.at) });
}

type StationEvent = "note" | "checked_in" | "redeemed" | "prize_issued" | "prize_redeemed" | "prize_cancelled"
  | "sold" | "booth_assigned" | "kitchen_ordered" | "kitchen_status_changed" | "voided";

export async function stationEvent(
  tx: Transaction, actor: Actor, ticketId: string, boothId: string | null, type: StationEvent,
  metadata: Record<string, JsonValue>,
) {
  const { rows: [event] } = await tx.query<{ at: Date }>(`
    INSERT INTO carnival.ticket_events (org_id, ticket_id, booth_id, actor_user_id, event_type, metadata, created_at)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp()) RETURNING created_at AS at`,
  [actor.orgId, ticketId, boothId, actor.userId, type, JSON.stringify({ ...metadata, actorName: actor.name })]);
  return { actorName: actor.name, at: event.at.toISOString() };
}

export async function cancelPendingClaim(tx: Transaction, actor: Actor, claim: ClaimRow, kind: string) {
  if (claim.status !== "pending") return false;
  const changed = await tx.query(`
    UPDATE carnival.prize_claims SET status = 'cancelled' WHERE org_id = $1 AND id = $2 AND status = 'pending'`,
  [actor.orgId, claim.claimId]);
  if (changed.rowCount !== 1) throw dependencyBlocked();
  await stationEvent(tx, actor, claim.ticketId, claim.boothId, "prize_cancelled", {
    claimId: claim.claimId, previousStatus: "pending", status: "cancelled", kind,
  });
  return true;
}

/** Under the source lock, either complete sold check-in/delivery or in-use game play. */
export async function redeemStationTicket(
  tx: Transaction, actor: Actor, ticketId: string, boothId: string, expected: "sold" | "in_use",
  kind: string, metadata: Record<string, JsonValue> = {},
) {
  const { rows: [row] } = await tx.query<{ at: Date }>(`
    UPDATE carnival.tickets SET status = 'redeemed', redeemed_by = $4, redeemed_at = clock_timestamp()
    WHERE org_id = $1 AND id = $2 AND booth_id = $3 AND status = $5 RETURNING redeemed_at AS at`,
  [actor.orgId, ticketId, boothId, actor.userId, expected]);
  if (!row) throw dependencyBlocked();
  await stationEvent(tx, actor, ticketId, boothId, "redeemed", {
    ...metadata, previousStatus: expected, status: "redeemed", kind,
  });
  return { actorName: actor.name, at: row.at.toISOString() };
}
