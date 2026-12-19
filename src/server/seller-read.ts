import "server-only";
import { z } from "zod";
import type { SellerOptions, SellerTicket, SellerTickets } from "@/lib/seller-contract";
import { permissions, withAuthorizedTransaction } from "./authorization";
import { checkSellerOrganization, checkSellerTicket, printedCode, sellerText, ticketNotFound } from "./seller-scope";

export function sellerOptions(headers: Headers): Promise<SellerOptions> {
  return withAuthorizedTransaction(headers, permissions.sell, async (tx, actor) => {
    checkSellerOrganization(headers, actor);
    const { rows: batches } = await tx.query<SellerOptions["batches"][number]>(`
      SELECT b.id, b.prefix, b.start_serial AS "startSerial", b.end_serial AS "endSerial", b.description,
        count(*)::int AS "availableCount"
      FROM carnival.ticket_batches b
      JOIN carnival.tickets t ON t.org_id = b.org_id AND t.batch_id = b.id
        AND t.status = 'available' AND t.booth_id IS NULL
      WHERE b.org_id = $1 GROUP BY b.id ORDER BY b.created_at DESC, b.id`, [actor.orgId]);
    const { rows: booths } = await tx.query<SellerOptions["booths"][number]>(`
      SELECT id, name, type, price_cents AS "priceCents" FROM carnival.booths
      WHERE org_id = $1 AND active AND ($2::uuid IS NULL OR id = $2)
      ORDER BY lower(name), id`, [actor.orgId, actor.boothId]);
    const { rows: catalogItems } = await tx.query<SellerOptions["catalogItems"][number]>(`
      SELECT i.id, i.booth_id AS "boothId", i.name, i.category, i.price_cents AS "priceCents"
      FROM carnival.catalog_items i
      JOIN carnival.booths b ON b.org_id = i.org_id AND b.id = i.booth_id
      WHERE i.org_id = $1 AND i.active AND b.active AND ($2::uuid IS NULL OR b.id = $2)
        AND ((b.type = 'food' AND i.category IN ('food', 'drink'))
          OR (b.type <> 'food' AND i.category = 'game_entry'))
      ORDER BY lower(b.name), lower(i.name), i.id`, [actor.orgId, actor.boothId]);
    return { orgId: actor.orgId, batches, booths, catalogItems };
  });
}

const modes = z.enum(["code", "buyer"]);
const buyerSearch = sellerText(160);
const maxBuyerHits = 50;
type TicketRow = Omit<SellerTicket, "soldAt" | "redeemedAt" | "voidedAt"> & {
  soldAt: Date | null; redeemedAt: Date | null; voidedAt: Date | null;
};

export function sellerTickets(headers: Headers, params: URLSearchParams): Promise<SellerTickets> {
  return withAuthorizedTransaction(headers, permissions.sell, async (tx, actor) => {
    checkSellerOrganization(headers, actor);
    const by = modes.parse(params.get("by") ?? "code");
    const q = (by === "code" ? printedCode : buyerSearch).parse(params.get("q"));
    const { rows } = await tx.query<TicketRow>(`
      SELECT t.id AS "ticketId", t.batch_id AS "batchId", t.serial_number AS "serialNumber",
        t.display_code AS code, t.status, t.buyer_name AS "buyerName", t.booth_id AS "boothId",
        b.name AS "boothName", i.id AS "catalogItemId", i.name AS "catalogItemName",
        t.is_prize_ticket AS "isPrizeTicket", t.cash_amount_cents AS "cashAmountCents",
        t.sold_at AS "soldAt", t.redeemed_at AS "redeemedAt", t.voided_at AS "voidedAt",
        t.void_reason AS "voidReason", t.refund_amount_cents AS "refundAmountCents",
        k.id AS "kitchenOrderId"
      FROM carnival.tickets t
      LEFT JOIN carnival.booths b ON b.org_id = t.org_id AND b.id = t.booth_id
      LEFT JOIN carnival.catalog_items i ON i.org_id = t.org_id AND i.id = t.catalog_item_id AND i.booth_id = t.booth_id
      LEFT JOIN carnival.kitchen_orders k ON k.org_id = t.org_id AND k.ticket_id = t.id
        AND k.booth_id = t.booth_id AND k.prize_claim_id IS NULL
      WHERE t.org_id = $1 AND ($2::uuid IS NULL OR t.booth_id IS NULL OR t.booth_id = $2)
        AND ${by === "code" ? "t.display_code = $3" : "strpos(lower(t.buyer_name), lower($3)) > 0"}
      ORDER BY t.serial_number, t.prefix
      LIMIT $4`, [actor.orgId, actor.boothId, q, by === "code" ? 1 : maxBuyerHits + 1]);
    if (by === "code" && !rows.length) {
      await checkSellerTicket(tx, actor, q);
      throw ticketNotFound();
    }
    return {
      orgId: actor.orgId,
      tickets: rows.slice(0, maxBuyerHits).map((row) => ({
        ...row,
        soldAt: row.soldAt?.toISOString() ?? null,
        redeemedAt: row.redeemedAt?.toISOString() ?? null,
        voidedAt: row.voidedAt?.toISOString() ?? null,
      })),
      hasMore: rows.length > maxBuyerHits,
    };
  });
}
