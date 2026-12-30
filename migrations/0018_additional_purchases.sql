-- Author: Roberto Martin — www.getconnection.us
-- 0018_additional_purchases (v1.1.0, milestone 3): more than one purchase of a product. Additive. Forward-only: never edit this file once it has been
-- applied; corrections are new migrations.
--
-- `product_acquisition_versions` stays one append-only chain for each product. Until here every version after the first one corrected the version before
-- it. A version with `is_new_purchase = 1` corrects nothing: it is another purchase, and the versions after it, until the next one, are its corrections.
-- The table (0004) demands a reason in every version after the first; a purchase has none, so it carries the fixed text below, which is never shown.
--
-- 0 in every existing row, which is what they are: the first purchase or a correction of it. No row is rewritten.
ALTER TABLE product_acquisition_versions ADD COLUMN is_new_purchase INTEGER NOT NULL DEFAULT 0
  CHECK (is_new_purchase = 0 OR (is_new_purchase = 1 AND version > 1 AND correction_reason = 'NEW_PURCHASE'));
