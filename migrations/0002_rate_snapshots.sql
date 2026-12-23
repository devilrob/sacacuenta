-- Author: Roberto Martin — www.getconnection.us
-- 0002_rate_snapshots (P03-T04): append-only exchange-rate snapshot history, exactly ARC-ENT-5.
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been
-- applied or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 ids,
-- UTC ISO-8601 millisecond `Z` timestamps per ARC-DB-5, decimals as TEXT verbatim per ARC-NUM-8, enums as TEXT with
-- CHECK, NOT NULL by default). The whole table is APPEND-ONLY (ARC-RATE-6): the triggers below make UPDATE and
-- DELETE fail; manual rates (`source` values other than a fetched provider) live in a separate table, P03-T05.

CREATE TABLE rate_snapshots (
  id            TEXT NOT NULL PRIMARY KEY
                CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  set_id        TEXT NOT NULL
                CHECK (set_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  code          TEXT NOT NULL
                CHECK (code GLOB '[A-Z]*' AND code NOT GLOB '*[^A-Z0-9]*' AND length(code) BETWEEN 3 AND 8 AND code <> 'CUP'),
  -- ARC-NUM-3 rate grammar `^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$`, at most 9 integer digits, value > 0. GLOB is not a
  -- regex (`*` = any run of characters), so each rule is a separate term: (1) no embedded NUL / non-ASCII byte
  -- hiding from GLOB; (2) only digits and `.`; (3) at most one `.`; (4) 1–9 integer digits; (5) no leading zero
  -- except `0` alone or `0.x`; (6) with a `.`, 1–6 fractional digits; (7) some non-zero digit, i.e. strictly positive.
  cup_per_unit  TEXT NOT NULL
                CHECK (
                  length(CAST(cup_per_unit AS BLOB)) = length(cup_per_unit)
                  AND cup_per_unit NOT GLOB '*[^0-9.]*'
                  AND cup_per_unit NOT GLOB '*.*.*'
                  AND length(CASE instr(cup_per_unit, '.') WHEN 0 THEN cup_per_unit
                             ELSE substr(cup_per_unit, 1, instr(cup_per_unit, '.') - 1) END) BETWEEN 1 AND 9
                  AND (cup_per_unit = '0' OR cup_per_unit GLOB '0.*' OR cup_per_unit GLOB '[1-9]*')
                  AND (instr(cup_per_unit, '.') = 0 OR length(cup_per_unit) - instr(cup_per_unit, '.') BETWEEN 1 AND 6)
                  AND cup_per_unit GLOB '*[1-9]*'
                ),
  observed_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', observed_at) IS observed_at),
  fetched_at    TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', fetched_at) IS fetched_at),
  source        TEXT NOT NULL CHECK (source IN ('mock', 'eltoque')),
  source_ref    TEXT CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 200),
  is_mock       INTEGER NOT NULL CHECK (is_mock IN (0, 1)),
  created_at    TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at)
) STRICT;

-- `latest`/`history` look up by (code, observed_at DESC); the deliverable's required index provides that access path.
CREATE INDEX rate_snapshots_code_observed_at_idx ON rate_snapshots (code, observed_at DESC);

CREATE TRIGGER rate_snapshots_no_update
BEFORE UPDATE ON rate_snapshots
BEGIN
  SELECT RAISE(ABORT, 'rate_snapshots is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER rate_snapshots_no_delete
BEFORE DELETE ON rate_snapshots
BEGIN
  SELECT RAISE(ABORT, 'rate_snapshots is append-only: DELETE is not allowed');
END;
