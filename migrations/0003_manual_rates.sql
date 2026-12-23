-- Author: Roberto Martin — www.getconnection.us
-- 0003_manual_rates (P03-T05): owner/admin-entered manual exchange rates, exactly ARC-ENT-7 with ARC-RATE-11 semantics.
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been
-- applied or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 ids,
-- UTC ISO-8601 millisecond `Z` timestamps per ARC-DB-5, decimals as TEXT verbatim per ARC-NUM-8, enums as TEXT with
-- CHECK, NOT NULL by default). Entries are immutable (ARC-RATE-11): the triggers below refuse DELETE and every
-- UPDATE except the single SET-ONCE transition of `revoked_at` from NULL to a timestamp; "changing" a rate is a new row.

CREATE TABLE manual_rates (
  id            TEXT NOT NULL PRIMARY KEY
                CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  code          TEXT NOT NULL
                CHECK (code GLOB '[A-Z]*' AND code NOT GLOB '*[^A-Z0-9]*' AND length(code) BETWEEN 3 AND 8 AND code <> 'CUP'),
  -- ARC-NUM-3 rate grammar, the same seven terms as `rate_snapshots.cup_per_unit` (0002): (1) no embedded NUL /
  -- non-ASCII byte hiding from GLOB; (2) only digits and `.`; (3) at most one `.`; (4) 1–9 integer digits; (5) no
  -- leading zero except `0` alone or `0.x`; (6) with a `.`, 1–6 fractional digits; (7) some non-zero digit (> 0).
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
  mode          TEXT NOT NULL CHECK (mode IN ('OVERRIDE', 'FALLBACK')),
  -- Mandatory, trimmed, 1–500 characters. The domain trims every Unicode whitespace; this is the storage backstop.
  reason        TEXT NOT NULL
                CHECK (length(reason) BETWEEN 1 AND 500 AND reason = trim(reason, ' ' || char(9, 10, 11, 12, 13))),
  -- `admin:<ADMIN_USERNAME>`; the username follows ARC-CFG `^[A-Za-z0-9._-]{3,64}$` (ASCII only).
  created_by    TEXT NOT NULL
                CHECK (
                  length(CAST(created_by AS BLOB)) = length(created_by)
                  AND created_by GLOB 'admin:*'
                  AND length(created_by) BETWEEN 9 AND 70
                  AND substr(created_by, 7) NOT GLOB '*[^A-Za-z0-9._-]*'
                ),
  created_at    TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  -- NULL = no expiry; otherwise strictly later than `created_at` (same fixed format, so text order is time order).
  expires_at    TEXT CHECK (expires_at IS NULL OR (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at AND expires_at > created_at)),
  revoked_at    TEXT CHECK (revoked_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', revoked_at) IS revoked_at)
) STRICT;

-- `activeFor(code, now)` and history read by (code, mode, newest created_at first).
CREATE INDEX manual_rates_code_mode_created_at_idx ON manual_rates (code, mode, created_at DESC);

CREATE TRIGGER manual_rates_revoke_once_only
BEFORE UPDATE ON manual_rates
WHEN NOT (
  OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
  AND NEW.id IS OLD.id AND NEW.code IS OLD.code AND NEW.cup_per_unit IS OLD.cup_per_unit AND NEW.mode IS OLD.mode
  AND NEW.reason IS OLD.reason AND NEW.created_by IS OLD.created_by AND NEW.created_at IS OLD.created_at
  AND NEW.expires_at IS OLD.expires_at
)
BEGIN
  SELECT RAISE(ABORT, 'manual_rates is immutable: only a one-time revoked_at may be set');
END;

CREATE TRIGGER manual_rates_no_delete
BEFORE DELETE ON manual_rates
BEGIN
  SELECT RAISE(ABORT, 'manual_rates is append-only: DELETE is not allowed');
END;
