import "server-only";
import { z } from "zod";
import type {
  ClaimStatus, KitchenStatus, PrizeClaim, PrizeClaims, PrizeDeskOptions, PrizePayoutReceipt, PrizeReward,
} from "@/lib/station-contract";
import type { SellerTicketStatus } from "@/lib/seller-contract";
import { permissions, type Actor } from "./authorization";
import type { Transaction } from "./db";
import { withIdempotentMutation, type MutationResult } from "./idempotency";
import { conflict, OperationError } from "./operation-error";
import { checkSellerBatch, lockNextSellerTicket, printedCode, sellerId } from "./seller-scope";
import {
  activeOrder, buyerLimit, claimConflict, dependencyBlocked, loadStationTicket, lockStationClaim, lockTicketLineage,
  requireTicketBooth, stamp, stationBooth, stationEvent, stationRead, stationSearch, stationTicketConflict, ticketRef,
  wrongStationBooth, type ClaimRow,
} from "./station-common";
import { lockStationOrder } from "./station-orders";

const payoutInput = z.strictObject({ code: printedCode, batchId: sellerId.optional() });

function claimNotFound() {
  return new OperationError(404, "CLAIM_NOT_FOUND", "No prize claim has been issued for this ticket.");
}

async function prizeTicketRef(tx: Transaction, actor: Actor, code: string) {
  const ref = await ticketRef(tx, actor.orgId, code);
  requireTicketBooth(ref, actor.boothId);
  return ref;
}

async function noClaim(tx: Transaction, actor: Actor, code: string) {
  const ref = await prizeTicketRef(tx, actor, code);
  if (ref.boothId && ref.boothName && !(await stationBooth(tx, actor.orgId, ref.boothId)).hasPrizes) {
    throw wrongStationBooth(ref.boothId, ref.boothName);
  }
  throw claimNotFound();
}

export function prizeDeskOptions(headers: Headers): Promise<PrizeDeskOptions> {
  return stationRead(headers, permissions.prize, async (tx, actor) => {
    const { rows: batches } = await tx.query<PrizeDeskOptions["batches"][number]>(`
      SELECT b.id, b.prefix, b.start_serial AS "startSerial", b.end_serial AS "endSerial", b.description,
        count(*)::int AS "availableCount"
      FROM carnival.ticket_batches b JOIN carnival.tickets t ON t.org_id = b.org_id AND t.batch_id = b.id
        AND t.status = 'available' AND t.booth_id IS NULL
      WHERE b.org_id = $1 GROUP BY b.id ORDER BY b.created_at DESC, b.id`, [actor.orgId]);
    return { orgId: actor.orgId, boothId: actor.boothId, batches };
  });
}

type PrizeClaimRow = {
  claimId: string; ticketId: string; code: string; ticketStatus: SellerTicketStatus; buyerName: string;
  boothId: string; boothName: string; status: ClaimStatus; catalogItemId: string | null; rewardName: string | null;
  issuedKind: string | null; currentCategory: string | null;
  bonusBoothId: string | null; bonusBoothName: string | null; bonusTicketId: string | null; bonusCode: string | null;
  kitchenOrderId: string | null; kitchenStatus: KitchenStatus | null; kitchenBoothId: string | null; kitchenBoothName: string | null;
  issuedAt: Date; issuerName: string; actionAt: Date | null; actionActor: string | null;
};

