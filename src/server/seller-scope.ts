import "server-only";
import { z } from "zod";
import type { SellerBooth, SellerTicketStatus } from "@/lib/seller-contract";
import type { Actor } from "./authorization";
import type { Transaction } from "./db";
import { conflict, OperationError } from "./operation-error";

export const sellerId = z.uuid().transform((id) => id.toLowerCase());
export const cents = z.int().min(0).max(2_147_483_647);
export const sellerText = (max: number) => z.string().trim().min(1).max(max)
  .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value));
export const printedCode = z.string().trim().max(64).transform((value, ctx) => {
  const parts = /^(?:([A-Za-z0-9]{1,12})-)?([0-9]+)$/.exec(value);
  if (!parts) {
    ctx.addIssue({ code: "custom", message: "Enter the printed ticket code." });
    return z.NEVER;
  }
  const serial = Number(parts[2]);
  if (serial < 1 || serial > 999_999_999) {
    ctx.addIssue({ code: "custom", message: "Enter a serial between 1 and 999999999." });
    return z.NEVER;
  }
  const prefix = parts[1] ? `${parts[1].toUpperCase()}-` : "";
  return `${prefix}${String(serial).padStart(4, "0")}`;
});

export function checkSellerOrganization(headers: Headers, actor: Actor) {
  const expected = headers.get("X-Carnival-Organization");
  if (expected !== null && expected !== actor.orgId) {
    throw conflict("ACTIVE_ORGANIZATION_CHANGED", "Select the organization this request was prepared for.");
  }
}

function wrongBooth(boothId: string, boothName: string) {
  return conflict("WRONG_BOOTH", "This belongs to another booth in this event.", { boothId, boothName });
}

/**
 * Replays still require booth scope, but only new sales require the
 * destination to remain active. Lock the booth so its sale properties hold.
 */
export async function sellerSaleBooth(tx: Transaction, actor: Actor, boothId: string) {
  const { rows: [booth] } = await tx.query<SellerBooth & { active: boolean; priceCents: number | null }>(`
    SELECT id, name, type, active, price_cents AS "priceCents" FROM carnival.booths WHERE org_id = $1 AND id = $2 FOR SHARE`,
  [actor.orgId, boothId]);
  if (!booth) throw new OperationError(404, "BOOTH_NOT_FOUND", "Booth not found.");
  if (actor.boothId && actor.boothId !== booth.id) throw wrongBooth(booth.id, booth.name);
  return booth;
}

export async function checkSellerBatch(tx: Transaction, actor: Actor, batchId: string) {
  const { rowCount } = await tx.query(
    "SELECT 1 FROM carnival.ticket_batches WHERE org_id = $1 AND id = $2", [actor.orgId, batchId]);
  if (!rowCount) throw new OperationError(404, "BATCH_NOT_FOUND", "Ticket batch not found.");
}

/** Identity-only check, including on replay. Never read buyer or transaction data here. */
export async function checkSellerTicket(tx: Transaction, actor: Actor, code: string) {
  const { rows: [ticket] } = await tx.query<{ boothId: string | null; boothName: string | null }>(`
    SELECT b.id AS "boothId", b.name AS "boothName"
    FROM carnival.tickets t
    LEFT JOIN carnival.booths b ON b.org_id = t.org_id AND b.id = t.booth_id
    WHERE t.org_id = $1 AND t.display_code = $2`, [actor.orgId, code]);
  if (!ticket) throw ticketNotFound();
  if (actor.boothId && ticket.boothId && ticket.boothName && ticket.boothId !== actor.boothId) {
    throw wrongBooth(ticket.boothId, ticket.boothName);
  }
}

export function ticketNotFound() {
  return new OperationError(404, "TICKET_NOT_FOUND", "Ticket not found.");
}

export type LockedSellerTicket = {
  ticketId: string;
  batchId: string;
  serialNumber: number;
  code: string;
  status: SellerTicketStatus;
  boothId: string | null;
  cashAmountCents: number | null;
  isPrizeTicket: boolean;
};

const lockFields = `id AS "ticketId", batch_id AS "batchId", serial_number AS "serialNumber",
  display_code AS code, status, booth_id AS "boothId", cash_amount_cents AS "cashAmountCents",
  is_prize_ticket AS "isPrizeTicket"`;

export async function lockExactSellerTicket(tx: Transaction, actor: Actor, code: string) {
  const { rows: [ticket] } = await tx.query<LockedSellerTicket>(`
    SELECT ${lockFields}
    FROM carnival.tickets
    WHERE org_id = $1 AND display_code = $2 AND ($3::uuid IS NULL OR booth_id IS NULL OR booth_id = $3)
    FOR UPDATE`, [actor.orgId, code, actor.boothId]);
  if (ticket) return ticket;
  // A concurrent sale can assign previously unscoped inventory before this
  // lock is obtained. Expose only the newly assigned booth in that case.
  await checkSellerTicket(tx, actor, code);
  throw ticketNotFound();
}

export async function lockNextSellerTicket(tx: Transaction, actor: Actor, batchId: string) {
  const { rows: [ticket] } = await tx.query<LockedSellerTicket>(`
    SELECT ${lockFields}
    FROM carnival.tickets
    WHERE org_id = $1 AND batch_id = $2 AND status = 'available' AND booth_id IS NULL
    ORDER BY serial_number
    LIMIT 1 FOR UPDATE SKIP LOCKED`, [actor.orgId, batchId]);
  if (ticket) return ticket;
  const { rowCount } = await tx.query(`
    SELECT 1 FROM carnival.tickets
    WHERE org_id = $1 AND batch_id = $2 AND status = 'available' AND booth_id IS NULL
    LIMIT 1`, [actor.orgId, batchId]);
  throw rowCount
    ? conflict("BATCH_BUSY", "Available tickets in this batch are temporarily busy. Try again.", { batchId })
    : conflict("BATCH_EXHAUSTED", "No available tickets remain in this batch.", { batchId });
}
