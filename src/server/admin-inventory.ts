import "server-only";
import { z } from "zod";
import { permissions, withAuthorizedTransaction, type Actor } from "./authorization";
import { seedTicketBatch } from "./batches";
import { sqlState, type Transaction } from "./db";
import { withIdempotentMutation } from "./idempotency";
import { conflict, OperationError } from "./operation-error";

export const adminResources = ["booths", "catalog", "staff", "batches", "prize-ranges"] as const;
export const boothTypes = ["game", "lucky_wheel", "food", "photo", "other"] as const;
export const catalogCategories = ["drink", "food", "prize", "game_entry"] as const;
export type AdminResource = (typeof adminResources)[number];
const admin = permissions.administer;
const name = z.string().trim().min(1).max(120);
const optionalPatch = (value: object) => Object.keys(value).length > 0;
const boothFields = { name, type: z.enum(boothTypes), hasPrizes: z.boolean(), active: z.boolean(), priceCents: z.int().min(0).max(2_147_483_647).nullable() };
const catalogFields = {
  boothId: z.uuid(), name, category: z.enum(catalogCategories),
  priceCents: z.int().min(0).max(2_147_483_647), active: z.boolean(),
};
const boothCreate = z.strictObject({ ...boothFields, hasPrizes: z.boolean().default(false), active: z.boolean().default(true), priceCents: boothFields.priceCents.default(null) });
const boothPatch = z.strictObject(boothFields).partial().refine(optionalPatch);
const catalogCreate = z.strictObject({ ...catalogFields, active: z.boolean().default(true) });
const catalogPatch = z.strictObject(catalogFields).partial().refine(optionalPatch);
const batchPatch = z.strictObject({ description: z.string().trim().max(500).nullable() });
const batchRetire = z.strictObject({ reason: z.string().trim().min(1).max(500) });

export type Booth = z.infer<typeof boothCreate> & { id: string };
export type CatalogItem = z.infer<typeof catalogCreate> & { id: string; boothName: string };
export type Batch = {
  id: string; prefix: string; startSerial: number; endSerial: number;
  description: string | null; availableCount: number;
};

export async function listBooths(tx: Transaction, orgId: string) {
  return (await tx.query<Booth>(`
    SELECT id, name, type, has_prizes AS "hasPrizes", active, price_cents AS "priceCents" FROM carnival.booths
    WHERE org_id = $1 ORDER BY lower(name), id`, [orgId])).rows;
}

export function adminBooths(headers: Headers) {
  return withAuthorizedTransaction(headers, admin, async (tx, actor) => ({
    orgId: actor.orgId, rows: await listBooths(tx, actor.orgId),
    ranges: (await tx.query<PrizeRange>(`SELECT id, booth_id AS "boothId", min_points AS "minPoints", max_points AS "maxPoints", reward_catalog_item_id AS "rewardCatalogItemId", reward_bonus_booth_id AS "rewardBonusBoothId" FROM carnival.booth_prize_ranges WHERE org_id = $1 ORDER BY min_points`, [actor.orgId])).rows,
    rewards: (await tx.query<{id: string; name: string; boothName: string}>(`SELECT i.id, i.name, b.name AS "boothName" FROM carnival.catalog_items i JOIN carnival.booths b ON b.org_id = i.org_id AND b.id = i.booth_id WHERE i.org_id = $1 AND i.active AND b.active AND i.category IN ('food', 'drink', 'prize') ORDER BY i.name`, [actor.orgId])).rows,
  }));
}

export function adminCatalog(headers: Headers) {
  return withAuthorizedTransaction(headers, admin, async (tx, actor) => {
    const { rows } = await tx.query<CatalogItem>(`
      SELECT i.id, i.name, i.category, i.price_cents AS "priceCents", i.active,
        b.id AS "boothId", b.name AS "boothName"
      FROM carnival.catalog_items i JOIN carnival.booths b ON b.org_id = i.org_id AND b.id = i.booth_id
      WHERE i.org_id = $1 ORDER BY lower(b.name), lower(i.name), i.id`, [actor.orgId]);
    return { orgId: actor.orgId, rows, booths: await listBooths(tx, actor.orgId) };
  });
}

