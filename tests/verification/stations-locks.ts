import assert from "node:assert/strict";
import { type SQL } from "bun";
import { connectVerificationDb } from "./isolated";
import { waitFor } from "./runner";

const pauses = {
  checkIn: { relation: "tickets", operation: "UPDATE OF status", idColumn: "id", state: "in_use" },
  redemption: { relation: "tickets", operation: "UPDATE OF status", idColumn: "id", state: "redeemed" },
  voidTicket: { relation: "tickets", operation: "UPDATE OF status", idColumn: "id", state: "voided" },
  claim: { relation: "prize_claims", operation: "INSERT", idColumn: "winning_ticket_id", state: "pending" },
  payout: { relation: "prize_claims", operation: "UPDATE OF status", idColumn: "id", state: "redeemed" },
  delivery: { relation: "kitchen_orders", operation: "UPDATE OF status", idColumn: "id", state: "delivered" },
} as const;

export type StationPause = { kind: keyof typeof pauses; id: string; testTarget?: "stations" | "smoke" };

async function assertStationTarget(db: SQL, target: "stations" | "smoke" = "stations") {
  assert.ok(target === "stations" || target === "smoke");
  const [row] = await db`SELECT current_database() AS db, current_user AS role`;
  assert.deepEqual({ ...row }, { db: `carnival_verify_${target}`, role: "carnival_test" });
}

export async function stationBlockedBackend(observer: SQL, blocker: number, label: string) {
  return await waitFor(async () => {
    const [found] = await observer`
      SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>${blocker} AND ${blocker}::int=ANY(pg_blocking_pids(pid))
    `;
    return (found?.pid as number | undefined) ?? null;
  }, label, 2_200);
}

/**
 * Pause a selected row mutation inside its real transaction. The first
 * request must already have taken the row lock and written before the
 * test starts its contender, and the observer must see that contender
 * blocked by a *different* PostgreSQL backend before releasing either.
 *
 * Trigger SQL is disposable fixture-only. Row selection and relation/state
 * names come from the fixed allowlist, not request input.
 */
export async function raceStationWrites<T>(
  observer: SQL, pause: StationPause, first: () => Promise<T>, second: () => Promise<T>,
): Promise<{ first: T; second: T; backends: [number, number] }> {
  const target = pause.testTarget ?? "stations";
  await assertStationTarget(observer, target);
  assert.match(pause.id, /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i);
  const rule = pauses[pause.kind];
  assert.ok(rule, "unknown station pause");
  const holder = await connectVerificationDb(target);
  const started: Promise<T>[] = [];
  let installed = false;
  const launch = (invoke: () => Promise<T>) => {
    const pending = invoke();
    started.push(pending);
    void pending.catch(() => {});
  };
  try {
    await observer.begin(async (tx) => {
      await tx.unsafe(`
        CREATE FUNCTION carnival.verify_station_pause() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF to_jsonb(NEW)->>TG_ARGV[0] = TG_ARGV[1] AND to_jsonb(NEW)->>'status' = TG_ARGV[2] THEN
            PERFORM pg_advisory_xact_lock(994394, 1);
          END IF;
          RETURN NEW;
        END;
        $$;
      `);
      await tx.unsafe(`
        CREATE TRIGGER verify_station_pause AFTER ${rule.operation} ON carnival.${rule.relation}
        FOR EACH ROW EXECUTE FUNCTION carnival.verify_station_pause('${rule.idColumn}','${pause.id}','${rule.state}');
      `);
    });
    installed = true;
    const [onePid, twoPid] = await holder.begin(async (tx) => {
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT pg_advisory_xact_lock(994394, 1)`;
      launch(first);
      const one = await stationBlockedBackend(observer, pid, `first station mutation parked on ${pause.kind}`);
      launch(second);
      const two = await stationBlockedBackend(observer, one, `contender waits on the first ${pause.kind} transaction`);
      assert.notEqual(one, two);
      assert.notEqual(pid, two);
      return [one, two] as const;
    });
    const [one, two] = await Promise.all(started);
    return { first: one, second: two, backends: [onePid, twoPid] };
  } finally {
    await holder.close();
    await Promise.allSettled(started);
    if (installed) {
      await observer.unsafe(`
        DROP TRIGGER verify_station_pause ON carnival.${rule.relation};
        DROP FUNCTION carnival.verify_station_pause();
      `);
    }
  }
}

/** Force SQLSTATE 40001 on receipt completion, after all business writes. */
export async function withStationReceiptFault(db: SQL, key: string, action: () => Promise<void>) {
  await assertStationTarget(db);
  assert.match(key, /^verify-station-rollback-[A-Za-z0-9._:-]{1,85}$/);
  await db.begin(async (tx) => {
    await tx.unsafe(`
      CREATE FUNCTION carnival.verify_station_receipt_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.response IS NOT NULL AND NEW.idempotency_key=TG_ARGV[0] THEN
          RAISE EXCEPTION 'Intentional station receipt fault' USING ERRCODE='40001';
        END IF;
        RETURN NEW;
      END;
      $$;
    `);
    await tx.unsafe(`
      CREATE TRIGGER verify_station_receipt_fault BEFORE UPDATE OF response ON carnival.mutation_receipts
      FOR EACH ROW EXECUTE FUNCTION carnival.verify_station_receipt_fault('${key}');
    `);
  });
  try {
    await action();
  } finally {
    await db.unsafe(`
      DROP TRIGGER verify_station_receipt_fault ON carnival.mutation_receipts;
      DROP FUNCTION carnival.verify_station_receipt_fault();
    `);
  }
}
