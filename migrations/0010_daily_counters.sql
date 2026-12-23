-- Author: Roberto Martin — www.getconnection.us
-- 0010_daily_counters (P08-T04): the daily operational counters, exactly the ARC-ENT-13 `daily_counters` row. One row per
-- UTC day and metric holding an aggregate number only: no user, profile, session, token, IP or any other identifier or
-- dimension is ever stored here (PHASE_08 P08-T04, OD-P08-T04-02, OD-P08-T04-10).
-- Forward-only. Applied by src/server/db/migrate.ts inside one transaction: never edit this file once it has been applied
-- or accepted (ARC-DB-3); corrections are new migrations. Conventions: ARC-ENT-1 (NOT NULL by default, STRICT tables,
-- enums as TEXT with CHECK), ARC-DB-5 (UTC).
--
-- `day` is the UTC calendar day of the observation (`YYYY-MM-DD`). `metric` is one of exactly the three names the Owner
-- decided. `value` is MUTABLE (ARC-ENT-13): it is raised by an atomic upsert (`value = value + delta`), never read and
-- rewritten by application code, and can never be negative.

CREATE TABLE daily_counters (
  day    TEXT    NOT NULL
         CHECK (length(day) = 10 AND length(CAST(day AS BLOB)) = 10 AND date(day) IS day),
  metric TEXT    NOT NULL
         CHECK (metric IN ('valuations_served', 'rate_refresh_success', 'rate_refresh_failure')),
  value  INTEGER NOT NULL CHECK (value >= 0),
  PRIMARY KEY (day, metric)
) STRICT;
