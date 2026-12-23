-- Author: Roberto Martin — www.getconnection.us
-- 0005_ads (P07-T01): the internal, first-party advertising data model, exactly ARC-ENT-12 (ARC-ADS-3) as narrowed by
-- D-052: slots, advertisers, campaigns, the campaigns' slot targets, creatives, and the APPEND-ONLY impression and click
-- events. No ad data is seeded, and nothing here enables, selects, renders or counts ads (P07-T02…P07-T05).
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been
-- applied or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 ids,
-- UTC ISO-8601 millisecond `Z` timestamps per ARC-DB-5, booleans INTEGER 0|1, enums as TEXT with CHECK, NOT NULL by
-- default, NULL never replaced by an empty string). Every table's `id` and `created_at` are IMMUTABLE (ARC-ENT-12);
-- advertisers are soft-deactivated, never deleted; impressions and clicks are APPEND-ONLY (triggers at the end).
--
-- Privacy (D-052, Owner decision narrowing ARC-ENT-12): the event tables have NO `anon_ref` and no other user
-- identifier — no raw or hashed user id, IP address, user agent, cookie value, fingerprint, local-storage identifier
-- or token. An event row is only its id, the creative, the slot, when it occurred and when it was stored.
--
-- URLs (ARC-ENT-12 "https URL", D-053): `target_url` and `image_url` (when present) are enforced by the two
-- `creatives_https_urls_*` triggers below — a CHECK cannot hold the subqueries the rule needs.

CREATE TABLE ad_slots (
  id          TEXT NOT NULL PRIMARY KEY
              CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  -- Slug `^[a-z][a-z0-9_]{2,31}$`: a lowercase letter, then 2–31 lowercase letters, digits or underscores.
  key         TEXT NOT NULL UNIQUE
              CHECK (key GLOB '[a-z]*' AND key NOT GLOB '*[^a-z0-9_]*' AND length(key) BETWEEN 3 AND 32),
  name        TEXT NOT NULL CHECK (length(name) >= 1),
  active      INTEGER NOT NULL CHECK (active IN (0, 1)),
  created_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at)
) STRICT;

CREATE TABLE advertisers (
  id          TEXT NOT NULL PRIMARY KEY
              CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  active      INTEGER NOT NULL CHECK (active IN (0, 1)),
  created_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at)
) STRICT;

CREATE TABLE campaigns (
  id             TEXT NOT NULL PRIMARY KEY
                 CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  advertiser_id  TEXT NOT NULL REFERENCES advertisers (id),
  name           TEXT NOT NULL CHECK (length(name) >= 1),
  status         TEXT NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'PAUSED')),
  starts_at      TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', starts_at) IS starts_at),
  -- NULL = open-ended. Both are fixed-width UTC millisecond timestamps, so text order is time order.
  ends_at        TEXT CHECK (ends_at IS NULL OR (strftime('%Y-%m-%dT%H:%M:%fZ', ends_at) IS ends_at AND ends_at > starts_at)),
  weight         INTEGER NOT NULL CHECK (weight BETWEEN 1 AND 100),
  created_at     TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at)
) STRICT;

-- The campaign's slot targets (ARC-ENT-12 `campaign_slots`): one row per (campaign, slot) pair.
CREATE TABLE campaign_slots (
  id           TEXT NOT NULL PRIMARY KEY
               CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  campaign_id  TEXT NOT NULL REFERENCES campaigns (id),
  slot_id      TEXT NOT NULL REFERENCES ad_slots (id),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  UNIQUE (campaign_id, slot_id)
) STRICT;

CREATE TABLE creatives (
  id           TEXT NOT NULL PRIMARY KEY
               CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  campaign_id  TEXT NOT NULL REFERENCES campaigns (id),
  kind         TEXT NOT NULL CHECK (kind IN ('TEXT', 'IMAGE')),
  headline     TEXT NOT NULL CHECK (length(headline) BETWEEN 1 AND 80),
  body         TEXT CHECK (body IS NULL OR length(body) BETWEEN 1 AND 200),
  -- https URL when present (D-053; enforced by the creatives_https_urls_* triggers).
  image_url    TEXT,
  -- https URL (D-053; enforced by the creatives_https_urls_* triggers).
  target_url   TEXT NOT NULL,
  active       INTEGER NOT NULL CHECK (active IN (0, 1)),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  -- `image_url` is required iff the creative is an IMAGE (ARC-ENT-12).
  CHECK ((kind = 'IMAGE') = (image_url IS NOT NULL))
) STRICT;

