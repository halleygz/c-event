-- Carnival operations are isolated from Better Auth's tables and identity management.
CREATE SCHEMA carnival;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;
SET LOCAL search_path TO pg_catalog, public;

ALTER TABLE neon_auth.member ADD CONSTRAINT carnival_membership_unique UNIQUE ("organizationId", "userId");

CREATE TYPE carnival.booth_type AS ENUM ('game', 'lucky_wheel', 'food', 'photo', 'other');
CREATE TYPE carnival.catalog_category AS ENUM ('drink', 'food', 'prize', 'game_entry');
CREATE TYPE carnival.ticket_status AS ENUM ('available', 'sold', 'in_use', 'redeemed', 'voided');
CREATE TYPE carnival.prize_status AS ENUM ('pending', 'redeemed', 'cancelled');
CREATE TYPE carnival.kitchen_status AS ENUM ('queued', 'preparing', 'ready', 'delivered', 'cancelled');
CREATE TYPE carnival.ticket_event_type AS ENUM (
  'created', 'sold', 'booth_assigned', 'checked_in', 'prize_issued', 'prize_redeemed', 'prize_cancelled',
  'kitchen_ordered', 'kitchen_status_changed', 'redeemed', 'voided', 'note'
);

CREATE TABLE carnival.booths (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES neon_auth.organization(id),
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 120),
  type carnival.booth_type NOT NULL,
  has_prizes boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX booths_org_name_idx ON carnival.booths (org_id, lower(name));

-- A user is the Better Auth identity + org membership + this operational profile.
-- No credentials, session state, or application role are stored here.
CREATE TABLE carnival.staff_profiles (
  org_id uuid NOT NULL,
  user_id uuid NOT NULL,
  booth_id uuid,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id),
  FOREIGN KEY (org_id, user_id) REFERENCES neon_auth.member ("organizationId", "userId") ON DELETE CASCADE,
  FOREIGN KEY (org_id, booth_id) REFERENCES carnival.booths (org_id, id)
);
CREATE INDEX staff_profiles_org_booth_idx ON carnival.staff_profiles (org_id, booth_id) WHERE booth_id IS NOT NULL;

CREATE TABLE carnival.catalog_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  booth_id uuid NOT NULL,
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 120),
  category carnival.catalog_category NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, id, booth_id),
  FOREIGN KEY (org_id, booth_id) REFERENCES carnival.booths (org_id, id)
);
CREATE INDEX catalog_items_org_booth_idx ON carnival.catalog_items (org_id, booth_id, active, name);

CREATE TABLE carnival.ticket_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES neon_auth.organization(id),
  prefix text NOT NULL CHECK (prefix ~ '^[A-Z0-9]{0,12}$'),
  start_serial integer NOT NULL CHECK (start_serial > 0),
  end_serial integer NOT NULL CHECK (end_serial BETWEEN start_serial AND 999999999),
  description text CHECK (char_length(description) <= 500),
  created_by uuid NOT NULL REFERENCES neon_auth."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_serial::bigint - start_serial <= 9999),
  UNIQUE (org_id, id, prefix),
  UNIQUE (org_id, prefix, start_serial, end_serial),
  CONSTRAINT ticket_batches_no_overlapping_serials EXCLUDE USING gist (
    org_id WITH =, prefix WITH =, int8range(start_serial::bigint, end_serial::bigint, '[]') WITH &&
  )
);
CREATE INDEX ticket_batches_by_org_created_idx ON carnival.ticket_batches (org_id, created_at, id);