function mapPrizeClaim(row: PrizeClaimRow): PrizeClaim {
  const issued = { actorName: row.issuerName, at: row.issuedAt.toISOString() };
  let reward: PrizeReward;
  if (row.bonusBoothId && row.bonusBoothName) {
    reward = { kind: "bonus", boothId: row.bonusBoothId, boothName: row.bonusBoothName,
      bonusTicketId: row.bonusTicketId, bonusCode: row.bonusCode };
  } else if (row.catalogItemId && row.rewardName !== null) {
    if (!row.kitchenOrderId && (row.issuedKind ? row.issuedKind !== "physical" : row.currentCategory !== "prize")) {
      throw dependencyBlocked();
    }
    reward = row.kitchenOrderId && row.kitchenStatus && row.kitchenBoothId && row.kitchenBoothName
      ? { kind: "food", catalogItemId: row.catalogItemId, name: row.rewardName,
          boothId: row.kitchenBoothId, boothName: row.kitchenBoothName, kitchenOrderId: row.kitchenOrderId, kitchenStatus: row.kitchenStatus }
      : { kind: "physical", catalogItemId: row.catalogItemId, name: row.rewardName };
  } else throw dependencyBlocked();
  return {
    claimId: row.claimId, ticketId: row.ticketId, code: row.code, ticketStatus: row.ticketStatus, buyerName: row.buyerName,
    boothId: row.boothId, boothName: row.boothName, status: row.status, reward, issued,
    lastAction: stamp(row.actionActor, row.actionAt) ?? issued,
  };
}

export function prizeDeskClaims(headers: Headers, params: URLSearchParams): Promise<PrizeClaims> {
  return stationRead(headers, permissions.prize, async (tx, actor) => {
    const { by, q } = stationSearch(params);
    const { rows } = await tx.query<PrizeClaimRow>(`
      SELECT c.id AS "claimId", t.id AS "ticketId", t.display_code AS code, t.status AS "ticketStatus", t.buyer_name AS "buyerName",
        src.id AS "boothId", src.name AS "boothName", c.status, i.id AS "catalogItemId",
        coalesce(issued_event.name, i.name) AS "rewardName", issued_event.kind AS "issuedKind", i.category AS "currentCategory",
        dest.id AS "bonusBoothId", dest.name AS "bonusBoothName",
        bonus.id AS "bonusTicketId", bonus.display_code AS "bonusCode", k.id AS "kitchenOrderId",
        k.status AS "kitchenStatus", pantry.id AS "kitchenBoothId", pantry.name AS "kitchenBoothName",
        c.issued_at AS "issuedAt", issuer.name AS "issuerName",
        CASE WHEN c.status = 'cancelled' THEN cancelled.at ELSE coalesce(c.redeemed_at,c.issued_at) END AS "actionAt",
        CASE WHEN c.status = 'cancelled' THEN cancelled.name ELSE coalesce(payer.name,issuer.name) END AS "actionActor"
      FROM carnival.prize_claims c
      JOIN carnival.tickets t ON t.org_id = c.org_id AND t.id = c.winning_ticket_id AND t.booth_id = c.source_booth_id
      JOIN carnival.booths src ON src.org_id = c.org_id AND src.id = c.source_booth_id
      LEFT JOIN carnival.booths dest ON dest.org_id = c.org_id AND dest.id = c.reward_bonus_booth_id
      LEFT JOIN carnival.tickets bonus ON bonus.org_id = c.org_id AND bonus.id = c.reward_bonus_ticket_id
        AND bonus.parent_ticket_id = t.id AND bonus.booth_id = dest.id
      LEFT JOIN carnival.catalog_items i ON i.org_id = c.org_id AND i.id = c.reward_catalog_item_id
      LEFT JOIN carnival.kitchen_orders k ON k.org_id = c.org_id AND k.prize_claim_id = c.id AND k.ticket_id = t.id
      LEFT JOIN carnival.booths pantry ON pantry.org_id = c.org_id AND pantry.id = k.booth_id
      JOIN neon_auth."user" issuer ON issuer.id = c.issued_by
      LEFT JOIN neon_auth."user" payer ON payer.id = c.redeemed_by
      LEFT JOIN LATERAL (
        SELECT e.metadata->>'rewardName' AS name, e.metadata->>'rewardKind' AS kind FROM carnival.ticket_events e
        WHERE e.org_id = c.org_id AND e.ticket_id = t.id AND e.booth_id = src.id
          AND e.event_type = 'prize_issued' AND e.metadata->>'claimId' = c.id::text ORDER BY e.id DESC LIMIT 1
      ) issued_event ON true
      LEFT JOIN LATERAL (
        SELECT coalesce(e.metadata->>'actorName', u.name) AS name, e.created_at AS at
        FROM carnival.ticket_events e JOIN neon_auth."user" u ON u.id = e.actor_user_id
        WHERE e.org_id = c.org_id AND e.ticket_id = t.id AND e.booth_id = src.id
          AND e.event_type = 'prize_cancelled' AND e.metadata->>'claimId' = c.id::text ORDER BY e.id DESC LIMIT 1
      ) cancelled ON c.status = 'cancelled'
      WHERE c.org_id = $1 AND ($2::uuid IS NULL OR c.source_booth_id = $2)
        AND ${by === "code" ? "t.display_code = $3" : "strpos(lower(t.buyer_name), lower($3)) > 0"}
      ORDER BY t.serial_number, t.prefix LIMIT $4`, [actor.orgId, actor.boothId, q, by === "code" ? 1 : buyerLimit + 1]);
    if (by === "code" && !rows.length) await noClaim(tx, actor, q);
    return { orgId: actor.orgId, claims: rows.slice(0, buyerLimit).map(mapPrizeClaim), hasMore: rows.length > buyerLimit };
  });
}

