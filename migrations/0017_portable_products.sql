-- Author: Roberto Martin — www.getconnection.us
-- 0017_portable_products (v1.1.0, milestone 3): the identity of a product in the copies that its owner downloads. Additive. Forward-only: never edit
-- this file once it has been applied; corrections are new migrations.
--
-- A product brought back from a copy gets a new `id`, because ids are unique in the whole site and saying that one is taken would tell something about
-- another visitor. Without the id that it had in the copy, bringing the same copy twice would duplicate every product. NULL: a product created here,
-- whose identity in a copy is its own `id`. No existing row is changed.
ALTER TABLE products ADD COLUMN portable_id TEXT
  CHECK (portable_id IS NULL OR portable_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]');

-- One live product of each visitor for each one of a copy. A replaced product stays, deleted, with its history.
CREATE UNIQUE INDEX products_portable_id_idx ON products (user_id, portable_id) WHERE portable_id IS NOT NULL AND deleted_at IS NULL;

CREATE TRIGGER products_portable_id_immutable
BEFORE UPDATE ON products
WHEN NEW.portable_id IS NOT OLD.portable_id
BEGIN
  SELECT RAISE(ABORT, 'products: portable_id is immutable');
END;