CREATE TABLE carnival.tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  prefix text NOT NULL,
  serial_number integer NOT NULL CHECK (serial_number BETWEEN 1 AND 999999999),
  display_code text GENERATED ALWAYS AS (
    (CASE WHEN prefix = '' THEN '' ELSE prefix || '-' END)
      || lpad(serial_number::text, greatest(4, length(serial_number::text)), '0')
  ) STORED NOT NULL,
  status carnival.ticket_status NOT NULL DEFAULT 'available',
  buyer_name text CHECK (buyer_name = btrim(buyer_name) AND char_length(buyer_name) BETWEEN 1 AND 160),
  booth_id uuid,
  catalog_item_id uuid,
  parent_ticket_id uuid,
  is_prize_ticket boolean NOT NULL DEFAULT false,
  cash_amount_cents integer CHECK (cash_amount_cents >= 0),
  sold_by uuid REFERENCES neon_auth."user"(id),
  sold_at timestamptz,
  redeemed_by uuid REFERENCES neon_auth."user"(id),
  redeemed_at timestamptz,
  voided_by uuid REFERENCES neon_auth."user"(id),
  voided_at timestamptz,
  void_reason text CHECK (void_reason = btrim(void_reason) AND char_length(void_reason) BETWEEN 1 AND 500),
  refund_amount_cents integer NOT NULL DEFAULT 0 CHECK (refund_amount_cents >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, id, booth_id),
  UNIQUE (org_id, id, parent_ticket_id, booth_id),
  UNIQUE (batch_id, serial_number),
  UNIQUE (org_id, display_code),
  FOREIGN KEY (org_id, batch_id, prefix) REFERENCES carnival.ticket_batches (org_id, id, prefix),
  FOREIGN KEY (org_id, booth_id) REFERENCES carnival.booths (org_id, id),
  FOREIGN KEY (org_id, catalog_item_id, booth_id) REFERENCES carnival.catalog_items (org_id, id, booth_id),
  FOREIGN KEY (org_id, parent_ticket_id) REFERENCES carnival.tickets (org_id, id),
  CHECK (catalog_item_id IS NULL OR booth_id IS NOT NULL),
  CHECK (parent_ticket_id IS DISTINCT FROM id AND is_prize_ticket = (parent_ticket_id IS NOT NULL)),
  CHECK ((sold_by IS NOT NULL) = (sold_at IS NOT NULL)),
  CHECK ((sold_at IS NOT NULL) = (booth_id IS NOT NULL)),
  CHECK ((sold_at IS NOT NULL) = (buyer_name IS NOT NULL)),
  CHECK ((cash_amount_cents IS NOT NULL) = (sold_at IS NOT NULL AND NOT is_prize_ticket)),
  CHECK (NOT is_prize_ticket OR sold_at IS NOT NULL),
  CHECK (status NOT IN ('sold', 'in_use', 'redeemed') OR sold_at IS NOT NULL),
  CHECK (status <> 'available' OR sold_at IS NULL),
  CHECK ((redeemed_by IS NOT NULL) = (redeemed_at IS NOT NULL)),
  CHECK (status <> 'redeemed' OR redeemed_at IS NOT NULL),
  CHECK (redeemed_at IS NULL OR (sold_at IS NOT NULL AND status IN ('redeemed', 'voided') AND redeemed_at >= sold_at)),
  CHECK ((voided_at IS NOT NULL) = (status = 'voided')),
  CHECK ((voided_at IS NOT NULL) = (voided_by IS NOT NULL)),
  CHECK ((voided_at IS NOT NULL) = (void_reason IS NOT NULL)),
  CHECK (voided_at IS NULL OR (voided_at >= coalesce(redeemed_at, sold_at, voided_at))),
  CHECK (refund_amount_cents = 0 OR (status = 'voided' AND cash_amount_cents IS NOT NULL AND refund_amount_cents <= cash_amount_cents))
);
CREATE INDEX tickets_org_status_inventory_idx ON carnival.tickets (org_id, status, batch_id, serial_number);
CREATE INDEX tickets_org_booth_status_idx ON carnival.tickets (org_id, booth_id, status);
CREATE INDEX tickets_org_serial_idx ON carnival.tickets (org_id, serial_number);
CREATE INDEX tickets_org_buyer_idx ON carnival.tickets (org_id, lower(buyer_name) text_pattern_ops) WHERE buyer_name IS NOT NULL;
CREATE INDEX tickets_org_parent_idx ON carnival.tickets (org_id, parent_ticket_id) WHERE parent_ticket_id IS NOT NULL;