CREATE TABLE ad_impressions (
  id           TEXT NOT NULL PRIMARY KEY
               CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  creative_id  TEXT NOT NULL REFERENCES creatives (id),
  slot_id      TEXT NOT NULL REFERENCES ad_slots (id),
  occurred_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS occurred_at),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at)
) STRICT;

CREATE TABLE ad_clicks (
  id           TEXT NOT NULL PRIMARY KEY
               CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  creative_id  TEXT NOT NULL REFERENCES creatives (id),
  slot_id      TEXT NOT NULL REFERENCES ad_slots (id),
  occurred_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS occurred_at),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at)
) STRICT;

-- IMMUTABLE `id` and `created_at` on the mutable tables (ARC-ENT-12). The other columns' mutability is left to the
-- repository, which changes only the columns ARC-ENT-12 marks MUTABLE (slot and creative `active`, advertiser
-- `active`, campaign `status`).
CREATE TRIGGER ad_slots_immutable_columns
BEFORE UPDATE ON ad_slots
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'ad_slots: id and created_at are immutable');
END;

CREATE TRIGGER advertisers_immutable_columns
BEFORE UPDATE ON advertisers
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'advertisers: id and created_at are immutable');
END;

-- Advertisers are soft-deactivated through `active`, never deleted (ARC-ENT-12).
CREATE TRIGGER advertisers_no_delete
BEFORE DELETE ON advertisers
BEGIN
  SELECT RAISE(ABORT, 'advertisers: DELETE is not allowed (soft-deactivate via active)');
END;

CREATE TRIGGER campaigns_immutable_columns
BEFORE UPDATE ON campaigns
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'campaigns: id and created_at are immutable');
END;

CREATE TRIGGER campaign_slots_immutable_columns
BEFORE UPDATE ON campaign_slots
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'campaign_slots: id and created_at are immutable');
END;

CREATE TRIGGER creatives_immutable_columns
BEFORE UPDATE ON creatives
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'creatives: id and created_at are immutable');
END;

