ALTER TABLE carnival.booths ADD COLUMN price_cents integer CHECK (price_cents >= 0);
CREATE TABLE carnival.booth_prize_ranges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  booth_id uuid NOT NULL,
  min_points integer NOT NULL CHECK (min_points >= 0),
  max_points integer NOT NULL CHECK (max_points >= min_points),
  reward_catalog_item_id uuid,
  reward_bonus_booth_id uuid,
  CHECK ((reward_catalog_item_id IS NOT NULL) <> (reward_bonus_booth_id IS NOT NULL)),
  FOREIGN KEY (org_id, booth_id) REFERENCES carnival.booths (org_id, id),
  FOREIGN KEY (org_id, reward_catalog_item_id) REFERENCES carnival.catalog_items (org_id, id),
  FOREIGN KEY (org_id, reward_bonus_booth_id) REFERENCES carnival.booths (org_id, id),
  EXCLUDE USING gist (org_id WITH =, booth_id WITH =, int8range(min_points::bigint, max_points::bigint, '[]') WITH &&)
);
