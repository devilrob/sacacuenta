/** Author: Roberto Martin — www.getconnection.us */
import { captureAdsFlagAtStartup } from '../../src/server/ads/flag';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminAdsPage from '../../src/app/admin/ads/page';
import { CREATE_FIELDS, EDIT_FIELDS, bodyOf as formBody, createRequest, editRequest, formatCtr, lifecycleRequest, outcomeOf, toLocalInput, updateUrl, createUrl } from '../../src/app/admin/ads/logic';
import type { AdminAdsUnitOfWork } from '../../src/domain/admin/repository';
import type { AdRepository } from '../../src/domain/ads/repository';
import { ADMIN_AUDIT_SUMMARIES } from '../../src/server/admin/audit';
import { adminAdsMethodNotAllowed, buildAdReport, clickThroughRate, handleAdminAdsCreate, handleAdminAdsOverview, handleAdminAdsUpdate, normalizeHttpsUrl, type AdminAdsDeps, type AdminAdsOptions } from '../../src/server/admin/ads-service';
import { createAdminLoginState, hashAdminToken, type AdminAuthOptions } from '../../src/server/admin/auth';
import { requireAdmin } from '../../src/server/admin/guard';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import { isAdsGateReferencePresent, type AdminCredentials } from '../../src/server/config';
import { closeDatabase, type Database } from '../../src/server/db';
import { createAdminAdsUnitOfWork, createAdRepository } from '../../src/server/db/ad-repository';
import { createAdminSessionRepository } from '../../src/server/db/admin-session-repository';
import { installMigratedTemplate, newMigratedDataDir, newSessionEnv, query, seededIds } from '../identity/support';