-- https URLs (ARC-ENT-12, D-053), for `target_url` and, when present, `image_url`. A value is accepted only if it is a
-- valid URL string (WHATWG URL Standard) with the `https` scheme and an ASCII host:
--   * scheme `https` in any letter case, then `//`;
--   * only URL code points (ASCII letters, digits and !$&'()*+,-./:;=?@_~, plus non-ASCII other than C1 controls and
--     noncharacters), `%` only as `%` + two hex digits, at most one `#`, `[`/`]` only around an IPv6 host — so no
--     spaces, controls, `\`, `^`, `|`, backtick, braces, angle brackets or double quotes;
--   * authority = host [":" port]: no userinfo (`@`); a non-empty host that is an ASCII DNS name (letters, digits,
--     `-`, `.`; non-empty labels of at most 63, at most 253 in total, one optional trailing dot; a numeric last label
--     makes it an IPv4 address), a dotted-decimal IPv4 address (four octets 0–255, no leading zeros) or a bracketed
--     IPv6 literal (hex groups of at most 4, one `::` at most, 8 groups or fewer with `::`, optional IPv4 tail);
--     an optional port of digits only, at most 65535;
--   * a path that does not start with `//` and has no `.`/`..` segment (also as `%2e`).
-- Internationalized domain names are stored in their ASCII (IDNA/Punycode, `xn--`) form (D-053); Unicode stays allowed
-- in the path, query and fragment. UTS-46/IDNA host validation and Punycode decoding are intentionally not done here.
-- SQLite's text functions and GLOB stop at an embedded U+0000 while the stored TEXT keeps the bytes after it, so raw
-- U+0000 is rejected on the value's bytes: `instr(CAST(url AS BLOB), x'00')` scans the whole UTF-8 value, in which a
-- 0x00 byte encodes only U+0000 (`%00` is a percent escape and stays allowed).
-- The rule is a chain of subqueries, one derived value per level (a CHECK cannot use subqueries and a trigger cannot
-- use WITH). `LIMIT -1` on every level is a no-op limit that stops SQLite's query flattener from inlining the levels
-- into each other: inlined, every reference is copied at every level and preparing the statement runs out of memory.
CREATE TRIGGER creatives_https_urls_insert
BEFORE INSERT ON creatives
WHEN EXISTS (
  SELECT url FROM (
    SELECT *,
           substr(r2, 1, instr(r2, '.') - 1) AS o3,
           substr(r2, instr(r2, '.') + 1) AS o4
    FROM (
      SELECT *,
             substr(r1, 1, instr(r1, '.') - 1) AS o2,
             substr(r1, instr(r1, '.') + 1) AS r2
      FROM (
        SELECT *,
               substr(v4, 1, instr(v4, '.') - 1) AS o1,
               substr(v4, instr(v4, '.') + 1) AS r1
        FROM (
          SELECT *,
                 CASE WHEN is_ip6 THEN CASE WHEN ip6 GLOB '*.*' THEN substr(ip6, length(rtrim(ip6, replace(ip6, ':', ''))) + 1) END
                      WHEN last_label <> '' AND (last_label NOT GLOB '*[^0-9]*'
                                                 OR (last_label GLOB '0[xX]*' AND substr(last_label, 3) NOT GLOB '*[^0-9A-Fa-f]*')) THEN domain
                 END AS v4
          FROM (
            SELECT *, substr(domain, length(rtrim(domain, replace(domain, '.', ''))) + 1) AS last_label
            FROM (
              SELECT *,
                     host GLOB '[[]*' AS is_ip6,
                     CASE WHEN host GLOB '[[]*' THEN substr(host, 2, length(host) - 2) END AS ip6,
                     CASE WHEN host GLOB '*.' THEN substr(host, 1, length(host) - 1) ELSE host END AS domain
              FROM (
                SELECT *,
                       CASE WHEN authority GLOB '[[]*' THEN CASE WHEN instr(authority, ']') > 0 THEN substr(authority, 1, instr(authority, ']')) ELSE authority END
                            WHEN instr(authority, ':') > 0 THEN substr(authority, 1, instr(authority, ':') - 1)
                            ELSE authority END AS host,
                       CASE WHEN authority GLOB '[[]*' THEN CASE WHEN instr(authority, ']') > 0 THEN substr(authority, instr(authority, ']') + 1) ELSE '' END
                            WHEN instr(authority, ':') > 0 THEN substr(authority, instr(authority, ':'))
                            ELSE '' END AS port_part
                FROM (
                  SELECT *,
                         CASE WHEN instr(pre_query, '/') > 0 THEN substr(pre_query, 1, instr(pre_query, '/') - 1) ELSE pre_query END AS authority,
                         CASE WHEN instr(pre_query, '/') > 0 THEN substr(pre_query, instr(pre_query, '/')) ELSE '' END AS path
                  FROM (
                    SELECT *,
                           CASE WHEN instr(pre_fragment, '?') > 0 THEN substr(pre_fragment, 1, instr(pre_fragment, '?') - 1) ELSE pre_fragment END AS pre_query,
                           CASE WHEN instr(pre_fragment, '?') > 0 THEN substr(pre_fragment, instr(pre_fragment, '?') + 1) ELSE '' END AS query
                    FROM (
                      SELECT *,
                             CASE WHEN instr(rest, '#') > 0 THEN substr(rest, 1, instr(rest, '#') - 1) ELSE rest END AS pre_fragment,
                             CASE WHEN instr(rest, '#') > 0 THEN substr(rest, instr(rest, '#') + 1) ELSE '' END AS fragment
                      FROM (
                        SELECT url, lower(substr(url, 1, 8)) = 'https://' AS scheme_ok, substr(url, 9) AS rest
                        FROM (SELECT NEW.target_url AS url UNION ALL SELECT NEW.image_url WHERE NEW.image_url IS NOT NULL) LIMIT -1
                      ) LIMIT -1
                    ) LIMIT -1
                  ) LIMIT -1
                ) LIMIT -1
              ) LIMIT -1
            ) LIMIT -1
          ) LIMIT -1
        ) LIMIT -1
      ) LIMIT -1
    ) LIMIT -1
  )
  WHERE NOT (
    scheme_ok
    AND instr(CAST(url AS BLOB), x'00') = 0
    AND url NOT GLOB '*[^]!#$%&''()*+,-./0-9:;=?@A-Z[_a-z~' || char(160) || '-' || char(1114111) || ']*'
    AND url NOT GLOB '*[' || char(64976) || '-' || char(65007) || char(65534, 65535, 131070, 131071, 196606, 196607, 262142, 262143, 327678, 327679, 393214, 393215, 458750, 458751, 524286, 524287, 589822, 589823, 655358, 655359, 720894, 720895, 786430, 786431, 851966, 851967, 917502, 917503, 983038, 983039, 1048574, 1048575, 1114110, 1114111) || ']*'
    AND url NOT GLOB '*%' AND url NOT GLOB '*%[0-9A-Fa-f]' AND url NOT GLOB '*%[^0-9A-Fa-f]*' AND url NOT GLOB '*%[0-9A-Fa-f][^0-9A-Fa-f]*'
    AND fragment NOT GLOB '*#*'
    AND authority NOT GLOB '*@*'
    AND host <> ''
    AND (port_part = '' OR (port_part GLOB ':*' AND substr(port_part, 2) NOT GLOB '*[^0-9]*' AND (port_part = ':' OR CAST(substr(port_part, 2) AS INTEGER) <= 65535)))
    AND path || query || fragment NOT GLOB '*[[]*' AND path || query || fragment NOT GLOB '*[]]*'
    AND path NOT GLOB '//*'
    AND replace(lower(path), '%2e', '.') || '/' NOT GLOB '*/./*' AND replace(lower(path), '%2e', '.') || '/' NOT GLOB '*/../*'
    AND (v4 IS NULL OR (
          length(v4) - length(replace(v4, '.', '')) = 3
          AND o1 <> '' AND o1 NOT GLOB '*[^0-9]*' AND (o1 = '0' OR o1 NOT GLOB '0*') AND length(o1) <= 3 AND CAST(o1 AS INTEGER) <= 255
          AND o2 <> '' AND o2 NOT GLOB '*[^0-9]*' AND (o2 = '0' OR o2 NOT GLOB '0*') AND length(o2) <= 3 AND CAST(o2 AS INTEGER) <= 255
          AND o3 <> '' AND o3 NOT GLOB '*[^0-9]*' AND (o3 = '0' OR o3 NOT GLOB '0*') AND length(o3) <= 3 AND CAST(o3 AS INTEGER) <= 255
          AND o4 <> '' AND o4 NOT GLOB '*[^0-9]*' AND (o4 = '0' OR o4 NOT GLOB '0*') AND length(o4) <= 3 AND CAST(o4 AS INTEGER) <= 255))
    AND CASE WHEN is_ip6 THEN
          host GLOB '[[]*[]]' AND ip6 NOT GLOB '*[^.0-9:A-Fa-f]*'
          AND ip6 GLOB '*:*:*' AND ip6 NOT GLOB '*:::*'
          AND length(ip6) - length(replace(ip6, '::', '')) <= 2
          AND ip6 NOT GLOB '*[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]*'
          AND ip6 NOT GLOB ':[^:]*' AND ip6 NOT GLOB '*[^:]:'
          AND (ip6 NOT GLOB '*.*' OR substr(ip6, 1, length(rtrim(ip6, replace(ip6, ':', '')))) NOT GLOB '*.*')
          AND CASE WHEN ip6 GLOB '*::*'
                   THEN (length(ip6) - length(replace(ip6, ':', ''))) - (ip6 GLOB '::*') - (ip6 GLOB '*::') + (ip6 GLOB '*.*') <= 7
                   ELSE (length(ip6) - length(replace(ip6, ':', ''))) + 1 + (ip6 GLOB '*.*') = 8 END
        ELSE
          domain <> '' AND domain NOT GLOB '*[^-.0-9A-Za-z]*'
          AND domain NOT GLOB '.*' AND domain NOT GLOB '*.' AND domain NOT GLOB '*..*'
          AND domain NOT GLOB '*' || replace(printf('%64s', ''), ' ', '[^.]') || '*'
          AND length(domain) <= 253
        END
  )
)
BEGIN
  SELECT RAISE(ABORT, 'creatives: target_url and image_url must be valid https URLs (ARC-ENT-12, D-053)');
