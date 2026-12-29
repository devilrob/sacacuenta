-- Author: Roberto Martin — www.getconnection.us
-- 0013_provider_sync_state (v1.1.0): gives every synchronization an identity, so that "this value was in the last valid answer" is a stored fact and
-- never a comparison of clocks. Additive. Forward-only: never edit this file once it has been applied; corrections are new migrations.

-- The synchronization whose answer gave the stored value. NULL in rows written before this migration: they are last known values until the next answer.
ALTER TABLE provider_instruments ADD COLUMN sync_id TEXT CHECK (sync_id IS NULL OR length(sync_id) = 36);

-- One MUTABLE row per provider. `provider_health` stays the append-only history; this row is the present state, and the only one that decides prices.
CREATE TABLE provider_sync_state (
  provider       TEXT NOT NULL PRIMARY KEY CHECK (provider IN ('eltoque')),
  -- The synchronization started last. PENDING is written BEFORE the request: if it is still there with nobody waiting for the answer, that
  -- synchronization was interrupted or its result could not be stored, and no stored value counts as current.
  attempt_id     TEXT CHECK (attempt_id IS NULL OR length(attempt_id) = 36),
  attempt_at     TEXT CHECK (attempt_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', attempt_at) IS attempt_at),
  outcome        TEXT CHECK (outcome IS NULL OR outcome IN ('PENDING', 'SUCCESS', 'FAILURE')),
  error_category TEXT CHECK (error_category IS NULL OR error_category IN ('ProviderUnavailable', 'ProviderTimeout', 'ProviderAuthFailed', 'ProviderRateLimited', 'ProviderInvalidResponse')),
  -- The synchronization whose values are current. A failure clears it.
  current_id     TEXT CHECK (current_id IS NULL OR length(current_id) = 36),
  current_at     TEXT CHECK (current_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', current_at) IS current_at),
  -- The wait after a 429, from a synchronization or a connection test, so that a restart respects it.
  wait_from      TEXT CHECK (wait_from IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', wait_from) IS wait_from),
  wait_until     TEXT CHECK (wait_until IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', wait_until) IS wait_until),
  -- Consecutive 429 answers without a usable time: each one doubles the next wait.
  unknown_waits  INTEGER NOT NULL DEFAULT 0 CHECK (unknown_waits BETWEEN 0 AND 1000000),
  CHECK ((attempt_id IS NULL) = (attempt_at IS NULL) AND (attempt_id IS NULL) = (outcome IS NULL)),
  CHECK ((outcome IS 'FAILURE') = (error_category IS NOT NULL)),
  CHECK ((current_id IS NULL) = (current_at IS NULL)),
  CHECK (outcome IS NOT 'FAILURE' OR current_id IS NULL),
  CHECK (outcome IS NOT 'SUCCESS' OR current_id IS NULL OR current_id = attempt_id),
  CHECK ((wait_from IS NULL) = (wait_until IS NULL))
) STRICT;

-- A database that already ran 0011: keep the last recorded attempt (a 429 still counts as one interval). It is not known which values that answer
-- included, so none is current until the first synchronization, which follows at once unless the last attempt was a 429.
INSERT INTO provider_sync_state (provider, attempt_id, attempt_at, outcome, error_category)
SELECT 'eltoque', id, at, outcome, error_category FROM provider_health WHERE provider_id = 'eltoque-v2' ORDER BY rowid DESC LIMIT 1;
