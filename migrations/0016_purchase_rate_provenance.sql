-- Author: Roberto Martin — www.getconnection.us
-- 0016_purchase_rate_provenance (v1.1.0, milestone 3): when its source dates the rate that a purchase recorded. The source and the test-data mark have
-- been there since 0004 and accept the new values without a change; the date had no place. Additive. Forward-only: never edit this file once it has
-- been applied; corrections are new migrations.
--
-- `rate_snapshot_source` from here on: `eltoque`, `manual` or `mock` only when the server verified that it had offered that rate; `personal` when the
-- reader said that it is theirs; `user`, as every rate before this migration, when nobody knows. No existing row is changed or guessed.
--
-- NULL: a personal rate, one of unknown origin, or no rate at all.
ALTER TABLE product_acquisition_versions ADD COLUMN rate_snapshot_observed_at TEXT
  CHECK (
    rate_snapshot_observed_at IS NULL
    OR (strftime('%Y-%m-%dT%H:%M:%fZ', rate_snapshot_observed_at) IS rate_snapshot_observed_at
        AND rate_snapshot_source IS NOT NULL AND rate_snapshot_source NOT IN ('user', 'personal'))
  );
