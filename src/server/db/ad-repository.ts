/** Author: Roberto Martin — www.getconnection.us */
import { CAMPAIGN_STATUSES, CREATIVE_KINDS, type AdEvent, type AdSlot, type Advertiser, type Campaign, type CampaignSlot, type CampaignStatus, type Creative, type CreativeKind } from '../../domain/ads/model';
import type {
  AdClock,
  AdIdGenerator,
  AdRepository,
  AdSlotChanges,
  AdvertiserChanges,
  CampaignChanges,
  CampaignDayCounts,
  CampaignDayRange,
  CreativeChanges,
  NewAdEvent,
  NewAdSlot,
  NewAdvertiser,
  NewCampaign,
  NewCreative,
  SingleUseAdEvent,
  SingleUseOutcome,
  SlotCandidate,
} from '../../domain/ads/repository';
import type { AdminAdsUnitOfWork } from '../../domain/admin/repository';
import { createAdminAuditRepository } from './admin-audit-repository';
import { runSynchronousTransaction } from './admin-session-repository';
import { migrationExecutor, type Database, type MigrationExecutor, type SqlRow } from './connection';

/**
 * SQLite adapter of the `AdRepository` port over the internal ad tables (ARC-ENT-12, ARC-ADS-3). It
 * runs on the ONE managed connection through the DB layer's internal executor and holds data manipulation only; the
 * schema, CHECKs and triggers belong to `migrations/0005_ads.sql`. Booleans are stored as INTEGER 0|1 (ARC-ENT-1(d)).
 * The only UPDATEs are the MUTABLE columns ARC-ENT-12 marks (slot and advertiser `name`, `active`; campaign `name`,
 * `status`, `starts_at`, `ends_at`, `weight`; creative `headline`, `body`, `image_url`, `target_url`, `active`),
 * chosen from a fixed per-table column list, never from input; impressions and clicks are only INSERTed, with no user
 * identifier. The only DELETE is the purge of safely expired
 * `ad_tracking_uses` rows (ARC-SEC-10); no ad data or event is ever deleted. It selects, gates and counts
 * nothing: other modules do that.
 */

/** a use row may be purged only once `expires_at` <= now − 600 s (one further lifetime as a clock-step margin). */
export const USE_PURGE_MARGIN_MS = 600_000;

/** Thrown inside the claim transaction when the use already exists, so that the whole transaction rolls back. */
class AlreadyUsed extends Error {}
export interface AdRepositoryDeps {
  readonly ids: AdIdGenerator;
  readonly clock: AdClock;
}

/**
 * With `{ inTransaction: true }` the operations run inside a transaction the CALLER already opened (see
 * `createAdminAdsUnitOfWork`), so they open no second, nested one. The statements are unchanged.
 */
