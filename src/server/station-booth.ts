import "server-only";
import { z } from "zod";
import type {
  BoothClaimReceipt, BoothOptions, BoothRewardItem, BoothStation, BoothTicketReceipt, BoothTickets,
} from "@/lib/station-contract";
import type { SellerBooth } from "@/lib/seller-contract";
import { permissions, type Actor } from "./authorization";
import type { Transaction } from "./db";
import { withIdempotentMutation, type MutationResult } from "./idempotency";
import { conflict, OperationError } from "./operation-error";
import { printedCode, sellerId, ticketNotFound } from "./seller-scope";
import {
  buyerLimit, claimConflict, dependencyBlocked, loadStationTicket, lockStationClaim, lockTicketLineage,
  redeemStationTicket, requireTicketBooth, stamp, stationBooth, stationEvent, stationRead, stationSearch,
  stationTicketConflict, stationTicketFields, ticketActionJoins, ticketRef, wrongStationBooth, type StationTicketRow,
} from "./station-common";
import type { ClaimStatus } from "@/lib/station-contract";

const inputTicket = z.strictObject({ boothId: sellerId, code: printedCode });
const inputClaim = z.union([
  inputTicket.extend({ points: z.int().min(0).max(2147483647) }),
  inputTicket.extend({ reward: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("catalog"), catalogItemId: sellerId }),
    z.strictObject({ kind: z.literal("bonus"), boothId: sellerId }),
  ]) }),
]);

async function scopedBooth(tx: Transaction, actor: Actor, boothId: string) {
  const booth = await stationBooth(tx, actor.orgId, boothId);
  if (actor.boothId && actor.boothId !== booth.id) throw wrongStationBooth(booth.id, booth.name);
  return booth;
}

function playable(booth: BoothStation) {
  if (booth.type === "food") throw conflict("BOOTH_NOT_PLAYABLE", "Use the kitchen station for a food booth.");
}

export function boothOptions(headers: Headers): Promise<BoothOptions> {
  return stationRead(headers, permissions.booth, async (tx, actor) => {
    const { rows: booths } = await tx.query<BoothStation>(`
      SELECT id, name, type, has_prizes AS "hasPrizes" FROM carnival.booths
      WHERE org_id = $1 AND active AND type <> 'food' AND ($2::uuid IS NULL OR id = $2)
      ORDER BY lower(name), id`, [actor.orgId, actor.boothId]);
    let catalogItems: BoothRewardItem[] = [];
    let bonusBooths: SellerBooth[] = [];
    if (booths.some((booth) => booth.hasPrizes)) {
      ({ rows: catalogItems } = await tx.query<BoothRewardItem>(`
        SELECT i.id, i.name, i.booth_id AS "boothId", b.name AS "boothName", i.category
        FROM carnival.catalog_items i JOIN carnival.booths b ON b.org_id = i.org_id AND b.id = i.booth_id
        WHERE i.org_id = $1 AND i.active AND b.active
          AND (i.category = 'prize' OR (i.category IN ('drink', 'food') AND b.type = 'food'))
        ORDER BY lower(b.name), lower(i.name), i.id`, [actor.orgId]));
      ({ rows: bonusBooths } = await tx.query<SellerBooth>(`
        SELECT id, name, type FROM carnival.booths
        WHERE org_id = $1 AND active AND type <> 'food' ORDER BY lower(name), id`, [actor.orgId]));
    }
    return { orgId: actor.orgId, boothId: actor.boothId, booths, catalogItems, bonusBooths };
  });
}

export function boothTickets(headers: Headers, params: URLSearchParams): Promise<BoothTickets> {
  return stationRead(headers, permissions.booth, async (tx, actor) => {
    const boothId = sellerId.parse(params.get("boothId"));
    playable(await scopedBooth(tx, actor, boothId));
    const { by, q } = stationSearch(params);
    const { rows } = await tx.query<StationTicketRow & { claimId: string | null; claimStatus: ClaimStatus | null }>(`
      SELECT ${stationTicketFields}, c.id AS "claimId", c.status AS "claimStatus"
      FROM carnival.tickets t LEFT JOIN carnival.booths b ON b.org_id = t.org_id AND b.id = t.booth_id
      LEFT JOIN carnival.prize_claims c ON c.org_id = t.org_id AND c.winning_ticket_id = t.id AND c.source_booth_id = $2
      ${ticketActionJoins}
      WHERE t.org_id = $1 AND (t.booth_id = $2 OR t.booth_id IS NULL)
        AND ${by === "code" ? "t.display_code = $3" : "strpos(lower(t.buyer_name), lower($3)) > 0"}
      ORDER BY t.serial_number, t.prefix LIMIT $4`,
    [actor.orgId, boothId, q, by === "code" ? 1 : buyerLimit + 1]);
    if (by === "code" && !rows.length) {
      requireTicketBooth(await ticketRef(tx, actor.orgId, q), boothId);
      throw ticketNotFound();
    }
    return {
      orgId: actor.orgId, boothId, hasMore: rows.length > buyerLimit,
      tickets: rows.slice(0, buyerLimit).map(({ actionActor, actionAt, ...row }) => ({
        ...row, lastAction: stamp(actionActor, actionAt),
      })),
    };
  });
}

