-- Author: Roberto Martin — www.getconnection.us
-- 0011_provider_instruments (v1.1.0): the currencies and payment instruments the rate provider announces, with their current value.
-- Additive: no existing table or row changes. Forward-only: never edit this file once it has been applied; corrections are new migrations.
-- One MUTABLE row per provider and code. History stays in `rate_snapshots` (a row per changed value, and at least one a day).
-- Rows are never deleted: `published = 0` says that the last valid answer did not include the instrument.

CREATE TABLE provider_instruments (
  provider       TEXT NOT NULL CHECK (provider IN ('eltoque')),
  code           TEXT NOT NULL
                 CHECK (length(CAST(code AS BLOB)) = length(code) AND code GLOB '[A-Z]*' AND code NOT GLOB '*[^A-Z0-9_]*' AND length(code) BETWEEN 2 AND 32 AND code <> 'CUP'),
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80 AND instr(CAST(name AS BLOB), X'00') = 0),
  kind           TEXT NOT NULL CHECK (kind IN ('CURRENCY', 'PAYMENT_METHOD', 'CRYPTO', 'OTHER')),
  calculation    TEXT CHECK (calculation IS NULL OR calculation IN ('MEDIAN', 'EMA')),
  -- The published number, verbatim, in the same grammar as `rate_snapshots.cup_per_unit`; NULL when the instrument cannot give a price.
  cup_per_unit   TEXT
                 CHECK (cup_per_unit IS NULL OR (
                   length(CAST(cup_per_unit AS BLOB)) = length(cup_per_unit)
                   AND cup_per_unit NOT GLOB '*[^0-9.]*'
                   AND cup_per_unit NOT GLOB '*.*.*'
                   AND length(CASE instr(cup_per_unit, '.') WHEN 0 THEN cup_per_unit
                              ELSE substr(cup_per_unit, 1, instr(cup_per_unit, '.') - 1) END) BETWEEN 1 AND 9
                   AND (cup_per_unit GLOB '0.*' OR cup_per_unit GLOB '[1-9]*')
                   AND (instr(cup_per_unit, '.') = 0 OR length(cup_per_unit) - instr(cup_per_unit, '.') BETWEEN 1 AND 6)
                   AND cup_per_unit GLOB '*[1-9]*'
                 )),
  published      INTEGER NOT NULL CHECK (published IN (0, 1)),
  visible        INTEGER NOT NULL CHECK (visible IN (0, 1)),
  -- Set once, when an administrator first offers an instrument outside the built-in list: products may use it from then on.
  activated_at   TEXT CHECK (activated_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', activated_at) IS activated_at),
  first_seen_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', first_seen_at) IS first_seen_at),
  -- When the provider dates the current value, and when it was received.
  observed_at    TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', observed_at) IS observed_at),
  fetched_at     TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', fetched_at) IS fetched_at),
  unpublished_at TEXT CHECK (unpublished_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', unpublished_at) IS unpublished_at),
  PRIMARY KEY (provider, code),
  CHECK ((published = 1) = (unpublished_at IS NULL)),
  -- Cryptocurrencies and unknown types never carry a value and are never offered.
  CHECK (kind IN ('CURRENCY', 'PAYMENT_METHOD') OR (cup_per_unit IS NULL AND visible = 0))
) STRICT;

CREATE TRIGGER provider_instruments_no_delete
BEFORE DELETE ON provider_instruments
BEGIN
  SELECT RAISE(ABORT, 'provider_instruments rows are never deleted');
END;
