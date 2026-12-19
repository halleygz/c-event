import "server-only";
import { z } from "zod";
import type { SellerSaleReceipt, SellerVoidReceipt } from "@/lib/seller-contract";
import { permissions, type Actor } from "./authorization";
import type { Transaction } from "./db";
import { withIdempotentMutation, type JsonValue, type MutationResult } from "./idempotency";
import { conflict, OperationError } from "./operation-error";
import { loadStationTicket, lockTicketLineage, requireTicketBooth, stationTicketConflict, ticketRef } from "./station-common";
import { voidWithFulfillment } from "./station-void";
import {
  cents, checkSellerBatch, checkSellerTicket, lockExactSellerTicket, lockNextSellerTicket, printedCode,
  sellerId, sellerSaleBooth, sellerText, type LockedSellerTicket,
} from "./seller-scope";

const saleFields = {
  buyerName: sellerText(160),
  boothId: sellerId,
  catalogItemId: sellerId.optional(),
  cashAmountCents: cents.optional(),
  items: z.array(z.strictObject({ catalogItemId: sellerId, quantity: z.int().min(1).max(1000) })).min(1).max(100).optional(),
};
const saleInput = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("exact"), code: printedCode, ...saleFields }),
  z.strictObject({ mode: z.literal("next"), batchId: sellerId, ...saleFields }),
]);
const voidInput = z.strictObject({
  code: printedCode, reason: sellerText(500), refundAmountCents: cents.default(0),
});

type SaleBooth = Awaited<ReturnType<typeof sellerSaleBooth>>;
type SaleItem = {
  id: string;
  name: string;
  category: "food" | "drink" | "prize" | "game_entry";
  priceCents: number;
  active: boolean;
};

async function getSaleItem(tx: Transaction, actor: Actor, booth: SaleBooth, itemId: string | null) {
  if (!itemId) {
    if (booth.type === "food") throw conflict("FOOD_ITEM_REQUIRED", "Choose an active food or drink item for this booth.");
    return null;
  }
  const { rows: [item] } = await tx.query<SaleItem>(`
    SELECT id, name, category, price_cents AS "priceCents", active
    FROM carnival.catalog_items WHERE org_id = $1 AND booth_id = $2 AND id = $3 FOR SHARE`,
  [actor.orgId, booth.id, itemId]);
  if (!item) throw new OperationError(404, "CATALOG_ITEM_NOT_FOUND", "Catalog item not found at this booth.");
  if (!item.active) throw conflict("INACTIVE_CATALOG_ITEM", "This item is no longer active.");
  const sellable = booth.type === "food"
    ? item.category === "food" || item.category === "drink"
    : item.category === "game_entry";
  if (!sellable) throw conflict("CATALOG_ITEM_NOT_SELLABLE", "This item cannot be sold at the selected booth.");
  return item;
}

type SellerEvent = "sold" | "booth_assigned" | "kitchen_ordered";

async function event(
  tx: Transaction, actor: Actor, ticketId: string, type: SellerEvent, boothId: string | null,
  metadata: Record<string, JsonValue>,
) {
  await tx.query(`
    INSERT INTO carnival.ticket_events (org_id, ticket_id, event_type, actor_user_id, booth_id, metadata, created_at)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp())`,
  [actor.orgId, ticketId, type, actor.userId, boothId, JSON.stringify(metadata)]);
}

/** Only called after locking the target through the ticket scope predicate. */
async function ticketConflict(
  tx: Transaction, actor: Actor, ticket: LockedSellerTicket, code: string, message: string,
) {
  const { rows: [previous] } = await tx.query<{ name: string | null; at: Date | null }>(`
    SELECT u.name, coalesce(t.voided_at, t.redeemed_at, t.sold_at) AS at
    FROM carnival.tickets t
    LEFT JOIN neon_auth."user" u ON u.id = coalesce(t.voided_by, t.redeemed_by, t.sold_by)
    WHERE t.org_id = $1 AND t.id = $2 AND ($3::uuid IS NULL OR t.booth_id IS NULL OR t.booth_id = $3)`,
  [actor.orgId, ticket.ticketId, actor.boothId]);
  return conflict(code, message, {
    code: ticket.code, status: ticket.status,
    ...(previous?.name ? { actorName: previous.name } : {}),
    ...(previous?.at ? { at: previous.at.toISOString() } : {}),
  });
}

