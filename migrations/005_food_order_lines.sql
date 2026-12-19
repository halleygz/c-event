CREATE TABLE carnival.kitchen_order_lines (
  order_id uuid NOT NULL REFERENCES carnival.kitchen_orders(id),
  catalog_item_id uuid NOT NULL,
  item_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (order_id, catalog_item_id)
);

CREATE FUNCTION carnival.protect_kitchen_order_line() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'kitchen order lines are immutable' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM carnival.kitchen_orders k
    JOIN carnival.ticket_events e ON e.org_id = k.org_id AND e.ticket_id = k.ticket_id AND e.event_type = 'sold'
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.metadata->'items') = 'array' THEN e.metadata->'items' ELSE '[]'::jsonb END) AS line
    WHERE k.id = NEW.order_id AND k.prize_claim_id IS NULL
      AND line->>'catalogItemId' = NEW.catalog_item_id::text
      AND line->>'name' = NEW.item_name
      AND line->>'quantity' = NEW.quantity::text
      AND line->>'unitPriceCents' = NEW.unit_price_cents::text
  ) THEN
    RAISE EXCEPTION 'kitchen order line must match its recorded sale' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER kitchen_order_lines_protect BEFORE INSERT OR UPDATE OR DELETE ON carnival.kitchen_order_lines
  FOR EACH ROW EXECUTE FUNCTION carnival.protect_kitchen_order_line();
CREATE TRIGGER kitchen_order_lines_no_truncate BEFORE TRUNCATE ON carnival.kitchen_order_lines
  FOR EACH STATEMENT EXECUTE FUNCTION carnival.reject_ticket_event_change();
