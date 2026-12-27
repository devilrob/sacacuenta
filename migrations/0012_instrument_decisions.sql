-- Author: Roberto Martin — www.getconnection.us
-- 0012_instrument_decisions (v1.1.0): keeps the administrator's own decision about an instrument apart from what can be offered now, and marks
-- simulated values. Additive. Forward-only: never edit this file once it has been applied; corrections are new migrations.

-- The administrator's last decision: 1 shown, 0 hidden, NULL never decided (the default for the code applies). `visible` stays the effective state,
-- which is 0 while the provider classifies the instrument as something that cannot be used; this column survives that.
ALTER TABLE provider_instruments ADD COLUMN owner_visible INTEGER CHECK (owner_visible IS NULL OR owner_visible IN (0, 1));

-- The value came from a simulated provider (`ELTOQUE_SIMULATED=true`), never from elTOQUE.
ALTER TABLE provider_instruments ADD COLUMN is_mock INTEGER NOT NULL DEFAULT 0 CHECK (is_mock IN (0, 1));

-- Rows written before this migration. While an instrument had no value its decision was lost, so it stays hidden until the administrator decides.
UPDATE provider_instruments SET owner_visible = CASE
  WHEN activated_at IS NOT NULL AND cup_per_unit IS NOT NULL THEN visible
  WHEN activated_at IS NOT NULL THEN 0
  WHEN visible = 0 AND code IN ('USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA') THEN 0
  ELSE NULL
END;