CREATE TABLE carnival.prize_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  winning_ticket_id uuid NOT NULL,
  source_booth_id uuid NOT NULL,
  reward_catalog_item_id uuid,
  reward_bonus_booth_id uuid,
  reward_bonus_ticket_id uuid,
  status carnival.prize_status NOT NULL DEFAULT 'pending',
  issued_by uuid NOT NULL REFERENCES neon_auth."user"(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  redeemed_by uuid REFERENCES neon_auth."user"(id),
  redeemed_at timestamptz,
  UNIQUE (org_id, winning_ticket_id),
  UNIQUE (org_id, reward_bonus_ticket_id),
  UNIQUE (org_id, id, winning_ticket_id, reward_catalog_item_id),
  FOREIGN KEY (org_id, winning_ticket_id, source_booth_id) REFERENCES carnival.tickets (org_id, id, booth_id),
  FOREIGN KEY (org_id, reward_catalog_item_id) REFERENCES carnival.catalog_items (org_id, id),
  FOREIGN KEY (org_id, reward_bonus_booth_id) REFERENCES carnival.booths (org_id, id),
  FOREIGN KEY (org_id, reward_bonus_ticket_id, winning_ticket_id, reward_bonus_booth_id)
    REFERENCES carnival.tickets (org_id, id, parent_ticket_id, booth_id),
  CHECK ((reward_catalog_item_id IS NOT NULL) <> (reward_bonus_booth_id IS NOT NULL)),
  CHECK (reward_bonus_ticket_id IS NULL OR reward_bonus_booth_id IS NOT NULL),
  CHECK (status <> 'redeemed' OR reward_bonus_booth_id IS NULL OR reward_bonus_ticket_id IS NOT NULL),
  CHECK ((redeemed_by IS NOT NULL) = (status = 'redeemed')),
  CHECK ((redeemed_at IS NOT NULL) = (status = 'redeemed')),
  CHECK (redeemed_at IS NULL OR redeemed_at >= issued_at)
);
CREATE INDEX prize_claims_org_status_idx ON carnival.prize_claims (org_id, status, issued_at);

CREATE TABLE carnival.kitchen_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  booth_id uuid NOT NULL,
  buyer_name text NOT NULL CHECK (buyer_name = btrim(buyer_name) AND char_length(buyer_name) BETWEEN 1 AND 160),
  catalog_item_id uuid NOT NULL,
  prize_claim_id uuid,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  status carnival.kitchen_status NOT NULL DEFAULT 'queued',
  notes text CHECK (char_length(notes) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  -- The same winning ticket can have a direct order and a distinct voucher order.
  UNIQUE NULLS NOT DISTINCT (org_id, ticket_id, prize_claim_id),
  FOREIGN KEY (org_id, ticket_id) REFERENCES carnival.tickets (org_id, id),
  FOREIGN KEY (org_id, catalog_item_id, booth_id) REFERENCES carnival.catalog_items (org_id, id, booth_id),
  FOREIGN KEY (org_id, prize_claim_id, ticket_id, catalog_item_id)
    REFERENCES carnival.prize_claims (org_id, id, winning_ticket_id, reward_catalog_item_id),
  CHECK ((completed_at IS NOT NULL) = (status IN ('delivered', 'cancelled'))),
  CHECK (completed_at IS NULL OR completed_at >= created_at)
);
CREATE INDEX kitchen_orders_org_status_created_idx ON carnival.kitchen_orders (org_id, status, created_at, id);
CREATE INDEX kitchen_orders_org_booth_status_created_idx ON carnival.kitchen_orders (org_id, booth_id, status, created_at, id);

