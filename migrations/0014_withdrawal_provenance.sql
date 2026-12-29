-- Author: Roberto Martin — www.getconnection.us
-- 0014_withdrawal_provenance (v1.1.0): a withdrawal is an observation of its own, made by the answer that no longer brought the currency. It may come
-- from another source than the last value, so its origin is stored apart. Additive. Forward-only: never edit this file once it has been applied;
-- corrections are new migrations.

-- Who last observed that the instrument is not published: 1 a simulation, 0 the real service. NULL while it is published, and for a withdrawal recorded
-- before this migration, whose origin was not stored: it is then attributed to nobody.
ALTER TABLE provider_instruments ADD COLUMN unpublished_is_mock INTEGER CHECK (unpublished_is_mock IS NULL OR unpublished_is_mock IN (0, 1));

-- Origin of the last valid answer, and of the last one complete enough to say what is NOT published. NULL when it is not known.
ALTER TABLE provider_sync_state ADD COLUMN answer_is_mock INTEGER CHECK (answer_is_mock IS NULL OR answer_is_mock IN (0, 1));
ALTER TABLE provider_sync_state ADD COLUMN absence_is_mock INTEGER CHECK (absence_is_mock IS NULL OR absence_is_mock IN (0, 1));

-- The one origin that is certain: every value of an answer carries its identity and was stored with its mark.
UPDATE provider_sync_state SET answer_is_mock = (SELECT max(is_mock) FROM provider_instruments WHERE provider_instruments.provider = provider_sync_state.provider AND sync_id = provider_sync_state.current_id);