export function sellTicket(headers: Headers, body: unknown): Promise<MutationResult<SellerSaleReceipt>> {
  const parsed = saleInput.parse(body);
  const { buyerName, boothId, mode } = parsed;
  const catalogItemId = parsed.catalogItemId ?? null;
  const manualPrice = parsed.cashAmountCents ?? null;
  const payload = {
    ...(parsed.mode === "exact" ? { mode: parsed.mode, code: parsed.code } : { mode: parsed.mode, batchId: parsed.batchId }),
    buyerName, boothId, catalogItemId, cashAmountCents: manualPrice,
    ...(parsed.items ? { items: parsed.items } : {}),
  };
  let booth: SaleBooth | undefined;
  return withIdempotentMutation(headers, permissions.sell, "seller.sale", payload, async (tx, actor) => {
    booth = await sellerSaleBooth(tx, actor, boothId);
    if (parsed.mode === "exact") await checkSellerTicket(tx, actor, parsed.code);
    else await checkSellerBatch(tx, actor, parsed.batchId);
  }, async (tx, actor): Promise<SellerSaleReceipt> => {
    if (!booth) throw new Error("Sale booth scope was not established.");
    if (!booth.active) throw new OperationError(403, "INACTIVE_BOOTH", "Choose an active booth.");
    if (booth.type !== "food" && parsed.items) throw conflict("INVALID_ITEMS", "Food selections require a food booth.");
    const selections = parsed.items ?? [];
    if (new Set(selections.map((entry) => entry.catalogItemId)).size !== selections.length) throw conflict("DUPLICATE_ITEM", "Each item may be selected only once.");
    const lines: { catalogItemId: string; name: string; quantity: number; unitPriceCents: number; category: string }[] = [];
    if (booth.type === "food") {
      for (const entry of selections) {
        const selectedItem = await getSaleItem(tx, actor, booth, entry.catalogItemId);
        if (!selectedItem) throw conflict("FOOD_ITEM_REQUIRED", "Choose food items.");
        lines.push({ catalogItemId: selectedItem.id, name: selectedItem.name, quantity: entry.quantity, unitPriceCents: selectedItem.priceCents, category: selectedItem.category });
      }
      if (lines.filter((line) => line.category === "food").reduce((sum, line) => sum + line.quantity, 0) < 2) throw conflict("FOOD_MINIMUM", "Select at least two food items.");
    }
    const item = booth.type === "food" ? await getSaleItem(tx, actor, booth, lines[0].catalogItemId) : await getSaleItem(tx, actor, booth, catalogItemId);
    const saleCatalogItemId = booth.type === "food" ? item!.id : catalogItemId;
    const cashAmountCents = booth.type === "food" ? lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0) : booth.priceCents;
    if (cashAmountCents == null) throw conflict("BOOTH_PRICE_NOT_CONFIGURED", "Ask an administrator to set this booth price.");
    if (!Number.isSafeInteger(cashAmountCents) || cashAmountCents > 2147483647) throw conflict("TOTAL_TOO_LARGE", "The order total is too large.");
    const ticket = parsed.mode === "exact"
      ? await lockExactSellerTicket(tx, actor, parsed.code)
      : await lockNextSellerTicket(tx, actor, parsed.batchId);
    if (ticket.status !== "available") {
      throw await ticketConflict(tx, actor, ticket, "TICKET_NOT_AVAILABLE", "This ticket is not available for sale.");
    }

    const { rows: [sale] } = await tx.query<{ soldAt: Date }>(`
      UPDATE carnival.tickets
      SET status = 'sold', buyer_name = $3, booth_id = $4, catalog_item_id = $5,
        cash_amount_cents = $6, sold_by = $7, sold_at = clock_timestamp()
      WHERE org_id = $1 AND id = $2 AND status = 'available' AND booth_id IS NULL
      RETURNING sold_at AS "soldAt"`,
    [actor.orgId, ticket.ticketId, buyerName, boothId, saleCatalogItemId, cashAmountCents, actor.userId]);
    if (!sale) throw new Error("Locked ticket was not saleable.");
    await event(tx, actor, ticket.ticketId, "sold", boothId, {
      mode, code: ticket.code, batchId: ticket.batchId, previousStatus: "available", status: "sold",
      buyerName, catalogItemId: saleCatalogItemId, cashAmountCents, items: lines,
    });
    await event(tx, actor, ticket.ticketId, "booth_assigned", boothId, { boothId });

    let kitchenOrderId: string | null = null;
    if (booth.type === "food" && item) {
      const { rows: [order] } = await tx.query<{ id: string }>(`
        INSERT INTO carnival.kitchen_orders (org_id, ticket_id, booth_id, buyer_name, catalog_item_id, quantity, created_at)
        VALUES ($1, $2, $3, $4, $5, 1, clock_timestamp()) RETURNING id`,
      [actor.orgId, ticket.ticketId, boothId, buyerName, item.id]);
      kitchenOrderId = order.id;
      for (const line of lines) await tx.query(`INSERT INTO carnival.kitchen_order_lines (order_id, catalog_item_id, item_name, quantity, unit_price_cents) VALUES ($1, $2, $3, $4, $5)`, [order.id, line.catalogItemId, line.name, line.quantity, line.unitPriceCents]);
      await event(tx, actor, ticket.ticketId, "kitchen_ordered", boothId, {
        orderId: order.id, catalogItemId: item.id, quantity: 1, status: "queued",
      });
    }
    return {
      ticketId: ticket.ticketId, batchId: ticket.batchId, code: ticket.code, serialNumber: ticket.serialNumber,
      status: "sold", buyerName, boothId, boothName: booth.name, catalogItemId: saleCatalogItemId, catalogItemName: item?.name ?? null, items: lines,
      cashAmountCents, soldAt: sale.soldAt.toISOString(), soldByName: actor.name, kitchenOrderId,
    };
  });
}

