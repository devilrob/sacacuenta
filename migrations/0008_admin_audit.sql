-- Author: Roberto Martin — www.getconnection.us
-- 0008_admin_audit (P08-T02): the append-only admin audit trail, exactly the ARC-ENT-13 `admin_audit` row (ARC-ADM-3). Every
-- admin mutation writes one row in the same transaction as the mutation; login, logout and failed login are recorded too
-- (PHASE_08 P08-T02, OD-P08-T02-A/B/C). APPEND-ONLY (ARC-ENT-1(g)): UPDATE and DELETE fail.
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been applied
-- or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (TEXT lowercase UUIDv4 id, UTC ISO-8601
-- millisecond `Z` timestamps per ARC-DB-5 (`IS`, not `=`: strftime yields NULL for an impossible date and a NULL CHECK would
-- pass), NOT NULL by default, `NULL` never replaced by an empty string).
--
-- `summary` is a server-generated text of at most 500 characters without secrets or PII (ARC-ENT-13); `request_id` is the
-- ARC-API-5 request id (`req_` + 32 lowercase hex), checked on its bytes as well (SQLite text functions and GLOB stop at an
-- embedded U+0000). No token, digest, password, cookie, request body, IP address, User-Agent or submitted username is ever
-- stored here (ARC-SEC-11/12). `action` names the event (`login`, `logout`, `login_failed`, and later admin mutations).

CREATE TABLE admin_audit (
  id         TEXT NOT NULL PRIMARY KEY
             CHECK (id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  at         TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', at) IS at),
  action     TEXT NOT NULL
             CHECK (length(action) BETWEEN 1 AND 64 AND length(CAST(action AS BLOB)) = length(action) AND action GLOB '[a-z]*' AND action NOT GLOB '*[^a-z_]*'),
  target     TEXT CHECK (target IS NULL OR (length(target) BETWEEN 1 AND 200 AND instr(CAST(target AS BLOB), X'00') = 0)),
  summary    TEXT NOT NULL
             CHECK (length(summary) BETWEEN 1 AND 500 AND instr(CAST(summary AS BLOB), X'00') = 0),
  request_id TEXT NOT NULL
             CHECK (length(request_id) = 36 AND length(CAST(request_id AS BLOB)) = 36 AND request_id GLOB 'req_*' AND substr(request_id, 5) NOT GLOB '*[^0-9a-f]*')
) STRICT;

-- APPEND-ONLY: a written audit row is never changed or removed.
CREATE TRIGGER admin_audit_no_update
BEFORE UPDATE ON admin_audit
BEGIN
  SELECT RAISE(ABORT, 'admin_audit is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER admin_audit_no_delete
BEFORE DELETE ON admin_audit
BEGIN
  SELECT RAISE(ABORT, 'admin_audit is append-only: DELETE is not allowed');
END;
