import "server-only";
import type { SellerTicketStatus } from "@/lib/seller-contract";
import type { Actor } from "./authorization";
import type { Transaction } from "./db";
import type { LockedSellerTicket } from "./seller-scope";
import { cancelPendingClaim, dependencyBlocked, lockStationClaim, stationEvent } from "./station-common";
import { cancelOpenOrder, lockStationOrder } from "./station-orders";

type VoidTarget = Pick<LockedSellerTicket, "ticketId" | "code" | "status" | "boothId" | "cashAmountCents">;
type VoidStatus = Exclude<SellerTicketStatus, "voided">;
type Cascade = { cancelledClaimIds: string[]; cancelledKitchenOrderIds: string[]; voidedBonusCodes: string[] };

async function closeFulfillment(tx: Transaction, actor: Actor, target: VoidTarget, reason: string, cascade: Cascade) {
  const claim = await lockStationClaim(tx, actor.orgId, target.ticketId);
  const direct = await lockStationOrder(tx, actor.orgId, target.ticketId, null);
  const voucher = claim ? await lockStationOrder(tx, actor.orgId, target.ticketId, claim.claimId) : undefined;
  const directId = await cancelOpenOrder(tx, actor, direct, reason);
  const voucherId = await cancelOpenOrder(tx, actor, voucher, reason);
  if (directId) cascade.cancelledKitchenOrderIds.push(directId);
  if (voucherId) cascade.cancelledKitchenOrderIds.push(voucherId);
  if (claim && await cancelPendingClaim(tx, actor, claim, "ticket_void")) cascade.cancelledClaimIds.push(claim.claimId);
  return directId;
}

async function markVoided(
  tx: Transaction, actor: Actor, target: VoidTarget, status: VoidStatus, reason: string, refund: number,
) {
  const { rows: [row] } = await tx.query<{ voidedAt: Date }>(`
    UPDATE carnival.tickets SET status = 'voided', voided_by = $3, void_reason = $4,
      voided_at = clock_timestamp(), refund_amount_cents = $5
    WHERE org_id = $1 AND id = $2 AND status = $6
      AND ($7::uuid IS NULL OR booth_id IS NULL OR booth_id = $7)
    RETURNING voided_at AS "voidedAt"`,
  [actor.orgId, target.ticketId, actor.userId, reason, refund, status, actor.boothId]);
  if (!row) throw dependencyBlocked();
  return row.voidedAt.toISOString();
}

async function descendants(
  tx: Transaction, actor: Actor, parentId: string, rootId: string, reason: string, cascade: Cascade,
  visited: Set<string>, depth: number,
): Promise<void> {
  // Every mutation on a child first locks this ancestry. With the parent
  // locked, the child set is stable; order siblings for legacy data.
  const { rows: children } = await tx.query<VoidTarget>(`
    SELECT id AS "ticketId", display_code AS code, status, booth_id AS "boothId", cash_amount_cents AS "cashAmountCents"
    FROM carnival.tickets WHERE org_id = $1 AND parent_ticket_id = $2 ORDER BY id LIMIT 257 FOR UPDATE`,
  [actor.orgId, parentId]);
  for (const child of children) {
    if (depth > 64 || visited.size >= 257 || visited.has(child.ticketId) || child.status === "available") {
      throw dependencyBlocked();
    }
    visited.add(child.ticketId);
    await closeFulfillment(tx, actor, child, reason, cascade);
    await descendants(tx, actor, child.ticketId, rootId, reason, cascade, visited, depth + 1);
    // Keep completed play and already-recorded voids intact, but prevent
    // any use of issued bonuses whose play has not completed yet.
    if (child.status === "sold" || child.status === "in_use") {
      await markVoided(tx, actor, child, child.status, reason, 0);
      await stationEvent(tx, actor, child.ticketId, child.boothId, "voided", {
        kind: "parent_void", parentTicketId: parentId, rootTicketId: rootId,
        code: child.code, previousStatus: child.status, status: "voided", reason, refundAmountCents: 0,
      });
      cascade.voidedBonusCodes.push(child.code);
    }
  }
}

/** Caller holds the root lineage and has authorized policy on this target. */
export async function voidWithFulfillment(
  tx: Transaction, actor: Actor, ticket: VoidTarget, previousStatus: VoidStatus, reason: string, refundAmountCents: number,
) {
  const cascade: Cascade = { cancelledClaimIds: [], cancelledKitchenOrderIds: [], voidedBonusCodes: [] };
  const cancelledKitchenOrderId = await closeFulfillment(tx, actor, ticket, reason, cascade);
  if (actor.role === "admin") {
    await descendants(tx, actor, ticket.ticketId, ticket.ticketId, reason, cascade, new Set([ticket.ticketId]), 1);
  }
  const voidedAt = await markVoided(tx, actor, ticket, previousStatus, reason, refundAmountCents);
  await stationEvent(tx, actor, ticket.ticketId, ticket.boothId, "voided", {
    code: ticket.code, previousStatus, status: "voided", reason, cashAmountCents: ticket.cashAmountCents,
    refundAmountCents, cancelledKitchenOrderId, ...cascade,
  });
  return { voidedAt, cancelledKitchenOrderId, ...cascade };
}
