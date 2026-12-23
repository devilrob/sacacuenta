-- Author: Roberto Martin — www.getconnection.us
-- 0007_admin_sessions (P08-T01): the server-side admin session store, exactly the ARC-ENT-13 `admin_sessions` row (ARC-ID-16,
-- ARC-ADM-2). It is a separate store from the anonymous `sessions` table: an admin row never references a user and an
-- anonymous row never authenticates an admin.
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been applied
-- or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 id, UTC ISO-8601
-- millisecond `Z` timestamps per ARC-DB-5 (`IS`, not `=`: strftime yields NULL for an impossible date and a NULL CHECK would
-- pass), NOT NULL by default).
--
-- Only the SHA-256 digest of the admin token is stored (ARC-ID-16 → ARC-ID-3): lowercase hex, 64 characters, checked on its
-- bytes as well (SQLite text functions and GLOB stop at an embedded U+0000). No plaintext token, password, password hash,
-- IP address, header, User-Agent or user identifier is stored (ARC-SEC-11: client IPs never reach SQLite).
-- `expires_at` is the absolute expiry; the idle expiry is `last_seen_at` plus the P08-T01 idle lifetime (a constant in
-- src/server/admin/auth.ts). Mutability (ARC-ENT-1(g)): `id`, `token_hash`, `created_at`, `expires_at` IMMUTABLE;
-- `last_seen_at` MUTABLE; `revoked_at` SET-ONCE.

CREATE TABLE admin_sessions (
  id           TEXT NOT NULL PRIMARY KEY
               CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  token_hash   TEXT NOT NULL UNIQUE
               CHECK (length(token_hash) = 64 AND length(CAST(token_hash AS BLOB)) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  last_seen_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_seen_at) IS last_seen_at),
  expires_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  revoked_at   TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', revoked_at) IS revoked_at),
  CHECK (expires_at > created_at),
  CHECK (last_seen_at >= created_at)
) STRICT;

-- IMMUTABLE columns: a session keeps its identity, digest, creation time and absolute expiry for its whole life.
CREATE TRIGGER admin_sessions_immutable
BEFORE UPDATE OF id, token_hash, created_at, expires_at ON admin_sessions
BEGIN
  SELECT RAISE(ABORT, 'admin_sessions: id, token_hash, created_at and expires_at are immutable');
END;

-- SET-ONCE `revoked_at`: once revoked, a session stays revoked with its first revocation time.
CREATE TRIGGER admin_sessions_revoked_set_once
BEFORE UPDATE OF revoked_at ON admin_sessions
WHEN OLD.revoked_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'admin_sessions: revoked_at is set once');
END;
