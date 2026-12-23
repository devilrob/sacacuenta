-- Author: Roberto Martin — www.getconnection.us
-- 0004_inventory (P05-T01): per-user products with an APPEND-ONLY versioned acquisition basis, exactly ARC-ENT-8
-- (products), ARC-ENT-9 (product_acquisition_versions) and ARC-ENT-10 (product_additional_costs).
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been
-- applied or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 ids,
-- UTC ISO-8601 millisecond `Z` timestamps per ARC-DB-5, `purchased_at` the only `YYYY-MM-DD` date, decimals as TEXT
-- verbatim per ARC-NUM-3/ARC-NUM-8, booleans INTEGER 0|1, enums as TEXT with CHECK, NOT NULL by default, NULL never
-- replaced by an empty string). Mutability classes (ARC-ENT-1(g)) are enforced by the triggers at the end: acquisition
-- versions are APPEND-ONLY (ARC-COST-3/8); products are never deleted (soft delete, ARC-COST-6); additional costs are
-- IMMUTABLE except a one-time `removed_at`. The "not later than today + 1 day" rule for `purchased_at` needs the
-- injected clock and is validated at the entry point, not here (a CHECK cannot read the time).
--
-- Decimal grammars (ARC-NUM-3, plain notation `^(0|[1-9][0-9]*)(\.[0-9]+)?$` with per-kind digit caps). GLOB is not a
-- regex, so each rule is a separate term, as in 0002/0003: (1) no embedded NUL / non-ASCII byte hiding from GLOB;
-- (2) only digits and `.`; (3) at most one `.`; (4) integer-digit cap; (5) no leading zero except `0` alone or `0.x`;
-- (6) with a `.`, 1..cap fractional digits; (7) where the kind is `> 0`, some non-zero digit.

CREATE TABLE products (
  id                TEXT NOT NULL PRIMARY KEY
                    CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  user_id           TEXT NOT NULL REFERENCES users (id),
  -- Trimmed, 1–120 characters. The domain trims every Unicode whitespace; this is the storage backstop.
  name              TEXT NOT NULL
                    CHECK (length(name) BETWEEN 1 AND 120 AND name = trim(name, ' ' || char(9, 10, 11, 12, 13))),
  notes             TEXT CHECK (notes IS NULL OR length(notes) BETWEEN 1 AND 2000),
  -- Stock now, NOT the purchased lot size.
  quantity_on_hand  INTEGER NOT NULL CHECK (quantity_on_hand BETWEEN 0 AND 1000000),
  margin_mode       TEXT NOT NULL CHECK (margin_mode IN ('MARKUP_ON_COST', 'MARGIN_ON_PRICE')),
  -- Percent grammar: ≤ 5 integer digits, ≤ 4 fractional digits, ≥ 0; the range depends on the mode:
  -- MARKUP_ON_COST 0 ≤ p ≤ 10 000, MARGIN_ON_PRICE 0 ≤ p < 100. The integer part is at most 5 digits, so the
  -- INTEGER cast is exact.
  margin_percent    TEXT NOT NULL
                    CHECK (
                      length(CAST(margin_percent AS BLOB)) = length(margin_percent)
                      AND margin_percent NOT GLOB '*[^0-9.]*'
                      AND margin_percent NOT GLOB '*.*.*'
                      AND length(CASE instr(margin_percent, '.') WHEN 0 THEN margin_percent
                                 ELSE substr(margin_percent, 1, instr(margin_percent, '.') - 1) END) BETWEEN 1 AND 5
                      AND (margin_percent = '0' OR margin_percent GLOB '0.*' OR margin_percent GLOB '[1-9]*')
                      AND (instr(margin_percent, '.') = 0 OR length(margin_percent) - instr(margin_percent, '.') BETWEEN 1 AND 4)
                      AND CASE margin_mode
                            WHEN 'MARGIN_ON_PRICE' THEN
                              CAST(CASE instr(margin_percent, '.') WHEN 0 THEN margin_percent
                                   ELSE substr(margin_percent, 1, instr(margin_percent, '.') - 1) END AS INTEGER) < 100
                            ELSE
                              CAST(CASE instr(margin_percent, '.') WHEN 0 THEN margin_percent
                                   ELSE substr(margin_percent, 1, instr(margin_percent, '.') - 1) END AS INTEGER) < 10000
                              OR margin_percent = '10000'
                              OR (margin_percent GLOB '10000.*' AND substr(margin_percent, 7) NOT GLOB '*[^0]*')
                          END
                    ),
  rounding_mode     TEXT NOT NULL CHECK (rounding_mode IN ('HALF_UP', 'HALF_EVEN', 'UP', 'DOWN')),
  -- Rounding-step grammar (CUP): > 0, ≤ 9 integer digits, ≤ 6 fractional digits.
  rounding_step     TEXT NOT NULL
                    CHECK (
                      length(CAST(rounding_step AS BLOB)) = length(rounding_step)
                      AND rounding_step NOT GLOB '*[^0-9.]*'
                      AND rounding_step NOT GLOB '*.*.*'
                      AND length(CASE instr(rounding_step, '.') WHEN 0 THEN rounding_step
                                 ELSE substr(rounding_step, 1, instr(rounding_step, '.') - 1) END) BETWEEN 1 AND 9
                      AND (rounding_step = '0' OR rounding_step GLOB '0.*' OR rounding_step GLOB '[1-9]*')
                      AND (instr(rounding_step, '.') = 0 OR length(rounding_step) - instr(rounding_step, '.') BETWEEN 1 AND 6)
                      AND rounding_step GLOB '*[1-9]*'
                    ),
  created_at        TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at        TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  deleted_at        TEXT CHECK (deleted_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) IS deleted_at)
) STRICT;