function boothAction(headers: Headers, body: unknown, complete: boolean): Promise<MutationResult<BoothTicketReceipt>> {
  const input = inputTicket.parse(body);
  const { boothId, code } = input;
  let selected: BoothStation & { active: boolean };
  let id: string;
  return withIdempotentMutation(headers, permissions.booth, complete ? "booth.complete" : "booth.check-in", input,
    async (tx, actor) => {
      selected = await scopedBooth(tx, actor, boothId);
      const ref = await ticketRef(tx, actor.orgId, code);
      requireTicketBooth(ref, boothId);
      id = ref.ticketId;
    }, async (tx, actor): Promise<BoothTicketReceipt> => {
      playable(selected);
      if (complete && selected.hasPrizes) throw conflict("SCORE_REQUIRED", "Enter the player's score to complete play.");
      if (!complete && !selected.active) throw new OperationError(403, "INACTIVE_BOOTH", "This booth is inactive.");
      const lineage = await lockTicketLineage(tx, actor.orgId, id);
      const ticket = await loadStationTicket(tx, actor.orgId, id, boothId, code);
      if (ticket.status === "voided") throw stationTicketConflict(ticket, "TICKET_VOIDED", "This ticket was voided.");
      if (lineage.ancestorVoided) throw dependencyBlocked();
      const expectedStatus = complete ? "in_use" : "sold";
      if (ticket.status !== expectedStatus || ticket.boothId !== boothId) {
        throw stationTicketConflict(ticket, complete ? "TICKET_NOT_IN_USE" : "TICKET_NOT_SOLD",
          complete ? "Only an in-use ticket can complete play." : "Only a sold ticket can be accepted.");
      }
      if (complete || !selected.hasPrizes) {
        const action = await redeemStationTicket(tx, actor, id, boothId, expectedStatus, complete ? "no_prize" : "booth_check_in");
        return { ...action, ticketId: id, code, boothId, status: "redeemed" };
      }
      const changed = await tx.query(`
        UPDATE carnival.tickets SET status = 'in_use'
        WHERE org_id = $1 AND id = $2 AND booth_id = $3 AND status = 'sold'`, [actor.orgId, id, boothId]);
      if (changed.rowCount !== 1) throw dependencyBlocked();
      const action = await stationEvent(tx, actor, id, boothId, "checked_in", { previousStatus: "sold", status: "in_use" });
      return { ...action, ticketId: id, code, boothId, status: "in_use" };
    });
}

export const boothCheckIn = (headers: Headers, body: unknown) => boothAction(headers, body, false);
export const boothComplete = (headers: Headers, body: unknown) => boothAction(headers, body, true);

async function claimItem(tx: Transaction, orgId: string, itemId: string) {
  const { rows: [item] } = await tx.query<BoothRewardItem & { active: boolean; eligible: boolean }>(`
    SELECT i.id, i.name, i.booth_id AS "boothId", b.name AS "boothName", i.category, i.active AND b.active AS active,
      (i.category = 'prize' OR (i.category IN ('food', 'drink') AND b.type = 'food')) AS eligible
    FROM carnival.catalog_items i JOIN carnival.booths b ON b.org_id = i.org_id AND b.id = i.booth_id
    WHERE i.org_id = $1 AND i.id = $2 FOR SHARE OF i, b`, [orgId, itemId]);
  if (!item) throw new OperationError(404, "CATALOG_ITEM_NOT_FOUND", "Reward item not found.");
  if (!item.active || !item.eligible) throw conflict("REWARD_NOT_AVAILABLE", "Choose an active eligible reward.");
  return item;
}

