-- Synthetic Phase 2 reconciliation history. No operational HTTP route is needed.
-- Apply once, after the local admin fixture identities and orgs are provisioned.
DO $fixture$
DECLARE
  north uuid;
  south uuid;
  north_actor uuid;
  south_actor uuid;
  north_batch uuid;
  south_batch uuid;
  wheel uuid;
  tea_booth uuid;
  photo uuid;
  south_stage uuid;
  tea uuid;
  photo_entry uuid;
  winner uuid;
  bonus uuid;
  claim uuid;
  t0 timestamptz := '2026-05-23 10:00:00+00';
BEGIN
  IF current_database() <> 'carnival_verify_admin' OR current_user <> 'carnival_test' THEN
    RAISE EXCEPTION 'Admin history fixture is restricted to its disposable database';
  END IF;
  SELECT id INTO STRICT north FROM neon_auth.organization WHERE slug = 'verification-north';
  SELECT id INTO STRICT south FROM neon_auth.organization WHERE slug = 'verification-south';
  SELECT id INTO STRICT north_actor FROM neon_auth."user" WHERE email = 'north-admin@phase2.example.test';
  SELECT id INTO STRICT south_actor FROM neon_auth."user" WHERE email = 'south-admin@phase2.example.test';

  INSERT INTO carnival.booths (org_id, name, type, has_prizes, created_at) VALUES
    (north, 'Fixture Lucky Wheel', 'lucky_wheel', true, t0) RETURNING id INTO wheel;
  INSERT INTO carnival.booths (org_id, name, type, created_at) VALUES
    (north, '=2+3, "Tea Counter"', 'food', t0) RETURNING id INTO tea_booth;
  INSERT INTO carnival.booths (org_id, name, type, created_at) VALUES
    (north, 'Fixture Photo Booth', 'photo', t0) RETURNING id INTO photo;
  INSERT INTO carnival.booths (org_id, name, type, created_at) VALUES
    (south, 'South-Only Ledger Stage', 'game', t0) RETURNING id INTO south_stage;
  INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents, created_at) VALUES
    (north, tea_booth, '@SUM(1,2), "Fixture Tea"', 'drink', 475, t0) RETURNING id INTO tea;
  INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents, created_at) VALUES
    (north, photo, 'Fixture Photo Entry', 'game_entry', 750, t0) RETURNING id INTO photo_entry;
  INSERT INTO carnival.catalog_items (org_id, booth_id, name, category, price_cents, created_at) VALUES
    (south, south_stage, 'South-Only Catalog Entry', 'game_entry', 98765, t0);

  INSERT INTO carnival.ticket_batches (org_id, prefix, start_serial, end_serial, description, created_by, created_at)
  VALUES (north, 'HIST', 1, 8, 'North history / physical stock', north_actor, t0)
  RETURNING id INTO north_batch;
  INSERT INTO carnival.ticket_batches (org_id, prefix, start_serial, end_serial, description, created_by, created_at)
  VALUES (south, 'HIST', 1, 3, 'South-Only Ledger Batch', south_actor, t0)
  RETURNING id INTO south_batch;

  WITH seeded AS (
    INSERT INTO carnival.tickets (org_id, batch_id, prefix, serial_number, updated_at)
    SELECT north, north_batch, 'HIST', s, t0 FROM generate_series(1, 8) s
    UNION ALL
    SELECT south, south_batch, 'HIST', s, t0 FROM generate_series(1, 3) s
    RETURNING org_id, batch_id, id, display_code
  )
  INSERT INTO carnival.ticket_events (org_id, ticket_id, event_type, actor_user_id, metadata, created_at)
  SELECT org_id, id, 'created', CASE WHEN org_id = north THEN north_actor ELSE south_actor END,
         jsonb_build_object('batchId', batch_id, 'displayCode', display_code), t0
  FROM seeded;

  UPDATE carnival.tickets SET
    status = 'sold', buyer_name = 'Mara River', booth_id = wheel,
    sold_by = north_actor, sold_at = t0 + interval '1 minute', cash_amount_cents = 1250
  WHERE org_id = north AND batch_id = north_batch AND serial_number = 1 RETURNING id INTO winner;
  UPDATE carnival.tickets SET status = 'in_use' WHERE id = winner;

  INSERT INTO carnival.prize_claims (org_id, winning_ticket_id, source_booth_id, reward_bonus_booth_id, issued_by, issued_at)
  VALUES (north, winner, wheel, photo, north_actor, t0 + interval '3 minutes') RETURNING id INTO claim;
  UPDATE carnival.tickets SET
    status = 'sold', buyer_name = 'Mara River', booth_id = photo, catalog_item_id = photo_entry,
    sold_by = north_actor, sold_at = t0 + interval '4 minutes', parent_ticket_id = winner, is_prize_ticket = true
  WHERE org_id = north AND batch_id = north_batch AND serial_number = 4 RETURNING id INTO bonus;
  UPDATE carnival.prize_claims SET
    status = 'redeemed', reward_bonus_ticket_id = bonus,
    redeemed_by = north_actor, redeemed_at = t0 + interval '4 minutes'
  WHERE id = claim;
  UPDATE carnival.tickets SET status = 'redeemed', redeemed_by = north_actor, redeemed_at = t0 + interval '5 minutes'
  WHERE id = winner;

  UPDATE carnival.tickets SET
    status = 'sold', buyer_name = '+2+3, "North"', booth_id = tea_booth, catalog_item_id = tea,
    sold_by = north_actor, sold_at = t0 + interval '6 minutes', cash_amount_cents = 475
  WHERE org_id = north AND batch_id = north_batch AND serial_number = 2;
  UPDATE carnival.catalog_items SET price_cents = 600 WHERE id = tea;
  UPDATE carnival.tickets SET
    status = 'sold', buyer_name = 'Rory 100%_Tea', booth_id = tea_booth, catalog_item_id = tea,
    sold_by = north_actor, sold_at = t0 + interval '7 minutes', cash_amount_cents = 600
  WHERE org_id = north AND batch_id = north_batch AND serial_number = 3;

  INSERT INTO carnival.kitchen_orders (org_id, ticket_id, booth_id, buyer_name, catalog_item_id, created_at)
  SELECT t.org_id, t.id, t.booth_id, t.buyer_name, t.catalog_item_id, t.sold_at
  FROM carnival.tickets t WHERE org_id = north AND batch_id = north_batch AND serial_number IN (2, 3);
  UPDATE carnival.kitchen_orders SET status = 'cancelled', completed_at = t0 + interval '8 minutes'
  WHERE ticket_id = (SELECT id FROM carnival.tickets WHERE org_id = north AND batch_id = north_batch AND serial_number = 3);
  UPDATE carnival.tickets SET
    status = 'voided', voided_by = north_actor, voided_at = t0 + interval '8 minutes',
    refund_amount_cents = 250, void_reason = '@Partial refund, "original transaction"'
  WHERE org_id = north AND batch_id = north_batch AND serial_number = 3;
  UPDATE carnival.tickets SET
    status = 'voided', voided_by = north_actor, voided_at = t0 + interval '9 minutes', void_reason = 'Printing error'
  WHERE org_id = north AND batch_id = north_batch AND serial_number = 5;
  UPDATE carnival.tickets SET
    status = 'sold', buyer_name = 'Local Zero Price', booth_id = photo,
    sold_by = north_actor, sold_at = t0 + interval '10 minutes', cash_amount_cents = 0
  WHERE org_id = north AND batch_id = north_batch AND serial_number = 7;

  -- Current price is not the 475 or 600 historically charged for this item.
  UPDATE carnival.catalog_items SET price_cents = 975 WHERE id = tea;

  UPDATE carnival.tickets SET
    status = 'sold', buyer_name = 'Mara River South-Only', booth_id = south_stage,
    sold_by = south_actor, sold_at = t0 + interval '1 minute', cash_amount_cents = 98765
  WHERE org_id = south AND batch_id = south_batch AND serial_number = 1;
  UPDATE carnival.tickets SET status = 'redeemed', redeemed_by = south_actor, redeemed_at = t0 + interval '4 minutes'
  WHERE org_id = south AND batch_id = south_batch AND serial_number = 1;
  UPDATE carnival.tickets SET
    status = 'sold', buyer_name = 'South-Only Ledger Buyer', booth_id = south_stage,
    sold_by = south_actor, sold_at = t0 + interval '2 minutes', cash_amount_cents = 12345
  WHERE org_id = south AND batch_id = south_batch AND serial_number = 2;
  UPDATE carnival.tickets SET
    status = 'voided', voided_by = south_actor, voided_at = t0 + interval '5 minutes',
    refund_amount_cents = 345, void_reason = 'South-Only Ledger Void'
  WHERE org_id = south AND batch_id = south_batch AND serial_number = 2;

  INSERT INTO carnival.ticket_events (org_id, ticket_id, event_type, actor_user_id, booth_id, metadata, created_at)
  SELECT
    t.org_id, t.id, x.event_type::carnival.ticket_event_type,
    CASE WHEN t.org_id = north THEN north_actor ELSE south_actor END, t.booth_id,
    jsonb_strip_nulls(jsonb_build_object(
      'displayCode', t.display_code,
      'buyerName', t.buyer_name,
      'cashAmountCents', CASE WHEN x.event_type = 'sold' THEN t.cash_amount_cents END,
      'isPrizeTicket', CASE WHEN x.event_type IN ('sold', 'booth_assigned') THEN t.is_prize_ticket END,
      'parentTicketId', CASE WHEN x.event_type = 'booth_assigned' THEN t.parent_ticket_id END,
      'prizeClaimId', CASE WHEN x.event_type IN ('prize_issued', 'prize_redeemed') THEN claim END,
      'bonusTicketId', CASE WHEN x.event_type = 'prize_redeemed' THEN bonus END,
      'refundAmountCents', CASE WHEN x.event_type = 'voided' THEN t.refund_amount_cents END,
      'reason', CASE WHEN x.event_type = 'voided' THEN t.void_reason END
    )),
    t0 + x.minute * interval '1 minute'
  FROM (VALUES
    (north, 1, 'sold', 1), (north, 1, 'checked_in', 2), (north, 1, 'prize_issued', 3),
    (north, 1, 'prize_redeemed', 4), (north, 1, 'redeemed', 5),
    (north, 2, 'sold', 6), (north, 2, 'kitchen_ordered', 6),
    (north, 3, 'sold', 7), (north, 3, 'kitchen_ordered', 7),
    (north, 3, 'kitchen_status_changed', 8), (north, 3, 'voided', 8),
    (north, 4, 'booth_assigned', 4), (north, 5, 'voided', 9), (north, 7, 'sold', 10),
    (south, 1, 'sold', 1), (south, 1, 'redeemed', 4),
    (south, 2, 'sold', 2), (south, 2, 'voided', 5), (south, 2, 'note', 6)
  ) AS x(org_id, serial, event_type, minute)
  JOIN carnival.tickets t ON t.org_id = x.org_id AND t.prefix = 'HIST' AND t.serial_number = x.serial
  ORDER BY t.org_id, x.minute, t.serial_number, x.event_type DESC;
END
$fixture$;