-- Ownership access path (ARC-ID-6, ARC-ENT-8 "owner; indexed").
CREATE INDEX products_user_id_idx ON products (user_id);

CREATE TABLE product_acquisition_versions (
  id                          TEXT NOT NULL PRIMARY KEY
                              CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  product_id                  TEXT NOT NULL REFERENCES products (id),
  version                     INTEGER NOT NULL CHECK (version >= 1),
  -- ARC-COST-8: NULL iff version = 1; otherwise the id of version n − 1 of the same product (trigger below).
  supersedes_id               TEXT REFERENCES product_acquisition_versions (id),
  -- Purchase-amount grammar: > 0, ≤ 12 integer digits, ≤ 6 fractional digits; stored verbatim as entered.
  purchase_amount             TEXT NOT NULL
                              CHECK (
                                length(CAST(purchase_amount AS BLOB)) = length(purchase_amount)
                                AND purchase_amount NOT GLOB '*[^0-9.]*'
                                AND purchase_amount NOT GLOB '*.*.*'
                                AND length(CASE instr(purchase_amount, '.') WHEN 0 THEN purchase_amount
                                           ELSE substr(purchase_amount, 1, instr(purchase_amount, '.') - 1) END) BETWEEN 1 AND 12
                                AND (purchase_amount = '0' OR purchase_amount GLOB '0.*' OR purchase_amount GLOB '[1-9]*')
                                AND (instr(purchase_amount, '.') = 0 OR length(purchase_amount) - instr(purchase_amount, '.') BETWEEN 1 AND 6)
                                AND purchase_amount GLOB '*[1-9]*'
                              ),
  -- Registry code (CUP allowed); membership is registry data (ARC-ENT-4), validated at the entry point.
  purchase_currency           TEXT NOT NULL
                              CHECK (purchase_currency GLOB '[A-Z]*' AND purchase_currency NOT GLOB '*[^A-Z0-9]*' AND length(purchase_currency) BETWEEN 3 AND 8),
  amount_basis                TEXT NOT NULL CHECK (amount_basis IN ('PER_UNIT', 'PER_LOT')),
  quantity_purchased          INTEGER NOT NULL CHECK (quantity_purchased BETWEEN 1 AND 1000000),
  purchased_at                TEXT NOT NULL CHECK (strftime('%Y-%m-%d', purchased_at) IS purchased_at),
  -- Acquisition rate snapshot (ARC-COST-5): NULL = unavailable, never zero. Rate grammar when present.
  rate_snapshot_cup_per_unit  TEXT
                              CHECK (
                                rate_snapshot_cup_per_unit IS NULL OR (
                                  length(CAST(rate_snapshot_cup_per_unit AS BLOB)) = length(rate_snapshot_cup_per_unit)
                                  AND rate_snapshot_cup_per_unit NOT GLOB '*[^0-9.]*'
                                  AND rate_snapshot_cup_per_unit NOT GLOB '*.*.*'
                                  AND length(CASE instr(rate_snapshot_cup_per_unit, '.') WHEN 0 THEN rate_snapshot_cup_per_unit
                                             ELSE substr(rate_snapshot_cup_per_unit, 1, instr(rate_snapshot_cup_per_unit, '.') - 1) END) BETWEEN 1 AND 9
                                  AND (rate_snapshot_cup_per_unit = '0' OR rate_snapshot_cup_per_unit GLOB '0.*' OR rate_snapshot_cup_per_unit GLOB '[1-9]*')
                                  AND (instr(rate_snapshot_cup_per_unit, '.') = 0
                                       OR length(rate_snapshot_cup_per_unit) - instr(rate_snapshot_cup_per_unit, '.') BETWEEN 1 AND 6)
                                  AND rate_snapshot_cup_per_unit GLOB '*[1-9]*'
                                )
                              ),
  -- `user` (typed by the user) or the resolved rate's `source`; never an empty string.
  rate_snapshot_source        TEXT CHECK (rate_snapshot_source IS NULL OR length(rate_snapshot_source) >= 1),
  rate_snapshot_is_mock       INTEGER NOT NULL CHECK (rate_snapshot_is_mock IN (0, 1)),
  -- Trimmed, 1–500 characters; NULL iff version = 1.
  correction_reason           TEXT
                              CHECK (
                                correction_reason IS NULL
                                OR (length(correction_reason) BETWEEN 1 AND 500
                                    AND correction_reason = trim(correction_reason, ' ' || char(9, 10, 11, 12, 13)))
                              ),
  created_at                  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  UNIQUE (product_id, version),
  -- Version chain (ARC-COST-8, D-028): version 1 has neither link nor reason; every later version has both.
  CHECK (
    (version = 1 AND supersedes_id IS NULL AND correction_reason IS NULL)
    OR (version > 1 AND supersedes_id IS NOT NULL AND correction_reason IS NOT NULL)
  ),
  -- Snapshot rules (ARC-ENT-9): rate and source are both NULL or both present; a CUP purchase has no snapshot (the
  -- rate is 1 by definition, ARC-COST-9); `is_mock` is 0 when the snapshot is NULL or user-entered.
  CHECK ((rate_snapshot_cup_per_unit IS NULL) = (rate_snapshot_source IS NULL)),
  CHECK (purchase_currency <> 'CUP' OR rate_snapshot_cup_per_unit IS NULL),
  CHECK (rate_snapshot_is_mock = 0 OR (rate_snapshot_source IS NOT NULL AND rate_snapshot_source <> 'user'))
) STRICT;

