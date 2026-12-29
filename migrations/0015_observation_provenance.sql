-- Author: Roberto Martin — www.getconnection.us
-- 0015_observation_provenance (v1.1.0): what 0013 and 0014 did not store. An entry that arrived and was discarded is an observation, not an absence; and
-- an attempt, a failure and a wait come from the real service or from a simulation, like a value. Additive. Forward-only: never edit this file once it
-- has been applied; corrections are new migrations.

-- One row per currency whose LAST observation is a discarded entry: malformed, or its code came more than once. The provider does send it, so it is not
-- withdrawn, and there is no new value. The next usable entry, or a complete answer without the currency, removes the row.
CREATE TABLE provider_rejections (
  provider    TEXT NOT NULL CHECK (provider IN ('eltoque')),
  code        TEXT NOT NULL
              CHECK (length(CAST(code AS BLOB)) = length(code) AND code GLOB '[A-Z]*' AND code NOT GLOB '*[^A-Z0-9_]*' AND length(code) BETWEEN 2 AND 32 AND code <> 'CUP'),
  is_mock     INTEGER NOT NULL CHECK (is_mock IN (0, 1)),
  rejected_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', rejected_at) IS rejected_at),
  PRIMARY KEY (provider, code)
) STRICT;

-- Origin of each: 1 a simulation, 0 the real service, NULL when it was stored before this migration. The rows of `provider_health` cannot be changed.
ALTER TABLE provider_health ADD COLUMN is_mock INTEGER CHECK (is_mock IS NULL OR is_mock IN (0, 1));
ALTER TABLE provider_sync_state ADD COLUMN attempt_is_mock INTEGER CHECK (attempt_is_mock IS NULL OR attempt_is_mock IN (0, 1));
ALTER TABLE provider_sync_state ADD COLUMN wait_is_mock INTEGER CHECK (wait_is_mock IS NULL OR wait_is_mock IN (0, 1));

-- The one attempt whose origin is certain is the one that gave the last valid answer.
UPDATE provider_sync_state SET attempt_is_mock = answer_is_mock WHERE outcome = 'SUCCESS';

-- 0014 also counted as absent, for a currency that was never announced, an entry that had been discarded. The two cannot be told apart now, so it is not
-- known until the next complete answer.
UPDATE provider_sync_state SET absence_is_mock = NULL;
