/** Author: Roberto Martin — www.getconnection.us */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { AD_LIMITS, CAMPAIGN_STATUSES, CREATIVE_KINDS } from '../../src/domain/ads/model';
import { createAdRepository } from '../../src/server/db/ad-repository';
import { closeDatabase, openDatabase } from '../../src/server/db/connection';
import { runMigrations } from '../../src/server/db/migrate';
import { FakeClock, seededIds } from '../identity/support';

/**
 * Ad schema and repository (migration 0005; ARC-ENT-12, ARC-ENT-1, ARC-ADS-3/6). The real migration set
 * is applied to a fresh database by the real runner; SQLite metadata (PRAGMA table_info / foreign_key_list,
 * pragma_table_list, sqlite_master) and raw SQL on a plain `node:sqlite` handle with `foreign_keys` on (exactly as the
 * managed connection) prove the columns, CHECKs, UNIQUEs, foreign keys and triggers; the repository is exercised through
 * the managed connection. The event tables hold no `anon_ref` and no other user
 * identifier. All data is synthetic; nothing is seeded by the migration.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const MIGRATION_FILE = '0005_ads.sql';
const AD_TABLES = ['ad_clicks', 'ad_impressions', 'ad_slots', 'advertisers', 'campaign_slots', 'campaigns', 'creatives'];
const T0 = '2026-09-26T10:00:00.000Z';
const T1 = '2026-09-26T11:00:00.000Z';
const T0_MS = Date.parse(T0);

const dirs: string[] = [];
const raws: DatabaseSync[] = [];
afterEach(() => {
  for (const raw of raws.splice(0)) raw.close();
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-ads-'));
  dirs.push(dir);
  return dir;
}

/** Applies the REAL migration set with the real runner, closes the managed connection and opens a raw handle. */
function migratedRaw(): DatabaseSync {
  const dir = dataDir();
  expect(runMigrations(openDatabase({ dataDir: dir })).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  closeDatabase();
  const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON');
  raws.push(raw);
  return raw;
}

type Row = Record<string, string | number | null>;

function insert(raw: DatabaseSync, table: string, row: Row): void {
  const columns = Object.keys(row);
  raw.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
}

const columns = (raw: DatabaseSync, table: string) =>
  raw.prepare(`PRAGMA table_info(${table})`).all().map((c) => [c['name'], c['type'], c['notnull'], c['dflt_value'], c['pk']]);
const foreignKeys = (raw: DatabaseSync, table: string) =>
  raw.prepare(`PRAGMA foreign_key_list(${table})`).all().map((f) => [f['from'], f['table'], f['to']]).sort();
const count = (raw: DatabaseSync, table: string) => raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.['n'];

const slotRow = (overrides: Row = {}): Row => ({ id: randomUUID(), key: 'home_top', name: 'Inicio arriba', active: 1, created_at: T0, ...overrides });
const advertiserRow = (overrides: Row = {}): Row => ({ id: randomUUID(), name: 'Tienda Sintética', active: 1, created_at: T0, ...overrides });
const campaignRow = (advertiserId: string, overrides: Row = {}): Row => ({
  id: randomUUID(),
  advertiser_id: advertiserId,
  name: 'Campaña de prueba',
  status: 'DRAFT',
  starts_at: T0,
  ends_at: null,
  weight: 10,
  created_at: T0,
  ...overrides,
});
const creativeRow = (campaignId: string, overrides: Row = {}): Row => ({
  id: randomUUID(),
  campaign_id: campaignId,
  kind: 'TEXT',
  headline: 'Oferta sintética',
  body: null,
  image_url: null,
  target_url: 'https://example.com/landing',
  active: 1,
  created_at: T0,
  ...overrides,
});

/** A slot, advertiser, campaign (targeting the slot) and creative, inserted raw; returns their ids. */
function graph(raw: DatabaseSync): { slotId: string; advertiserId: string; campaignId: string; creativeId: string } {
  const slot = slotRow();
  const advertiser = advertiserRow();
  insert(raw, 'ad_slots', slot);
  insert(raw, 'advertisers', advertiser);
  const campaign = campaignRow(advertiser['id'] as string);
  insert(raw, 'campaigns', campaign);
  insert(raw, 'campaign_slots', { id: randomUUID(), campaign_id: campaign['id'] as string, slot_id: slot['id'] as string, created_at: T0 });
  const creative = creativeRow(campaign['id'] as string);
  insert(raw, 'creatives', creative);
  return { slotId: slot['id'] as string, advertiserId: advertiser['id'] as string, campaignId: campaign['id'] as string, creativeId: creative['id'] as string };
}

const eventRow = (g: { creativeId: string; slotId: string }, overrides: Row = {}): Row => ({
  id: randomUUID(),
  creative_id: g.creativeId,
  slot_id: g.slotId,
  occurred_at: T1,
  created_at: T1,
  ...overrides,
});

describe('migration 0005_ads: registration and structure (ARC-ENT-12, ARC-ENT-1, ARC-DB-2)', () => {
  it('is applied after 0001–0004 by the real runner as id 5 `ads` with the file checksum; a second run applies nothing', () => {
    const dir = dataDir();
    const db = openDatabase({ dataDir: dir });
    expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(runMigrations(db).applied).toEqual([]);
    closeDatabase();
    const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
    raws.push(raw);
    const checksum = createHash('sha256').update(readFileSync(join(root, 'migrations', MIGRATION_FILE))).digest('hex');
    expect(raw.prepare('SELECT id, name, checksum FROM schema_migrations WHERE id = 5').get()).toEqual({ id: 5, name: 'ads', checksum });
  });

  it('creates exactly the seven ARC-ENT-12 tables as STRICT tables, and seeds no ad data', () => {
    const raw = migratedRaw();
    const adTables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (SELECT name FROM pragma_table_list) ORDER BY name")
      .all()
      .map((r) => r['name'])
      .filter((name) => AD_TABLES.includes(name as string));
    expect(adTables).toEqual(AD_TABLES);
    for (const table of AD_TABLES) {
      expect(raw.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(table), table).toEqual({ strict: 1 });
      expect(count(raw, table), `${table} is empty after migration`).toBe(0);
    }
  });

  it('has exactly the ARC-ENT-12 columns, types and NOT NULLs, with no DB defaults', () => {
    const raw = migratedRaw();
    expect(columns(raw, 'ad_slots')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['key', 'TEXT', 1, null, 0],
      ['name', 'TEXT', 1, null, 0],
      ['active', 'INTEGER', 1, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
    ]);
    expect(columns(raw, 'advertisers')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['name', 'TEXT', 1, null, 0],
      ['active', 'INTEGER', 1, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
    ]);
    expect(columns(raw, 'campaigns')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['advertiser_id', 'TEXT', 1, null, 0],
      ['name', 'TEXT', 1, null, 0],
      ['status', 'TEXT', 1, null, 0],
      ['starts_at', 'TEXT', 1, null, 0],
      ['ends_at', 'TEXT', 0, null, 0],
      ['weight', 'INTEGER', 1, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
    ]);
    expect(columns(raw, 'campaign_slots')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['campaign_id', 'TEXT', 1, null, 0],
      ['slot_id', 'TEXT', 1, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
    ]);
    expect(columns(raw, 'creatives')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['campaign_id', 'TEXT', 1, null, 0],
      ['kind', 'TEXT', 1, null, 0],
      ['headline', 'TEXT', 1, null, 0],
      ['body', 'TEXT', 0, null, 0],
      ['image_url', 'TEXT', 0, null, 0],
      ['target_url', 'TEXT', 1, null, 0],
      ['active', 'INTEGER', 1, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
    ]);
    for (const table of ['ad_impressions', 'ad_clicks']) {
      expect(columns(raw, table), table).toEqual([
        ['id', 'TEXT', 1, null, 1],
        ['creative_id', 'TEXT', 1, null, 0],
        ['slot_id', 'TEXT', 1, null, 0],
        ['occurred_at', 'TEXT', 1, null, 0],
        ['created_at', 'TEXT', 1, null, 0],
      ]);
    }
  });
});

describe('Ad events carry no user identifier', () => {
  it('ad_impressions and ad_clicks have no anon_ref, user id, IP, user agent, cookie, fingerprint, storage, device or token column', () => {
    const raw = migratedRaw();
    const forbidden = /anon|user|ip|addr|agent|cookie|finger|print|storage|device|browser|token|session|hash|ref/i;
    for (const table of ['ad_impressions', 'ad_clicks']) {
      const names = columns(raw, table).map((c) => c[0] as string);
      expect(names, table).toEqual(['id', 'creative_id', 'slot_id', 'occurred_at', 'created_at']);
      expect(names.filter((name) => forbidden.test(name)), table).toEqual([]);
      expect(names, table).not.toContain('anon_ref');
    }
    // Positive control: the pattern does catch the kinds of columns that are prohibited.
    for (const name of ['anon_ref', 'user_id', 'ip_address', 'user_agent', 'cookie_value', 'fingerprint', 'local_storage_id', 'device_id', 'tracking_token']) {
      expect(forbidden.test(name), name).toBe(true);
    }
  });

  it('no ad table references users or sessions, and no ad table has a user column', () => {
    const raw = migratedRaw();
    for (const table of AD_TABLES) {
      expect(foreignKeys(raw, table).map((fk) => fk[1]), table).not.toEqual(expect.arrayContaining(['users']));
      expect(foreignKeys(raw, table).map((fk) => fk[1]), table).not.toEqual(expect.arrayContaining(['sessions']));
      expect(columns(raw, table).map((c) => c[0] as string).filter((name) => /user|session|anon/i.test(name)), table).toEqual([]);
    }
  });
});

describe('foreign keys (ARC-ENT-12): declared and enforced', () => {
  it('declares campaign→advertiser, campaign slot→campaign and →slot, creative→campaign, event→creative and →slot', () => {
    const raw = migratedRaw();
    expect(foreignKeys(raw, 'ad_slots')).toEqual([]);
    expect(foreignKeys(raw, 'advertisers')).toEqual([]);
    expect(foreignKeys(raw, 'campaigns')).toEqual([['advertiser_id', 'advertisers', 'id']]);
    expect(foreignKeys(raw, 'campaign_slots')).toEqual([
      ['campaign_id', 'campaigns', 'id'],
      ['slot_id', 'ad_slots', 'id'],
    ]);
    expect(foreignKeys(raw, 'creatives')).toEqual([['campaign_id', 'campaigns', 'id']]);
    for (const table of ['ad_impressions', 'ad_clicks']) {
      expect(foreignKeys(raw, table), table).toEqual([
        ['creative_id', 'creatives', 'id'],
        ['slot_id', 'ad_slots', 'id'],
      ]);
    }
  });

  it('rejects orphans on every foreign key', () => {
    const raw = migratedRaw();
    const g = graph(raw);
    const missing = randomUUID();
    const fk = /FOREIGN KEY constraint failed/;
    expect(() => insert(raw, 'campaigns', campaignRow(missing))).toThrow(fk);
    expect(() => insert(raw, 'campaign_slots', { id: randomUUID(), campaign_id: missing, slot_id: g.slotId, created_at: T0 })).toThrow(fk);
    expect(() => insert(raw, 'campaign_slots', { id: randomUUID(), campaign_id: g.campaignId, slot_id: missing, created_at: T0 })).toThrow(fk);
    expect(() => insert(raw, 'creatives', creativeRow(missing))).toThrow(fk);
    for (const table of ['ad_impressions', 'ad_clicks']) {
      expect(() => insert(raw, table, eventRow({ creativeId: missing, slotId: g.slotId })), table).toThrow(fk);
      expect(() => insert(raw, table, eventRow({ creativeId: g.creativeId, slotId: missing })), table).toThrow(fk);
    }
    // A referenced row cannot be removed out from under its children (no cascade).
    expect(() => raw.prepare('DELETE FROM ad_slots WHERE id = ?').run(g.slotId)).toThrow(fk);
    expect(() => raw.prepare('DELETE FROM campaigns WHERE id = ?').run(g.campaignId)).toThrow(fk);
  });
});

describe('CHECK and UNIQUE constraints (ARC-ENT-12, ARC-ENT-1)', () => {
  const check = /CHECK constraint failed/;

  it('ids are lowercase UUIDv4 and timestamps UTC ISO-8601 with milliseconds and Z, on every table', () => {
    const raw = migratedRaw();
    expect(() => insert(raw, 'ad_slots', slotRow({ id: 'not-a-uuid' }))).toThrow(check);
    expect(() => insert(raw, 'ad_slots', slotRow({ id: randomUUID().toUpperCase() }))).toThrow(check);
    expect(() => insert(raw, 'advertisers', advertiserRow({ created_at: '2026-09-26T10:00:00Z' }))).toThrow(check);
    expect(() => insert(raw, 'advertisers', advertiserRow({ created_at: '2026-09-26 10:00:00.000' }))).toThrow(check);
    const g = graph(raw);
    expect(() => insert(raw, 'ad_impressions', eventRow(g, { occurred_at: 'yesterday' }))).toThrow(check);
    expect(() => insert(raw, 'ad_clicks', eventRow(g, { id: 'x' }))).toThrow(check);
  });

  it('ad_slots: key is a unique slug ^[a-z][a-z0-9_]{2,31}$; name is non-empty; active is 0|1', () => {
    const raw = migratedRaw();
    for (const key of ['abc', 'home_top', 'a1_', `a${'b'.repeat(31)}`]) insert(raw, 'ad_slots', slotRow({ key }));
    for (const key of ['ab', `a${'b'.repeat(32)}`, '1abc', '_abc', 'Home', 'home-top', 'home top', 'hóme']) {
      expect(() => insert(raw, 'ad_slots', slotRow({ key })), key).toThrow(check);
    }
    expect(() => insert(raw, 'ad_slots', slotRow({ key: 'home_top' }))).toThrow(/UNIQUE constraint failed: ad_slots\.key/);
    expect(() => insert(raw, 'ad_slots', slotRow({ key: 'other_one', name: '' }))).toThrow(check);
    for (const active of [2, -1]) expect(() => insert(raw, 'ad_slots', slotRow({ key: 'flag_slot', active })), `${active}`).toThrow(check);
  });

  it('advertisers: name is 1–120 characters; active is 0|1', () => {
    const raw = migratedRaw();
    insert(raw, 'advertisers', advertiserRow({ name: 'x' }));
    insert(raw, 'advertisers', advertiserRow({ name: 'x'.repeat(AD_LIMITS.advertiserNameMaxLength) }));
    expect(() => insert(raw, 'advertisers', advertiserRow({ name: '' }))).toThrow(check);
    expect(() => insert(raw, 'advertisers', advertiserRow({ name: 'x'.repeat(121) }))).toThrow(check);
    expect(() => insert(raw, 'advertisers', advertiserRow({ active: 2 }))).toThrow(check);
  });

  it('campaigns: status DRAFT|ACTIVE|PAUSED; weight 1–100; ends_at NULL or later than starts_at; name non-empty', () => {
    const raw = migratedRaw();
    const advertiser = advertiserRow();
    insert(raw, 'advertisers', advertiser);
    const a = advertiser['id'] as string;
    for (const status of CAMPAIGN_STATUSES) insert(raw, 'campaigns', campaignRow(a, { status }));
    for (const status of ['ENDED', 'active', '']) expect(() => insert(raw, 'campaigns', campaignRow(a, { status })), status).toThrow(check);
    for (const weight of [AD_LIMITS.campaignWeightMin, AD_LIMITS.campaignWeightMax]) insert(raw, 'campaigns', campaignRow(a, { weight }));
    for (const weight of [0, 101, -5]) expect(() => insert(raw, 'campaigns', campaignRow(a, { weight })), `${weight}`).toThrow(check);
    insert(raw, 'campaigns', campaignRow(a, { starts_at: T0, ends_at: T1 }));
    insert(raw, 'campaigns', campaignRow(a, { starts_at: T0, ends_at: null }));
    expect(() => insert(raw, 'campaigns', campaignRow(a, { starts_at: T0, ends_at: T0 }))).toThrow(check);
    expect(() => insert(raw, 'campaigns', campaignRow(a, { starts_at: T1, ends_at: T0 }))).toThrow(check);
    expect(() => insert(raw, 'campaigns', campaignRow(a, { ends_at: '2026-12-31' }))).toThrow(check);
    expect(() => insert(raw, 'campaigns', campaignRow(a, { name: '' }))).toThrow(check);
  });

  it('campaign_slots: a (campaign, slot) pair is unique', () => {
    const raw = migratedRaw();
    const g = graph(raw);
    expect(() => insert(raw, 'campaign_slots', { id: randomUUID(), campaign_id: g.campaignId, slot_id: g.slotId, created_at: T1 })).toThrow(
      /UNIQUE constraint failed: campaign_slots\.campaign_id, campaign_slots\.slot_id/,
    );
    const other = slotRow({ key: 'second_slot' });
    insert(raw, 'ad_slots', other);
    insert(raw, 'campaign_slots', { id: randomUUID(), campaign_id: g.campaignId, slot_id: other['id'] as string, created_at: T1 });
    expect(count(raw, 'campaign_slots')).toBe(2);
  });

  it('creatives: kind TEXT|IMAGE; headline 1–80; body NULL or 1–200; image_url present iff IMAGE', () => {
    const raw = migratedRaw();
    const g = graph(raw);
    const c = g.campaignId;
    for (const kind of CREATIVE_KINDS) insert(raw, 'creatives', creativeRow(c, kind === 'IMAGE' ? { kind, image_url: 'https://cdn.example.com/a.png' } : { kind }));
    expect(() => insert(raw, 'creatives', creativeRow(c, { kind: 'VIDEO' }))).toThrow(check);
    insert(raw, 'creatives', creativeRow(c, { headline: 'x'.repeat(AD_LIMITS.headlineMaxLength) }));
    expect(() => insert(raw, 'creatives', creativeRow(c, { headline: '' }))).toThrow(check);
    expect(() => insert(raw, 'creatives', creativeRow(c, { headline: 'x'.repeat(81) }))).toThrow(check);
    insert(raw, 'creatives', creativeRow(c, { body: 'x'.repeat(AD_LIMITS.bodyMaxLength) }));
    expect(() => insert(raw, 'creatives', creativeRow(c, { body: '' }))).toThrow(check);
    expect(() => insert(raw, 'creatives', creativeRow(c, { body: 'x'.repeat(201) }))).toThrow(check);
    // image_url required iff IMAGE.
    expect(() => insert(raw, 'creatives', creativeRow(c, { kind: 'IMAGE', image_url: null }))).toThrow(check);
    expect(() => insert(raw, 'creatives', creativeRow(c, { kind: 'TEXT', image_url: 'https://cdn.example.com/a.png' }))).toThrow(check);
    // The https URL rule is exercised in its own describe block below.
    insert(raw, 'creatives', creativeRow(c, { target_url: 'https://example.com/landing?utm=none#top' }));
    expect(() => insert(raw, 'creatives', creativeRow(c, { active: 5 }))).toThrow(check);
  });
});

/** The error of the `creatives_https_urls_*` triggers (ARC-ENT-12). */
const URL_RULE = /creatives: target_url and image_url must be valid https URLs/;

/** Accepted: valid URL strings with the https scheme (any case) and an ASCII host; Unicode only in path, query, fragment. */
const VALID_URLS = [
  'https://example.com',
  'https://example.com/landing',
  'https://example.com/landing?utm=none#top',
  'https://cdn.example.com/a.png',
  'HTTPS://EXAMPLE.COM/',
  'HtTpS://example.com/',
  'Https://Example.com/Path?Q=1#Top',
  'https://sub.example.co.uk/path/to/page.html',
  'https://example.com:443/',
  'https://example.com:8443/a?b=c&d=e#f',
  'https://example.com:/',
  'https://example.com:65535/',
  'https://127.0.0.1:8080/',
  'https://0.0.0.0/',
  'https://255.255.255.255/',
  'https://[2001:db8::1]/',
  'https://[::1]',
  'https://[1:2:3:4:5:6:7:8]/',
  'https://[1:2:3:4:5:6:7::]/',
  'https://[::ffff:192.0.2.1]:443/x',
  'https://example.com./',
  'https://xn--mnich-kva.example/',
  'https://XN--MNICH-KVA.example/',
  'https://example.com/café',
  'https://example.com/ü?q=中#é',
  'https://example.com/?q=א',
  'https://example.com/search?q=a+b&x=%C3%A9#frag',
  'https://example.com/a%20b',
  'https://example.com/a?b?c',
  'https://example.com/#a?b/c',
  'https://example.com/.well-known/x',
  'https://example.com/..a/b',
  `https://${'a'.repeat(63)}.example/`,
];

/** Reproductions (review reproduction) plus the two further strings that review found accepted. */
const CODEX_REPRODUCTIONS = ['https://?', 'https://#', 'https://:', 'https://@', 'https://[bad', 'https://%', 'https://example.com:bad', 'https://.', 'https://\\evil'];

/** Unicode hosts: not stored in ASCII form, including the cases the Unicode-host fuzzing found. */
const UNICODE_HOSTS = [
  'https://münich.example/',
  'https://中.example/',
  'https://ex ample.com/',
  'https://ex‍ample.com/',
  'https://́example.com/',
  'https://example.com/',
  'https://ex ample.com/',
  'https://אexample.com/',
  'https://exبample.com/',
  'https://xn--com中/',
];

const INVALID_URLS = [
  ...CODEX_REPRODUCTIONS,
  ...UNICODE_HOSTS,
  // not https / not absolute
  'http://example.com/', 'ftp://example.com/', 'javascript:alert(1)', 'data:text/html,x', 'example.com', '//example.com/', 'https:example.com', 'https:/example.com',
  // no host
  'https://', 'https:///', 'https:///path', 'https://:443/', 'https://?q=1', 'https://#f',
  // userinfo
  'https://user@example.com/', 'https://user:pw@example.com/', 'https://@example.com/',
  // percent escapes
  'https://example.com/%zz', 'https://example.com/%4', 'https://example.com/%', 'https://example.com/%%41', 'https://ex%61mple.com/',
  // ports
  'https://example.com:65536/', 'https://example.com:99999999999999999999/', 'https://example.com:-1/', 'https://example.com:8a/', 'https://example.com:80:80/',
  // IPv4
  'https://999.1.2.3/', 'https://256.0.0.1/', 'https://1.2.3/', 'https://1.2.3.4.5/', 'https://01.2.3.4/', 'https://1..2.3/', 'https://example.123/', 'https://0x7f.1/',
  // IPv6
  'https://[1:2:3]/', 'https://[::g]/', 'https://[1::2::3]/', 'https://[1:2:3:4:5:6:7:8:9]/', 'https://[12345::]/', 'https://[:1]/', 'https://[1:]/', 'https://[]/', 'https://[1.2.3.4::]/', 'https://[::1]x/', 'https://[::1',
  // DNS names
  'https://a..b/', 'https://.example.com/', 'https://example.com../', 'https://a_b.example/', 'https://exa mple.com/', 'https://exa<mple.com/', `https://${'a'.repeat(64)}.example/`, `https://${Array(64).fill('abc').join('.')}/`,
  // forbidden characters, controls, spaces, fragments, brackets
  ' https://example.com/', 'https://example.com/ ', 'https://example.com/a b', 'https://example.com/\n', 'https://example.com/\t', 'https://example.com/\u0085', 'https://example.com/￿',
  'https://example.com/a|b', 'https://example.com/a^b', 'https://example.com/a"b', 'https://example.com/a`b', 'https://example.com/a{b}', 'https://example.com/a<b>', 'https://example.com/a\\b',
  'https://example.com/#a#b', 'https://example.com/[x]', 'https://example.com/?q=[x]',
  // dot segments and a path starting with //
  'https://example.com/./x', 'https://example.com/../x', 'https://example.com/a/..', 'https://example.com/%2E%2E/x', 'https://example.com/%2e/x', 'https://example.com//x',
];

/**
 * Raw U+0000 at every URL part. Each value is a valid URL once the U+0000 is
 * removed, so its rejection can only come from the U+0000.
 */
const NUL_URLS = [
  '\u0000https://example.com/',
  'https://\u0000example.com/',
  'https://exa\u0000mple.com/',
  'https://example.com\u0000/',
  'https://example.com\u0000:443/',
  'https://example.com:\u0000443/',
  'https://example.com:44\u00003/',
  'https://example.com/\u0000',
  'https://example.com/a\u0000b',
  'https://example.com/?a\u0000b',
  'https://example.com/?q=a\u0000b',
  'https://example.com/#a\u0000b',
  'https://example.com/ü?q=中#é\u0000',
  'https://example.com/\u0000\u0000',
  'https://xn--mnich-kva\u0000.example/',
  'https://127.0\u0000.0.1/',
  'https://[2001:db8::\u00001]/',
  'https://[::1]\u0000:443/',
];

describe('https URLs (ARC-ENT-12): creatives_https_urls_* triggers on target_url and image_url', () => {
  /** A migrated database with a campaign; `row` builds a creative that is valid except for the URL under test. */
  function setup() {
    const raw = migratedRaw();
    const g = graph(raw);
    return { raw, g, targetRow: (url: string) => creativeRow(g.campaignId, { target_url: url }), imageRow: (url: string) => creativeRow(g.campaignId, { kind: 'IMAGE', image_url: url }) };
  }

  it('the rule is two triggers (INSERT, and UPDATE OF target_url, image_url); the columns carry no URL CHECK', () => {
    const { raw } = setup();
    const triggers = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'creatives' ORDER BY name").all();
    expect(triggers.map((t) => t['name'])).toEqual(['creatives_https_urls_insert', 'creatives_https_urls_update', 'creatives_immutable_columns']);
    expect(String(triggers[1]?.['sql'])).toMatch(/BEFORE UPDATE OF target_url, image_url ON creatives/);
    const table = String(raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'creatives'").get()?.['sql']);
    expect(table).not.toMatch(/GLOB 'https/);
  });

  it.each(VALID_URLS)('accepts %j as target_url and as image_url', (url) => {
    const { raw, targetRow, imageRow } = setup();
    const asTarget = targetRow(url);
    const asImage = imageRow(url);
    insert(raw, 'creatives', asTarget);
    insert(raw, 'creatives', asImage);
    expect(raw.prepare('SELECT target_url FROM creatives WHERE id = ?').get(asTarget['id'])).toEqual({ target_url: url });
    expect(raw.prepare('SELECT image_url FROM creatives WHERE id = ?').get(asImage['id'])).toEqual({ image_url: url });
  });

  it('every accepted value is also an https URL for the WHATWG URL parser (browsers, Node)', () => {
    for (const url of VALID_URLS) expect(new URL(url).protocol, url).toBe('https:');
  });

  it.each(INVALID_URLS)('rejects %j as target_url and as image_url, by the URL rule', (url) => {
    const { raw, targetRow, imageRow } = setup();
    // Positive control: the same rows with a valid URL are accepted, so a rejection below can only be the URL rule.
    insert(raw, 'creatives', targetRow('https://example.com/ok'));
    insert(raw, 'creatives', imageRow('https://cdn.example.com/ok.png'));
    expect(() => insert(raw, 'creatives', targetRow(url)), `target ${JSON.stringify(url)}`).toThrow(URL_RULE);
    expect(() => insert(raw, 'creatives', imageRow(url)), `image ${JSON.stringify(url)}`).toThrow(URL_RULE);
    expect(raw.prepare('SELECT count(*) AS n FROM creatives WHERE target_url = ? OR image_url = ?').get(url, url)).toEqual({ n: 0 });
  });

  it('Every string the previous CHECK accepted and the review reproduced is rejected, for both columns', () => {
    const { raw, targetRow, imageRow } = setup();
    for (const url of CODEX_REPRODUCTIONS) {
      expect(() => insert(raw, 'creatives', targetRow(url)), url).toThrow(URL_RULE);
      expect(() => insert(raw, 'creatives', imageRow(url)), url).toThrow(URL_RULE);
    }
    // The first seven are not parseable URLs for the WHATWG parser either.
    for (const url of CODEX_REPRODUCTIONS.slice(0, 7)) expect(() => new URL(url), url).toThrow();
  });

  it('a case-insensitive scheme and Unicode in path/query/fragment are accepted; hosts are ASCII (Punycode for IDNs)', () => {
    const { raw, targetRow } = setup();
    for (const url of ['HTTPS://EXAMPLE.COM/', 'HtTpS://example.com/', 'https://example.com/café', 'https://example.com/ü?q=中#é', 'https://xn--mnich-kva.example/']) insert(raw, 'creatives', targetRow(url));
    for (const url of UNICODE_HOSTS) expect(() => insert(raw, 'creatives', targetRow(url)), url).toThrow(URL_RULE);
    // The accepted ASCII form is exactly the WHATWG host of the rejected Unicode form.
    expect(new URL('https://münich.example/').host).toBe('xn--mnich-kva.example');
  });

  it('UPDATE of either URL column is checked the same way; other updates are unaffected', () => {
    const { raw, imageRow } = setup();
    const row = imageRow('https://cdn.example.com/a.png');
    insert(raw, 'creatives', row);
    const id = row['id'] as string;
    expect(() => raw.prepare('UPDATE creatives SET target_url = ? WHERE id = ?').run('https://?', id)).toThrow(URL_RULE);
    expect(() => raw.prepare('UPDATE creatives SET image_url = ? WHERE id = ?').run('https://münich.example/a.png', id)).toThrow(URL_RULE);
    raw.prepare('UPDATE creatives SET target_url = ?, image_url = ? WHERE id = ?').run('HTTPS://EXAMPLE.COM/new', 'https://xn--mnich-kva.example/b.png', id);
    raw.prepare('UPDATE creatives SET active = 0 WHERE id = ?').run(id);
    expect(raw.prepare('SELECT target_url, image_url, active FROM creatives WHERE id = ?').get(id)).toEqual({ target_url: 'HTTPS://EXAMPLE.COM/new', image_url: 'https://xn--mnich-kva.example/b.png', active: 0 });
  });

  describe('Raw U+0000 is rejected on the stored bytes, not on the text before it', () => {
    /** The bytes SQLite stores for a bound JS string (UTF-8 database), in `hex()` form. */
    const utf8Hex = (value: string) => Buffer.from(value, 'utf8').toString('hex').toUpperCase();
    /** The complete bytes SQLite receives for `value`, as seen by `hex()` (which, unlike length/substr/GLOB, reads past U+0000). */
    const boundHex = (raw: DatabaseSync, value: string) => raw.prepare('SELECT hex(?) AS h').get(value)?.['h'];

    it('both triggers carry the byte-level guard, and the database stores TEXT as UTF-8 (so byte 0x00 encodes only U+0000)', () => {
      const { raw } = setup();
      expect(raw.prepare('PRAGMA encoding').get()).toEqual({ encoding: 'UTF-8' });
      for (const name of ['creatives_https_urls_insert', 'creatives_https_urls_update']) {
        const sql = String(raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)?.['sql']);
        expect(sql, name).toContain("instr(CAST(url AS BLOB), x'00') = 0");
      }
    });

    it('the bound value reaches SQLite whole: text functions stop at U+0000, the bytes do not', () => {
      const { raw } = setup();
      const url = 'https://exa\u0000mple.com/';
      expect([url.length, url.charCodeAt(11)]).toEqual([21, 0]);
      expect(raw.prepare('SELECT length(?1) AS text_length, length(CAST(?1 AS BLOB)) AS byte_length, instr(CAST(?1 AS BLOB), x\'00\') AS nul_at').get(url)).toEqual({
        text_length: 11,
        byte_length: 21,
        nul_at: 12,
      });
      expect(boundHex(raw, url)).toBe('68747470733A2F2F657861006D706C652E636F6D2F');
    });

    it.each(NUL_URLS)('INSERT rejects %j as target_url and as image_url; the same URL without U+0000 is accepted', (url) => {
      const { raw, targetRow, imageRow } = setup();
      const stripped = url.replaceAll('\u0000', '');
      expect(url).toContain('\u0000');
      // The value SQLite receives holds the 0x00 byte (at a byte boundary of its UTF-8 form) and every byte after it.
      expect(boundHex(raw, url)).toBe(utf8Hex(url));
      expect(utf8Hex(url).match(/../g)).toContain('00');
      // Control: without the U+0000 the URL is valid, so the rejection below is for the U+0000 alone.
      const initial = count(raw, 'creatives') as number;
      insert(raw, 'creatives', targetRow(stripped));
      insert(raw, 'creatives', imageRow(stripped));
      expect(() => insert(raw, 'creatives', targetRow(url)), 'target').toThrow(URL_RULE);
      expect(() => insert(raw, 'creatives', imageRow(url)), 'image').toThrow(URL_RULE);
      expect(raw.prepare("SELECT count(*) AS n FROM creatives WHERE instr(CAST(target_url AS BLOB), x'00') > 0 OR instr(CAST(image_url AS BLOB), x'00') > 0").get()).toEqual({ n: 0 });
      expect(count(raw, 'creatives')).toBe(initial + 2);
    });

    it('UPDATE rejects U+0000 in either or both URL columns, with or without another column, and leaves the row unchanged', () => {
      const { raw, imageRow } = setup();
      const row = imageRow('https://cdn.example.com/a.png');
      insert(raw, 'creatives', row);
      const id = row['id'] as string;
      const stored = () => raw.prepare('SELECT hex(target_url) AS t, hex(image_url) AS i, active, headline FROM creatives WHERE id = ?').get(id);
      const before = stored();
      expect(before).toEqual({ t: utf8Hex(String(row['target_url'])), i: utf8Hex('https://cdn.example.com/a.png'), active: 1, headline: row['headline'] });
      const updates: [string, (string | number)[]][] = [
        ['target_url = ?', ['https://exa\u0000mple.com/']],
        ['target_url = ?', ['https://example.com/a\u0000b']],
        ['image_url = ?', ['https://cdn.exa\u0000mple.com/a.png']],
        ['image_url = ?', ['https://cdn.example.com/a\u0000b.png']],
        ['target_url = ?, image_url = ?', ['https://example.com/new', 'https://cdn.example.com/b\u0000.png']],
        ['target_url = ?, image_url = ?', ['https://exa\u0000mple.com/new', 'https://cdn.example.com/b.png']],
        ['target_url = ?, image_url = ?', ['https://example.com/?q=\u0000', 'https://cdn.example.com/#\u0000']],
        ['target_url = ?, active = ?', ['https://exa\u0000mple.com/', 0]],
        ['image_url = ?, headline = ?', ['https://cdn.example.com/a\u0000b.png', 'Otro']],
      ];
      for (const [set, args] of updates) {
        expect(() => raw.prepare(`UPDATE creatives SET ${set} WHERE id = ?`).run(...args, id), `${set} ${JSON.stringify(args)}`).toThrow(URL_RULE);
        expect(stored(), `${set} ${JSON.stringify(args)}`).toEqual(before);
      }
      // Control: the same updates without U+0000 are accepted.
      for (const [set, args] of updates) raw.prepare(`UPDATE creatives SET ${set} WHERE id = ?`).run(...args.map((a) => (typeof a === 'string' ? a.replaceAll('\u0000', '') : a)), id);
      expect(raw.prepare('SELECT target_url, image_url, active, headline FROM creatives WHERE id = ?').get(id)).toEqual({
        target_url: 'https://example.com/',
        image_url: 'https://cdn.example.com/ab.png',
        active: 0,
        headline: 'Otro',
      });
    });

    it('%00 is a percent escape, not U+0000: it and the digits "00" stay accepted and are stored as written', () => {
      const { raw, targetRow, imageRow } = setup();
      for (const url of ['https://example.com/%00', 'https://example.com/a%00b?q=%00#%00', 'https://example.com/100/2000?x=00#00', 'https://example.com:1000/00']) {
        const asTarget = targetRow(url);
        const asImage = imageRow(url);
        insert(raw, 'creatives', asTarget);
        insert(raw, 'creatives', asImage);
        expect(raw.prepare('SELECT target_url FROM creatives WHERE id = ?').get(asTarget['id']), url).toEqual({ target_url: url });
        expect(raw.prepare('SELECT image_url FROM creatives WHERE id = ?').get(asImage['id']), url).toEqual({ image_url: url });
        expect(utf8Hex(url).match(/../g), url).not.toContain('00');
      }
    });

    it('seeded U+0000 injection: every position in valid URLs is rejected in both columns; the URLs themselves stay accepted', () => {
      const { raw, targetRow, imageRow } = setup();
      let seed = 0x7f4a7c15;
      const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
      const initial = count(raw, 'creatives') as number;
      let rejected = 0;
      for (const valid of VALID_URLS) {
        insert(raw, 'creatives', targetRow(valid));
        insert(raw, 'creatives', imageRow(valid));
        const points = [...valid];
        for (let k = 0; k < 4; k += 1) {
          const at = next() % (points.length + 1);
          const url = [...points.slice(0, at), '\u0000', ...points.slice(at)].join('');
          expect(() => insert(raw, 'creatives', targetRow(url)), JSON.stringify(url)).toThrow(URL_RULE);
          expect(() => insert(raw, 'creatives', imageRow(url)), JSON.stringify(url)).toThrow(URL_RULE);
          rejected += 2;
        }
      }
      expect(rejected).toBe(VALID_URLS.length * 8);
      expect(count(raw, 'creatives')).toBe(initial + VALID_URLS.length * 2);
    });
  });

  it('a NULL target_url still fails NOT NULL and an IMAGE without image_url still fails the kind CHECK (the URL rule skips NULL)', () => {
    const { raw, g } = setup();
    expect(() => insert(raw, 'creatives', creativeRow(g.campaignId, { target_url: null }))).toThrow(/NOT NULL constraint failed: creatives\.target_url/);
    expect(() => insert(raw, 'creatives', creativeRow(g.campaignId, { kind: 'IMAGE', image_url: null }))).toThrow(/CHECK constraint failed/);
  });
});

describe('triggers: append-only events, immutable ids and creation times, advertisers never deleted (ARC-ENT-12, ARC-ENT-1(g))', () => {
  it('ad_impressions and ad_clicks accept INSERT and reject every UPDATE and DELETE', () => {
    const raw = migratedRaw();
    const g = graph(raw);
    for (const table of ['ad_impressions', 'ad_clicks']) {
      const row = eventRow(g);
      insert(raw, table, row);
      insert(raw, table, eventRow(g));
      expect(count(raw, table), table).toBe(2);
      expect(() => raw.prepare(`UPDATE ${table} SET occurred_at = ? WHERE id = ?`).run(T0, row['id'] as string), table).toThrow(
        new RegExp(`${table} is append-only: UPDATE is not allowed`),
      );
      expect(() => raw.prepare(`UPDATE ${table} SET slot_id = slot_id`).run(), table).toThrow(/append-only: UPDATE is not allowed/);
      expect(() => raw.prepare(`DELETE FROM ${table} WHERE id = ?`).run(row['id'] as string), table).toThrow(new RegExp(`${table} is append-only: DELETE is not allowed`));
      expect(() => raw.prepare(`DELETE FROM ${table}`).run(), table).toThrow(/append-only: DELETE is not allowed/);
      expect(count(raw, table), table).toBe(2);
    }
  });

  it('id and created_at are immutable on slots, advertisers, campaigns, campaign slots and creatives; MUTABLE columns change', () => {
    const raw = migratedRaw();
    const g = graph(raw);
    const targets: [string, string][] = [
      ['ad_slots', g.slotId],
      ['advertisers', g.advertiserId],
      ['campaigns', g.campaignId],
      ['creatives', g.creativeId],
    ];
    for (const [table, id] of targets) {
      expect(() => raw.prepare(`UPDATE ${table} SET created_at = ? WHERE id = ?`).run(T1, id), table).toThrow(/id and created_at are immutable/);
      expect(() => raw.prepare(`UPDATE ${table} SET id = ? WHERE id = ?`).run(randomUUID(), id), table).toThrow(/id and created_at are immutable/);
    }
    const pair = raw.prepare('SELECT id FROM campaign_slots WHERE campaign_id = ?').get(g.campaignId)?.['id'] as string;
    expect(() => raw.prepare('UPDATE campaign_slots SET created_at = ? WHERE id = ?').run(T1, pair)).toThrow(/id and created_at are immutable/);
    raw.prepare('UPDATE ad_slots SET active = 0 WHERE id = ?').run(g.slotId);
    raw.prepare('UPDATE advertisers SET active = 0 WHERE id = ?').run(g.advertiserId);
    raw.prepare("UPDATE campaigns SET status = 'ACTIVE' WHERE id = ?").run(g.campaignId);
    raw.prepare('UPDATE creatives SET active = 0 WHERE id = ?').run(g.creativeId);
    expect(raw.prepare('SELECT status FROM campaigns WHERE id = ?').get(g.campaignId)).toEqual({ status: 'ACTIVE' });
  });

  it('advertisers are never deleted (soft-deactivate via active)', () => {
    const raw = migratedRaw();
    const advertiser = advertiserRow();
    insert(raw, 'advertisers', advertiser);
    expect(() => raw.prepare('DELETE FROM advertisers WHERE id = ?').run(advertiser['id'] as string)).toThrow(/advertisers: DELETE is not allowed/);
    expect(count(raw, 'advertisers')).toBe(1);
  });
});

describe('Migration 0006_ad_tracking_uses and AdRepository.recordEventOnce (ARC-ENT-12, ARC-SEC-10)', () => {
  const HEX = 'a'.repeat(64);
  const useRow = (overrides: Row = {}): Row => ({ purpose: 'ad-click', use_id: HEX, expires_at: T1, ...overrides });

  it('is applied as id 6 `ad_tracking_uses` with the file checksum: one STRICT table of exactly purpose, use_id, expires_at, primary key (purpose, use_id), no id/created_at/FK', () => {
    const raw = migratedRaw();
    const checksum = createHash('sha256').update(readFileSync(join(root, 'migrations', '0006_ad_tracking_uses.sql'))).digest('hex');
    expect(raw.prepare('SELECT id, name, checksum FROM schema_migrations WHERE id = 6').get()).toEqual({ id: 6, name: 'ad_tracking_uses', checksum });
    expect(raw.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get('ad_tracking_uses')).toEqual({ strict: 1 });
    expect(columns(raw, 'ad_tracking_uses')).toEqual([
      ['purpose', 'TEXT', 1, null, 1],
      ['use_id', 'TEXT', 1, null, 2],
      ['expires_at', 'TEXT', 1, null, 0],
    ]);
    expect(raw.prepare("SELECT count(*) AS n FROM pragma_foreign_key_list('ad_tracking_uses')").get()).toEqual({ n: 0 });
    expect(count(raw, 'ad_tracking_uses')).toBe(0);
    const migration = readFileSync(join(root, 'migrations', '0006_ad_tracking_uses.sql'), 'utf8');
    expect(migration.split('\n')[0]).toBe('-- Author: Roberto Martin — www.getconnection.us');
    const sql = migration.replace(/^--.*$/gm, '');
    expect(sql).not.toMatch(/\bINSERT\s+INTO\b|\bALTER\b|\bDROP\b|creative|slot|user|session|token|nonce|ip_address|user_agent/i);
    expect(sql.match(/CREATE\s+TABLE\s+(\w+)/gi)).toEqual(['CREATE TABLE ad_tracking_uses']);
  });

  it('constraints: purpose enum, use_id exactly 64 lowercase hex (U+0000 cannot hide bytes), canonical timestamp, primary key, immutable rows', () => {
    const raw = migratedRaw();
    insert(raw, 'ad_tracking_uses', useRow());
    insert(raw, 'ad_tracking_uses', useRow({ purpose: 'ad-impression' })); // same use id, other purpose
    expect(() => insert(raw, 'ad_tracking_uses', useRow())).toThrow(/UNIQUE constraint failed|PRIMARY KEY/);
    for (const bad of [
      { purpose: 'ad-other' },
      { use_id: 'A'.repeat(64) },
      { use_id: 'a'.repeat(63) },
      { use_id: 'a'.repeat(65) },
      { use_id: `${'a'.repeat(32)}\u0000${'a'.repeat(31)}` },
      { use_id: `${'a'.repeat(64)}\u0000` },
      { use_id: 'g'.repeat(64) },
      { expires_at: '2026-09-26 11:00:00' },
      { expires_at: '2026-09-26T11:00:00Z' },
    ] as Row[]) expect(() => insert(raw, 'ad_tracking_uses', useRow({ use_id: 'b'.repeat(64), ...bad })), JSON.stringify(bad)).toThrow(/CHECK constraint failed/);
    expect(() => raw.prepare("UPDATE ad_tracking_uses SET expires_at = ? WHERE use_id = ?").run(T0, HEX)).toThrow(/ad_tracking_uses: rows are immutable/);
    expect(count(raw, 'ad_tracking_uses')).toBe(2);
  });

  function repository() {
    const dir = dataDir();
    const db = openDatabase({ dataDir: dir });
    expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    const repo = createAdRepository(db, { ids: { newId: () => randomUUID() }, clock: new FakeClock(T0_MS) });
    const slot = repo.createSlot({ key: 'home_rate_summary_bottom', name: 'Inicio', active: true });
    const advertiser = repo.createAdvertiser({ name: 'A', active: true });
    const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'ACTIVE', startsAt: T0, endsAt: null, weight: 1 });
    const creative = repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'H', body: null, imageUrl: null, targetUrl: 'https://example.com/', active: true });
    const peek = () => {
      const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'), { readOnly: true });
      try {
        return {
          uses: raw.prepare('SELECT purpose, use_id, expires_at FROM ad_tracking_uses ORDER BY use_id').all(),
          impressions: count(raw, 'ad_impressions'),
          clicks: count(raw, 'ad_clicks'),
        };
      } finally {
        raw.close();
      }
    };
    const event = (occurredAt = T0) => ({ creativeId: creative.id, slotId: slot.id, occurredAt });
    return { dir, repo, creative, slot, peek, event };
  }

  it('first use records the use row and the event together; every later use of the same (purpose, use id) is ALREADY_USED and writes nothing', () => {
    const r = repository();
    expect(r.repo.recordEventOnce({ kind: 'CLICK', useId: HEX, expiresAt: T1, event: r.event() })).toBe('RECORDED');
    for (let i = 0; i < 3; i += 1) expect(r.repo.recordEventOnce({ kind: 'CLICK', useId: HEX, expiresAt: T1, event: r.event() })).toBe('ALREADY_USED');
    expect(r.repo.recordEventOnce({ kind: 'IMPRESSION', useId: HEX, expiresAt: T1, event: r.event() })).toBe('RECORDED'); // purposes are separate
    expect(r.peek()).toEqual({ uses: [{ purpose: 'ad-click', use_id: HEX, expires_at: T1 }, { purpose: 'ad-impression', use_id: HEX, expires_at: T1 }].sort((a, b) => (a.purpose < b.purpose ? -1 : 1)), impressions: 1, clicks: 1 });
  });

  it('atomic: when the event insert fails (unknown creative → FOREIGN KEY) the use row is rolled back too; a later valid call succeeds once', () => {
    const r = repository();
    const bad = { ...r.event(), creativeId: randomUUID() };
    expect(() => r.repo.recordEventOnce({ kind: 'IMPRESSION', useId: HEX, expiresAt: T1, event: bad })).toThrow(/FOREIGN KEY constraint failed/);
    expect(r.peek()).toEqual({ uses: [], impressions: 0, clicks: 0 });
    expect(r.repo.recordEventOnce({ kind: 'IMPRESSION', useId: HEX, expiresAt: T1, event: r.event() })).toBe('RECORDED');
    expect(r.repo.recordEventOnce({ kind: 'IMPRESSION', useId: HEX, expiresAt: T1, event: r.event() })).toBe('ALREADY_USED');
    expect(r.peek().impressions).toBe(1);
    expect(r.peek().uses).toHaveLength(1);
  });

  it('an invalid use row (constraint failure) writes no event either', () => {
    const r = repository();
    expect(() => r.repo.recordEventOnce({ kind: 'CLICK', useId: 'NOT-HEX', expiresAt: T1, event: r.event() })).toThrow(/CHECK constraint failed/);
    expect(r.peek()).toEqual({ uses: [], impressions: 0, clicks: 0 });
  });

  it('purge: a use row is deleted only once expires_at <= occurredAt − 600 s, inside a later claim; never earlier', () => {
    const r = repository();
    const at = (ms: number) => new Date(T0_MS + ms).toISOString();
    const expiry = at(600_000);
    expect(r.repo.recordEventOnce({ kind: 'CLICK', useId: HEX, expiresAt: expiry, event: r.event(at(0)) })).toBe('RECORDED');
    expect(r.repo.recordEventOnce({ kind: 'CLICK', useId: 'b'.repeat(64), expiresAt: at(1_800_000), event: r.event(at(1_199_999)) })).toBe('RECORDED');
    expect(r.peek().uses.map((u) => u['use_id'])).toContain(HEX); // 1 ms before the safe threshold: kept
    expect(r.repo.recordEventOnce({ kind: 'CLICK', useId: HEX, expiresAt: expiry, event: r.event(at(1_199_999)) })).toBe('ALREADY_USED');
    expect(r.repo.recordEventOnce({ kind: 'CLICK', useId: 'c'.repeat(64), expiresAt: at(1_800_000), event: r.event(at(1_200_000)) })).toBe('RECORDED');
    expect(r.peek().uses.map((u) => u['use_id'])).toEqual(['b'.repeat(64), 'c'.repeat(64)]); // expires_at <= now − 600 s: purged
  });
});

