import assert from "node:assert/strict";
import { type SQL } from "bun";
import { type FreshFixtures, batch, signedIn } from "./auth";
import { connectVerificationDb } from "./isolated";
import { expectSqlState, json, opError, waitFor } from "./runner";

type Batch = { batchId: string; prefix: string; startSerial: number; endSerial: number; ticketCount: number };
type Outcome = { replayed: boolean; data: Batch };

async function countBatch(db: SQL, org: string, prefix: string) {
  const [row] = await db`
    SELECT count(DISTINCT b.id)::int AS batches,
           count(DISTINCT t.id)::int AS tickets,
           count(e.id)::int AS events
    FROM carnival.ticket_batches b
    LEFT JOIN carnival.tickets t ON t.org_id=b.org_id AND t.batch_id=b.id
    LEFT JOIN carnival.ticket_events e ON e.org_id=t.org_id AND e.ticket_id=t.id
    WHERE b.org_id=${org} AND b.prefix=${prefix}
  `;
  return { ...row };
}

async function receiptCount(db: SQL, org: string, key: string) {
  const [{ n }] = await db`
    SELECT count(*)::int AS n FROM carnival.mutation_receipts
    WHERE org_id=${org} AND idempotency_key=${key}
  `;
  return n;
}

export async function createAndScopeBatches(db: SQL, fixtures: FreshFixtures) {
  const { org, otherOrg, owner } = fixtures;
  const jar = await signedIn(owner, org);
  const key = "verify-century";
  await opError(await batch(jar, "DENY", "verify-origin", {}, { Origin: null }), 403, "INVALID_ORIGIN");
  await opError(await batch(jar, "DENY", "short"), 400, "INVALID_IDEMPOTENCY_KEY");
  await opError(await batch(jar, "DENY", "verify-invalid-start", { startSerial: 0 }), 400, "INVALID_INPUT");
  await opError(await batch(jar, "DENY", "verify-wrong-order", { startSerial: 5, endSerial: 4 }), 400, "INVALID_RANGE");
  await opError(await batch(jar, "DENY", "verify-oversize", { endSerial: 10_001 }), 400, "INVALID_RANGE");

  const first = await json<Outcome>(await batch(jar, " a ", key, { endSerial: 100 }), 201, "create tickets 1–100");
  assert.equal(first.replayed, false);
  const { batchId, ...rest } = first.data;
  assert.match(batchId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(rest, { prefix: "A", startSerial: 1, endSerial: 100, ticketCount: 100 });
  const events = await db`
    SELECT t.serial_number AS serial, t.status::text AS status, t.display_code AS code,
           e.event_type::text AS event, e.actor_user_id AS actor, e.metadata
    FROM carnival.tickets t
    JOIN carnival.ticket_events e ON e.org_id=t.org_id AND e.ticket_id=t.id
    WHERE t.org_id=${org} AND t.batch_id=${batchId} ORDER BY t.serial_number
  `;
  assert.equal(events.length, 100);
  for (const [i, row] of events.entries()) {
    const code = `A-${String(i + 1).padStart(4, "0")}`;
    assert.deepEqual({ ...row }, {
      serial: i + 1, status: "available", code, event: "created", actor: owner.id,
      metadata: { batchId, displayCode: code },
    });
  }
  const replay = await json<Outcome>(await batch(jar, "A", key, { endSerial: 100 }), 200, "canonical replay");
  assert.deepEqual(replay, { replayed: true, data: first.data });
  await opError(await batch(jar, "A", key, { endSerial: 99 }), 409, "IDEMPOTENCY_KEY_REUSED");
  await opError(await batch(jar, "A", "verify-duplicate", { endSerial: 100 }), 409, "BATCH_OVERLAP");
  await opError(await batch(jar, "A", "verify-overlap", { startSerial: 100, endSerial: 102 }), 409, "BATCH_OVERLAP");
  assert.deepEqual(await countBatch(db, org, "A"), { batches: 1, tickets: 100, events: 100 });
  assert.equal(await receiptCount(db, org, key), 1);
  assert.equal(await receiptCount(db, org, "verify-duplicate"), 0);
  assert.equal(await receiptCount(db, org, "verify-overlap"), 0);

  const [{ response }] = await db`
    SELECT response FROM carnival.mutation_receipts
    WHERE org_id=${org} AND actor_user_id=${owner.id} AND idempotency_key=${key}
  `;
  assert.deepEqual(response, first.data);

  await db`UPDATE carnival.staff_profiles SET active=false WHERE org_id=${org} AND user_id=${owner.id}`;
  try {
    await opError(await batch(jar, "A", key, { endSerial: 100 }), 403, "FORBIDDEN");
  } finally {
    await db`UPDATE carnival.staff_profiles SET active=true WHERE org_id=${org} AND user_id=${owner.id}`;
  }
  await opError(await batch(jar, "A", key, { endSerial: 100 }, { "X-Carnival-Organization": otherOrg }),
    409, "ACTIVE_ORGANIZATION_CHANGED");
  await json(await jar.setActive(otherOrg), 200, "dual member switches organization");
  await opError(await batch(jar, "A", key, { endSerial: 100 }, { "X-Carnival-Organization": org }),
    409, "ACTIVE_ORGANIZATION_CHANGED");
  const second = await json<Outcome>(
    await batch(jar, "A", key, { endSerial: 100 }, { "X-Carnival-Organization": otherOrg }),
    201, "same print range and idempotency key in another authorized org",
  );
  assert.equal(second.replayed, false);
  assert.notEqual(second.data.batchId, batchId);
  assert.deepEqual(await countBatch(db, otherOrg, "A"), { batches: 1, tickets: 100, events: 100 });
  assert.equal(await receiptCount(db, otherOrg, key), 1);
  await json(await jar.setActive(org), 200, "switch to initial org");
  await json(await batch(jar, "A", "verify-adjacent", { startSerial: 101, endSerial: 102 }), 201, "adjacent range");
  await json(await batch(jar, "B", "verify-distinct-print"), 201, "distinct printed prefix");
  const { data: bare } = await json<Outcome>(await batch(jar, "", "verify-bare"), 201, "serial-only print run");
  await opError(await batch(jar, "", "verify-bare-overlap", { startSerial: 3, endSerial: 5 }), 409, "BATCH_OVERLAP");
  const codes = await db<{ display_code: string }[]>`
    SELECT display_code FROM carnival.tickets WHERE batch_id=${bare.batchId} ORDER BY serial_number
  `;
  assert.deepEqual(codes.map((r) => r.display_code), ["0001", "0002", "0003"]);
  const namedAdmin = await signedIn(fixtures.identities.get("admin")!, org);
  await json(await batch(namedAdmin, "ADMIN", key), 201, "different actor can independently use the same key");
  assert.equal(await receiptCount(db, org, key), 2);
}

export async function rawConstraintsAndAudit(db: SQL, fixtures: FreshFixtures) {
  const { org, otherOrg, owner, assigned, outsideBooth } = fixtures;
  const [{ id: batchId }] = await db`
    SELECT id FROM carnival.ticket_batches WHERE org_id=${org} AND prefix='A' AND start_serial=1
  `;
  const [{ id: ticket }] = await db`
    SELECT id FROM carnival.tickets WHERE batch_id=${batchId} AND serial_number=1
  `;
  const events = await db`SELECT * FROM carnival.ticket_events ORDER BY id`;
  assert.ok(events.length >= 100);
  await expectSqlState(() => db`UPDATE carnival.ticket_events SET metadata='{}' WHERE ticket_id=${ticket}`, "55000");
  await expectSqlState(() => db`DELETE FROM carnival.ticket_events WHERE ticket_id=${ticket}`, "55000");
  await expectSqlState(() => db`TRUNCATE TABLE carnival.ticket_events`, "55000");
  assert.deepEqual(await db`SELECT * FROM carnival.ticket_events ORDER BY id`, events);
  const [trigger] = await db`
    SELECT tgenabled FROM pg_trigger WHERE tgrelid='carnival.ticket_events'::regclass AND tgname='ticket_events_append_only'
  `;
  assert.equal(trigger.tgenabled, "A");
  await expectSqlState(() => db`
    INSERT INTO carnival.ticket_events (org_id, ticket_id, event_type, actor_user_id)
    VALUES (${org}, ${ticket}, 'created', ${owner.id})
  `, "23505");
  await expectSqlState(() => db`
    INSERT INTO carnival.ticket_events (org_id, ticket_id, event_type, actor_user_id)
    VALUES (${otherOrg}, ${ticket}, 'note', ${owner.id})
  `, "23503");
  await expectSqlState(() => db`
    INSERT INTO carnival.tickets (org_id, batch_id, prefix, serial_number)
    VALUES (${org}, ${batchId}, 'A', 1)
  `, "23505");
  await expectSqlState(() => db`
    INSERT INTO carnival.tickets (org_id, batch_id, prefix, serial_number)
    VALUES (${org}, ${batchId}, 'A', 101)
  `, "23514");
  await expectSqlState(() => db`
    INSERT INTO carnival.ticket_batches (org_id, prefix, start_serial, end_serial, created_by)
    VALUES (${org}, 'A', 99, 100, ${owner.id})
  `, "23P01");
  await expectSqlState(() => db`
    INSERT INTO carnival.ticket_batches (org_id, prefix, start_serial, end_serial, created_by)
    VALUES (${org}, 'A', 1, 100, ${owner.id})
  `, ["23505", "23P01"]);
  await expectSqlState(() => db`
    INSERT INTO carnival.ticket_batches (org_id, prefix, start_serial, end_serial, created_by)
    VALUES (${org}, 'INVALID', 2, 1, ${owner.id})
  `, "23514");
  await expectSqlState(() => db`
    INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents)
    VALUES (${org}, ${assigned}, 'Underflow', 'game_entry', -1)
  `, "23514");
  await expectSqlState(() => db`
    INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents)
    VALUES (${org}, ${outsideBooth}, 'Cross-Org', 'game_entry', 1)
  `, "23503");
}

export async function prizeAndKitchenConstraints(db: SQL, fixtures: FreshFixtures) {
  const { org, owner, assigned, otherBooth } = fixtures;
  const discard = new Error("Discard SQL-only constraint fixtures");
  await assert.rejects(db.begin(async (tx) => {
    // Create prerequisite records through SQL only, and never commit mock
    // fulfillment history. Phase 1 has no sales, prizes, or kitchen route.
    const [{ id: winner }, { id: food }] = await tx`
      SELECT id FROM carnival.tickets
      WHERE org_id=${org} AND prefix='A' AND serial_number IN (1,2) ORDER BY serial_number
    `;
    await tx`UPDATE carnival.booths SET has_prizes=true WHERE org_id=${org} AND id=${assigned}`;
    const [{ id: tea }] = await tx`
      INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents)
      VALUES (${org}, ${otherBooth}, 'Constraint Test Tea', 'drink', 100) RETURNING id
    `;
    await tx`
      UPDATE carnival.tickets
      SET status='sold', booth_id=${assigned}, buyer_name='Synthetic Prize Fixture',
          sold_by=${owner.id}, sold_at=now(), cash_amount_cents=50
      WHERE id=${winner}
    `;
    await tx`
      UPDATE carnival.tickets
      SET status='sold', booth_id=${otherBooth}, buyer_name='Synthetic Kitchen Fixture',
          catalog_item_id=${tea}, sold_by=${owner.id}, sold_at=now(), cash_amount_cents=100
      WHERE id=${food}
    `;
    const claim = `
      INSERT INTO carnival.prize_claims (org_id, winning_ticket_id, source_booth_id, reward_catalog_item_id, issued_by)
      VALUES ($1, $2, $3, $4, $5) RETURNING status
    `;
    assert.equal((await tx.unsafe(claim, [org, winner, assigned, tea, owner.id]))[0].status, "pending");
    await expectSqlState(() => tx.savepoint(async (sp) =>
      await sp.unsafe(claim, [org, winner, assigned, tea, owner.id])
    ), "23505");
    const order = `
      INSERT INTO carnival.kitchen_orders (org_id, ticket_id, booth_id, buyer_name, catalog_item_id, quantity)
      VALUES ($1, $2, $3, 'Synthetic Kitchen Fixture', $4, $5) RETURNING status
    `;
    await expectSqlState(() => tx.savepoint(async (sp) =>
      await sp.unsafe(order, [org, food, otherBooth, tea, 0])
    ), "23514");
    assert.equal((await tx.unsafe(order, [org, food, otherBooth, tea, 1]))[0].status, "queued");
    await expectSqlState(() => tx.savepoint(async (sp) =>
      await sp.unsafe(order, [org, food, otherBooth, tea, 1])
    ), "23505");
    throw discard;
  }), (error) => error === discard);
  const [after] = await db`
    SELECT (SELECT count(*)::int FROM carnival.prize_claims) AS claims,
           (SELECT count(*)::int FROM carnival.kitchen_orders) AS orders,
           (SELECT count(*)::int FROM carnival.tickets WHERE status<>'available') AS advanced
  `;
  assert.deepEqual({ ...after }, { claims: 0, orders: 0, advanced: 0 });
}

export async function batchRollback(db: SQL, fixtures: FreshFixtures) {
  const { org, owner } = fixtures;
  const jar = await signedIn(owner, org);
  const key = "verify-rollback-events";
  const before = (await db`SELECT count(*)::int AS n FROM carnival.ticket_events`)[0].n;
  await db.unsafe(`
    CREATE FUNCTION carnival.verify_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.metadata->>'displayCode' = 'FAULT-0003' THEN
        RAISE EXCEPTION 'Intentional integration-test failure during third audit insert' USING ERRCODE='40001';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER verify_fail_event BEFORE INSERT ON carnival.ticket_events
      FOR EACH ROW EXECUTE FUNCTION carnival.verify_fail_event();
  `);
  try {
    await opError(await batch(jar, "FAULT", key), 503, "RETRY_LATER");
    assert.deepEqual(await countBatch(db, org, "FAULT"), { batches: 0, tickets: 0, events: 0 });
    assert.equal((await db`SELECT count(*)::int AS n FROM carnival.ticket_events`)[0].n, before);
    assert.equal(await receiptCount(db, org, key), 0);
  } finally {
    await db.unsafe(`
      DROP TRIGGER verify_fail_event ON carnival.ticket_events;
      DROP FUNCTION carnival.verify_fail_event();
    `);
  }
  await json(await batch(jar, "FAULT", key), 201, "same key after rollback");
  assert.deepEqual(await countBatch(db, org, "FAULT"), { batches: 1, tickets: 3, events: 3 });
  assert.equal(await receiptCount(db, org, key), 1);
}

async function racedRequests(
  observer: SQL,
  first: () => Promise<Response>,
  second: () => Promise<Response>,
): Promise<[Response, Response]> {
  const holder = await connectVerificationDb("fresh");
  const started: Promise<Response>[] = [];
  const launch = (request: () => Promise<Response>) => {
    const promise = request();
    started.push(promise);
    void promise.catch(() => {});
  };
  const blocker = async (pid: number) => {
    const [row] = await observer`
      SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))
    `;
    return (row?.pid as number | undefined) ?? null;
  };
  try {
    await holder.begin(async (tx) => {
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT pg_advisory_xact_lock(994381, 1)`;
      launch(first);
      const firstPid = await waitFor(() => blocker(pid), "first HTTP request waiting on held advisory lock", 3_000);
      launch(second);
      const secondPid = await waitFor(() => blocker(firstPid), "second HTTP request waiting on first transaction", 3_000);
      assert.notEqual(firstPid, secondPid, "HTTP mutations did not use separate connections");
    }); // Release the first request only after the second is proven blocked.
    const [one, two] = await Promise.all(started);
    return [one, two];
  } finally {
    await holder.close();
    await Promise.allSettled(started);
  }
}

export async function batchRaces(db: SQL, fixtures: FreshFixtures) {
  const { org, owner } = fixtures;
  const one = await signedIn(owner, org);
  const two = await signedIn(owner, org);
  await db.unsafe(`
    CREATE FUNCTION carnival.verify_hold_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.prefix IN ('RACE', 'SAMEKEY') THEN
        PERFORM pg_advisory_xact_lock(994381, 1);
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER verify_hold_batch AFTER INSERT ON carnival.ticket_batches
      FOR EACH ROW EXECUTE FUNCTION carnival.verify_hold_batch();
  `);
  try {
    const [inserted, conflicted] = await racedRequests(db,
      () => batch(one, "RACE", "verify-race-first"),
      () => batch(two, "RACE", "verify-race-second", { startSerial: 3, endSerial: 5 }));
    await json<Outcome>(inserted, 201, "first overlapping batch wins");
    await opError(conflicted, 409, "BATCH_OVERLAP");
    assert.deepEqual(await countBatch(db, org, "RACE"), { batches: 1, tickets: 3, events: 3 });
    assert.equal(await receiptCount(db, org, "verify-race-first"), 1);
    assert.equal(await receiptCount(db, org, "verify-race-second"), 0);

    const key = "verify-race-same-key";
    const [created, replayed] = await racedRequests(db,
      () => batch(one, "SAMEKEY", key),
      () => batch(two, "SAMEKEY", key));
    const original = await json<Outcome>(created, 201, "first same-key request wins");
    assert.equal(original.replayed, false);
    assert.deepEqual(await json<Outcome>(replayed, 200, "second same-key request replays"),
      { data: original.data, replayed: true });
    assert.deepEqual(await countBatch(db, org, "SAMEKEY"), { batches: 1, tickets: 3, events: 3 });
    assert.equal(await receiptCount(db, org, key), 1);
  } finally {
    await db.unsafe(`
      DROP TRIGGER verify_hold_batch ON carnival.ticket_batches;
      DROP FUNCTION carnival.verify_hold_batch();
    `);
  }
}
