-- Author: Roberto Martin — www.getconnection.us
-- 0006_ad_tracking_uses (P07-T04R1; GA-15, D-054): durable single use of P07-T04 ad impression/click tokens, exactly the
-- ARC-ENT-12 `ad_tracking_uses` row (ARC-SEC-10). A row means "the token with this keyed use id has completed its one
-- successful use"; it is inserted in the same transaction as the impression or click event, so the primary key
-- (purpose, use_id) — not process memory — decides first use, across restarts and processes on this database.
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been
-- applied or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1, except (a): this table has no
-- `id` (its key is (purpose, use_id)) and no `created_at` (ARC-ENT-1(a) exception, ARC-ENT-12). Rows are IMMUTABLE and
-- are deleted only once safely expired (`expires_at` <= now - 600 s, done by the claim transaction; ARC-SEC-10).
--
-- Privacy (D-054, compatible with D-052): replay-protection state only, not an advertising event. `use_id` is the
-- lowercase-hex keyed HMAC-SHA256 digest of the token's random single-use id; no raw token, signature, claims, raw id,
-- creative, slot, user or session identifier, IP address, user agent, fingerprint, cookie or redirect data is stored.
-- `use_id` is checked on its bytes as well: SQLite text functions and GLOB stop at an embedded U+0000, so the byte
-- length must equal the character length (no U+0000 can hide trailing bytes).

CREATE TABLE ad_tracking_uses (
  purpose     TEXT NOT NULL CHECK (purpose IN ('ad-impression', 'ad-click')),
  use_id      TEXT NOT NULL
              CHECK (length(use_id) = 64 AND length(CAST(use_id AS BLOB)) = 64 AND use_id NOT GLOB '*[^0-9a-f]*'),
  expires_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  PRIMARY KEY (purpose, use_id)
) STRICT;

-- IMMUTABLE rows (ARC-ENT-12): a use is never rewritten; the only removal is the safe-expiry DELETE.
CREATE TRIGGER ad_tracking_uses_immutable
BEFORE UPDATE ON ad_tracking_uses
BEGIN
  SELECT RAISE(ABORT, 'ad_tracking_uses: rows are immutable');
END;