export function adminBatches(headers: Headers) {
  return withAuthorizedTransaction(headers, admin, async (tx, actor) => {
    const { rows } = await tx.query<Batch>(`
      SELECT b.id, b.prefix, b.start_serial AS "startSerial", b.end_serial AS "endSerial", b.description,
        (SELECT count(*)::int FROM carnival.tickets t WHERE t.org_id = b.org_id
          AND t.batch_id = b.id AND t.status = 'available') AS "availableCount"
      FROM carnival.ticket_batches b WHERE b.org_id = $1
      ORDER BY b.created_at DESC, b.id`, [actor.orgId]);
    return { orgId: actor.orgId, rows };
  });
}

export const batchEdit = (headers: Headers, id: string, body: unknown) => {
  const { description } = batchPatch.parse(body);
  return withIdempotentMutation(headers, admin, "batch.edit", { id, description: description || null },
    (tx, actor) => lockBatch(tx, actor, id), async (tx, actor) => {
      await tx.query("UPDATE carnival.ticket_batches SET description = $3 WHERE org_id = $1 AND id = $2",
        [actor.orgId, id, description || null]);
      return { id, description: description || null };
    });
};

export const retireBatch = (headers: Headers, id: string, body: unknown) => {
  const { reason } = batchRetire.parse(body);
  return withIdempotentMutation(headers, admin, "batch.retire", { id, reason },
    (tx, actor) => lockBatch(tx, actor, id), async (tx, actor) => {
      const result = await tx.query(`
        WITH retired AS (
          UPDATE carnival.tickets SET status = 'voided', voided_by = $3, voided_at = clock_timestamp(), void_reason = $4
          WHERE org_id = $1 AND batch_id = $2 AND status = 'available' RETURNING org_id, id
        )
        INSERT INTO carnival.ticket_events (org_id, ticket_id, event_type, actor_user_id, metadata)
        SELECT org_id, id, 'voided', $3::uuid,
          jsonb_build_object('kind', 'batch_retirement', 'batchId', $2::uuid, 'reason', $4::text, 'refundAmountCents', 0)
        FROM retired`, [actor.orgId, id, actor.userId, reason]);
      return { id, retiredCount: result.rowCount ?? 0 };
    });
};

async function lockBatch(tx: Transaction, actor: Actor, id: string) {
  const result = await tx.query(
    "SELECT 1 FROM carnival.ticket_batches WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE", [actor.orgId, id]);
  if (!result.rowCount) throw new OperationError(404, "BATCH_NOT_FOUND", "Batch not found.");
}

/** Check org scope on every replay, but check active status only for a new assignment. */
export async function scopedBooth(tx: Transaction, actor: Actor, boothId: string) {
  const { rows: [booth] } = await tx.query<{ active: boolean }>(
    "SELECT active FROM carnival.booths WHERE org_id = $1 AND id = $2 FOR SHARE", [actor.orgId, boothId]);
  if (!booth) throw new OperationError(404, "BOOTH_NOT_FOUND", "Booth not found.");
  return booth;
}

const inactiveAssignment = () => conflict("INACTIVE_BOOTH", "Choose an active booth for a new assignment or reactivation.");

