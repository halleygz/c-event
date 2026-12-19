import "server-only";
import { z } from "zod";
import type { KitchenOrder, KitchenOrders, KitchenStatus, KitchenTransitionReceipt } from "@/lib/station-contract";
import { permissions, type Actor } from "./authorization";
import type { Transaction } from "./db";
import { withIdempotentMutation, type MutationResult } from "./idempotency";
import { conflict, OperationError } from "./operation-error";
import { printedCode, sellerId } from "./seller-scope";
import {
  activeOrder, cancelPendingClaim, dependencyBlocked, lockStationClaim, lockTicketLineage, redeemStationTicket,
  stamp, stationBooth, stationRead, ticketRef, wrongStationBooth,
} from "./station-common";
import { advanceStationOrder, lockStationOrder, orderConflict } from "./station-orders";

const queueLimit = 200;
const status = z.enum(["queued", "preparing", "ready", "delivered", "cancelled"]);
const transition = z.strictObject({ orderId: sellerId, expectedStatus: status, nextStatus: status });
const nextStatuses: Partial<Record<KitchenStatus, KitchenStatus>> = {
  queued: "preparing", preparing: "ready", ready: "delivered",
};

type OrderRef = { orderId: string; ticketId: string; code: string; boothId: string; boothName: string; claimId: string | null };

function orderNotFound() {
  return new OperationError(404, "ORDER_NOT_FOUND", "Kitchen order not found.");
}

async function orderRef(tx: Transaction, actor: Actor, id: string) {
  const { rows: [ref] } = await tx.query<OrderRef>(`
    SELECT k.id AS "orderId", k.ticket_id AS "ticketId", t.display_code AS code,
      k.booth_id AS "boothId", b.name AS "boothName", k.prize_claim_id AS "claimId"
    FROM carnival.kitchen_orders k
    JOIN carnival.booths b ON b.org_id = k.org_id AND b.id = k.booth_id
    JOIN carnival.tickets t ON t.org_id = k.org_id AND t.id = k.ticket_id
    WHERE k.org_id = $1 AND k.id = $2`, [actor.orgId, id]);
  if (!ref) throw orderNotFound();
  if (actor.boothId && actor.boothId !== ref.boothId) throw wrongStationBooth(ref.boothId, ref.boothName);
  return ref;
}

async function missingOrderForCode(tx: Transaction, orgId: string, code: string) {
  const ticket = await ticketRef(tx, orgId, code);
  const { rows: destinations } = await tx.query<{ id: string; name: string }>(`
    SELECT DISTINCT b.id, b.name FROM carnival.kitchen_orders k
    JOIN carnival.booths b ON b.org_id = k.org_id AND b.id = k.booth_id
    WHERE k.org_id = $1 AND k.ticket_id = $2 LIMIT 2`, [orgId, ticket.ticketId]);
  if (destinations.length === 1) throw wrongStationBooth(destinations[0].id, destinations[0].name);
  if (!destinations.length && ticket.boothId && ticket.boothName) throw wrongStationBooth(ticket.boothId, ticket.boothName);
  throw orderNotFound();
}

type KitchenOrderRow = Omit<KitchenOrder, "createdAt" | "completedAt" | "lastAction"> & {
  createdAt: Date; completedAt: Date | null; actionActor: string | null; actionAt: Date | null;
};

