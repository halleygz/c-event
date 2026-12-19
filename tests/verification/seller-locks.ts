import assert from "node:assert/strict";
import { type SQL } from "bun";
import { connectVerificationDb } from "./isolated";
import { waitFor } from "./runner";

/** Mark the first sale so a real test trigger can park that particular backend. */
export function parkedBuyer(label: string) {
  return `VERIFY HOLD: ${label}`;
}

/** An observer must be on a third connection, not on the held transaction. */
export function waitForBlockedBy(observer: SQL, blocker: number, label: string) {
  return waitFor(async () => {
    const [row] = await observer`
      SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>${blocker} AND ${blocker}::int = ANY(pg_blocking_pids(pid))
    `;
    return (row?.pid as number | undefined) ?? null;
  }, label, 2_250);
}

async function assertSellerDb(db: SQL) {
  const [row] = await db`SELECT current_database() AS db, current_user AS role`;
  assert.deepEqual({ ...row }, process.env.CARNIVAL_FOOD_VERIFY === "1"
    ? { db: "carnival_food_verify", role: "carnival_local" }
    : { db: "carnival_verify_seller", role: "carnival_test" });
}

/**
 * Pause the first HTTP sale *after PostgreSQL has updated and locked its
 * ticket row*; launch the contender only after pg_blocking_pids proves it
 * has entered the database. A SKIP LOCKED contender should finish while the
 * holder remains locked. Exact and same-key contenders can be observed
 * waiting on the first sale (or return a documented bounded conflict).
 */
export async function withParkedSellerSale<T>(
  observer: SQL,
  first: () => Promise<Response>,
  whileParked: (firstBackend: number, launch: (request: () => Promise<Response>) => Promise<Response>) => Promise<T>,
): Promise<{ first: Response; whileParked: T }> {
  await assertSellerDb(observer);
  const holder = await connectVerificationDb("seller");
  const launched: Promise<Response>[] = [];
  const launch = (request: () => Promise<Response>) => {
    const promise = request();
    launched.push(promise);
    void promise.catch(() => {});
    return promise;
  };
  let installed = false;
  try {
    await observer.unsafe(`
      CREATE FUNCTION carnival.verify_park_seller_sale() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status='available' AND NEW.status='sold' AND NEW.buyer_name LIKE 'VERIFY HOLD:%' THEN
          PERFORM pg_advisory_xact_lock(994386, 1);
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER verify_park_seller_sale AFTER UPDATE OF status ON carnival.tickets
        FOR EACH ROW EXECUTE FUNCTION carnival.verify_park_seller_sale();
    `);
    installed = true;
    const during = await holder.begin(async (tx) => {
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT pg_advisory_xact_lock(994386, 1)`;
      launch(first);
      const backend = await waitForBlockedBy(observer, pid, "first HTTP sale holds a row and waits on the fixture advisory lock");
      assert.notEqual(backend, pid);
      return await whileParked(backend, launch);
    });
    assert.ok(launched[0], "no primary sale was launched");
    return { first: await launched[0], whileParked: during };
  } finally {
    await holder.close();
    await Promise.allSettled(launched);
    if (installed) {
      await observer.unsafe(`
        DROP TRIGGER verify_park_seller_sale ON carnival.tickets;
        DROP FUNCTION carnival.verify_park_seller_sale();
      `);
    }
  }
}

/** Hold every currently available row in a chosen batch on an independent connection. */
export async function withSellerStockLocked<T>(
  org: string, batch: string, whileLocked: (pid: number, count: number) => Promise<T>,
): Promise<T> {
  const db = await connectVerificationDb("seller");
  try {
    return await db.begin(async (tx) => {
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      const locked = await tx`
        SELECT id FROM carnival.tickets WHERE org_id=${org} AND batch_id=${batch} AND status='available'
        ORDER BY serial_number FOR UPDATE
      `;
      assert.ok(locked.length, "the selected test batch already has no available tickets");
      return await whileLocked(pid, locked.length);
    });
  } finally {
    await db.close();
  }
}

/** Reject a bounded HTTP test if it waited for a lock the caller still owns. */
export async function mustFinishWhileLocked<T>(promise: Promise<T>, label: string): Promise<T> {
  const timeout = Symbol("still blocked");
  const result = await Promise.race([promise, Bun.sleep(2_250).then(() => timeout)]);
  if (result === timeout) throw new Error(`The contender did not finish while the lock was held: ${label}`);
  return result as T;
}

export const failFoodReceiptKey = "verify-seller-rollback-food";
export const failVoidReceiptKey = "verify-seller-rollback-void";

/** Inject at the end of the transaction, after ticket/order/audit writes. */
export async function withFailingSellerReceipt(
  db: SQL, key: typeof failFoodReceiptKey | typeof failVoidReceiptKey, action: () => Promise<void>,
) {
  assert.ok(key === failFoodReceiptKey || key === failVoidReceiptKey, "unassigned test receipt key");
  await assertSellerDb(db);
  await db.begin(async (tx) => {
    await tx.unsafe(`
      CREATE FUNCTION carnival.verify_reject_seller_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.response IS NOT NULL AND NEW.idempotency_key = TG_ARGV[0] THEN
          RAISE EXCEPTION 'Intentional verification failure at seller receipt completion' USING ERRCODE='40001';
        END IF;
        RETURN NEW;
      END;
      $$;
    `);
    // The only value interpolated here is the hard-coded URL-safe test key.
    await tx.unsafe(`
      CREATE TRIGGER verify_reject_seller_receipt BEFORE UPDATE OF response ON carnival.mutation_receipts
      FOR EACH ROW EXECUTE FUNCTION carnival.verify_reject_seller_receipt('${key}');
    `);
  });
  try {
    await action();
  } finally {
    await db.unsafe(`
      DROP TRIGGER verify_reject_seller_receipt ON carnival.mutation_receipts;
      DROP FUNCTION carnival.verify_reject_seller_receipt();
    `);
  }
}