/** A recorded food issuance must never fall back to a physical payout if its order is missing. */
async function requirePhysicalKind(tx: Transaction, actor: Actor, claim: ClaimRow) {
  const { rows: [item] } = await tx.query<{ kind: string | null; category: string }>(`
    SELECT (
        SELECT e.metadata->>'rewardKind' FROM carnival.ticket_events e
        WHERE e.org_id = $1 AND e.ticket_id = $2 AND e.booth_id = $3
          AND e.event_type = 'prize_issued' AND e.metadata->>'claimId' = $4::uuid::text ORDER BY e.id DESC LIMIT 1
      ) AS kind, i.category FROM carnival.catalog_items i WHERE i.org_id = $1 AND i.id = $5`,
  [actor.orgId, claim.ticketId, claim.boothId, claim.claimId, claim.catalogItemId]);
  if (!item || (item.kind ? item.kind !== "physical" : item.category !== "prize")) throw dependencyBlocked();
}

async function payoutReplayGuard(headers: Headers, data: PrizePayoutReceipt) {
  return stationRead(headers, permissions.prize, async (tx, actor) => {
    const ref = await prizeTicketRef(tx, actor, data.code);
    const lineage = await lockTicketLineage(tx, actor.orgId, ref.ticketId);
    const claim = await lockStationClaim(tx, actor.orgId, ref.ticketId);
    const stale = () => conflict("PAYOUT_NO_LONGER_ACTIONABLE", "This earlier payout can no longer be acted on.", { code: data.code });
    if (lineage.status !== "redeemed" || lineage.ancestorVoided || !claim || claim.status !== "redeemed" || claim.claimId !== data.claimId) throw stale();
    if (data.kitchenOrderId) {
      const order = await lockStationOrder(tx, actor.orgId, ref.ticketId, claim.claimId, data.kitchenOrderId);
      if (!order || !activeOrder(order.status)) throw stale();
    }
    if (data.bonusTicketId) {
      const { rows: [bonus] } = await tx.query<{ status: SellerTicketStatus }>(`
        SELECT status FROM carnival.tickets WHERE org_id = $1 AND id = $2 AND parent_ticket_id = $3 FOR UPDATE`,
      [actor.orgId, data.bonusTicketId, ref.ticketId]);
      if (bonus?.status !== "sold" || claim.bonusTicketId !== data.bonusTicketId) throw stale();
    }
  });
}

