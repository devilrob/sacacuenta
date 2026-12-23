-- Author: Roberto Martin — www.getconnection.us
-- 0009_provider_health (P08-T03): the append-only provider health log, exactly the ARC-ENT-13 `provider_health` row: one row
-- per real refresh attempt of the rate provider (ARC-RATE-10). APPEND-ONLY (ARC-ENT-1(g)): UPDATE and DELETE fail.
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been applied
-- or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 id, UTC ISO-8601
-- millisecond `Z` timestamps per ARC-DB-5 (`IS`, not `=`: strftime yields NULL for an impossible date and a NULL CHECK would
-- pass), NOT NULL by default, `NULL` never replaced by an empty string).
--
-- Only the failure CATEGORY is stored (one of the five ARC-RATE-10 categories, `NULL` iff `SUCCESS`): there is no column for
-- a raw error message, response body, header, URL or token, so none can ever be persisted here (ARC-RATE-10, ARC-SEC-12).
-- `provider_id` is the provider's own id (for example `mock-rate-provider`), never a credential or a configured endpoint.

CREATE TABLE provider_health (
  id             TEXT NOT NULL PRIMARY KEY
                 CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  provider_id    TEXT NOT NULL
                 CHECK (length(provider_id) BETWEEN 1 AND 64 AND length(CAST(provider_id AS BLOB)) = length(provider_id) AND provider_id GLOB '[a-z0-9]*' AND provider_id NOT GLOB '*[^a-z0-9._-]*'),
  at             TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', at) IS at),
  outcome        TEXT NOT NULL CHECK (outcome IN ('SUCCESS', 'FAILURE')),
  error_category TEXT CHECK (error_category IS NULL OR error_category IN ('ProviderUnavailable', 'ProviderTimeout', 'ProviderAuthFailed', 'ProviderRateLimited', 'ProviderInvalidResponse')),
  -- `error_category` is NULL iff the attempt succeeded.
  CHECK ((outcome = 'SUCCESS' AND error_category IS NULL) OR (outcome = 'FAILURE' AND error_category IS NOT NULL))
) STRICT;

-- The admin status view reads the newest row per provider and outcome.
CREATE INDEX provider_health_provider_outcome_at_idx ON provider_health (provider_id, outcome, at DESC);

-- APPEND-ONLY: a written health row is never changed or removed.
CREATE TRIGGER provider_health_no_update
BEFORE UPDATE ON provider_health
BEGIN
  SELECT RAISE(ABORT, 'provider_health is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER provider_health_no_delete
BEFORE DELETE ON provider_health
BEGIN
  SELECT RAISE(ABORT, 'provider_health is append-only: DELETE is not allowed');
END;