async function changeBooth(headers: Headers, id: string | null, body: unknown) {
  const input = id ? boothPatch.parse(body) : boothCreate.parse(body);
  return withIdempotentMutation(headers, admin, id ? "booth.edit" : "booth.create", { id, ...input },
    async (tx, actor) => {
      if (!id) return;
      const result = await tx.query("SELECT 1 FROM carnival.booths WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE",
        [actor.orgId, id]);
      if (!result.rowCount) throw new OperationError(404, "BOOTH_NOT_FOUND", "Booth not found.");
    }, async (tx, actor) => {
      try {
        const result = id
          ? await tx.query<Booth>(`UPDATE carnival.booths SET name = coalesce($3, name), type = coalesce($4, type),
              has_prizes = coalesce($5, has_prizes), active = coalesce($6, active), price_cents = CASE WHEN $8 THEN $7 ELSE price_cents END
              WHERE org_id = $1 AND id = $2 RETURNING id, name, type, has_prizes AS "hasPrizes", active, price_cents AS "priceCents"`,
            [actor.orgId, id, input.name, input.type, input.hasPrizes, input.active, input.priceCents ?? null, "priceCents" in input])
          : await tx.query<Booth>(`INSERT INTO carnival.booths (org_id, name, type, has_prizes, active, price_cents)
              VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, type, has_prizes AS "hasPrizes", active, price_cents AS "priceCents"`,
            [actor.orgId, input.name, input.type, input.hasPrizes, input.active, input.priceCents ?? null]);
        return result.rows[0];
      } catch (error) {
        if (sqlState(error) === "23505") throw conflict("BOOTH_NAME_IN_USE", "This event already has a booth with that name.");
        throw error;
      }
    });
}

async function changeCatalog(headers: Headers, id: string | null, body: unknown) {
  const input = id ? catalogPatch.parse(body) : catalogCreate.parse(body);
  let current: Pick<CatalogItem, "boothId" | "active"> | undefined;
  let selected: Awaited<ReturnType<typeof scopedBooth>> | undefined;
  return withIdempotentMutation(headers, admin, id ? "catalog.edit" : "catalog.create", { id, ...input },
    async (tx, actor) => {
      if (id) {
        const { rows } = await tx.query<NonNullable<typeof current>>(`
          SELECT booth_id AS "boothId", active FROM carnival.catalog_items
          WHERE org_id = $1 AND id = $2 FOR UPDATE`, [actor.orgId, id]);
        current = rows[0];
        if (!current) throw new OperationError(404, "CATALOG_ITEM_NOT_FOUND", "Catalog item not found.");
      }
      const boothId = input.boothId ?? current?.boothId;
      if (boothId) selected = await scopedBooth(tx, actor, boothId);
    }, async (tx, actor) => {
      const moving = current && input.boothId && input.boothId !== current.boothId;
      if (!selected?.active && (!current || moving || (!current.active && input.active))) throw inactiveAssignment();
      if (moving) {
        const used = await tx.query(`SELECT 1 FROM carnival.prize_claims
          WHERE org_id = $1 AND reward_catalog_item_id = $2 LIMIT 1`, [actor.orgId, id]);
        if (used.rowCount) throw conflict("CATALOG_ITEM_REFERENCED", "Create a new item instead of moving an item used in event history.");
      }
      try {
        const fields = `id, name, category, price_cents AS "priceCents", booth_id AS "boothId", active`;
        const result = id
          ? await tx.query<Omit<CatalogItem, "boothName">>(`
              UPDATE carnival.catalog_items SET booth_id = coalesce($3, booth_id), name = coalesce($4, name),
                category = coalesce($5, category), price_cents = coalesce($6, price_cents), active = coalesce($7, active)
              WHERE org_id = $1 AND id = $2 RETURNING ${fields}`,
            [actor.orgId, id, input.boothId, input.name, input.category, input.priceCents, input.active])
          : await tx.query<Omit<CatalogItem, "boothName">>(`
              INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents, active)
              VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${fields}`,
            [actor.orgId, input.boothId, input.name, input.category, input.priceCents, input.active]);
        return result.rows[0];
      } catch (error) {
        if (sqlState(error) === "23503") throw conflict("CATALOG_ITEM_REFERENCED", "Create a new item instead of moving an item used in event history.");
        throw error;
      }
    });
}