async function isPrizeLinked(tx: Transaction, actor: Actor, ticket: LockedSellerTicket) {
  if (ticket.isPrizeTicket) return true;
  const { rows: [links] } = await tx.query<{ linked: boolean }>(`
    SELECT EXISTS (SELECT 1 FROM carnival.prize_claims WHERE org_id = $1 AND winning_ticket_id = $2)
      OR EXISTS (SELECT 1 FROM carnival.tickets WHERE org_id = $1 AND parent_ticket_id = $2) AS linked`,
  [actor.orgId, ticket.ticketId]);
  return links.linked;
}

export function voidSellerTicket(headers: Headers, body: unknown): Promise<MutationResult<SellerVoidReceipt>> {
  const input = voidInput.parse(body);
  const { code, reason, refundAmountCents } = input;
  return withIdempotentMutation(headers, permissions.void, "seller.void", input,
    (tx, actor) => checkSellerTicket(tx, actor, code), async (tx, actor): Promise<SellerVoidReceipt> => {
      // Resolve immutable identity, then share the root-before-child
      // protocol with station work (including direct kitchen orders).
      const ref = await ticketRef(tx, actor.orgId, code);
      requireTicketBooth(ref, actor.boothId);
      await lockTicketLineage(tx, actor.orgId, ref.ticketId);
      const ticket = await lockExactSellerTicket(tx, actor, code);
      const previousStatus = ticket.status;
      if (previousStatus === "voided") {
        throw await ticketConflict(tx, actor, ticket, "TICKET_ALREADY_VOIDED", "This ticket has already been voided.");
      }
      if (actor.role !== "admin" && await isPrizeLinked(tx, actor, ticket)) {
        throw conflict("PRIZE_LINKED_TICKET", "This ticket is linked to prize history and cannot be voided here.", {
          code: ticket.code, status: previousStatus,
        });
      }
      if (actor.role !== "admin" && previousStatus !== "available" && previousStatus !== "sold") {
        const history = await loadStationTicket(tx, actor.orgId, ticket.ticketId, actor.boothId, code);
        throw stationTicketConflict(history, "TICKET_NOT_VOIDABLE", "Only unsold or mistakenly sold tickets can be voided here.");
      }
      if (refundAmountCents > (ticket.cashAmountCents ?? 0)) {
        throw conflict("INVALID_REFUND", "The refund cannot exceed the original recorded cash sale.");
      }
      const fulfillment = await voidWithFulfillment(tx, actor, ticket, previousStatus, reason, refundAmountCents);
      return {
        ticketId: ticket.ticketId, code: ticket.code, status: "voided", previousStatus, reason,
        cashAmountCents: ticket.cashAmountCents, refundAmountCents, voidedByName: actor.name, ...fulfillment,
      };
    });
}