END;

CREATE TRIGGER creatives_https_urls_update
BEFORE UPDATE OF target_url, image_url ON creatives
WHEN EXISTS (
  SELECT url FROM (
    SELECT *,
           substr(r2, 1, instr(r2, '.') - 1) AS o3,
           substr(r2, instr(r2, '.') + 1) AS o4
    FROM (
      SELECT *,
             substr(r1, 1, instr(r1, '.') - 1) AS o2,
             substr(r1, instr(r1, '.') + 1) AS r2
      FROM (
        SELECT *,
               substr(v4, 1, instr(v4, '.') - 1) AS o1,
               substr(v4, instr(v4, '.') + 1) AS r1
        FROM (
          SELECT *,
                 CASE WHEN is_ip6 THEN CASE WHEN ip6 GLOB '*.*' THEN substr(ip6, length(rtrim(ip6, replace(ip6, ':', ''))) + 1) END
                      WHEN last_label <> '' AND (last_label NOT GLOB '*[^0-9]*'
                                                 OR (last_label GLOB '0[xX]*' AND substr(last_label, 3) NOT GLOB '*[^0-9A-Fa-f]*')) THEN domain
                 END AS v4
          FROM (
            SELECT *, substr(domain, length(rtrim(domain, replace(domain, '.', ''))) + 1) AS last_label
            FROM (
              SELECT *,
                     host GLOB '[[]*' AS is_ip6,
                     CASE WHEN host GLOB '[[]*' THEN substr(host, 2, length(host) - 2) END AS ip6,
                     CASE WHEN host GLOB '*.' THEN substr(host, 1, length(host) - 1) ELSE host END AS domain
              FROM (
                SELECT *,
                       CASE WHEN authority GLOB '[[]*' THEN CASE WHEN instr(authority, ']') > 0 THEN substr(authority, 1, instr(authority, ']')) ELSE authority END
                            WHEN instr(authority, ':') > 0 THEN substr(authority, 1, instr(authority, ':') - 1)
                            ELSE authority END AS host,
                       CASE WHEN authority GLOB '[[]*' THEN CASE WHEN instr(authority, ']') > 0 THEN substr(authority, instr(authority, ']') + 1) ELSE '' END
                            WHEN instr(authority, ':') > 0 THEN substr(authority, instr(authority, ':'))
                            ELSE '' END AS port_part
                FROM (
                  SELECT *,
                         CASE WHEN instr(pre_query, '/') > 0 THEN substr(pre_query, 1, instr(pre_query, '/') - 1) ELSE pre_query END AS authority,
                         CASE WHEN instr(pre_query, '/') > 0 THEN substr(pre_query, instr(pre_query, '/')) ELSE '' END AS path
                  FROM (
                    SELECT *,
                           CASE WHEN instr(pre_fragment, '?') > 0 THEN substr(pre_fragment, 1, instr(pre_fragment, '?') - 1) ELSE pre_fragment END AS pre_query,
                           CASE WHEN instr(pre_fragment, '?') > 0 THEN substr(pre_fragment, instr(pre_fragment, '?') + 1) ELSE '' END AS query
                    FROM (
                      SELECT *,
                             CASE WHEN instr(rest, '#') > 0 THEN substr(rest, 1, instr(rest, '#') - 1) ELSE rest END AS pre_fragment,
                             CASE WHEN instr(rest, '#') > 0 THEN substr(rest, instr(rest, '#') + 1) ELSE '' END AS fragment
                      FROM (
                        SELECT url, lower(substr(url, 1, 8)) = 'https://' AS scheme_ok, substr(url, 9) AS rest
                        FROM (SELECT NEW.target_url AS url UNION ALL SELECT NEW.image_url WHERE NEW.image_url IS NOT NULL) LIMIT -1
                      ) LIMIT -1
                    ) LIMIT -1
                  ) LIMIT -1
                ) LIMIT -1
              ) LIMIT -1
            ) LIMIT -1
          ) LIMIT -1
        ) LIMIT -1
      ) LIMIT -1
    ) LIMIT -1
  )
  WHERE NOT (
    scheme_ok
    AND instr(CAST(url AS BLOB), x'00') = 0
    AND url NOT GLOB '*[^]!#$%&''()*+,-./0-9:;=?@A-Z[_a-z~' || char(160) || '-' || char(1114111) || ']*'
    AND url NOT GLOB '*[' || char(64976) || '-' || char(65007) || char(65534, 65535, 131070, 131071, 196606, 196607, 262142, 262143, 327678, 327679, 393214, 393215, 458750, 458751, 524286, 524287, 589822, 589823, 655358, 655359, 720894, 720895, 786430, 786431, 851966, 851967, 917502, 917503, 983038, 983039, 1048574, 1048575, 1114110, 1114111) || ']*'
    AND url NOT GLOB '*%' AND url NOT GLOB '*%[0-9A-Fa-f]' AND url NOT GLOB '*%[^0-9A-Fa-f]*' AND url NOT GLOB '*%[0-9A-Fa-f][^0-9A-Fa-f]*'
    AND fragment NOT GLOB '*#*'
    AND authority NOT GLOB '*@*'
    AND host <> ''
    AND (port_part = '' OR (port_part GLOB ':*' AND substr(port_part, 2) NOT GLOB '*[^0-9]*' AND (port_part = ':' OR CAST(substr(port_part, 2) AS INTEGER) <= 65535)))
    AND path || query || fragment NOT GLOB '*[[]*' AND path || query || fragment NOT GLOB '*[]]*'
    AND path NOT GLOB '//*'
    AND replace(lower(path), '%2e', '.') || '/' NOT GLOB '*/./*' AND replace(lower(path), '%2e', '.') || '/' NOT GLOB '*/../*'
    AND (v4 IS NULL OR (
          length(v4) - length(replace(v4, '.', '')) = 3
          AND o1 <> '' AND o1 NOT GLOB '*[^0-9]*' AND (o1 = '0' OR o1 NOT GLOB '0*') AND length(o1) <= 3 AND CAST(o1 AS INTEGER) <= 255
          AND o2 <> '' AND o2 NOT GLOB '*[^0-9]*' AND (o2 = '0' OR o2 NOT GLOB '0*') AND length(o2) <= 3 AND CAST(o2 AS INTEGER) <= 255
          AND o3 <> '' AND o3 NOT GLOB '*[^0-9]*' AND (o3 = '0' OR o3 NOT GLOB '0*') AND length(o3) <= 3 AND CAST(o3 AS INTEGER) <= 255
          AND o4 <> '' AND o4 NOT GLOB '*[^0-9]*' AND (o4 = '0' OR o4 NOT GLOB '0*') AND length(o4) <= 3 AND CAST(o4 AS INTEGER) <= 255))
    AND CASE WHEN is_ip6 THEN
          host GLOB '[[]*[]]' AND ip6 NOT GLOB '*[^.0-9:A-Fa-f]*'
          AND ip6 GLOB '*:*:*' AND ip6 NOT GLOB '*:::*'
          AND length(ip6) - length(replace(ip6, '::', '')) <= 2
          AND ip6 NOT GLOB '*[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]*'
          AND ip6 NOT GLOB ':[^:]*' AND ip6 NOT GLOB '*[^:]:'
          AND (ip6 NOT GLOB '*.*' OR substr(ip6, 1, length(rtrim(ip6, replace(ip6, ':', '')))) NOT GLOB '*.*')
          AND CASE WHEN ip6 GLOB '*::*'
                   THEN (length(ip6) - length(replace(ip6, ':', ''))) - (ip6 GLOB '::*') - (ip6 GLOB '*::') + (ip6 GLOB '*.*') <= 7
                   ELSE (length(ip6) - length(replace(ip6, ':', ''))) + 1 + (ip6 GLOB '*.*') = 8 END
        ELSE
          domain <> '' AND domain NOT GLOB '*[^-.0-9A-Za-z]*'
          AND domain NOT GLOB '.*' AND domain NOT GLOB '*.' AND domain NOT GLOB '*..*'
          AND domain NOT GLOB '*' || replace(printf('%64s', ''), ' ', '[^.]') || '*'
          AND length(domain) <= 253
        END
  )
)
BEGIN
  SELECT RAISE(ABORT, 'creatives: target_url and image_url must be valid https URLs (ARC-ENT-12, D-053)');
END;

-- Impressions and clicks are APPEND-ONLY (P07-T01 deliverable; ARC-ENT-12).
CREATE TRIGGER ad_impressions_no_update
BEFORE UPDATE ON ad_impressions
BEGIN
  SELECT RAISE(ABORT, 'ad_impressions is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER ad_impressions_no_delete
BEFORE DELETE ON ad_impressions
BEGIN
  SELECT RAISE(ABORT, 'ad_impressions is append-only: DELETE is not allowed');
END;

CREATE TRIGGER ad_clicks_no_update
BEFORE UPDATE ON ad_clicks
BEGIN
  SELECT RAISE(ABORT, 'ad_clicks is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER ad_clicks_no_delete
BEFORE DELETE ON ad_clicks
BEGIN
  SELECT RAISE(ABORT, 'ad_clicks is append-only: DELETE is not allowed');
END;