describe('AdRepository (ARC-ENT-12, ARC-LAYER-2): the SQLite adapter on the managed connection', () => {
  function repository() {
    const db = openDatabase({ dataDir: dataDir() });
    expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    const clock = new FakeClock(T0_MS);
    return { repo: createAdRepository(db, { ids: seededIds('p07-t01-ads'), clock }), clock };
  }

  it('creates and reads back every entity with injected ids and clock; booleans round-trip; missing ids read as null', () => {
    const { repo, clock } = repository();
    const slot = repo.createSlot({ key: 'products_bottom', name: 'Productos abajo', active: true });
    expect(slot).toEqual({ id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/), key: 'products_bottom', name: 'Productos abajo', active: true, createdAt: T0 });
    expect(repo.getSlot(slot.id)).toEqual(slot);
    const advertiser = repo.createAdvertiser({ name: 'Tienda Sintética', active: false });
    expect(advertiser).toMatchObject({ name: 'Tienda Sintética', active: false, createdAt: T0 });
    clock.set(Date.parse(T1));
    const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'Otoño', status: 'DRAFT', startsAt: T0, endsAt: null, weight: 50 });
    expect(campaign).toEqual({ id: expect.any(String), advertiserId: advertiser.id, name: 'Otoño', status: 'DRAFT', startsAt: T0, endsAt: null, weight: 50, createdAt: T1 });
    const target = repo.addCampaignSlot(campaign.id, slot.id);
    expect(target).toMatchObject({ campaignId: campaign.id, slotId: slot.id, createdAt: T1 });
    expect(repo.listCampaignSlots(campaign.id)).toEqual([target]);
    const creative = repo.createCreative({ campaignId: campaign.id, kind: 'IMAGE', headline: 'Titular', body: null, imageUrl: 'https://cdn.example.com/a.png', targetUrl: 'https://example.com/', active: true });
    expect(repo.getCreative(creative.id)).toEqual(creative);
    expect(creative).toMatchObject({ kind: 'IMAGE', imageUrl: 'https://cdn.example.com/a.png', body: null, active: true });
    const missing = randomUUID();
    expect([repo.getSlot(missing), repo.getAdvertiser(missing), repo.getCampaign(missing), repo.getCreative(missing)]).toEqual([null, null, null, null]);
  });

  it('changes only the MUTABLE columns and reports a missing row as null without writing', () => {
    const { repo } = repository();
    const slot = repo.createSlot({ key: 'calc_side', name: 'Lateral', active: true });
    const advertiser = repo.createAdvertiser({ name: 'A', active: true });
    const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'DRAFT', startsAt: T0, endsAt: T1, weight: 1 });
    const creative = repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'H', body: 'Cuerpo', imageUrl: null, targetUrl: 'https://example.com/', active: true });
    expect(repo.setSlotActive(slot.id, false)).toEqual({ ...slot, active: false });
    expect(repo.setAdvertiserActive(advertiser.id, false)).toEqual({ ...advertiser, active: false });
    expect(repo.setCampaignStatus(campaign.id, 'PAUSED')).toEqual({ ...campaign, status: 'PAUSED' });
    expect(repo.setCreativeActive(creative.id, false)).toEqual({ ...creative, active: false });
    const missing = randomUUID();
    expect([repo.setSlotActive(missing, true), repo.setAdvertiserActive(missing, true), repo.setCampaignStatus(missing, 'ACTIVE'), repo.setCreativeActive(missing, true)]).toEqual([null, null, null, null]);
  });

  it('appends impressions and clicks with only creative, slot, occurredAt and createdAt', () => {
    const { repo, clock } = repository();
    const slot = repo.createSlot({ key: 'home_top', name: 'Inicio', active: true });
    const advertiser = repo.createAdvertiser({ name: 'A', active: true });
    const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'ACTIVE', startsAt: T0, endsAt: null, weight: 100 });
    const creative = repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'H', body: null, imageUrl: null, targetUrl: 'https://example.com/', active: true });
    clock.set(Date.parse(T1));
    const impression = repo.recordImpression({ creativeId: creative.id, slotId: slot.id, occurredAt: T0 });
    const click = repo.recordClick({ creativeId: creative.id, slotId: slot.id, occurredAt: T1 });
    expect(impression).toEqual({ id: expect.any(String), creativeId: creative.id, slotId: slot.id, occurredAt: T0, createdAt: T1 });
    expect(click).toEqual({ id: expect.any(String), creativeId: creative.id, slotId: slot.id, occurredAt: T1, createdAt: T1 });
    expect(Object.keys(impression).sort()).toEqual(['createdAt', 'creativeId', 'id', 'occurredAt', 'slotId']);
    expect(impression.id).not.toBe(click.id);
  });

  it('the schema is the backstop: invalid or orphan input throws and writes nothing; a duplicate slot target throws', () => {
    const { repo } = repository();
    const slot = repo.createSlot({ key: 'home_top', name: 'Inicio', active: true });
    const advertiser = repo.createAdvertiser({ name: 'A', active: true });
    const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'DRAFT', startsAt: T0, endsAt: null, weight: 1 });
    expect(() => repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'H', body: null, imageUrl: null, targetUrl: 'http://example.com/', active: true })).toThrow(URL_RULE);
    expect(() => repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'DRAFT', startsAt: T1, endsAt: T0, weight: 1 })).toThrow(/CHECK constraint failed/);
    expect(() => repo.recordImpression({ creativeId: randomUUID(), slotId: slot.id, occurredAt: T0 })).toThrow(/FOREIGN KEY constraint failed/);
    repo.addCampaignSlot(campaign.id, slot.id);
    expect(() => repo.addCampaignSlot(campaign.id, slot.id)).toThrow(/UNIQUE constraint failed/);
    expect(repo.listCampaignSlots(campaign.id)).toHaveLength(1);
    expect(repo.getCampaign(campaign.id)).toEqual(campaign);
  });
});

describe('Scope (ARC-ADS-3/6)', () => {
  it('the ad domain and adapter hold no selection, flag, gate, token, HTTP, cookie, network or calculation code', () => {
    const code = (file: string) => readFileSync(join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const file of ['src/domain/ads/model.ts', 'src/domain/ads/repository.ts', 'src/server/db/ad-repository.ts']) {
      const text = code(file);
      expect(text, file).not.toMatch(/ADS_ENABLED|adsEnabled|ADS_GATE|process\.env|Math\.random|random|weighted|select(Creative|Ad)\b|token|cookie|fetch\(|http:|next\/|Request|Response|domain\/calc/i);
      expect(text, file).not.toMatch(/<script|gtag|analytics/i);
    }
    const migration = readFileSync(join(root, 'migrations', MIGRATION_FILE), 'utf8').replace(/^--.*$/gm, '');
    expect(migration).not.toMatch(/\bINSERT\s+INTO\b/i);
    expect(migration).not.toMatch(/anon_ref|user_id|ip_address|user_agent/i);
  });
});