export function kitchenOrders(headers: Headers, params: URLSearchParams): Promise<KitchenOrders> {
  return stationRead(headers, permissions.kitchen, async (tx, actor) => {
    const selected = params.has("boothId") ? sellerId.parse(params.get("boothId")) : null;
    if (selected) {
      const booth = await stationBooth(tx, actor.orgId, selected);
      if (actor.boothId && selected !== actor.boothId) throw wrongStationBooth(booth.id, booth.name);
    }
    const boothId = selected ?? actor.boothId;
    const code = params.has("code") ? printedCode.parse(params.get("code")) : null;
    const { rows } = await tx.query<KitchenOrderRow>(`
      SELECT k.id AS "orderId", t.id AS "ticketId", t.display_code AS code, b.id AS "boothId", b.name AS "boothName",
        k.buyer_name AS "buyerName", i.id AS "catalogItemId", coalesce((SELECT string_agg(l.quantity::text || ' x ' || l.item_name, ', ' ORDER BY l.item_name) FROM carnival.kitchen_order_lines l WHERE l.order_id = k.id), i.name) AS "itemName", k.quantity, k.status,
        CASE WHEN k.prize_claim_id IS NULL THEN 'direct' ELSE 'voucher' END AS kind, c.status AS "claimStatus",
        coalesce((k.status IN ('queued','preparing','ready')) AND
          ((k.prize_claim_id IS NULL AND t.status = 'sold') OR (c.status = 'redeemed' AND t.status = 'redeemed')), false)
          AS "handoffAuthorized",
        k.created_at AS "createdAt", k.completed_at AS "completedAt", hop.name AS "actionActor", hop.at AS "actionAt"
      FROM carnival.kitchen_orders k
      JOIN carnival.tickets t ON t.org_id = k.org_id AND t.id = k.ticket_id
      JOIN carnival.booths b ON b.org_id = k.org_id AND b.id = k.booth_id
      JOIN carnival.catalog_items i ON i.org_id = k.org_id AND i.id = k.catalog_item_id AND i.booth_id = b.id
      LEFT JOIN carnival.prize_claims c ON c.org_id = k.org_id AND c.id = k.prize_claim_id
      LEFT JOIN LATERAL (
        SELECT coalesce(e.metadata->>'actorName', u.name) AS name, e.created_at AS at
        FROM carnival.ticket_events e JOIN neon_auth."user" u ON u.id = e.actor_user_id
        WHERE e.org_id = k.org_id AND e.ticket_id = t.id AND e.booth_id = k.booth_id
          AND e.event_type IN ('kitchen_ordered', 'kitchen_status_changed') AND e.metadata->>'orderId' = k.id::text
        ORDER BY e.id DESC LIMIT 1
      ) hop ON true
      WHERE k.org_id = $1 AND ($2::uuid IS NULL OR k.booth_id = $2)
        AND (($3::text IS NULL AND k.status IN ('queued', 'preparing', 'ready')) OR t.display_code = $3)
      ORDER BY k.created_at, k.id LIMIT $4`, [actor.orgId, boothId, code, queueLimit + 1]);
    if (code && !rows.length) await missingOrderForCode(tx, actor.orgId, code);
    return {
      orgId: actor.orgId, boothId, hasMore: rows.length > queueLimit,
      orders: rows.slice(0, queueLimit).map(({ actionActor, actionAt, createdAt, completedAt, ...row }) => ({
        ...row, createdAt: createdAt.toISOString(), completedAt: completedAt?.toISOString() ?? null,
        lastAction: stamp(actionActor, actionAt),
      })),
    };
  });
}

export function kitchenTransition(headers: Headers, body: unknown): Promise<MutationResult<KitchenTransitionReceipt>> {
  const input = transition.parse(body);
  const { orderId, expectedStatus, nextStatus } = input;
  if (!activeOrder(expectedStatus) || (nextStatus !== "cancelled" && nextStatuses[expectedStatus] !== nextStatus)) {
    throw new OperationError(400, "INVALID_KITCHEN_TRANSITION", "Choose the next kitchen stage or cancel an open order.");
  }
  let ref: OrderRef;
  return withIdempotentMutation(headers, permissions.kitchen, "kitchen.transition", input, async (tx, actor) => {
    ref = await orderRef(tx, actor, orderId);
  }, async (tx, actor): Promise<KitchenTransitionReceipt> => {
    const lineage = await lockTicketLineage(tx, actor.orgId, ref.ticketId);
    const claim = ref.claimId ? await lockStationClaim(tx, actor.orgId, ref.ticketId) : undefined;
    const order = await lockStationOrder(tx, actor.orgId, ref.ticketId, ref.claimId, orderId);
    if (!order || order.boothId !== ref.boothId) throw orderNotFound();
    if (order.status !== expectedStatus) throw await orderConflict(tx, actor.orgId, order);
    if (ref.claimId && (!claim || claim.claimId !== ref.claimId)) throw dependencyBlocked();
    if (nextStatus !== "cancelled") {
      if (lineage.ancestorVoided || lineage.status === "voided") throw dependencyBlocked();
      if (claim) {
        if (lineage.status !== "redeemed" || claim.status === "cancelled") throw dependencyBlocked();
        if (nextStatus === "delivered" && claim.status !== "redeemed") {
          throw conflict("VOUCHER_NOT_AUTHORIZED", "The prize desk must authorize this voucher before any food is handed over.");
        }
      } else if (lineage.status !== "sold") throw dependencyBlocked();
    }
    const action = await advanceStationOrder(tx, actor, order, nextStatus, "kitchen");
    if (nextStatus === "delivered" && !claim) {
      await redeemStationTicket(tx, actor, ref.ticketId, ref.boothId, "sold", "kitchen_delivery", { orderId });
    } else if (nextStatus === "cancelled" && claim) {
      await cancelPendingClaim(tx, actor, claim, "kitchen_cancel");
    }
    return { ...action, orderId, ticketId: ref.ticketId, code: ref.code, previousStatus: expectedStatus, status: nextStatus };
  });
}