CREATE TABLE carnival.ticket_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  event_type carnival.ticket_event_type NOT NULL,
  actor_user_id uuid NOT NULL REFERENCES neon_auth."user"(id),
  booth_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, ticket_id) REFERENCES carnival.tickets (org_id, id),
  FOREIGN KEY (org_id, booth_id) REFERENCES carnival.booths (org_id, id)
);
CREATE INDEX ticket_events_ticket_timeline_idx ON carnival.ticket_events (org_id, ticket_id, id);
CREATE INDEX ticket_events_org_timeline_idx ON carnival.ticket_events (org_id, id);
CREATE UNIQUE INDEX ticket_events_one_creation_idx ON carnival.ticket_events (org_id, ticket_id) WHERE event_type = 'created';

CREATE TABLE carnival.mutation_receipts (
  org_id uuid NOT NULL REFERENCES neon_auth.organization(id),
  actor_user_id uuid NOT NULL REFERENCES neon_auth."user"(id),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  operation text NOT NULL CHECK (operation ~ '^[a-z][a-z0-9_.:-]{0,79}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, actor_user_id, idempotency_key)
);

CREATE FUNCTION carnival.reject_ticket_event_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'ticket_events is append-only' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER ticket_events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE
  ON carnival.ticket_events FOR EACH STATEMENT EXECUTE FUNCTION carnival.reject_ticket_event_change();
ALTER TABLE carnival.ticket_events ENABLE ALWAYS TRIGGER ticket_events_append_only;

CREATE FUNCTION carnival.protect_ticket_batch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ticket batches cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF ROW(NEW.id, NEW.org_id, NEW.prefix, NEW.start_serial, NEW.end_serial, NEW.created_by, NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id, OLD.org_id, OLD.prefix, OLD.start_serial, OLD.end_serial, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'ticket batch identity and range are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER ticket_batches_protect BEFORE UPDATE OR DELETE ON carnival.ticket_batches
  FOR EACH ROW EXECUTE FUNCTION carnival.protect_ticket_batch();

CREATE FUNCTION carnival.protect_ticket_lifecycle() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'available' OR NOT EXISTS (
      SELECT 1 FROM carnival.ticket_batches b WHERE b.org_id = NEW.org_id AND b.id = NEW.batch_id
        AND NEW.serial_number BETWEEN b.start_serial AND b.end_serial
    ) THEN
      RAISE EXCEPTION 'ticket must start available inside its batch range' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tickets cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF ROW(NEW.id, NEW.org_id, NEW.batch_id, NEW.prefix, NEW.serial_number)
      IS DISTINCT FROM ROW(OLD.id, OLD.org_id, OLD.batch_id, OLD.prefix, OLD.serial_number) OR
      (OLD.sold_at IS NOT NULL AND
        ROW(NEW.sold_at, NEW.sold_by, NEW.buyer_name, NEW.booth_id, NEW.catalog_item_id, NEW.cash_amount_cents, NEW.is_prize_ticket, NEW.parent_ticket_id)
        IS DISTINCT FROM ROW(OLD.sold_at, OLD.sold_by, OLD.buyer_name, OLD.booth_id, OLD.catalog_item_id, OLD.cash_amount_cents, OLD.is_prize_ticket, OLD.parent_ticket_id)) OR
      (OLD.redeemed_at IS NOT NULL AND ROW(NEW.redeemed_at, NEW.redeemed_by) IS DISTINCT FROM ROW(OLD.redeemed_at, OLD.redeemed_by)) OR
      (OLD.status = 'voided' AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'ticket identity and recorded lifecycle facts are immutable' USING ERRCODE = '55000';
  END IF;
  IF (OLD.status <> NEW.status AND NOT CASE OLD.status
    WHEN 'available' THEN NEW.status IN ('sold', 'voided')
    WHEN 'sold' THEN NEW.status IN ('in_use', 'redeemed', 'voided')
    WHEN 'in_use' THEN NEW.status IN ('redeemed', 'voided')
    WHEN 'redeemed' THEN NEW.status = 'voided'
    ELSE false END) OR (OLD.status = 'available' AND NEW.status = 'voided' AND NEW.sold_at IS NOT NULL) OR
      (NEW.status = 'voided' AND NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at) THEN
    RAISE EXCEPTION 'invalid ticket status transition' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at = CASE WHEN OLD.status = 'voided' THEN OLD.updated_at ELSE clock_timestamp() END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tickets_protect BEFORE INSERT OR UPDATE OR DELETE ON carnival.tickets
  FOR EACH ROW EXECUTE FUNCTION carnival.protect_ticket_lifecycle();

CREATE FUNCTION carnival.protect_prize_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'prize claims cannot be deleted' USING ERRCODE = '55000';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'prize claims must start pending' USING ERRCODE = '23514';
    END IF;
  ELSIF (OLD.status <> 'pending' AND NEW IS DISTINCT FROM OLD) OR
      ROW(NEW.id, NEW.org_id, NEW.winning_ticket_id, NEW.source_booth_id, NEW.reward_catalog_item_id, NEW.reward_bonus_booth_id, NEW.issued_by, NEW.issued_at)
      IS DISTINCT FROM ROW(OLD.id, OLD.org_id, OLD.winning_ticket_id, OLD.source_booth_id, OLD.reward_catalog_item_id, OLD.reward_bonus_booth_id, OLD.issued_by, OLD.issued_at) OR
      (OLD.reward_bonus_ticket_id IS NOT NULL AND NEW.reward_bonus_ticket_id IS DISTINCT FROM OLD.reward_bonus_ticket_id) THEN
    RAISE EXCEPTION 'prize claim provenance and final state are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER prize_claims_protect BEFORE INSERT OR UPDATE OR DELETE ON carnival.prize_claims
  FOR EACH ROW EXECUTE FUNCTION carnival.protect_prize_claim();

CREATE FUNCTION carnival.protect_kitchen_order() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'kitchen orders cannot be deleted' USING ERRCODE = '55000';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NOT EXISTS (
      SELECT 1 FROM carnival.catalog_items i JOIN carnival.booths b ON b.org_id = i.org_id AND b.id = i.booth_id
      WHERE i.org_id = NEW.org_id AND i.id = NEW.catalog_item_id AND i.booth_id = NEW.booth_id
        AND i.category IN ('food', 'drink') AND b.type = 'food'
    ) OR (NEW.prize_claim_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM carnival.tickets t WHERE t.org_id = NEW.org_id AND t.id = NEW.ticket_id
        AND t.booth_id = NEW.booth_id AND t.catalog_item_id = NEW.catalog_item_id
    )) THEN
      RAISE EXCEPTION 'order must start queued with a matching food/drink destination' USING ERRCODE = '23514';
    END IF;
  ELSIF ROW(NEW.id, NEW.org_id, NEW.ticket_id, NEW.booth_id, NEW.buyer_name, NEW.catalog_item_id, NEW.prize_claim_id, NEW.quantity, NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id, OLD.org_id, OLD.ticket_id, OLD.booth_id, OLD.buyer_name, OLD.catalog_item_id, OLD.prize_claim_id, OLD.quantity, OLD.created_at)
      OR (OLD.status IN ('delivered', 'cancelled') AND NEW IS DISTINCT FROM OLD)
      OR (NEW.status <> OLD.status AND NOT CASE OLD.status
        WHEN 'queued' THEN NEW.status IN ('preparing', 'cancelled')
        WHEN 'preparing' THEN NEW.status IN ('ready', 'cancelled')
        WHEN 'ready' THEN NEW.status IN ('delivered', 'cancelled')
        ELSE false END) THEN
    RAISE EXCEPTION 'invalid order transition or change to recorded provenance' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER kitchen_orders_protect BEFORE INSERT OR UPDATE OR DELETE ON carnival.kitchen_orders
  FOR EACH ROW EXECUTE FUNCTION carnival.protect_kitchen_order();