export async function prizeDeskPayout(headers: Headers, body: unknown): Promise<MutationResult<PrizePayoutReceipt>> {
  const parsed = payoutInput.parse(body);
  const { code, batchId } = { code: parsed.code, batchId: parsed.batchId ?? null };
  let id: string;
  const result = await withIdempotentMutation(headers, permissions.prize, "prize-desk.payout", { code, batchId },
    async (tx, actor) => { id = (await prizeTicketRef(tx, actor, code)).ticketId; },
    async (tx, actor): Promise<PrizePayoutReceipt> => {
      const lineage = await lockTicketLineage(tx, actor.orgId, id);
      const ticket = await loadStationTicket(tx, actor.orgId, id, actor.boothId, code);
      const claim = await lockStationClaim(tx, actor.orgId, id);
      if (!claim) await noClaim(tx, actor, code);
      if (claim.status !== "pending") throw await claimConflict(tx, actor.orgId, code, claim, "CLAIM_NOT_PENDING");
      if (ticket.status === "voided") throw stationTicketConflict(ticket, "TICKET_VOIDED", "This ticket was voided.");
      if (lineage.ancestorVoided || ticket.status !== "redeemed" || !ticket.buyerName) throw dependencyBlocked();
      const order = await lockStationOrder(tx, actor.orgId, id, claim.claimId);
      const rewardKind = claim.bonusBoothId ? "bonus" : order ? "food" : "physical";

      let bonusTicketId: string | null = null;
      let bonusCode: string | null = null;
      if (claim.bonusBoothId) {
        if (!batchId) throw conflict("BONUS_BATCH_REQUIRED", "Choose a batch for the bonus ticket.");
        if (claim.bonusTicketId || lineage.depth >= 64) throw dependencyBlocked();
        const destination = await stationBooth(tx, actor.orgId, claim.bonusBoothId);
        if (!destination.active || destination.type === "food") {
          throw conflict("REWARD_NOT_AVAILABLE", "The bonus destination is no longer active and eligible.");
        }
        await checkSellerBatch(tx, actor, batchId);
        const next = await lockNextSellerTicket(tx, actor, batchId);
        const changed = await tx.query(`
          UPDATE carnival.tickets SET status = 'sold', sold_at = clock_timestamp(), sold_by = $3, buyer_name = $4,
            booth_id = $5, is_prize_ticket = true, parent_ticket_id = $6
          WHERE org_id = $1 AND id = $2 AND status = 'available' AND booth_id IS NULL`,
        [actor.orgId, next.ticketId, actor.userId, ticket.buyerName, destination.id, id]);
        if (changed.rowCount !== 1) throw dependencyBlocked();
        bonusTicketId = next.ticketId;
        bonusCode = next.code;
        await stationEvent(tx, actor, bonusTicketId, destination.id, "sold", {
          kind: "bonus", claimId: claim.claimId, code: bonusCode, parentTicketId: id, isPrizeTicket: true, cashAmountCents: null,
        });
        await stationEvent(tx, actor, bonusTicketId, destination.id, "booth_assigned", { boothId: destination.id, kind: "bonus" });
      } else {
        if (batchId) throw conflict("BATCH_NOT_APPLICABLE", "A stock batch is only used for bonus rewards.");
        if (!order) await requirePhysicalKind(tx, actor, claim);
        else if (!activeOrder(order.status)) {
          throw conflict("KITCHEN_ORDER_CANCELLED", "The linked kitchen order is closed. Do not authorize its voucher.", {
            orderId: order.orderId, status: order.status,
          });
        }
      }
      const { rows: [paid] } = await tx.query<{ at: Date }>(`
        UPDATE carnival.prize_claims SET status = 'redeemed', redeemed_at = clock_timestamp(), redeemed_by = $3,
          reward_bonus_ticket_id = $4
        WHERE org_id = $1 AND id = $2 AND status = 'pending' RETURNING redeemed_at AS at`,
      [actor.orgId, claim.claimId, actor.userId, bonusTicketId]);
      if (!paid) throw dependencyBlocked();
      await stationEvent(tx, actor, id, claim.boothId, "prize_redeemed", {
        claimId: claim.claimId, previousStatus: "pending", status: "redeemed", rewardKind,
        bonusTicketId, bonusCode, kitchenOrderId: order?.orderId ?? null, kitchenAuthorizationOnly: rewardKind === "food",
      });
      return {
        claimId: claim.claimId, ticketId: id, code, status: "redeemed", rewardKind, bonusTicketId, bonusCode,
        kitchenOrderId: order?.orderId ?? null, actorName: actor.name, at: paid.at.toISOString(),
      };
    });
  // Historical receipts are not instructions to make a handoff. Reject a
  // later-voided/closed result without holding business locks while waiting
  // on the original idempotency reservation.
  if (result.replayed) await payoutReplayGuard(headers, result.data);
  return result;
}
