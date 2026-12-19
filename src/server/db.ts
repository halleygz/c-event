import "server-only";
import { Pool, type PoolClient } from "pg";

const shared = globalThis as typeof globalThis & { carnivalPool?: Pool };

export function getPool(): Pool {
  if (!shared.carnivalPool) {
    if (!process.env.DB_URL) throw new Error("DB_URL is required.");
    shared.carnivalPool = new Pool({
      connectionString: process.env.DB_URL,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      max: 10,
    });
    shared.carnivalPool.on("error", () => console.error("An idle database connection failed."));
  }
  return shared.carnivalPool;
}

declare const transactionBrand: unique symbol;
export type Transaction = PoolClient & { readonly [transactionBrand]: true };

export async function withTransaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
  const client = await getPool().connect() as Transaction;
  let discard = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export function sqlState(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}