export function boothIssueClaim(headers: Headers, body: unknown): Promise<MutationResult<BoothClaimReceipt | (BoothTicketReceipt & { claimId: null; points: number })>> {
  const input = inputClaim.parse(body);
  const { boothId, code } = input;
  let selected: BoothStation & { active: boolean };
  let id: string;
  return withIdempotentMutation(headers, permissions.booth, "booth.claim", input, async (tx, actor) => {
    selected = await scopedBooth(tx, actor, boothId);
    const ref = await ticketRef(tx, actor.orgId, code);
    requireTicketBooth(ref, boothId);
    id = ref.ticketId;
  }, async (tx, actor): Promise<BoothClaimReceipt | (BoothTicketReceipt & { claimId: null; points: number })> => {
    if (!("points" in input)) throw conflict("SCORE_REQUIRED", "Enter the player's score to record a prize.");
    playable(selected);
    const lineage = await lockTicketLineage(tx, actor.orgId, id);
    const ticket = await loadStationTicket(tx, actor.orgId, id, boothId, code);
    if (ticket.status === "voided") throw stationTicketConflict(ticket, "TICKET_VOIDED", "This ticket was voided.");
    if (lineage.ancestorVoided) throw dependencyBlocked();
    const existing = await lockStationClaim(tx, actor.orgId, id);
    if (existing) throw await claimConflict(tx, actor.orgId, code, existing, "CLAIM_ALREADY_ISSUED");
    if (!selected.active) throw new OperationError(403, "INACTIVE_BOOTH", "This booth is inactive.");
    if (!selected.hasPrizes) throw conflict("BOOTH_NOT_PRIZE_ENABLED", "This booth does not issue prizes.");
    if (ticket.status !== "in_use" || ticket.boothId !== boothId || !ticket.buyerName) {
      throw stationTicketConflict(ticket, "TICKET_NOT_IN_USE", "Check in the ticket to start prize-enabled play.");
    }
    let item: Awaited<ReturnType<typeof claimItem>> | null = null;
    let bonusBooth: Awaited<ReturnType<typeof stationBooth>> | null = null;
    {
      const { points } = input;
      const { rows: [range] } = await tx.query<{ rewardCatalogItemId: string | null; rewardBonusBoothId: string | null }>(`
        SELECT reward_catalog_item_id AS "rewardCatalogItemId", reward_bonus_booth_id AS "rewardBonusBoothId" FROM carnival.booth_prize_ranges
        WHERE org_id = $1 AND booth_id = $2 AND min_points <= $3 AND max_points >= $3 FOR SHARE`,
      [actor.orgId, boothId, points]);
      if (!range) {
        await stationEvent(tx, actor, id, boothId, "note", { kind: "game_score", points, rewardCatalogItemId: null, rewardName: null });
        const action = await redeemStationTicket(tx, actor, id, boothId, "in_use", "no_prize", { points });
        return { ...action, ticketId: id, code, boothId, status: "redeemed" as const, claimId: null, points };
      }
      if (range.rewardCatalogItemId) item = await claimItem(tx, actor.orgId, range.rewardCatalogItemId);
      else if (range.rewardBonusBoothId) {
        bonusBooth = await stationBooth(tx, actor.orgId, range.rewardBonusBoothId);
        if (!bonusBooth.active || bonusBooth.type === "food") throw conflict("REWARD_NOT_AVAILABLE", "The bonus booth is unavailable.");
      }
      await stationEvent(tx, actor, id, boothId, "note", { kind: "game_score", points,
        rewardCatalogItemId: item?.id ?? null, rewardBonusBoothId: bonusBooth?.id ?? null,
        rewardName: item?.name ?? bonusBooth?.name ?? null });
    }
    const rewardKind = bonusBooth ? "bonus" : item?.category === "prize" ? "physical" : "food";
    const { rows: [claim] } = await tx.query<{ claimId: string; at: Date }>(`
      INSERT INTO carnival.prize_claims
        (org_id, winning_ticket_id, source_booth_id, reward_catalog_item_id, reward_bonus_booth_id, issued_by, issued_at)
      VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp()) RETURNING id AS "claimId", issued_at AS at`,
    [actor.orgId, id, boothId, item?.id ?? null, bonusBooth?.id ?? null, actor.userId]);
    const { claimId } = claim;
    await stationEvent(tx, actor, id, boothId, "prize_issued", {
      claimId, status: "pending", rewardKind, catalogItemId: item?.id ?? null,
      rewardName: item?.name ?? bonusBooth?.name ?? null, bonusBoothId: bonusBooth?.id ?? null,
    });
    let kitchenOrderId: string | null = null;
    if (item && rewardKind === "food") {
      const { rows: [order] } = await tx.query<{ id: string }>(`
        INSERT INTO carnival.kitchen_orders
          (org_id, ticket_id, booth_id, buyer_name, catalog_item_id, prize_claim_id, quantity, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, 1, clock_timestamp()) RETURNING id`,
      [actor.orgId, id, item.boothId, ticket.buyerName, item.id, claimId]);
      kitchenOrderId = order.id;
      await stationEvent(tx, actor, id, item.boothId, "kitchen_ordered", {
        orderId: order.id, claimId, catalogItemId: item.id, quantity: 1, status: "queued",
      });
    }
    await redeemStationTicket(tx, actor, id, boothId, "in_use", "prize_play", { claimId });
    return {
      ticketId: id, code, boothId, status: "redeemed", claimId, claimStatus: "pending", rewardKind, kitchenOrderId,
      actorName: actor.name, at: claim.at.toISOString(),
    };
  });
}
