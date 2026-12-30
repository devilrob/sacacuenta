-- Author: Roberto Martin — www.getconnection.us
-- 0019_import_parts (v1.1.0, milestone 3): the parts of a large copy while it arrives. Additive. Forward-only: never edit this file once it has been
-- applied; corrections are new migrations.
--
-- A copy of any size has to be checked and written whole, and a request takes about a megabyte. Its parts, already checked, wait here until the visitor
-- decides; no product is read from this table. A visitor has one copy waiting: starting another deletes it, and so does the import. What is left behind
-- is deleted when anybody starts one, after a day. Rows are never changed. No existing table is touched.
CREATE TABLE import_parts (
  user_id     TEXT NOT NULL REFERENCES users (id),
  position    INTEGER NOT NULL CHECK (position >= 0),
  upload_id   TEXT NOT NULL CHECK (length(upload_id) = 36),
  content     TEXT NOT NULL CHECK (json_valid(content)),
  created_at  TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  PRIMARY KEY (user_id, position)
) STRICT;

CREATE INDEX import_parts_created_at_idx ON import_parts (created_at);

CREATE TRIGGER import_parts_immutable
BEFORE UPDATE ON import_parts
BEGIN
  SELECT RAISE(ABORT, 'import_parts: rows are immutable');
END;