/**
 * Admin ads (C-1…C-8; ARC-ENT-12, ARC-ADM-3/4, ARC-ADS-1,
 * ARC-SEC-8, ARC-API-10, ARC-DB-4): CRUD with soft-deactivate of advertisers, slots, campaigns and creatives restricted to the MUTABLE
 * allowlist, https-only URLs, the campaign/day impressions-clicks-CTR report, the read-only effective flag and gate presence, and
 * every mutation with its audit row in ONE SQLite transaction. Every check runs against real SQLite (the migrated template) with
 * the real repositories and an injected clock.
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const T0 = Date.UTC(2030, 0, 15, 12, 0, 0, 0);
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const USERNAME = 'ads.operator';
const ORIGIN = { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' };
const CANARY_NAME = 'canary-advertiser-name-4711';
const CANARY_URL = 'https://canary-landing.example/secret-path-4711';

const parsedHash = parseScryptPhc(formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
if (!parsedHash.ok) throw new Error('fixture hash must parse');
const CREDENTIALS: AdminCredentials = { username: USERNAME, passwordHash: parsedHash.value, access: 'private', secondStep: { state: 'OFF' } };

interface Harness {
  readonly dbPath: string;
  readonly dir: string;
  readonly db: Database;
  readonly repo: AdRepository;
  readonly deps: AdminAdsDeps;
  readonly options: AdminAdsOptions;
  readonly cookie: string;
  clock: number;
  flags: { adsEnabled: boolean; gate: boolean };
}

function harness(overrides: { unitOfWork?: (real: AdminAdsUnitOfWork) => AdminAdsUnitOfWork } = {}): Harness {
  closeDatabase();
  const env = newSessionEnv('ads-admin');
  const ids = seededIds('ads-admin-ids');
  const h = { dbPath: env.dbPath, dir: env.dir, db: env.db, clock: T0, flags: { adsEnabled: false, gate: false } } as Harness;
  const clock = { now: () => new Date(h.clock) };
  const real = createAdminAdsUnitOfWork(env.db, { ids, clock });
  const repo = createAdRepository(env.db, { ids, clock });
  const deps: AdminAdsDeps = {
    repository: repo,
    unitOfWork: overrides.unitOfWork === undefined ? real : overrides.unitOfWork(real),
    clock,
    ids,
    adsEnabled: () => h.flags.adsEnabled,
    gateReferencePresent: () => h.flags.gate,
  };
  const sessions = createAdminSessionRepository(env.db);
  const token = randomBytes(32).toString('base64url');
  sessions.create({ id: randomUUID(), tokenHash: hashAdminToken(token), createdAt: iso(T0), expiresAt: iso(T0 + 4 * 3_600_000) });
  const options: AdminAdsOptions & AdminAuthOptions = {
    credentials: CREDENTIALS,
    sessions,
    state: createAdminLoginState(),
    trustProxy: false,
    now: () => h.clock,
    log: () => undefined,
    databaseHealthy: () => true,
    deps,
  };
  Object.assign(h, { repo, deps, options, cookie: `sc_admin=${token}` });
  return h;
}

const req = (method: string, path: string, init: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Request =>
  new Request(`http://localhost:3000${path}`, {
    method,
    headers: { ...ORIGIN, ...(init.cookie === undefined ? {} : { cookie: init.cookie }), ...init.headers },
    ...(init.body === undefined ? {} : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }),
  });

interface Api {
  data?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  error?: { code: string; requestId: string; details?: { fields: { path: string; code: string; message: string }[] } };
}
const bodyOf = async (response: Response): Promise<Api> => JSON.parse(await response.clone().text()) as Api;
const n = (dbPath: string, table: string): number => (query<{ n: number }>(dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;
const rows = (dbPath: string, table: string): unknown => query(dbPath, `SELECT * FROM ${table} ORDER BY rowid`);
const audit = (dbPath: string): { action: string; target: string | null; summary: string; request_id: string; at: string }[] =>
  query(dbPath, 'SELECT action, target, summary, request_id, at FROM admin_audit ORDER BY rowid');
const AD_TABLES = ['advertisers', 'ad_slots', 'campaigns', 'creatives', 'campaign_slots', 'ad_impressions', 'ad_clicks', 'ad_tracking_uses'];
const snapshot = (h: Harness, tables: string[] = [...AD_TABLES, 'admin_audit']): unknown[] => tables.map((t) => rows(h.dbPath, t));

const post = (h: Harness, entity: string, body: unknown, init: { headers?: Record<string, string> } = {}): Promise<Response> =>
  handleAdminAdsCreate(req('POST', `/api/admin/ads/${entity}`, { cookie: h.cookie, body, ...init }), entity, h.options);
const patch = (h: Harness, entity: string, id: string, body: unknown, init: { headers?: Record<string, string> } = {}): Promise<Response> =>
  handleAdminAdsUpdate(req('PATCH', `/api/admin/ads/${entity}/${id}`, { cookie: h.cookie, body, ...init }), entity, id, h.options);
const overview = async (h: Harness): Promise<Api> => bodyOf(handleAdminAdsOverview(req('GET', '/api/admin/ads', { cookie: h.cookie }), h.options));
const fieldPaths = async (response: Response): Promise<string[]> => ((await bodyOf(response)).error?.details?.fields ?? []).map((f) => `${f.path}:${f.code}`);

const CAMPAIGN = { name: 'Campaña 1', startsAt: '2030-01-01T00:00:00.000Z', endsAt: '2030-12-31T00:00:00.000Z', weight: 10 };
async function seedAdvertiser(h: Harness, name = 'Anunciante A'): Promise<string> {
  const response = await post(h, 'advertisers', { name });
  expect(response.status).toBe(201);
  return (await bodyOf(response)).data?.['advertiser'].id as string;
}
async function seedSlot(h: Harness, key = 'home_top', name = 'Inicio'): Promise<string> {
  const response = await post(h, 'slots', { key, name });
  expect(response.status).toBe(201);
  return (await bodyOf(response)).data?.['slot'].id as string;
}
async function seedCampaign(h: Harness, advertiserId?: string, extra: Record<string, unknown> = {}): Promise<string> {
  const response = await post(h, 'campaigns', { advertiserId: advertiserId ?? (await seedAdvertiser(h)), ...CAMPAIGN, ...extra });
  expect(response.status).toBe(201);
  return (await bodyOf(response)).data?.['campaign'].id as string;
}
async function seedCreative(h: Harness, campaignId?: string, extra: Record<string, unknown> = {}): Promise<string> {
  const response = await post(h, 'creatives', { campaignId: campaignId ?? (await seedCampaign(h)), kind: 'TEXT', headline: 'Titular', body: 'Texto', targetUrl: 'https://example.com/landing', ...extra });
  expect(response.status).toBe(201);
  return (await bodyOf(response)).data?.['creative'].id as string;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Advertisers                                                                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('advertisers', () => {
  it('create: 201, trimmed name, active by default, one advertiser_create audit row with the fixed summary and the server id as target', async () => {
    const h = harness();
    const response = await post(h, 'advertisers', { name: `  ${CANARY_NAME}  ` });
    expect(response.status).toBe(201);
    expect(response.headers.get('x-request-id')).toMatch(REQUEST_ID);
    const advertiser = (await bodyOf(response)).data?.['advertiser'];
    expect(advertiser).toMatchObject({ name: CANARY_NAME, active: true, createdAt: iso(T0) });
    expect(audit(h.dbPath)).toEqual([{ action: 'advertiser_create', target: advertiser.id, summary: 'Advertiser created.', request_id: response.headers.get('x-request-id'), at: iso(T0) }]);
    const inactive = await post(h, 'advertisers', { name: 'B', active: false });
    expect((await bodyOf(inactive)).data?.['advertiser'].active).toBe(false);
  });

  it('create validation: name required, 1–120 characters, a string; active a boolean; unknown and identity fields refused', async () => {
    const h = harness();
    const before = snapshot(h);
    for (const [body, expected] of [
      [{}, ['name:REQUIRED']],
      [{ name: '   ' }, ['name:TOO_SHORT']],
      [{ name: 'x'.repeat(121) }, ['name:TOO_LONG']],
      [{ name: 5 }, ['name:INVALID_TYPE']],
      [{ name: 'A', active: 'yes' }, ['active:INVALID_TYPE']],
      [{ name: 'A', id: randomUUID() }, ['id:UNKNOWN_FIELD']],
      [{ name: 'A', createdAt: iso(T0) }, ['createdAt:UNKNOWN_FIELD']],
    ] as [unknown, string[]][]) {
      const response = await post(h, 'advertisers', body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await fieldPaths(response)).toEqual(expected);
      expect((await bodyOf(response)).error?.code).toBe('VALIDATION_FAILED');
    }
    expect(snapshot(h)).toEqual(before);
  });

  it('update name: 200, audit advertiser_update; update of identity fields is refused with 400 and nothing changes', async () => {
    const h = harness();
    const id = await seedAdvertiser(h);
    h.clock += 1000;
    const response = await patch(h, 'advertisers', id, { name: 'Renombrado' });
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data?.['advertiser']).toMatchObject({ id, name: 'Renombrado', active: true, createdAt: iso(T0) });
    expect(audit(h.dbPath).map((a) => [a.action, a.target, a.summary])).toEqual([
      ['advertiser_create', id, 'Advertiser created.'],
      ['advertiser_update', id, 'Advertiser updated.'],
    ]);
    const before = snapshot(h);
    for (const body of [{ id: randomUUID() }, { createdAt: iso(T0 + 5) }, { name: 'X', id: randomUUID() }, { created_at: iso(T0) }]) {
      const refused = await patch(h, 'advertisers', id, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect((await fieldPaths(refused)).some((p) => p.endsWith(':UNKNOWN_FIELD'))).toBe(true);
    }
    expect(snapshot(h)).toEqual(before);
  });

  it('deactivate and reactivate are single-field changes of `active`, audited as advertiser_deactivate / advertiser_reactivate; the row is never deleted', async () => {
    const h = harness();
    const id = await seedAdvertiser(h);
    expect((await patch(h, 'advertisers', id, { active: false })).status).toBe(200);
    expect(query(h.dbPath, 'SELECT active FROM advertisers WHERE id = ?', id)).toEqual([{ active: 0 }]);
    expect((await patch(h, 'advertisers', id, { active: true })).status).toBe(200);
    expect(audit(h.dbPath).map((a) => [a.action, a.summary])).toEqual([
      ['advertiser_create', 'Advertiser created.'],
      ['advertiser_deactivate', 'Advertiser deactivated.'],
      ['advertiser_reactivate', 'Advertiser reactivated.'],
    ]);
    expect(n(h.dbPath, 'advertisers')).toBe(1);
  });

  it('the lifecycle field never travels with another field (C-3), an empty change is refused, and a no-op writes no row and no audit row', async () => {
    const h = harness();
    const id = await seedAdvertiser(h);
    const before = snapshot(h);
    expect(await fieldPaths(await patch(h, 'advertisers', id, { name: 'Otro', active: false }))).toEqual(['active:CONFLICTING_FIELDS']);
    expect(await fieldPaths(await patch(h, 'advertisers', id, {}))).toEqual([':REQUIRED']);
    const noop = await patch(h, 'advertisers', id, { name: 'Anunciante A' });
    expect(noop.status).toBe(200);
    expect((await bodyOf(noop)).data?.['advertiser']).toMatchObject({ id, name: 'Anunciante A' });
    const noopLifecycle = await patch(h, 'advertisers', id, { active: true });
    expect(noopLifecycle.status).toBe(200);
    expect(snapshot(h)).toEqual(before);
  });

  it('unknown or malformed id → 404 NOT_FOUND with nothing written', async () => {
    const h = harness();
    await seedAdvertiser(h);
    const before = snapshot(h);
    for (const id of [randomUUID(), 'not-a-uuid', '1', '../etc']) {
      const response = await patch(h, 'advertisers', id, { name: 'X' });
      expect(response.status, id).toBe(404);
      expect((await bodyOf(response)).error?.code).toBe('NOT_FOUND');
    }
    expect(snapshot(h)).toEqual(before);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Slots                                                                                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('slots (the existing ad_slots records)', () => {
  it('create: key and name, active by default, audit ad_slot_create (C-1 naming)', async () => {
    const h = harness();
    const response = await post(h, 'slots', { key: 'home_top', name: 'Inicio' });
    expect(response.status).toBe(201);
    const slot = (await bodyOf(response)).data?.['slot'];
    expect(slot).toMatchObject({ key: 'home_top', name: 'Inicio', active: true });
    expect(audit(h.dbPath).map((a) => [a.action, a.target, a.summary])).toEqual([['ad_slot_create', slot.id, 'Ad slot created.']]);
  });

  it('create validation: the key is the stable slug; a duplicate key is a 400, never a 500, and writes nothing', async () => {
    const h = harness();
    await seedSlot(h);
    const before = snapshot(h);
    for (const [body, expected] of [
      [{ name: 'X' }, ['key:REQUIRED']],
      [{ key: 'ab', name: 'X' }, ['key:INVALID_FORMAT']],
      [{ key: 'Home', name: 'X' }, ['key:INVALID_FORMAT']],
      [{ key: '1home', name: 'X' }, ['key:INVALID_FORMAT']],
      [{ key: 'a'.repeat(33), name: 'X' }, ['key:INVALID_FORMAT']],
      [{ key: 'home_side' }, ['name:REQUIRED']],
    ] as [unknown, string[]][]) {
      const response = await post(h, 'slots', body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await fieldPaths(response)).toEqual(expected);
    }
    const duplicate = await post(h, 'slots', { key: 'home_top', name: 'Otra' });
    expect(duplicate.status).toBe(400);
    expect(await fieldPaths(duplicate)).toEqual(['key:ALREADY_EXISTS']);
    expect(snapshot(h)).toEqual(before);
  });

  it('update name and active; the key and identity fields cannot change', async () => {
    const h = harness();
    const id = await seedSlot(h);
    expect((await patch(h, 'slots', id, { name: 'Cabecera' })).status).toBe(200);
    expect((await patch(h, 'slots', id, { active: false })).status).toBe(200);
    expect((await patch(h, 'slots', id, { active: true })).status).toBe(200);
    expect(audit(h.dbPath).map((a) => a.action)).toEqual(['ad_slot_create', 'ad_slot_update', 'ad_slot_deactivate', 'ad_slot_reactivate']);
    const before = snapshot(h);
    for (const body of [{ key: 'other_key' }, { id: randomUUID() }, { createdAt: iso(T0) }, { name: 'X', key: 'other_key' }]) {
      const refused = await patch(h, 'slots', id, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect((await fieldPaths(refused)).some((p) => p.endsWith(':UNKNOWN_FIELD'))).toBe(true);
    }
    expect(snapshot(h)).toEqual(before);
    expect(query(h.dbPath, 'SELECT key, name, active FROM ad_slots')).toEqual([{ key: 'home_top', name: 'Cabecera', active: 1 }]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Campaigns                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('campaigns', () => {
  it('create: DRAFT by default, canonical timestamps, open-ended allowed, audit campaign_create', async () => {
    const h = harness();
    const advertiserId = await seedAdvertiser(h);
    const response = await post(h, 'campaigns', { advertiserId, name: 'C', startsAt: '2030-01-01T00:00:00Z', weight: 50 });
    expect(response.status).toBe(201);
    const campaign = (await bodyOf(response)).data?.['campaign'];
    expect(campaign).toMatchObject({ advertiserId, name: 'C', status: 'DRAFT', startsAt: '2030-01-01T00:00:00.000Z', endsAt: null, weight: 50 });
    expect(audit(h.dbPath).at(-1)).toMatchObject({ action: 'campaign_create', target: campaign.id, summary: 'Campaign created.' });
    const active = await post(h, 'campaigns', { advertiserId, ...CAMPAIGN, status: 'ACTIVE' });
    expect((await bodyOf(active)).data?.['campaign'].status).toBe('ACTIVE');
  });

  it('create validation: parent must exist, weight 1–100 integer, instants in UTC ISO form, ends after starts, status enum', async () => {
    const h = harness();
    const advertiserId = await seedAdvertiser(h);
    const before = snapshot(h);
    const cases: [Record<string, unknown>, string[]][] = [
      [{ ...CAMPAIGN }, ['advertiserId:REQUIRED']],
      [{ advertiserId: 'nope', ...CAMPAIGN }, ['advertiserId:INVALID_FORMAT']],
      [{ advertiserId, ...CAMPAIGN, weight: 0 }, ['weight:INVALID_RANGE']],
      [{ advertiserId, ...CAMPAIGN, weight: 101 }, ['weight:INVALID_RANGE']],
      [{ advertiserId, ...CAMPAIGN, weight: 1.5 }, ['weight:INVALID_TYPE']],
      [{ advertiserId, ...CAMPAIGN, weight: '5' }, ['weight:INVALID_TYPE']],
      [{ advertiserId, ...CAMPAIGN, startsAt: 'tomorrow' }, ['startsAt:INVALID_FORMAT']],
      [{ advertiserId, ...CAMPAIGN, startsAt: '2030-01-01' }, ['startsAt:INVALID_FORMAT']],
      [{ advertiserId, ...CAMPAIGN, endsAt: CAMPAIGN.startsAt }, ['endsAt:INVALID_RANGE']],
      [{ advertiserId, ...CAMPAIGN, endsAt: '2029-01-01T00:00:00.000Z' }, ['endsAt:INVALID_RANGE']],
      [{ advertiserId, ...CAMPAIGN, status: 'DELETED' }, ['status:INVALID_ENUM']],
      [{ advertiserId, ...CAMPAIGN, active: true }, ['active:UNKNOWN_FIELD']],
      [{ advertiserId, ...CAMPAIGN, id: randomUUID() }, ['id:UNKNOWN_FIELD']],
    ];
    for (const [body, expected] of cases) {
      const response = await post(h, 'campaigns', body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await fieldPaths(response)).toEqual(expected);
    }
    const orphan = await post(h, 'campaigns', { advertiserId: randomUUID(), ...CAMPAIGN });
    expect(orphan.status).toBe(400);
    expect(await fieldPaths(orphan)).toEqual(['advertiserId:INVALID_REFERENCE']);
    expect(snapshot(h)).toEqual(before);
  });

  it('updates name, startsAt, endsAt (value and null) and weight as `campaign_update`; each stored, the immutable columns untouched', async () => {
    const h = harness();
    const id = await seedCampaign(h);
    const original = query<Record<string, unknown>>(h.dbPath, 'SELECT * FROM campaigns')[0] as Record<string, unknown>;
    for (const [body, column, value] of [
      [{ name: 'Nueva' }, 'name', 'Nueva'],
      [{ startsAt: '2030-02-01T00:00:00.000Z' }, 'starts_at', '2030-02-01T00:00:00.000Z'],
      [{ endsAt: '2031-01-01T00:00:00.000Z' }, 'ends_at', '2031-01-01T00:00:00.000Z'],
      [{ endsAt: null }, 'ends_at', null],
      [{ weight: 77 }, 'weight', 77],
    ] as [Record<string, unknown>, string, unknown][]) {
      const response = await patch(h, 'campaigns', id, body);
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(query<Record<string, unknown>>(h.dbPath, 'SELECT * FROM campaigns')[0]?.[column]).toBe(value);
    }
    const after = query<Record<string, unknown>>(h.dbPath, 'SELECT * FROM campaigns')[0] as Record<string, unknown>;
    expect({ id: after['id'], advertiser_id: after['advertiser_id'], created_at: after['created_at'], status: after['status'] }).toEqual({
      id: original['id'],
      advertiser_id: original['advertiser_id'],
      created_at: original['created_at'],
      status: original['status'],
    });
    expect(audit(h.dbPath).map((a) => a.action)).toEqual(['advertiser_create', 'campaign_create', ...Array(5).fill('campaign_update')]);
  });

  it('status: PAUSED is campaign_deactivate, ACTIVE is campaign_reactivate, DRAFT cannot be set by an update; the row is never deleted', async () => {
    const h = harness();
    const id = await seedCampaign(h);
    expect((await patch(h, 'campaigns', id, { status: 'ACTIVE' })).status).toBe(200);
    expect((await patch(h, 'campaigns', id, { status: 'PAUSED' })).status).toBe(200);
    expect(await fieldPaths(await patch(h, 'campaigns', id, { status: 'DRAFT' }))).toEqual(['status:INVALID_ENUM']);
    expect((await patch(h, 'campaigns', id, { status: 'ACTIVE' })).status).toBe(200);
    expect(audit(h.dbPath).slice(2).map((a) => [a.action, a.summary])).toEqual([
      ['campaign_reactivate', 'Campaign reactivated.'],
      ['campaign_deactivate', 'Campaign deactivated.'],
      ['campaign_reactivate', 'Campaign reactivated.'],
    ]);
    expect(n(h.dbPath, 'campaigns')).toBe(1);
    expect(await fieldPaths(await patch(h, 'campaigns', id, { status: 'PAUSED', weight: 3 }))).toEqual(['status:CONFLICTING_FIELDS']);
  });

  it('refuses advertiserId, id, createdAt and `active` (a campaign has `status`, not `active`), range violations and bad values; nothing changes', async () => {
    const h = harness();
    const id = await seedCampaign(h);
    const before = snapshot(h);
    for (const [body, expected] of [
      [{ advertiserId: randomUUID() }, ['advertiserId:UNKNOWN_FIELD']],
      [{ id: randomUUID() }, ['id:UNKNOWN_FIELD']],
      [{ createdAt: iso(T0) }, ['createdAt:UNKNOWN_FIELD']],
      [{ active: false }, ['active:UNKNOWN_FIELD']],
      [{ weight: 0 }, ['weight:INVALID_RANGE']],
      [{ weight: 101 }, ['weight:INVALID_RANGE']],
      [{ weight: 2.5 }, ['weight:INVALID_TYPE']],
      [{ endsAt: CAMPAIGN.startsAt }, ['endsAt:INVALID_RANGE']],
      [{ startsAt: '2031-06-01T00:00:00.000Z' }, ['endsAt:INVALID_RANGE']],
      [{ startsAt: null }, ['startsAt:INVALID_TYPE']],
      [{ name: '' }, ['name:TOO_SHORT']],
    ] as [Record<string, unknown>, string[]][]) {
      const response = await patch(h, 'campaigns', id, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await fieldPaths(response)).toEqual(expected);
    }
    expect(snapshot(h)).toEqual(before);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Creatives and URLs                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('creatives', () => {
  it('create TEXT and IMAGE creatives; URLs are stored as URL.href; audit creative_create', async () => {
    const h = harness();
    const campaignId = await seedCampaign(h);
    const text = await post(h, 'creatives', { campaignId, kind: 'TEXT', headline: 'T', targetUrl: 'HTTPS://EXAMPLE.COM' });
    expect(text.status).toBe(201);
    expect((await bodyOf(text)).data?.['creative']).toMatchObject({ campaignId, kind: 'TEXT', headline: 'T', body: null, imageUrl: null, targetUrl: 'https://example.com/', active: true });
    const image = await post(h, 'creatives', { campaignId, kind: 'IMAGE', headline: 'I', body: 'cuerpo', imageUrl: 'https://cdn.example.com/a.png', targetUrl: 'https://example.com/x?y=1#z', active: false });
    expect(image.status).toBe(201);
    expect((await bodyOf(image)).data?.['creative']).toMatchObject({ kind: 'IMAGE', imageUrl: 'https://cdn.example.com/a.png', targetUrl: 'https://example.com/x?y=1#z', active: false });
    expect(audit(h.dbPath).filter((a) => a.action === 'creative_create').map((a) => a.summary)).toEqual(['Creative created.', 'Creative created.']);
  });

  it('create validation: parent campaign, kind and image consistency, lengths (headline ≤ 80, body ≤ 200 code points)', async () => {
    const h = harness();
    const campaignId = await seedCampaign(h);
    const base = { campaignId, kind: 'TEXT', headline: 'H', targetUrl: 'https://example.com/' };
    const before = snapshot(h);
    for (const [body, expected] of [
      [{ ...base, campaignId: undefined }, ['campaignId:REQUIRED']],
      [{ ...base, kind: undefined }, ['kind:REQUIRED']],
      [{ ...base, kind: 'VIDEO' }, ['kind:INVALID_ENUM']],
      [{ ...base, headline: '' }, ['headline:TOO_SHORT']],
      [{ ...base, headline: 'x'.repeat(81) }, ['headline:TOO_LONG']],
      [{ ...base, body: 'x'.repeat(201) }, ['body:TOO_LONG']],
      [{ ...base, targetUrl: undefined }, ['targetUrl:REQUIRED']],
      [{ ...base, kind: 'IMAGE' }, ['imageUrl:REQUIRED']],
      [{ ...base, kind: 'IMAGE', imageUrl: null }, ['imageUrl:REQUIRED']],
      [{ ...base, imageUrl: 'https://cdn.example.com/a.png' }, ['imageUrl:UNKNOWN_FIELD']],
      [{ ...base, id: randomUUID() }, ['id:UNKNOWN_FIELD']],
    ] as [Record<string, unknown>, string[]][]) {
      const response = await post(h, 'creatives', body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await fieldPaths(response)).toEqual(expected);
    }
    expect(await fieldPaths(await post(h, 'creatives', { ...base, campaignId: randomUUID() }))).toEqual(['campaignId:INVALID_REFERENCE']);
    expect(snapshot(h)).toEqual(before);
    expect((await post(h, 'creatives', { ...base, headline: 'é'.repeat(80), body: '😀'.repeat(200) })).status).toBe(201);
  });

  it('updates headline, body (value and null), targetUrl, imageUrl (IMAGE only) and active; kind, campaignId and identity are untouched', async () => {
    const h = harness();
    const campaignId = await seedCampaign(h);
    const id = await seedCreative(h, campaignId, { kind: 'IMAGE', imageUrl: 'https://cdn.example.com/a.png' });
    for (const [body, column, value] of [
      [{ headline: 'Otro titular' }, 'headline', 'Otro titular'],
      [{ body: 'Otro texto' }, 'body', 'Otro texto'],
      [{ body: null }, 'body', null],
      [{ targetUrl: 'https://example.org/nuevo' }, 'target_url', 'https://example.org/nuevo'],
      [{ imageUrl: 'https://cdn.example.org/b.png' }, 'image_url', 'https://cdn.example.org/b.png'],
    ] as [Record<string, unknown>, string, unknown][]) {
      const response = await patch(h, 'creatives', id, body);
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(query<Record<string, unknown>>(h.dbPath, 'SELECT * FROM creatives')[0]?.[column]).toBe(value);
    }
    expect((await patch(h, 'creatives', id, { active: false })).status).toBe(200);
    expect((await patch(h, 'creatives', id, { active: true })).status).toBe(200);
    expect(query(h.dbPath, 'SELECT kind, campaign_id, active FROM creatives')).toEqual([{ kind: 'IMAGE', campaign_id: campaignId, active: 1 }]);
    expect(audit(h.dbPath).filter((a) => a.action.startsWith('creative_')).map((a) => a.action)).toEqual([
      'creative_create',
      'creative_update',
      'creative_update',
      'creative_update',
      'creative_update',
      'creative_update',
      'creative_deactivate',
      'creative_reactivate',
    ]);
    expect(n(h.dbPath, 'creatives')).toBe(1);
  });

  it('refuses campaignId, kind, id and createdAt; an image on a TEXT creative; removing the image of an IMAGE creative; nothing changes', async () => {
    const h = harness();
    const textId = await seedCreative(h);
    const imageId = await seedCreative(h, undefined, { kind: 'IMAGE', imageUrl: 'https://cdn.example.com/a.png' });
    const before = snapshot(h);
    for (const [id, body, expected] of [
      [textId, { campaignId: randomUUID() }, ['campaignId:UNKNOWN_FIELD']],
      [textId, { kind: 'IMAGE' }, ['kind:UNKNOWN_FIELD']],
      [textId, { id: randomUUID() }, ['id:UNKNOWN_FIELD']],
      [textId, { createdAt: iso(T0) }, ['createdAt:UNKNOWN_FIELD']],
      [textId, { imageUrl: 'https://cdn.example.com/a.png' }, ['imageUrl:UNKNOWN_FIELD']],
      [imageId, { imageUrl: null }, ['imageUrl:REQUIRED']],
      [imageId, { headline: 'x'.repeat(81) }, ['headline:TOO_LONG']],
      [imageId, { active: false, headline: 'Z' }, ['active:CONFLICTING_FIELDS']],
    ] as [string, Record<string, unknown>, string[]][]) {
      const response = await patch(h, 'creatives', id, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await fieldPaths(response)).toEqual(expected);
    }
    expect(snapshot(h)).toEqual(before);
    const noop = await patch(h, 'creatives', textId, { imageUrl: null });
    expect(noop.status).toBe(200);
    expect(snapshot(h)).toEqual(before);
  });

  it('HTTPS contract: http, javascript, relative, hostless, credentials and malformed values are refused on target and image URLs; nothing is rewritten to https', async () => {
    const h = harness();
    const campaignId = await seedCampaign(h);
    const id = await seedCreative(h, campaignId, { kind: 'IMAGE', imageUrl: 'https://cdn.example.com/a.png' });
    const before = snapshot(h);
    const refused = ['http://example.com/', 'javascript:alert(1)', 'data:text/html,x', 'ftp://example.com/', 'example.com', '//example.com/', '/relative', 'https://', 'https://user@example.com/', 'https://user:pw@example.com/', 'not a url', '', ' '];
    for (const value of refused) {
      expect(normalizeHttpsUrl(value), value).toBeNull();
      for (const field of ['targetUrl', 'imageUrl']) {
        const update = await patch(h, 'creatives', id, { [field]: value });
        expect(update.status, `${field} ${value}`).toBe(400);
        expect(await fieldPaths(update)).toEqual([`${field}:INVALID_FORMAT`]);
      }
      const created = await post(h, 'creatives', { campaignId, kind: 'TEXT', headline: 'H', targetUrl: value });
      expect(created.status, value).toBe(400);
    }
    expect((await patch(h, 'creatives', id, { targetUrl: 5 })).status).toBe(400);
    expect(snapshot(h)).toEqual(before);
    expect(normalizeHttpsUrl('HTTPS://Example.com:443/a b?q=1#f')).toBe('https://example.com/a%20b?q=1#f');
    // the standard parser collapses the slashes of a special scheme: this has a host, so it is accepted and stored as its href
    expect(normalizeHttpsUrl('https:///x')).toBe('https://x/');
  });

  it('a value the URL parser accepts but the database trigger rejects is a 400, never a 500, never stored, with the transaction rolled back (C-2)', async () => {
    const h = harness();
    const campaignId = await seedCampaign(h);
    const id = await seedCreative(h, campaignId);
    const before = snapshot(h);
    const value = 'https://example.com//x';
    expect(normalizeHttpsUrl(value)).toBe(value);
    const update = await patch(h, 'creatives', id, { targetUrl: value });
    expect(update.status).toBe(400);
    expect(await fieldPaths(update)).toEqual(['targetUrl:INVALID_FORMAT']);
    const created = await post(h, 'creatives', { campaignId, kind: 'TEXT', headline: 'H', targetUrl: value });
    expect(created.status).toBe(400);
    expect(await fieldPaths(created)).toEqual(['targetUrl:INVALID_FORMAT']);
    expect(snapshot(h)).toEqual(before);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Audit: atomic, fixed, private                                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('audit (ARC-ADM-3)', () => {
  it('the sixteen actions are exactly the authorized ones, each with its fixed summary', () => {
    const entities: [string, string][] = [['advertiser', 'Advertiser'], ['campaign', 'Campaign'], ['creative', 'Creative'], ['ad_slot', 'Ad slot']];
    const verbs: [string, string][] = [['create', 'created'], ['update', 'updated'], ['deactivate', 'deactivated'], ['reactivate', 'reactivated']];
    const expected: Record<string, string> = {};
    for (const [key, label] of entities) for (const [verb, past] of verbs) expected[`${key}_${verb}`] = `${label} ${past}.`;
    const ads = Object.fromEntries(Object.entries(ADMIN_AUDIT_SUMMARIES).filter(([action]) => !['login', 'logout', 'login_failed', 'sessions_close_others', 'sessions_close_all', 'manual_rate_create', 'manual_rate_revoke', 'rates_sync', 'rates_sync_join', 'instrument_show', 'instrument_hide'].includes(action)));
    expect(ads).toEqual(expected);
    expect(Object.keys(ads)).toHaveLength(16);
    expect(ADMIN_AUDIT_SUMMARIES.manual_rate_create).toBe('Manual rate created.');
    expect(ADMIN_AUDIT_SUMMARIES.login_failed).toBe('Admin login failed: invalid credentials.');
  });

  it('one operation is one audit row; the row never carries a name, URL, body or credential', async () => {
    const h = harness();
    const advertiserId = await seedAdvertiser(h, CANARY_NAME);
    const campaignId = await seedCampaign(h, advertiserId, { name: CANARY_NAME });
    const id = await seedCreative(h, campaignId, { headline: CANARY_NAME, targetUrl: CANARY_URL });
    await patch(h, 'creatives', id, { targetUrl: `${CANARY_URL}/2` });
    await patch(h, 'creatives', id, { active: false });
    expect(audit(h.dbPath)).toHaveLength(5);
    const everything = JSON.stringify(query(h.dbPath, 'SELECT * FROM admin_audit'));
    expect(everything).not.toContain(CANARY_NAME);
    expect(everything).not.toContain('canary-landing');
    expect(everything).not.toMatch(/sc_admin|token|password|cookie/i);
    for (const row of audit(h.dbPath)) expect(row.request_id).toMatch(REQUEST_ID);
  });

  it('a failing audit append rolls the mutation back: create and update commit nothing', async () => {
    const h = harness({
      unitOfWork: (real) => ({
        transaction: (work) =>
          real.transaction((tx) =>
            work({
              ...tx,
              audit: {
                append: () => {
                  throw new Error('audit store exploded: canary-audit-secret');
                },
              },
            }),
          ),
      }),
    });
    const before = snapshot(h);
    const created = await post(h, 'advertisers', { name: 'Nuevo' });
    expect(created.status).toBe(500);
    expect(await created.text()).not.toContain('canary-audit-secret');
    expect(snapshot(h)).toEqual(before);
    // an update needs an existing row: seed it directly through the repository, then fail the audited update
    const row = h.repo.createAdvertiser({ name: 'Existente', active: true });
    const seeded = snapshot(h);
    const updated = await patch(h, 'advertisers', row.id, { name: 'Cambiado' });
    expect(updated.status).toBe(500);
    expect(snapshot(h)).toEqual(seeded);
    expect(h.repo.getAdvertiser(row.id)?.name).toBe('Existente');
  });

  it('a failing mutation leaves no audit row', async () => {
    const h = harness({
      unitOfWork: (real) => ({
        transaction: (work) =>
          real.transaction((tx) =>
            work({
              ...tx,
              ads: {
                ...tx.ads,
                createAdvertiser: () => {
                  throw new Error('db exploded');
                },
              },
            }),
          ),
      }),
    });
    const response = await post(h, 'advertisers', { name: 'X' });
    expect(response.status).toBe(500);
    expect(n(h.dbPath, 'admin_audit') + n(h.dbPath, 'advertisers')).toBe(0);
  });

  it('the unit of work exposes only the admin operations: no campaign–slot, serving, tracking or delete method, and nothing after the transaction', () => {
    const h = harness();
    let handle: Parameters<Parameters<AdminAdsUnitOfWork['transaction']>[0]>[0] | undefined;
    h.deps.unitOfWork.transaction((tx) => {
      handle = tx;
    });
    expect(Object.keys(handle?.ads ?? {}).sort()).toEqual([
      'createAdvertiser',
      'createCampaign',
      'createCreative',
      'createSlot',
      'getAdvertiser',
      'getCampaign',
      'getCreative',
      'getSlot',
      'updateAdvertiser',
      'updateCampaign',
      'updateCreative',
      'updateSlot',
    ]);
    expect(() => handle?.ads.createAdvertiser({ name: 'late', active: true })).toThrow(/scope has ended/);
    expect(() => handle?.audit.append({ id: randomUUID(), at: iso(T0), action: 'x', target: null, summary: 's', requestId: 'r' })).toThrow(/scope has ended/);
    expect(() => h.deps.unitOfWork.transaction(async () => 1 as never)).toThrow(/synchronous/);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Mutability enforcement: allowlist at the service and at the repository (mass assignment)                              */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('mutability allowlist and mass assignment (ARC-ENT-12)', () => {
  it('the repository writes only the named MUTABLE columns, writes nothing for an empty change and refuses any other key before writing', () => {
    const h = harness();
    const advertiser = h.repo.createAdvertiser({ name: 'A', active: true });
    const campaign = h.repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'DRAFT', startsAt: iso(T0), endsAt: iso(T0 + DAY), weight: 5 });
    const creative = h.repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'H', body: null, imageUrl: null, targetUrl: 'https://example.com/', active: true });
    const slot = h.repo.createSlot({ key: 'home_top', name: 'S', active: true });
    expect(h.repo.updateAdvertiser(advertiser.id, { name: 'A2' })).toEqual({ ...advertiser, name: 'A2' });
    expect(h.repo.updateSlot(slot.id, { name: 'S2', active: false })).toEqual({ ...slot, name: 'S2', active: false });
    expect(h.repo.updateCampaign(campaign.id, { name: 'C2', status: 'ACTIVE', startsAt: iso(T0 - DAY), endsAt: null, weight: 9 })).toEqual({
      ...campaign,
      name: 'C2',
      status: 'ACTIVE',
      startsAt: iso(T0 - DAY),
      endsAt: null,
      weight: 9,
    });
    expect(h.repo.updateCreative(creative.id, { headline: 'H2', body: 'B', targetUrl: 'https://example.org/', active: false })).toEqual({
      ...creative,
      headline: 'H2',
      body: 'B',
      targetUrl: 'https://example.org/',
      active: false,
    });
    const before = snapshot(h);
    expect(h.repo.updateCampaign(campaign.id, {})).toEqual(h.repo.getCampaign(campaign.id));
    expect(snapshot(h)).toEqual(before);
    const hostile: [string, () => unknown][] = [
      ['advertiserId', () => h.repo.updateCampaign(campaign.id, { advertiserId: randomUUID() } as never)],
      ['id', () => h.repo.updateCampaign(campaign.id, { id: randomUUID() } as never)],
      ['createdAt', () => h.repo.updateCampaign(campaign.id, { createdAt: iso(T0) } as never)],
      ['key', () => h.repo.updateSlot(slot.id, { key: 'other_key' } as never)],
      ['kind', () => h.repo.updateCreative(creative.id, { kind: 'IMAGE' } as never)],
      ['campaignId', () => h.repo.updateCreative(creative.id, { campaignId: randomUUID() } as never)],
      ['injected column', () => h.repo.updateAdvertiser(advertiser.id, { "name = 'x', active": true } as never)],
      ['mixed', () => h.repo.updateAdvertiser(advertiser.id, { name: 'ok', id: randomUUID() } as never)],
    ];
    for (const [label, run] of hostile) {
      expect(run, label).toThrow(/no mutable field/);
      expect(snapshot(h), label).toEqual(before);
    }
    expect([h.repo.updateSlot(randomUUID(), { name: 'x' }), h.repo.updateAdvertiser(randomUUID(), { name: 'x' }), h.repo.updateCampaign(randomUUID(), { weight: 2 }), h.repo.updateCreative(randomUUID(), { active: true })]).toEqual([null, null, null, null]);
  });

  it('a hostile body never reaches the repository: prototype keys, SQL-shaped keys and nested objects are refused or typed away', async () => {
    const h = harness();
    const id = await seedAdvertiser(h);
    const before = snapshot(h);
    const spy = vi.spyOn(h.repo, 'updateAdvertiser');
    for (const text of [
      '{"__proto__":{"active":false},"name":"x"}',
      '{"constructor":{"prototype":{"name":"x"}}}',
      '{"name = \'x\', active":true}',
      '{"name":{"$set":"x"}}',
      '{"name":["x"]}',
      '[{"name":"x"}]',
      '"name"',
      'null',
    ]) {
      const response = await patch(h, 'advertisers', id, text);
      expect(response.status, text).toBe(400);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(snapshot(h)).toEqual(before);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['active']).toBeUndefined();
  });

  it('static proof: the service has no spread or assign of the body, builds the repository input only from allowlisted fields, and no SQL', () => {
    const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const service = code(readFileSync(join(root, 'src/server/admin/ads-service.ts'), 'utf8'));
    expect(service).not.toMatch(/\.\.\.\s*(body|input|request|parsed)\b|Object\.assign|structuredClone\(body|JSON\.parse\([^)]*\)\s*as\s*(AdSlot|Advertiser|Campaign|Creative)/);
    expect(service).not.toMatch(/\b(SELECT|INSERT|UPDATE|DELETE)\s+(\w+\s+)?(FROM|INTO|SET)\b|node:sqlite|migrationExecutor/i);
    expect(service).toMatch(/UPDATE_FIELDS/);
    expect(service).toMatch(/unknownKeys\(body, UPDATE_FIELDS\[entity\]\)/);
    const adapter = code(readFileSync(join(root, 'src/server/db/ad-repository.ts'), 'utf8'));
    expect(adapter).toMatch(/Object\.hasOwn\(columns, key\)/);
    // the adapter's UPDATE column names come from the fixed per-table maps, never from input
    expect(adapter).toMatch(/const SLOT_COLUMNS = \{ name: 'name', active: 'active' \} as const;/);
    expect(adapter).toMatch(/const CAMPAIGN_COLUMNS = \{ name: 'name', status: 'status', startsAt: 'starts_at', endsAt: 'ends_at', weight: 'weight' \} as const;/);
    expect(adapter).toMatch(/const CREATIVE_COLUMNS = \{ headline: 'headline', body: 'body', imageUrl: 'image_url', targetUrl: 'target_url', active: 'active' \} as const;/);
    expect(adapter).toMatch(/const ADVERTISER_COLUMNS = \{ name: 'name', active: 'active' \} as const;/);
  });

  it('no hard delete anywhere: the only DELETE of the adapter is the P07 purge of expired tracking uses; the service has none', () => {
    const adapter = readFileSync(join(root, 'src/server/db/ad-repository.ts'), 'utf8');
    expect([...adapter.matchAll(/DELETE FROM (\w+)/g)].map((m) => m[1])).toEqual(['ad_tracking_uses']);
    expect(readFileSync(join(root, 'src/server/admin/ads-service.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/DELETE/);
    const h = harness();
    expect(Object.keys(h.repo).filter((k) => /delete|remove|destroy/i.test(k))).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* campaign_slots stays out                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('campaign_slots is not administered here', () => {
  it('no admin route, handler, unit-of-work method, page control or audit action touches the association; no row is ever created', async () => {
    const h = harness();
    const slotId = await seedSlot(h);
    const campaignId = await seedCampaign(h);
    for (const entity of ['campaign_slots', 'campaign-slots', 'campaignSlots', 'slot_targets']) {
      expect((await post(h, entity, { campaignId, slotId })).status, entity).toBe(404);
      expect((await patch(h, entity, randomUUID(), { slotId })).status, entity).toBe(404);
    }
    expect(await fieldPaths(await patch(h, 'campaigns', campaignId, { slotId }))).toEqual(['slotId:UNKNOWN_FIELD']);
    expect(await fieldPaths(await patch(h, 'campaigns', campaignId, { slots: [slotId] }))).toEqual(['slots:UNKNOWN_FIELD']);
    expect(await fieldPaths(await post(h, 'campaigns', { advertiserId: await seedAdvertiser(h, 'Otro'), ...CAMPAIGN, slotId }))).toEqual(['slotId:UNKNOWN_FIELD']);
    expect(n(h.dbPath, 'campaign_slots')).toBe(0);
    expect(Object.keys(ADMIN_AUDIT_SUMMARIES).filter((a) => /slot/.test(a) && !a.startsWith('ad_slot_'))).toEqual([]);
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    const files = [...walk(join(root, 'src/app/admin/ads')), ...walk(join(root, 'src/app/api/admin/ads')), join(root, 'src/server/admin/ads-service.ts')];
    const stripped = (file: string): string => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const file of files) expect(stripped(file), relative(root, file)).not.toMatch(/campaign_slots|campaignSlot|CampaignSlot|addCampaignSlot|listCampaignSlots|slot_targets/);
    const tx = readFileSync(join(root, 'src/domain/admin/repository.ts'), 'utf8').split('export interface AdminAdsTransaction')[1] ?? '';
    expect(tx).not.toMatch(/CampaignSlot/);
    // the existing P07 port methods stay as they were
    expect(typeof h.repo.addCampaignSlot).toBe('function');
    expect(typeof h.repo.listCampaignSlots).toBe('function');
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Overview: lists, flag, gate, report                                                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('GET /api/admin/ads (overview)', () => {
  it('lists the four entities, soft-deactivated rows included, ordered by creation then id; read-only', async () => {
    const h = harness();
    const advertiserId = await seedAdvertiser(h);
    h.clock += 1000;
    await seedSlot(h);
    const campaignId = await seedCampaign(h, advertiserId);
    const creativeId = await seedCreative(h, campaignId);
    await patch(h, 'advertisers', advertiserId, { active: false });
    await patch(h, 'creatives', creativeId, { active: false });
    const before = snapshot(h);
    const body = await overview(h);
    expect(snapshot(h)).toEqual(before);
    expect(body.data?.['advertisers']).toHaveLength(1);
    expect(body.data?.['advertisers'][0]).toMatchObject({ id: advertiserId, active: false });
    expect(body.data?.['slots']).toHaveLength(1);
    expect(body.data?.['campaigns']).toHaveLength(1);
    expect(body.data?.['creatives'][0]).toMatchObject({ id: creativeId, active: false });
    const second = h.repo.createAdvertiser({ name: 'Segundo', active: true });
    h.clock += 1000;
    const third = h.repo.createAdvertiser({ name: 'Tercero', active: true });
    expect((await overview(h)).data?.['advertisers'].map((a: { id: string }) => a.id)).toEqual([advertiserId, second.id, third.id]);
    expect(snapshot(h).length).toBe(before.length);
  });

  it('shows the effective flag and the gate PRESENCE as booleans; the gate value never appears; nothing here can set either', async () => {
    const h = harness();
    expect((await overview(h)).data?.['settings']).toEqual({ adsEnabled: false, gateReferencePresent: false });
    h.flags = { adsEnabled: true, gate: true };
    const response = handleAdminAdsOverview(req('GET', '/api/admin/ads', { cookie: h.cookie }), h.options);
    expect((await bodyOf(response)).data?.['settings']).toEqual({ adsEnabled: true, gateReferencePresent: true });
    expect(isAdsGateReferencePresent({})).toBe(false);
    expect(isAdsGateReferencePresent({ ADS_GATE_APPROVAL_REF: '' })).toBe(false);
    expect(isAdsGateReferencePresent({ ADS_GATE_APPROVAL_REF: 'D-777' })).toBe(true);
    // an attempt to change the flag through the API: unknown entity, unknown field, and no route
    for (const entity of ['settings', 'flag', 'ads_enabled', 'config']) expect((await patch(h, entity, randomUUID(), { adsEnabled: false })).status).toBe(404);
    const id = await seedAdvertiser(h);
    expect(await fieldPaths(await patch(h, 'advertisers', id, { adsEnabled: true }))).toEqual(['adsEnabled:UNKNOWN_FIELD']);
    expect(await fieldPaths(await patch(h, 'advertisers', id, { ADS_ENABLED: 'true' }))).toEqual(['ADS_ENABLED:UNKNOWN_FIELD']);
    expect(h.flags).toEqual({ adsEnabled: true, gate: true });
    const overviewRoute = (await import(pathToFileURL(join(root, 'src/app/api/admin/ads/route.ts')).href)) as Record<string, unknown>;
    expect(Object.keys(overviewRoute).filter((k) => /^[A-Z]+$/.test(k)).sort()).toEqual(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);
  });

  it('the default wiring reads the gate presence from the environment and never returns its value; the effective flag is OFF without the startup capture', async () => {
    const dir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('ADS_GATE_APPROVAL_REF', 'D-424');
    const response = handleAdminAdsOverview(req('GET', '/api/admin/ads'), { credentials: CREDENTIALS });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect((JSON.parse(text) as Api).data?.['settings']).toEqual({ adsEnabled: false, gateReferencePresent: true });
    expect(text).not.toContain('D-424');
    expect(text).not.toMatch(/ADS_GATE|G-CPG/);
    vi.stubEnv('ADS_GATE_APPROVAL_REF', '');
    expect((JSON.parse(await handleAdminAdsOverview(req('GET', '/api/admin/ads'), { credentials: CREDENTIALS }).text()) as Api).data?.['settings']).toEqual({ adsEnabled: false, gateReferencePresent: false });
  });

  it('takes no query parameter (no range selector): any query string is 400, nothing is read or written', async () => {
    const h = harness();
    const before = snapshot(h);
    for (const query of ['?from=2030-01-01', '?days=7', '?range=all', '?x=1']) {
      const response = handleAdminAdsOverview(req('GET', `/api/admin/ads${query}`, { cookie: h.cookie }), h.options);
      expect(response.status, query).toBe(400);
      expect((await bodyOf(response)).error?.code).toBe('VALIDATION_FAILED');
    }
    expect(snapshot(h)).toEqual(before);
  });
});

describe('campaign/day report', () => {
  /** Seeds one slot and two creatives of two campaigns, then appends events at exact instants. */
  async function seeded(h: Harness) {
    const slotId = await seedSlot(h);
    const campaignA = await seedCampaign(h, undefined, { name: 'A' });
    const campaignB = await seedCampaign(h, undefined, { name: 'B' });
    const campaignC = await seedCampaign(h, undefined, { name: 'Sin datos' });
    const creativeA = await seedCreative(h, campaignA);
    const creativeA2 = await seedCreative(h, campaignA);
    const creativeB = await seedCreative(h, campaignB);
    const event = (kind: 'impression' | 'click', creativeId: string, at: number): void => {
      (kind === 'impression' ? h.repo.recordImpression : h.repo.recordClick)({ creativeId, slotId, occurredAt: iso(at) });
    };
    return { slotId, campaignA, campaignB, campaignC, creativeA, creativeA2, creativeB, event };
  }
  const reportOf = async (h: Harness) => (await overview(h)).data?.['report'] as { days: string[]; campaigns: { campaignId: string; impressions: number; clicks: number; ctr: number; days: { day: string; impressions: number; clicks: number; ctr: number }[] }[] };

  it('counts impressions and clicks per campaign and UTC day across the campaign\'s creatives, with a correct CTR, and zero-fills the 30-day window', async () => {
    const h = harness();
    const s = await seeded(h);
    const today = Date.UTC(2030, 0, 15);
    for (let i = 0; i < 4; i += 1) s.event('impression', i % 2 === 0 ? s.creativeA : s.creativeA2, today + 3_600_000 * i);
    s.event('click', s.creativeA, today + 1000);
    s.event('impression', s.creativeA, today - DAY + 5000);
    s.event('impression', s.creativeB, today - 2 * DAY);
    s.event('click', s.creativeB, today - 2 * DAY + 1);
    const report = await reportOf(h);
    expect(report.days).toHaveLength(30);
    expect(report.days[0]).toBe('2029-12-17');
    expect(report.days[29]).toBe('2030-01-15');
    const a = report.campaigns.find((c) => c.campaignId === s.campaignA);
    expect(a).toMatchObject({ impressions: 5, clicks: 1, ctr: 0.2 });
    expect(a?.days).toHaveLength(30);
    expect(a?.days.at(-1)).toEqual({ day: '2030-01-15', impressions: 4, clicks: 1, ctr: 0.25 });
    expect(a?.days.at(-2)).toEqual({ day: '2030-01-14', impressions: 1, clicks: 0, ctr: 0 });
    expect(a?.days.filter((d) => d.impressions + d.clicks > 0)).toHaveLength(2);
    const b = report.campaigns.find((c) => c.campaignId === s.campaignB);
    expect(b).toMatchObject({ impressions: 1, clicks: 1, ctr: 1 });
    expect(b?.days.find((d) => d.day === '2030-01-13')).toEqual({ day: '2030-01-13', impressions: 1, clicks: 1, ctr: 1 });
  });

  it('every existing campaign is reported (deactivated and without data included); zero impressions give CTR 0, never NaN or Infinity', async () => {
    const h = harness();
    const s = await seeded(h);
    await patch(h, 'campaigns', s.campaignB, { status: 'PAUSED' });
    s.event('click', s.creativeB, Date.UTC(2030, 0, 15, 1)); // a click without any impression
    const report = await reportOf(h);
    expect(report.campaigns.map((c) => c.campaignId).sort()).toEqual([s.campaignA, s.campaignB, s.campaignC].sort());
    const empty = report.campaigns.find((c) => c.campaignId === s.campaignC);
    expect(empty).toMatchObject({ impressions: 0, clicks: 0, ctr: 0 });
    expect(empty?.days.every((d) => d.impressions === 0 && d.clicks === 0 && d.ctr === 0)).toBe(true);
    const paused = report.campaigns.find((c) => c.campaignId === s.campaignB);
    expect(paused).toMatchObject({ impressions: 0, clicks: 1, ctr: 0 });
    expect(JSON.stringify(report)).not.toMatch(/NaN|Infinity|null/);
    expect(clickThroughRate(0, 5)).toBe(0);
    expect(clickThroughRate(4, 1)).toBe(0.25);
  });

  it('the window is exactly the last 30 UTC days including today: first day included, the day before and the next day excluded, UTC midnight respected', async () => {
    const h = harness();
    const s = await seeded(h);
    const firstDay = Date.UTC(2029, 11, 17);
    s.event('impression', s.creativeA, firstDay); // 2029-12-17T00:00:00.000Z — included
    s.event('impression', s.creativeA, firstDay - 1); // 2029-12-16T23:59:59.999Z — outside
    s.event('impression', s.creativeA, Date.UTC(2030, 0, 15, 23, 59, 59, 999)); // last instant of today — included
    s.event('impression', s.creativeA, Date.UTC(2030, 0, 16)); // tomorrow — excluded
    const a = (await reportOf(h)).campaigns.find((c) => c.campaignId === s.campaignA);
    expect(a?.impressions).toBe(2);
    expect(a?.days[0]).toMatchObject({ day: '2029-12-17', impressions: 1 });
    expect(a?.days[29]).toMatchObject({ day: '2030-01-15', impressions: 1 });
    // the window follows the clock: one day later the first day drops out and the new day is zero
    h.clock += DAY;
    const next = (await reportOf(h)).campaigns.find((c) => c.campaignId === s.campaignA);
    expect(next?.days[0]?.day).toBe('2029-12-18');
    expect(next?.impressions).toBe(2 - 1 + 1); // the first-day impression left; tomorrow's (2030-01-16) entered
  });

  it('the day is the UTC day whatever the process time zone', async () => {
    const h = harness();
    const s = await seeded(h);
    s.event('impression', s.creativeA, Date.UTC(2030, 0, 15, 0, 30));
    const previous = process.env['TZ'];
    try {
      for (const zone of ['UTC', 'America/Havana', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
        process.env['TZ'] = zone;
        const a = (await reportOf(h)).campaigns.find((c) => c.campaignId === s.campaignA);
        expect(a?.days.at(-1), zone).toMatchObject({ day: '2030-01-15', impressions: 1 });
      }
    } finally {
      if (previous === undefined) delete process.env['TZ'];
      else process.env['TZ'] = previous;
    }
  });

  it('is aggregates only and read-only: no event, creative or slot id, no token; consulting writes no impression, click, tracking use or audit row', async () => {
    const h = harness();
    const s = await seeded(h);
    s.event('impression', s.creativeA, T0);
    const before = snapshot(h);
    const text = JSON.stringify(await overview(h));
    const report = JSON.stringify((await overview(h)).data?.['report']);
    expect(Object.keys(JSON.parse(report) as object).sort()).toEqual(['campaigns', 'days']);
    expect(report).not.toContain(s.creativeA);
    expect(report).not.toContain(s.slotId);
    expect(report).not.toMatch(/token|occurredAt|slotId|creativeId|anon|use_id/i);
    expect(text).toContain(s.campaignA);
    expect(snapshot(h)).toEqual(before);
    expect(buildAdReport({ repository: h.repo, clock: h.deps.clock }).campaigns).toHaveLength(3);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Security: disabled 404, guard 401, CSRF, bodies                                                                        */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('security (ARC-ADM-1, ARC-API-10, ARC-SEC-8)', () => {
  it('admin disabled → 404 NOT_FOUND from every handler, nothing written', async () => {
    const h = harness();
    const off = { ...h.options, credentials: null };
    const id = randomUUID();
    const responses = [
      handleAdminAdsOverview(req('GET', '/api/admin/ads'), off),
      await handleAdminAdsCreate(req('POST', '/api/admin/ads/advertisers', { body: { name: 'X' } }), 'advertisers', off),
      await handleAdminAdsUpdate(req('PATCH', `/api/admin/ads/advertisers/${id}`, { body: { name: 'X' } }), 'advertisers', id, off),
      adminAdsMethodNotAllowed('GET', off),
    ];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect((await bodyOf(response)).error?.code).toBe('NOT_FOUND');
    }
    expect(snapshot(h).flat()).toEqual([]);
  });

  it('the guard runs first: no cookie → 401 (also cross-site); a live session passes; safe methods do not touch the session', () => {
    const h = harness();
    const guard = (request: Request): Response | null => requireAdmin(request, h.options);
    expect(guard(req('GET', '/api/admin/ads'))?.status).toBe(401);
    expect(guard(req('PATCH', '/api/admin/ads/advertisers/x', { headers: { origin: 'https://evil.example' } }))?.status).toBe(401);
    expect(guard(req('GET', '/api/admin/ads', { cookie: h.cookie }))).toBeNull();
    expect(guard(req('PATCH', '/api/admin/ads/advertisers/x', { cookie: h.cookie }))).toBeNull();
  });

  it('unsafe methods need the CSRF check: a cross-site origin is 403 and a non-JSON content type is 415, with nothing written', async () => {
    const h = harness();
    const id = await seedAdvertiser(h);
    const before = snapshot(h);
    const cross = { origin: 'https://evil.example' };
    const crossCreate = await post(h, 'advertisers', { name: 'X' }, { headers: cross });
    const crossUpdate = await patch(h, 'advertisers', id, { name: 'X' }, { headers: cross });
    expect([crossCreate.status, crossUpdate.status]).toEqual([403, 403]);
    expect((await bodyOf(crossCreate)).error?.code).toBe('FORBIDDEN_ORIGIN');
    const text = await patch(h, 'advertisers', id, JSON.stringify({ name: 'X' }), { headers: { 'content-type': 'text/plain' } });
    expect(text.status).toBe(415);
    const noOrigin = await handleAdminAdsUpdate(
      new Request(`http://localhost:3000/api/admin/ads/advertisers/${id}`, { method: 'PATCH', headers: { host: 'localhost:3000', 'content-type': 'application/json', cookie: h.cookie, 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ name: 'X' }) }),
      'advertisers',
      id,
      h.options,
    );
    expect(noOrigin.status).toBe(403);
    expect(snapshot(h)).toEqual(before);
  });

  it('malformed JSON → 400 MALFORMED_JSON, an oversized body → 413, a non-object → 400; nothing written', async () => {
    const h = harness();
    const id = await seedAdvertiser(h);
    const before = snapshot(h);
    const malformed = await post(h, 'advertisers', '{"name":');
    expect(malformed.status).toBe(400);
    expect((await bodyOf(malformed)).error?.code).toBe('MALFORMED_JSON');
    expect((await patch(h, 'advertisers', id, '{"name":"x"', {})).status).toBe(400);
    const large = await post(h, 'advertisers', { name: 'x'.repeat(200_000) });
    expect(large.status).toBe(413);
    for (const text of ['[]', '1', '"x"', 'null', 'true']) expect((await post(h, 'advertisers', text)).status, text).toBe(400);
    expect(snapshot(h)).toEqual(before);
  });

  it('an unknown entity is 404 for create and update', async () => {
    const h = harness();
    expect((await post(h, 'banners', { name: 'X' })).status).toBe(404);
    expect((await patch(h, 'banners', randomUUID(), { name: 'X' })).status).toBe(404);
    expect(snapshot(h).flat()).toEqual([]);
  });

  it('no response carries a credential, token hash, cookie or raw store error', async () => {
    const h = harness();
    const id = await seedAdvertiser(h);
    const texts = [JSON.stringify(await overview(h)), await (await post(h, 'advertisers', { name: 'Y' })).text(), await (await patch(h, 'advertisers', id, { name: 'Z' })).text()];
    for (const text of texts) {
      expect(text).not.toContain(h.cookie.slice('sc_admin='.length));
      expect(text).not.toMatch(/token_hash|password|scrypt|node:sqlite|SQLITE|constraint failed/i);
    }
  });
});

describe('the real routes', () => {
  const at = (path: string) => import(pathToFileURL(join(root, 'src/app/api/admin', path)).href) as Promise<Record<string, (request: Request, context?: unknown) => Response | Promise<Response>>>;
  function enable(dir: string): void {
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_ACCESS', 'private');
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('TRUST_PROXY', 'false');
  }

  it('unauthenticated → 401 and disabled → 404 for every method of every ads route, before CSRF and before the parameters are read', async () => {
    const h = harness();
    const routes = { overview: await at('ads/route.ts'), create: await at('ads/[entity]/route.ts'), update: await at('ads/[entity]/[id]/route.ts') };
    enable(h.dir);
    const ctx = { params: Promise.reject(new Error('the guard must run before the params are read')) };
    ctx.params.catch(() => undefined);
    for (const [name, mod] of Object.entries(routes)) {
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const handler = mod[method] as (request: Request, context?: unknown) => Response | Promise<Response>;
        expect(typeof handler, `${name} ${method}`).toBe('function');
        const plain = await handler(req(method, '/api/admin/ads/advertisers/x', { body: method === 'GET' || method === 'HEAD' ? undefined : '{}' }), ctx);
        expect(plain.status, `${name} ${method}`).toBe(401);
        const cross = await handler(req(method, '/api/admin/ads/advertisers/x', { headers: { origin: 'https://evil.example' } }), ctx);
        expect(cross.status, `${name} ${method} cross-site`).toBe(401);
      }
    }
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    for (const mod of Object.values(routes)) {
      for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
        const response = await (mod[method] as (request: Request, context?: unknown) => Response | Promise<Response>)(req(method, '/api/admin/ads/advertisers/x', method === 'GET' ? {} : { body: '{}' }), ctx);
        expect(response.status, method).toBe(404);
      }
    }
  });

  it('authenticated: every method outside the route\'s own answers 405 with the right Allow; there is no DELETE of an ad entity', () => {
    for (const [allow, method] of [['GET', 'POST'], ['GET', 'DELETE'], ['POST', 'GET'], ['POST', 'DELETE'], ['PATCH', 'DELETE'], ['PATCH', 'POST']] as const) {
      const response = adminAdsMethodNotAllowed(allow, { credentials: CREDENTIALS });
      expect(response.status, `${allow} ${method}`).toBe(405);
      expect(response.headers.get('allow')).toBe(allow);
    }
    for (const file of ['ads/route.ts', 'ads/[entity]/route.ts', 'ads/[entity]/[id]/route.ts']) {
      const source = readFileSync(join(root, 'src/app/api/admin', file), 'utf8');
      expect(source, file).toMatch(/export const DELETE = (?:observed\('DELETE', ROUTE, )?\(request: Request\): Response => requireAdsAdmin\(request\) \?\? adminAdsMethodNotAllowed\(/);
      expect(source, file).not.toMatch(/handleAdminAds\w*\(request[^)]*\)\s*;\s*\nexport const DELETE/);
    }
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* The admin-shell page                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('the admin-shell page (GET /admin/ads)', () => {
  const SHELL_DIR = join(root, 'src/app/admin/ads');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
  const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('does not exist while admin is disabled: notFound() decided from configuration only', () => {
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    let caught: unknown;
    try {
      AdminAdsPage();
    } catch (error) {
      caught = error;
    }
    expect(String((caught as { digest?: unknown }).digest)).toMatch(/404/);
  });

  it('renders no administrative data server-side even when advertisers, campaigns, creatives and events exist', async () => {
    const h = harness();
    const campaignId = await seedCampaign(h, await seedAdvertiser(h, CANARY_NAME));
    await seedCreative(h, campaignId, { headline: CANARY_NAME, targetUrl: CANARY_URL });
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_ACCESS', 'private');
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc(CREDENTIALS.passwordHash));
    vi.stubEnv('DATA_DIR', h.dir);
    vi.stubEnv('ADS_GATE_APPROVAL_REF', 'D-424');
    expect(() => AdminAdsPage()).toThrow(); // while advertising is off, the page does not exist
    vi.stubEnv('ADS_ENABLED', 'true');
    captureAdsFlagAtStartup();
    const html = renderToStaticMarkup(createElement(AdminAdsPage));
    expect(html).toContain('Publicidad de administración');
    for (const needle of [CANARY_NAME, 'canary-landing', campaignId, 'D-424', 'sc_admin']) expect(html).not.toContain(needle);
    expect(html).not.toMatch(/<(form|input|button|table|select)\b/i);
    expect(html).not.toMatch(/ADS_GATE|G-CPG/);
  });

  it('static proof: the page passes no props, imports no data source, uses no request-header access; the client talks only to /api/admin/ads', () => {
    const page = readFileSync(join(SHELL_DIR, 'page.tsx'), 'utf8');
    expect([...code(page).matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])).toEqual(['next', 'next/navigation', '../../../server/admin/auth', '../../../server/ads/flag', './AdsAdmin']);
    expect(code(page)).toMatch(/<AdsAdmin \/>/);
    for (const file of files(SHELL_DIR)) expect(code(readFileSync(file, 'utf8')), relative(root, file)).not.toMatch(/next\/headers|cookies\s*\(|headers\s*\(|process\.env|eltoque/i);
    const client = code(readFileSync(join(SHELL_DIR, 'AdsAdmin.tsx'), 'utf8')) + code(readFileSync(join(SHELL_DIR, 'logic.ts'), 'utf8'));
    expect(client).toMatch(/'use client'/);
    const urls = [...client.matchAll(/'(\/api\/[^']*)'|`(\/api\/[^`$]*)/g)].map((m) => m[1] ?? m[2] ?? '');
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^\/api\/admin\/ads/);
  });

  it('the UI has inputs only for MUTABLE (and create-time) fields; no delete, no campaign–slot control, no control for the flag or the gate, no slot placement', () => {
    const mutable: Record<string, string[]> = {
      advertisers: ['name'],
      slots: ['name'],
      campaigns: ['name', 'startsAt', 'endsAt', 'weight'],
      creatives: ['headline', 'body', 'imageUrl', 'targetUrl'],
    };
    for (const [entity, expected] of Object.entries(mutable)) expect(EDIT_FIELDS[entity as keyof typeof EDIT_FIELDS].map((f) => f.name)).toEqual(expected);
    for (const entity of Object.keys(mutable)) {
      for (const spec of EDIT_FIELDS[entity as keyof typeof EDIT_FIELDS]) expect(['id', 'key', 'kind', 'createdAt', 'advertiserId', 'campaignId', 'active', 'status']).not.toContain(spec.name);
    }
    expect(CREATE_FIELDS.slots.map((f) => f.name)).toEqual(['key', 'name', 'active']);
    const client = readFileSync(join(SHELL_DIR, 'AdsAdmin.tsx'), 'utf8') + readFileSync(join(SHELL_DIR, 'logic.ts'), 'utf8');
    expect(client).not.toMatch(/DELETE|Eliminar|Borrar|campaign_slots|campaignSlot|ADS_ENABLED|ADS_GATE|G-CPG|AdSlot|ui\/ads|data-ad-/);
    expect(client).toMatch(/solo lectura/);
    expect(client).toMatch(/Commercial\/Provider-Policy Gate/);
    for (const file of files(SHELL_DIR)) expect(readFileSync(file, 'utf8'), relative(root, file)).not.toMatch(/AdSlot|ui\/ads|data-ad-|ADS_GATE_APPROVAL_REF|G-CPG/);
  });

  it('the form logic sends same-origin JSON with only allowlisted fields and maps statuses to fixed outcomes', () => {
    const create = createRequest('campaigns', { advertiserId: 'a', name: ' N ', status: 'DRAFT', startsAt: '2030-01-01T10:00', endsAt: '', weight: '25' });
    expect(create).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin' });
    expect(JSON.parse(create.body as string)).toEqual({ advertiserId: 'a', name: 'N', status: 'DRAFT', startsAt: new Date('2030-01-01T10:00').toISOString(), weight: 25 });
    const edit = editRequest('creatives', { headline: 'H', body: '', imageUrl: '', targetUrl: 'https://example.com/', id: 'x', kind: 'IMAGE', campaignId: 'c' });
    expect(edit.method).toBe('PATCH');
    expect(JSON.parse(edit.body as string)).toEqual({ headline: 'H', body: null, imageUrl: null, targetUrl: 'https://example.com/' });
    expect(JSON.parse(lifecycleRequest('advertisers', false).body as string)).toEqual({ active: false });
    expect(JSON.parse(lifecycleRequest('campaigns', false).body as string)).toEqual({ status: 'PAUSED' });
    expect(JSON.parse(lifecycleRequest('campaigns', true).body as string)).toEqual({ status: 'ACTIVE' });
    expect(formBody(CREATE_FIELDS.advertisers, { name: 'x', active: false }, 'create')).toEqual({ name: 'x', active: false });
    expect(createUrl('slots')).toBe('/api/admin/ads/slots');
    expect(updateUrl('creatives', 'a b')).toBe('/api/admin/ads/creatives/a%20b');
    expect([outcomeOf(200), outcomeOf(201), outcomeOf(400), outcomeOf(401), outcomeOf(404), outcomeOf(403), outcomeOf(500)]).toEqual(['ok', 'ok', 'invalid', 'unauthenticated', 'notFound', 'error', 'error']);
    expect(formatCtr(0.25)).toBe('25.00 %');
    expect(formatCtr(0)).toBe('0.00 %');
    expect(toLocalInput('2030-01-15T12:00:00.000Z')).toMatch(/^2030-01-1[456]T\d{2}:\d{2}$/);
  });
});