CREATE TABLE product_additional_costs (
  id          TEXT NOT NULL PRIMARY KEY
              CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  product_id  TEXT NOT NULL REFERENCES products (id),
  -- Trimmed, 1–80 characters (e.g. freight).
  label       TEXT NOT NULL
              CHECK (length(label) BETWEEN 1 AND 80 AND label = trim(label, ' ' || char(9, 10, 11, 12, 13))),
  -- Additional-cost-amount grammar: ≥ 0, ≤ 12 integer digits, ≤ 6 fractional digits; stored verbatim.
  amount      TEXT NOT NULL
              CHECK (
                length(CAST(amount AS BLOB)) = length(amount)
                AND amount NOT GLOB '*[^0-9.]*'
                AND amount NOT GLOB '*.*.*'
                AND length(CASE instr(amount, '.') WHEN 0 THEN amount
                           ELSE substr(amount, 1, instr(amount, '.') - 1) END) BETWEEN 1 AND 12
                AND (amount = '0' OR amount GLOB '0.*' OR amount GLOB '[1-9]*')
                AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') BETWEEN 1 AND 6)
              ),
  currency    TEXT NOT NULL
              CHECK (currency GLOB '[A-Z]*' AND currency NOT GLOB '*[^A-Z0-9]*' AND length(currency) BETWEEN 3 AND 8),
  basis       TEXT NOT NULL CHECK (basis IN ('PER_UNIT', 'PER_LOT')),
  created_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  removed_at  TEXT CHECK (removed_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', removed_at) IS removed_at)
) STRICT;

-- Version n > 1 must supersede version n − 1 of the SAME product (ARC-COST-8). A CHECK cannot read other rows.
CREATE TRIGGER product_acquisition_versions_chain
BEFORE INSERT ON product_acquisition_versions
WHEN NEW.version > 1 AND NOT EXISTS (
  SELECT 1 FROM product_acquisition_versions AS previous
  WHERE previous.id = NEW.supersedes_id AND previous.product_id = NEW.product_id AND previous.version = NEW.version - 1
)
BEGIN
  SELECT RAISE(ABORT, 'product_acquisition_versions chain: version n must supersede version n - 1 of the same product');
END;

CREATE TRIGGER product_acquisition_versions_no_update
BEFORE UPDATE ON product_acquisition_versions
BEGIN
  SELECT RAISE(ABORT, 'product_acquisition_versions is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER product_acquisition_versions_no_delete
BEFORE DELETE ON product_acquisition_versions
BEGIN
  SELECT RAISE(ABORT, 'product_acquisition_versions is append-only: DELETE is not allowed');
END;

-- Products: `id`, `user_id` and `created_at` are IMMUTABLE and `deleted_at` is SET-ONCE (ARC-ENT-8); deletion is
-- soft (ARC-COST-6), so DELETE fails and the acquisition history stays auditable.
CREATE TRIGGER products_immutable_columns
BEFORE UPDATE ON products
WHEN NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT OLD.deleted_at)
BEGIN
  SELECT RAISE(ABORT, 'products: id, user_id and created_at are immutable and deleted_at is set once');
END;

CREATE TRIGGER products_no_delete
BEFORE DELETE ON products
BEGIN
  SELECT RAISE(ABORT, 'products: DELETE is not allowed (soft delete via deleted_at)');
END;

-- Additional costs are never edited ("change = remove + add", ARC-ENT-10): the only UPDATE is the single SET-ONCE
-- transition of `removed_at` from NULL to a timestamp; removed rows stay for audit, so DELETE fails.
CREATE TRIGGER product_additional_costs_remove_once_only
BEFORE UPDATE ON product_additional_costs
WHEN NOT (
  OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL
  AND NEW.id IS OLD.id AND NEW.product_id IS OLD.product_id AND NEW.label IS OLD.label AND NEW.amount IS OLD.amount
  AND NEW.currency IS OLD.currency AND NEW.basis IS OLD.basis AND NEW.created_at IS OLD.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'product_additional_costs is immutable: only a one-time removed_at may be set');
END;

CREATE TRIGGER product_additional_costs_no_delete
BEFORE DELETE ON product_additional_costs
BEGIN
  SELECT RAISE(ABORT, 'product_additional_costs: DELETE is not allowed (removed rows stay for audit)');
END;
