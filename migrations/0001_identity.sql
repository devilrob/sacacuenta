-- Author: Roberto Martin — www.getconnection.us
-- 0001_identity (P02-T02): anonymous identity storage, exactly ARC-ENT-2 (users) and ARC-ENT-3 (sessions).
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been
-- applied or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 ids,
-- UTC ISO-8601 millisecond `Z` timestamps per ARC-DB-5 (`IS`, not `=`: strftime yields NULL for an impossible date and a NULL CHECK would pass), enums as TEXT with CHECK, NOT NULL by default).

CREATE TABLE users (
  id           TEXT NOT NULL PRIMARY KEY
               CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  last_seen_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_seen_at) IS last_seen_at),
  status       TEXT NOT NULL CHECK (status IN ('ACTIVE', 'DISABLED'))
) STRICT;

CREATE TABLE sessions (
  id           TEXT NOT NULL PRIMARY KEY
               CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  user_id      TEXT NOT NULL REFERENCES users (id),
  token_hash   TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  last_seen_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_seen_at) IS last_seen_at),
  expires_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  revoked_at   TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', revoked_at) IS revoked_at)
) STRICT;

-- Session lookup is by equality on token_hash (ARC-ID-12): the UNIQUE constraint above provides that index.
-- The foreign key column is indexed for owner lookups and to keep parent-side checks cheap.
CREATE INDEX sessions_user_id_idx ON sessions (user_id);
