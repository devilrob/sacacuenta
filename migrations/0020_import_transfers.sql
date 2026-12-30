-- Author: Roberto Martin — www.getconnection.us
-- 0020_import_transfers (v1.1.0, milestone 3): a large copy on its way is one thing, with what it has to be when it is complete. Forward-only: never edit
-- this file once it has been applied; corrections are new migrations.
--
-- In 0019 every part had an age of its own and nothing said how many there had to be. When only the first ones were old enough to be deleted, the others
-- passed for the whole copy. Now the first request says how many parts, products and bytes the copy has, and the digest of all of it; one date
-- counts for all; and a part cannot exist without its transfer.
--
-- `import_parts` only had copies waiting for a decision, never products, and those cannot be told complete. It is made again, empty: whoever was half way
-- chooses the file again. No other table is touched.
DROP TABLE import_parts;

CREATE TABLE import_transfers (
  id           TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  user_id      TEXT NOT NULL UNIQUE REFERENCES users (id),
  parts        INTEGER NOT NULL CHECK (parts >= 1),
  products     INTEGER NOT NULL CHECK (products >= 0),
  bytes        INTEGER NOT NULL CHECK (bytes >= 1),
  sha256       TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at   TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  imported_at  TEXT CHECK (imported_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', imported_at) IS imported_at)
) STRICT;

CREATE INDEX import_transfers_created_at_idx ON import_transfers (created_at);

-- The only change is that it was imported, once.
CREATE TRIGGER import_transfers_immutable
BEFORE UPDATE ON import_transfers
WHEN OLD.imported_at IS NOT NULL OR NEW.imported_at IS NULL OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.parts IS NOT OLD.parts
  OR NEW.products IS NOT OLD.products OR NEW.bytes IS NOT OLD.bytes OR NEW.sha256 IS NOT OLD.sha256 OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'import_transfers: only imported_at can be set, once');
END;

CREATE TABLE import_parts (
  transfer_id  TEXT NOT NULL REFERENCES import_transfers (id) ON DELETE CASCADE,
  position     INTEGER NOT NULL CHECK (position >= 0),
  bytes        INTEGER NOT NULL CHECK (bytes >= 1),
  sha256       TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  content      TEXT NOT NULL CHECK (json_valid(content)),
  PRIMARY KEY (transfer_id, position)
) STRICT;

CREATE TRIGGER import_parts_immutable
BEFORE UPDATE ON import_parts
BEGIN
  SELECT RAISE(ABORT, 'import_parts: rows are immutable');
END;