type PrizeRange = { id: string; boothId: string; minPoints: number; maxPoints: number; rewardCatalogItemId: string | null; rewardBonusBoothId: string | null };
const rangeInput = z.strictObject({ boothId: z.uuid(), minPoints: z.int().min(0).max(2147483647), maxPoints: z.int().min(0).max(2147483647), prizeName: name }).refine((r) => r.minPoints <= r.maxPoints, { message: "Maximum points must be at least the minimum." });
async function changePrizeRange(headers: Headers, id: string | null, body: unknown) {
  if (id && typeof body === "object" && body !== null && "remove" in body) {
    const input = z.strictObject({ boothId: z.uuid(), remove: z.literal("yes") }).parse(body);
    return withIdempotentMutation(headers, admin, "prize-range.remove", { id, ...input }, async (tx, actor) => {
      await scopedBooth(tx, actor, input.boothId);
    }, async (tx, actor) => {
      const removed = await tx.query("DELETE FROM carnival.booth_prize_ranges WHERE org_id = $1 AND id = $2 AND booth_id = $3 RETURNING id", [actor.orgId, id, input.boothId]);
      if (!removed.rowCount) throw new OperationError(404, "RANGE_NOT_FOUND", "Prize range not found.");
      return { id };
    });
  }
  const input = rangeInput.parse(body);
  return withIdempotentMutation(headers, admin, id ? "prize-range.edit" : "prize-range.create", { id, ...input }, async (tx, actor) => {
    await scopedBooth(tx, actor, input.boothId);
    if (id) {
      const found = await tx.query("SELECT 1 FROM carnival.booth_prize_ranges WHERE org_id = $1 AND id = $2 AND booth_id = $3 FOR UPDATE", [actor.orgId, id, input.boothId]);
      if (!found.rowCount) throw new OperationError(404, "RANGE_NOT_FOUND", "Prize range not found.");
    }
  }, async (tx, actor) => {
    let itemId: string | null = null;
    let bonusId: string | null = null;
    if (id) {
      const { rows: [existing] } = await tx.query<{ itemId: string | null; bonusId: string | null; displayName: string | null }>(`
        SELECT r.reward_catalog_item_id AS "itemId", r.reward_bonus_booth_id AS "bonusId",
          CASE WHEN r.reward_bonus_booth_id IS NOT NULL THEN 'Bonus ticket: ' || b.name ELSE i.name END AS "displayName"
        FROM carnival.booth_prize_ranges r
        LEFT JOIN carnival.catalog_items i ON i.org_id = r.org_id AND i.id = r.reward_catalog_item_id
        LEFT JOIN carnival.booths b ON b.org_id = r.org_id AND b.id = r.reward_bonus_booth_id
        WHERE r.org_id = $1 AND r.id = $2`, [actor.orgId, id]);
      if (existing?.displayName === input.prizeName) {
        itemId = existing.itemId;
        bonusId = existing.bonusId;
      }
    }
    if (!itemId && !bonusId) {
      const { rows: [item] } = await tx.query<{ id: string }>(`
        INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents, active)
        VALUES ($1, $2, $3, 'prize', 0, true) RETURNING id`, [actor.orgId, input.boothId, input.prizeName]);
      itemId = item.id;
    }
    try {
      const result = id ? await tx.query(`UPDATE carnival.booth_prize_ranges SET min_points = $4, max_points = $5, reward_catalog_item_id = $6, reward_bonus_booth_id = $7 WHERE org_id = $1 AND id = $2 AND booth_id = $3 RETURNING id`, [actor.orgId, id, input.boothId, input.minPoints, input.maxPoints, itemId, bonusId]) : await tx.query(`INSERT INTO carnival.booth_prize_ranges (org_id, booth_id, min_points, max_points, reward_catalog_item_id, reward_bonus_booth_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [actor.orgId, input.boothId, input.minPoints, input.maxPoints, itemId, bonusId]);
      return result.rows[0];
    } catch (error) {
      if (sqlState(error) === "23P01") throw conflict("RANGE_OVERLAP", "Point ranges for a booth cannot overlap.");
      throw error;
    }
  });
}

export const inventoryChanges = { booths: changeBooth, catalog: changeCatalog, "prize-ranges": changePrizeRange,
  batches: (headers: Headers, id: string | null, body: unknown) =>
    id ? batchEdit(headers, id, body) : seedTicketBatch(headers, body) };
