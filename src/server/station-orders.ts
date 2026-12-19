import "server-only";
import type { KitchenStatus } from "@/lib/station-contract";
import type { Actor } from "./authorization";
import type { Transaction } from "./db";
import { conflict } from "./operation-error";
import { activeOrder, dependencyBlocked, stamp, stationEvent } from "./station-common";

export type OrderRow = {
  orderId: string; ticketId: string; boothId: string; claimId: string | null; status: KitchenStatus;
};

/** Caller holds the source ticket, then the claim if present. */
export async function lockStationOrder(tx: Transaction, orgId: string, ticketId: string, claimId: string | null, orderId: string | null = null) {
  const { rows: [order] } = await tx.query<OrderRow>(`
    SELECT id AS "orderId", ticket_id AS "ticketId", booth_id AS "boothId", prize_claim_id AS "claimId", status
    FROM carnival.kitchen_orders
    WHERE org_id = $1 AND ticket_id = $2 AND prize_claim_id IS NOT DISTINCT FROM $3::uuid
      AND ($4::uuid IS NULL OR id = $4) FOR UPDATE`, [orgId, ticketId, claimId, orderId]);
  return order;
}

export async function orderConflict(tx: Transaction, orgId: string, order: OrderRow) {
  const { rows: [last] } = await tx.query<{ name: string; at: Date }>(`
    SELECT coalesce(e.metadata->>'actorName', u.name) AS name, e.created_at AS at
    FROM carnival.ticket_events e JOIN neon_auth."user" u ON u.id = e.actor_user_id
    WHERE e.org_id = $1 AND e.ticket_id = $2 AND e.booth_id = $3
      AND e.event_type IN ('kitchen_ordered', 'kitchen_status_changed') AND e.metadata->>'orderId' = $4::uuid::text
    ORDER BY e.id DESC LIMIT 1`, [orgId, order.ticketId, order.boothId, order.orderId]);
  return conflict("ORDER_STATUS_CHANGED", "This order is no longer in the expected state.",
    { orderId: order.orderId, status: order.status, ...stamp(last?.name, last?.at) });
}

export async function advanceStationOrder(
  tx: Transaction, actor: Actor, order: OrderRow, next: KitchenStatus, kind: string, reason: string | null = null,
) {
  const changed = await tx.query(`
    UPDATE carnival.kitchen_orders SET status = $5,
      completed_at = CASE WHEN $5::carnival.kitchen_status IN ('delivered','cancelled') THEN clock_timestamp() ELSE NULL END
    WHERE org_id = $1 AND id = $2 AND ticket_id = $3 AND booth_id = $4 AND status = $6`,
  [actor.orgId, order.orderId, order.ticketId, order.boothId, next, order.status]);
  if (changed.rowCount !== 1) throw dependencyBlocked();
  return stationEvent(tx, actor, order.ticketId, order.boothId, "kitchen_status_changed", {
    orderId: order.orderId, claimId: order.claimId, previousStatus: order.status, status: next, kind,
    ...(reason === null ? {} : { reason }),
  });
}

export async function cancelOpenOrder(tx: Transaction, actor: Actor, order: OrderRow | undefined, reason: string) {
  if (!order || !activeOrder(order.status)) return null;
  await advanceStationOrder(tx, actor, order, "cancelled", "ticket_void", reason);
  return order.orderId;
}
