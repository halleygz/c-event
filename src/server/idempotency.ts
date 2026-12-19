import "server-only";
import { createHash } from "node:crypto";
import type { Actor, OperationalRole } from "./authorization";
import { withAuthorizedTransaction } from "./authorization";
import type { Transaction } from "./db";
import { OperationError, conflict } from "./operation-error";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type MutationResult<T> = { data: T; replayed: boolean };

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Authorize even on replay. For booth-scoped operations `authorizeScope` must check
 * current access to the requested target before replay. Thrown errors roll back the receipt.
 */
export async function withIdempotentMutation<T extends JsonValue>(
  headers: Headers,
  allowedRoles: readonly OperationalRole[],
  operation: string,
  input: JsonValue,
  authorizeScope: (tx: Transaction, actor: Actor) => Promise<void>,
  run: (tx: Transaction, actor: Actor) => Promise<T>,
): Promise<MutationResult<T>> {
  const key = headers.get("Idempotency-Key");
  if (!key || !/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
    throw new OperationError(400, "INVALID_IDEMPOTENCY_KEY", "Provide an Idempotency-Key of 8–128 URL-safe characters.");
  }
  const requestHash = createHash("sha256").update(canonical(input)).digest("hex");
  return withAuthorizedTransaction(headers, allowedRoles, async (tx, actor) => {
    const expectedOperator = headers.get("X-Carnival-Operator");
    if (expectedOperator !== null && expectedOperator !== actor.userId) {
      throw conflict("ACTIVE_OPERATOR_CHANGED", "Sign in as the operator who prepared this action before retrying.");
    }
    const expectedOrg = headers.get("X-Carnival-Organization");
    if (expectedOrg !== null && expectedOrg !== actor.orgId) {
      throw conflict("ACTIVE_ORGANIZATION_CHANGED", "Select the organization this action was prepared for before retrying.");
    }
    await authorizeScope(tx, actor);
    const identifiers = [actor.orgId, actor.userId, key];
    const insert = await tx.query(`
      INSERT INTO carnival.mutation_receipts (org_id, actor_user_id, idempotency_key, operation, request_hash)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING 1`,
    [...identifiers, operation, requestHash]);
    if (!insert.rowCount) {
      const { rows: [stored] } = await tx.query<{
        operation: string; request_hash: string; response: T; complete: boolean;
      }>(`SELECT operation, request_hash, response, response IS NOT NULL AS complete
          FROM carnival.mutation_receipts WHERE org_id = $1 AND actor_user_id = $2 AND idempotency_key = $3`,
      identifiers);
      if (!stored || stored.operation !== operation || stored.request_hash !== requestHash) {
        throw conflict("IDEMPOTENCY_KEY_REUSED", "This idempotency key already belongs to a different request.");
      }
      if (!stored.complete) throw new OperationError(503, "RETRY_LATER", "The original result is unavailable; ask a supervisor before retrying.");
      return { data: stored.response, replayed: true };
    }
    const data = await run(tx, actor);
    await tx.query(`UPDATE carnival.mutation_receipts SET response = $4::jsonb
                    WHERE org_id = $1 AND actor_user_id = $2 AND idempotency_key = $3`,
    [...identifiers, JSON.stringify(data)]);
    return { data, replayed: false };
  });
}
