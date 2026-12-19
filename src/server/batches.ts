import "server-only";
import { z } from "zod";
import { permissions } from "./authorization";
import { sqlState } from "./db";
import { withIdempotentMutation } from "./idempotency";
import { conflict, OperationError } from "./operation-error";

const batchInput = z.strictObject({
  prefix: z.string().trim().regex(/^[A-Za-z0-9]{0,12}$/).transform((prefix) => prefix.toUpperCase()),
  startSerial: z.int().min(1).max(999_999_999),
  endSerial: z.int().min(1).max(999_999_999),
  description: z.string().trim().max(500).nullish(),
});

export async function seedTicketBatch(headers: Headers, input: unknown) {
  const parsed = batchInput.parse(input);
  const { prefix, startSerial, endSerial } = parsed;
  if (endSerial < startSerial || endSerial - startSerial >= 10_000) {
    throw new OperationError(400, "INVALID_RANGE", "Choose a range of 1–10,000 serials with the end at or above the start.");
  }
  const description = parsed.description || null;
  return withIdempotentMutation(headers, permissions.administer, "batch.seed", {
    prefix, startSerial, endSerial, description,
  }, async () => {}, async (tx, actor) => {
    let batchId: string;
    try {
      const result = await tx.query<{ id: string }>(`
        INSERT INTO carnival.ticket_batches (org_id, prefix, start_serial, end_serial, description, created_by)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [actor.orgId, prefix, startSerial, endSerial, description, actor.userId]);
      batchId = result.rows[0].id;
    } catch (error) {
      if (["23505", "23P01"].includes(sqlState(error) ?? "")) {
        throw conflict("BATCH_OVERLAP", "This range overlaps another batch with the same printed prefix.");
      }
      throw error;
    }
    const events = await tx.query(`
      WITH new_tickets AS (
        INSERT INTO carnival.tickets (org_id, batch_id, prefix, serial_number)
        SELECT $1, $2, $3, serial_number FROM generate_series($4::integer, $5::integer) AS numbers(serial_number)
        RETURNING org_id, id, display_code
      )
      INSERT INTO carnival.ticket_events (org_id, ticket_id, event_type, actor_user_id, metadata)
      SELECT org_id, id, 'created', $6::uuid, jsonb_build_object('batchId', $2::uuid, 'displayCode', display_code)
      FROM new_tickets`, [actor.orgId, batchId, prefix, startSerial, endSerial, actor.userId]);
    if (events.rowCount !== endSerial - startSerial + 1) throw new Error("Batch event count did not match the requested range.");
    return { batchId, prefix, startSerial, endSerial, ticketCount: events.rowCount };
  });
}