export function createAdRepository(db: Database, deps: AdRepositoryDeps, options: { readonly inTransaction?: boolean } = {}): AdRepository {
  const sql = migrationExecutor(db);
  const now = (): string => deps.clock.now().toISOString();
  const atomic = <T>(work: () => T): T => (options.inTransaction === true ? work() : sql.transaction(work));

  const getSlot = (id: string): AdSlot | null => one(sql, 'SELECT * FROM ad_slots WHERE id = ?', id, toSlot);
  const getAdvertiser = (id: string): Advertiser | null => one(sql, 'SELECT * FROM advertisers WHERE id = ?', id, toAdvertiser);
  const getCampaign = (id: string): Campaign | null => one(sql, 'SELECT * FROM campaigns WHERE id = ?', id, toCampaign);
  const getCreative = (id: string): Creative | null => one(sql, 'SELECT * FROM creatives WHERE id = ?', id, toCreative);

  /** Runs one UPDATE of a MUTABLE column and reads the row back; `null` (nothing written) when the id is missing. */
  const change = <T>(get: (id: string) => T | null, id: string, statement: string, value: string | number): T | null =>
    atomic(() => {
      if (get(id) === null) return null;
      sql.run(statement, value, id);
      return written(get(id));
    });

  /** One UPDATE of the allowlisted columns that `changes` names (column names come from `columns`, values are bound). */
  const edit = <T>(get: (id: string) => T | null, table: string, columns: Readonly<Record<string, string>>, id: string, changes: object): T | null => {
    const named = Object.entries(changes).filter(([, value]) => value !== undefined);
    const unknown = named.filter(([key]) => !Object.hasOwn(columns, key)).map(([key]) => key);
    if (unknown.length > 0) throw new Error(`ad update: ${table} has no mutable field ${unknown.join(', ')}`);
    return atomic(() => {
      if (get(id) === null) return null;
      const keys = Object.keys(columns).filter((key) => named.some(([name]) => name === key));
      if (keys.length > 0) {
        const values = keys.map((key) => {
          const value = (changes as Record<string, unknown>)[key];
          return typeof value === 'boolean' ? flag(value) : (value as string | number | null);
        });
        sql.run(`UPDATE ${table} SET ${keys.map((key) => `${columns[key]} = ?`).join(', ')} WHERE id = ?`, ...values, id);
      }
      return written(get(id));
    });
  };

  const appendEvent = (table: 'ad_impressions' | 'ad_clicks', input: NewAdEvent): AdEvent => {
    const id = deps.ids.newId();
    return atomic(() => {
      if (table === 'ad_impressions') {
        sql.run('INSERT INTO ad_impressions (id, creative_id, slot_id, occurred_at, created_at) VALUES (?, ?, ?, ?, ?)', id, input.creativeId, input.slotId, input.occurredAt, now());
      } else {
        sql.run('INSERT INTO ad_clicks (id, creative_id, slot_id, occurred_at, created_at) VALUES (?, ?, ?, ?, ?)', id, input.creativeId, input.slotId, input.occurredAt, now());
      }
      const row = sql.all(`SELECT * FROM ${table} WHERE id = ?`, id)[0];
      return toEvent(written(row ?? null));
    });
  };

  return {
    createSlot(input: NewAdSlot): AdSlot {
      const id = deps.ids.newId();
      return atomic(() => {
        sql.run('INSERT INTO ad_slots (id, key, name, active, created_at) VALUES (?, ?, ?, ?, ?)', id, input.key, input.name, flag(input.active), now());
        return written(getSlot(id));
      });
    },
    getSlot,
    listSlots: () => sql.all('SELECT * FROM ad_slots ORDER BY created_at, id').map(toSlot),
    updateSlot: (id: string, changes: AdSlotChanges) => edit(getSlot, 'ad_slots', SLOT_COLUMNS, id, changes),
    setSlotActive: (id, active) => change(getSlot, id, 'UPDATE ad_slots SET active = ? WHERE id = ?', flag(active)),

    createAdvertiser(input: NewAdvertiser): Advertiser {
      const id = deps.ids.newId();
      return atomic(() => {
        sql.run('INSERT INTO advertisers (id, name, active, created_at) VALUES (?, ?, ?, ?)', id, input.name, flag(input.active), now());
        return written(getAdvertiser(id));
      });
    },
    getAdvertiser,
    listAdvertisers: () => sql.all('SELECT * FROM advertisers ORDER BY created_at, id').map(toAdvertiser),
    updateAdvertiser: (id: string, changes: AdvertiserChanges) => edit(getAdvertiser, 'advertisers', ADVERTISER_COLUMNS, id, changes),
    setAdvertiserActive: (id, active) => change(getAdvertiser, id, 'UPDATE advertisers SET active = ? WHERE id = ?', flag(active)),

    createCampaign(input: NewCampaign): Campaign {
      const id = deps.ids.newId();
      return atomic(() => {
        sql.run(
          'INSERT INTO campaigns (id, advertiser_id, name, status, starts_at, ends_at, weight, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          id,
          input.advertiserId,
          input.name,
          input.status,
          input.startsAt,
          input.endsAt,
          input.weight,
          now(),
        );
        return written(getCampaign(id));
      });
    },
    getCampaign,
    listCampaigns: () => sql.all('SELECT * FROM campaigns ORDER BY created_at, id').map(toCampaign),
    updateCampaign: (id: string, changes: CampaignChanges) => edit(getCampaign, 'campaigns', CAMPAIGN_COLUMNS, id, changes),
    setCampaignStatus: (id, status) => change(getCampaign, id, 'UPDATE campaigns SET status = ? WHERE id = ?', status),

    addCampaignSlot(campaignId: string, slotId: string): CampaignSlot {
      const id = deps.ids.newId();
      return atomic(() => {
        sql.run('INSERT INTO campaign_slots (id, campaign_id, slot_id, created_at) VALUES (?, ?, ?, ?)', id, campaignId, slotId, now());
        return toCampaignSlot(written(sql.all('SELECT * FROM campaign_slots WHERE id = ?', id)[0] ?? null));
      });
    },
    listCampaignSlots(campaignId: string): CampaignSlot[] {
      return sql.all('SELECT * FROM campaign_slots WHERE campaign_id = ? ORDER BY created_at, id', campaignId).map(toCampaignSlot);
    },

    createCreative(input: NewCreative): Creative {
      const id = deps.ids.newId();
      return atomic(() => {
        sql.run(
          'INSERT INTO creatives (id, campaign_id, kind, headline, body, image_url, target_url, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          id,
          input.campaignId,
          input.kind,
          input.headline,
          input.body,
          input.imageUrl,
          input.targetUrl,
          flag(input.active),
          now(),
        );
        return written(getCreative(id));
      });
    },
    getCreative,
    listCreatives: () => sql.all('SELECT * FROM creatives ORDER BY created_at, id').map(toCreative),
    updateCreative: (id: string, changes: CreativeChanges) => edit(getCreative, 'creatives', CREATIVE_COLUMNS, id, changes),
    setCreativeActive: (id, active) => change(getCreative, id, 'UPDATE creatives SET active = ? WHERE id = ?', flag(active)),

    listSlotCandidates(slotKey: string): SlotCandidate[] {
      return sql.all(SLOT_CANDIDATES, slotKey).map(toSlotCandidate);
    },

    campaignDayCounts: (range: CampaignDayRange): CampaignDayCounts[] =>
      sql.all(CAMPAIGN_DAY_COUNTS, range.from, range.to, range.from, range.to).map((row) => ({
        campaignId: text(row, 'campaign_id'),
        day: text(row, 'day'),
        impressions: integer(row, 'impressions'),
        clicks: integer(row, 'clicks'),
      })),

    recordImpression: (input) => appendEvent('ad_impressions', input),
    recordClick: (input) => appendEvent('ad_clicks', input),

    /**
     * ONE `BEGIN IMMEDIATE` transaction — purge safely expired uses, insert the use row (the primary key
     * (purpose, use_id) is the authority: a conflict means an earlier use and rolls everything back), append the event.
     * Commit = the one successful use; any throw leaves neither row. `BEGIN IMMEDIATE` serialises writers across processes.
     */
    recordEventOnce(input: SingleUseAdEvent): SingleUseOutcome {
      const purpose = input.kind === 'IMPRESSION' ? 'ad-impression' : 'ad-click';
      const purgeUpTo = new Date(Date.parse(input.event.occurredAt) - USE_PURGE_MARGIN_MS).toISOString();
      const id = deps.ids.newId();
      try {
        sql.transaction(() => {
          sql.run('DELETE FROM ad_tracking_uses WHERE expires_at <= ?', purgeUpTo);
          const claimed = sql.all(
            'INSERT INTO ad_tracking_uses (purpose, use_id, expires_at) VALUES (?, ?, ?) ON CONFLICT (purpose, use_id) DO NOTHING RETURNING use_id',
            purpose,
            input.useId,
            input.expiresAt,
          );
          if (claimed.length !== 1) throw new AlreadyUsed();
          const { creativeId, slotId, occurredAt } = input.event;
          if (input.kind === 'IMPRESSION') {
            sql.run('INSERT INTO ad_impressions (id, creative_id, slot_id, occurred_at, created_at) VALUES (?, ?, ?, ?, ?)', id, creativeId, slotId, occurredAt, now());
          } else {
            sql.run('INSERT INTO ad_clicks (id, creative_id, slot_id, occurred_at, created_at) VALUES (?, ?, ?, ?, ?)', id, creativeId, slotId, occurredAt, now());
          }
        });
      } catch (error) {
        if (error instanceof AlreadyUsed) return 'ALREADY_USED';
        throw error;
      }
      return 'RECORDED';
    },
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Row mapping (the schema guarantees the shapes; a mismatch is an invariant violation, not user input)                */
/* ------------------------------------------------------------------------------------------------------------------ */

const flag = (value: boolean): number => (value ? 1 : 0);

/**
 * The MUTABLE columns of each table, the only ones `edit` can write. The key is the port field, the value
 * the column. Ids, the slot key, foreign keys, `kind` and `created_at` are deliberately absent.
 */
const SLOT_COLUMNS = { name: 'name', active: 'active' } as const;
const ADVERTISER_COLUMNS = { name: 'name', active: 'active' } as const;
const CAMPAIGN_COLUMNS = { name: 'name', status: 'status', startsAt: 'starts_at', endsAt: 'ends_at', weight: 'weight' } as const;
const CREATIVE_COLUMNS = { headline: 'headline', body: 'body', imageUrl: 'image_url', targetUrl: 'target_url', active: 'active' } as const;

/** Impressions and clicks per campaign and UTC day (the first ten characters of `occurred_at`, ARC-DB-5) in `[from, to)`. */
const CAMPAIGN_DAY_COUNTS = `SELECT campaign_id, day, SUM(i) AS impressions, SUM(k) AS clicks FROM (
    SELECT cr.campaign_id AS campaign_id, substr(e.occurred_at, 1, 10) AS day, 1 AS i, 0 AS k
      FROM ad_impressions e JOIN creatives cr ON cr.id = e.creative_id WHERE e.occurred_at >= ? AND e.occurred_at < ?
    UNION ALL
    SELECT cr.campaign_id AS campaign_id, substr(e.occurred_at, 1, 10) AS day, 0 AS i, 1 AS k
      FROM ad_clicks e JOIN creatives cr ON cr.id = e.creative_id WHERE e.occurred_at >= ? AND e.occurred_at < ?
  ) GROUP BY campaign_id, day ORDER BY campaign_id, day`;

function one<T>(sql: MigrationExecutor, statement: string, id: string, map: (row: SqlRow) => T): T | null {
  const row = sql.all(statement, id)[0];
  return row === undefined ? null : map(row);
}

/** A row this transaction just wrote: it must exist. */
function written<T>(value: T | null): T {
  if (value === null) throw new Error('ad repository lost the row it wrote');
  return value;
}

function text(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new Error(`ad row: ${column} is not TEXT`);
  return value;
}

function nullableText(row: SqlRow, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error(`ad row: ${column} is not TEXT or NULL`);
  return value;
}

function integer(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`ad row: ${column} is not INTEGER`);
  return value;
}

function boolean(row: SqlRow, column: string): boolean {
  const value = integer(row, column);
  if (value !== 0 && value !== 1) throw new Error(`ad row: ${column} is not a 0|1 boolean`);
  return value === 1;
}

function member<T extends string>(row: SqlRow, column: string, allowed: readonly T[]): T {
  const value = text(row, column);
  if (!(allowed as readonly string[]).includes(value)) throw new Error(`ad row: ${column} has an unknown value`);
  return value as T;
}

const toSlot = (row: SqlRow): AdSlot => ({
  id: text(row, 'id'),
  key: text(row, 'key'),
  name: text(row, 'name'),
  active: boolean(row, 'active'),
  createdAt: text(row, 'created_at'),
});

const toAdvertiser = (row: SqlRow): Advertiser => ({
  id: text(row, 'id'),
  name: text(row, 'name'),
  active: boolean(row, 'active'),
  createdAt: text(row, 'created_at'),
});

const toCampaign = (row: SqlRow): Campaign => ({
  id: text(row, 'id'),
  advertiserId: text(row, 'advertiser_id'),
  name: text(row, 'name'),
  status: member<CampaignStatus>(row, 'status', CAMPAIGN_STATUSES),
  startsAt: text(row, 'starts_at'),
  endsAt: nullableText(row, 'ends_at'),
  weight: integer(row, 'weight'),
  createdAt: text(row, 'created_at'),
});

const toCampaignSlot = (row: SqlRow): CampaignSlot => ({
  id: text(row, 'id'),
  campaignId: text(row, 'campaign_id'),
  slotId: text(row, 'slot_id'),
  createdAt: text(row, 'created_at'),
});

const toCreative = (row: SqlRow): Creative => ({
  id: text(row, 'id'),
  campaignId: text(row, 'campaign_id'),
  kind: member<CreativeKind>(row, 'kind', CREATIVE_KINDS),
  headline: text(row, 'headline'),
  body: nullableText(row, 'body'),
  imageUrl: nullableText(row, 'image_url'),
  targetUrl: text(row, 'target_url'),
  active: boolean(row, 'active'),
  createdAt: text(row, 'created_at'),
});

/** Read-only candidate rows for one slot key (a single SELECT; the prefixes keep the joined columns apart). */
const SLOT_CANDIDATES = `SELECT
    s.id AS s_id, s.key AS s_key, s.name AS s_name, s.active AS s_active, s.created_at AS s_created_at,
    a.active AS a_active,
    c.id AS c_id, c.advertiser_id AS c_advertiser_id, c.name AS c_name, c.status AS c_status, c.starts_at AS c_starts_at,
    c.ends_at AS c_ends_at, c.weight AS c_weight, c.created_at AS c_created_at,
    cr.id AS cr_id, cr.campaign_id AS cr_campaign_id, cr.kind AS cr_kind, cr.headline AS cr_headline, cr.body AS cr_body,
    cr.image_url AS cr_image_url, cr.target_url AS cr_target_url, cr.active AS cr_active, cr.created_at AS cr_created_at
  FROM ad_slots s
  JOIN campaign_slots cs ON cs.slot_id = s.id
  JOIN campaigns c ON c.id = cs.campaign_id
  JOIN advertisers a ON a.id = c.advertiser_id
  JOIN creatives cr ON cr.campaign_id = c.id
  WHERE s.key = ?
  ORDER BY c.id, cr.id`;

/** The columns of one prefixed group, with the prefix removed. */
function part(row: SqlRow, prefix: string): SqlRow {
  const out: Record<string, SqlRow[string]> = {};
  for (const [column, value] of Object.entries(row)) if (column.startsWith(prefix)) out[column.slice(prefix.length)] = value;
  return out;
}

const toSlotCandidate = (row: SqlRow): SlotCandidate => ({
  slot: toSlot(part(row, 's_')),
  advertiserActive: boolean(row, 'a_active'),
  campaign: toCampaign(part(row, 'c_')),
  creative: toCreative(part(row, 'cr_')),
});

const toEvent = (row: SqlRow): AdEvent => ({
  id: text(row, 'id'),
  creativeId: text(row, 'creative_id'),
  slotId: text(row, 'slot_id'),
  occurredAt: text(row, 'occurred_at'),
  createdAt: text(row, 'created_at'),
});

/**
 * The ads unit of work, the analogue of `createAdminRatesUnitOfWork`. ONE `BEGIN IMMEDIATE …
 * COMMIT` on the managed connection through the shared hardened runner; the admin ad operations and the `admin_audit` INSERT it
 * hands to `work` run inside that one transaction, so an ads mutation and its audit row commit or roll back together. The handle
 * exposes only the admin operations (create, read, list, update of the MUTABLE columns): no campaign–slot, serving or tracking
 * method, and nothing that deletes.
 */
export function createAdminAdsUnitOfWork(db: Database, deps: AdRepositoryDeps): AdminAdsUnitOfWork {
  const ads = createAdRepository(db, deps, { inTransaction: true });
  const audit = createAdminAuditRepository(db);
  return {
    transaction: (work) =>
      runSynchronousTransaction(
        migrationExecutor(db),
        (scoped) => ({
          ads: {
            createSlot: scoped(ads.createSlot),
            getSlot: scoped(ads.getSlot),
            updateSlot: scoped(ads.updateSlot),
            createAdvertiser: scoped(ads.createAdvertiser),
            getAdvertiser: scoped(ads.getAdvertiser),
            updateAdvertiser: scoped(ads.updateAdvertiser),
            createCampaign: scoped(ads.createCampaign),
            getCampaign: scoped(ads.getCampaign),
            updateCampaign: scoped(ads.updateCampaign),
            createCreative: scoped(ads.createCreative),
            getCreative: scoped(ads.getCreative),
            updateCreative: scoped(ads.updateCreative),
          },
          audit: { append: scoped(audit.append) },
        }),
        work,
      ),
  };
}
