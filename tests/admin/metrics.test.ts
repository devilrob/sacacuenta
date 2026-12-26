/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminMetricsPage from '../../src/app/admin/metrics/page';
import { METRIC_NAMES, type MetricName } from '../../src/domain/metrics/repository';
import { ProviderTimeout } from '../../src/domain/rates/errors';
import { createManualRateService } from '../../src/domain/rates/manual';
import type { RateQuote, RateSet } from '../../src/domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext } from '../../src/domain/rates/provider';
import type { ProviderHealthRepository } from '../../src/domain/rates/provider-health';
import type { RateSnapshotRepository } from '../../src/domain/rates/repository';
import { createAdminLoginState, hashAdminToken, type AdminAuthOptions } from '../../src/server/admin/auth';
import { ADMIN_SHELL_PAGES, ADMIN_UNAUTHENTICATED_INGRESS, requireAdmin } from '../../src/server/admin/guard';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import type { AdminCredentials } from '../../src/server/config';
import { closeDatabase, type Database } from '../../src/server/db';
import { createAdminSessionRepository } from '../../src/server/db/admin-session-repository';
import { createManualRateRepository } from '../../src/server/db/manual-rate-repository';
import { createMetricsRepository } from '../../src/server/db/metrics-repository';
import { createProviderHealthRepository } from '../../src/server/db/provider-health-repository';
import { createRateSnapshotRepository } from '../../src/server/db/rate-repository';
import { handleProductRequest, type ProductHttpOptions } from '../../src/server/inventory/http';
import { decorateProductResponse } from '../../src/server/inventory/valuation-service';
import { createMetricsCounter, metricsCounterFor, utcDay, withRefreshCounters, type MetricsCounter } from '../../src/server/metrics/counters';
import { buildMetrics, handleAdminMetrics, historyDays, type AdminMetricsDeps, type AdminMetricsOptions } from '../../src/server/metrics/service';
import { composeRates } from '../../src/server/rates/http';
import { createRateService } from '../../src/server/rates/service';
import { FakeClock, T0, installMigratedTemplate, newSessionEnv, operatorSql, query, seededIds } from '../identity/support';

/**
 * Operational metrics (ARC-ADM-4, ARC-ENT-13, ARC-COST-6, ARC-DB-4):
 * the `daily_counters` counters (valuations, rate refreshes), the aggregate dashboard, its privacy contract,
 * its read-only admin API and the second `admin-shell` page. Every check runs against real SQLite (the migrated template).
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const iso = (ms: number): string => new Date(ms).toISOString();
const DAY = 86_400_000;
const NOW = Date.UTC(2030, 2, 10, 15, 0, 0, 0); // 2030-03-10T15:00:00.000Z
const USERNAME = 'metrics.operator';
const SECRET = 'sk-canary-metrics-secret-0123456789';
const ORIGIN = { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' };
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };

const parsedHash = parseScryptPhc(formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
if (!parsedHash.ok) throw new Error('fixture hash must parse');
const CREDENTIALS: AdminCredentials = { username: USERNAME, passwordHash: parsedHash.value };

interface Metrics {
  users: { total: number; active7d: number; active30d: number };
  products: { active: number };
  counters: {
    totals: { valuationsServed: number; rateRefreshSuccess: number; rateRefreshFailure: number };
    last30Days: { day: string; valuationsServed: number; rateRefreshSuccess: number; rateRefreshFailure: number }[];
  };
  database: { sizeBytes: number };
  runtime: { version: string; uptimeSeconds: number };
  readiness: { database: boolean; migrations: boolean };
}
interface ApiBody {
  data: Metrics;
  error: { code: string };
}
const bodyOf = async (response: Response): Promise<ApiBody> => JSON.parse(await response.clone().text()) as ApiBody;
const n = (dbPath: string, table: string): number => (query<{ n: number }>(dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;
const counters = (dbPath: string): { day: string; metric: string; value: number }[] => query(dbPath, 'SELECT day, metric, value FROM daily_counters ORDER BY day, metric');
const totalOf = (dbPath: string, metric: MetricName): number =>
  (query<{ t: number | null }>(dbPath, 'SELECT SUM(value) AS t FROM daily_counters WHERE metric = ?', metric)[0] as { t: number | null }).t ?? 0;

interface Harness {
  readonly env: ReturnType<typeof newSessionEnv>;
  readonly db: Database;
  readonly dbPath: string;
  readonly repository: ReturnType<typeof createMetricsRepository>;
  readonly state: { now: number };
  readonly deps: AdminMetricsDeps;
  readonly options: AdminMetricsOptions;
  readonly cookie: string;
  readonly logs: string[];
}

function harness(overrides: Partial<AdminMetricsDeps> = {}): Harness {
  closeDatabase();
  const env = newSessionEnv('metrics');
  const repository = createMetricsRepository(env.db);
  const state = { now: NOW };
  const deps: AdminMetricsDeps = {
    repository,
    clock: { now: () => new Date(state.now) },
    version: () => '9.9.9-test',
    uptimeSeconds: () => 42.7,
    readiness: () => ({ database: true, migrations: true }),
    ...overrides,
  };
  const sessions = createAdminSessionRepository(env.db);
  const token = randomBytes(32).toString('base64url');
  sessions.create({ id: randomUUID(), tokenHash: hashAdminToken(token), createdAt: iso(T0), expiresAt: iso(T0 + 4 * 3_600_000) });
  const logs: string[] = [];
  const options: AdminMetricsOptions & AdminAuthOptions = {
    credentials: CREDENTIALS,
    sessions,
    state: createAdminLoginState(),
    trustProxy: false,
    now: () => T0,
    log: (line) => logs.push(line),
    databaseHealthy: () => true,
    deps,
  };
  return { env, db: env.db, dbPath: env.dbPath, repository, state, deps, options, cookie: `sc_admin=${token}`, logs };
}

const req = (method: string, path: string, init: { cookie?: string; headers?: Record<string, string> } = {}): Request =>
  new Request(`http://localhost:3000${path}`, { method, headers: { ...ORIGIN, ...(init.cookie === undefined ? {} : { cookie: init.cookie }), ...init.headers } });
const metricsOf = async (h: Harness): Promise<Metrics> => (await bodyOf(handleAdminMetrics(req('GET', '/api/admin/metrics', { cookie: h.cookie }), h.options))).data;

const uuids = seededIds('metrics-users');
function seedUser(dbPath: string, lastSeenAt: string, status = 'ACTIVE'): string {
  const id = uuids.newId();
  operatorSql(dbPath, 'INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)', id, iso(T0), lastSeenAt, status);
  return id;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* daily_counters: schema, atomic increment, UTC day                                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('daily_counters (migration 0010)', () => {
  it('holds exactly day + metric + value: no column for a person, profile, session, token or dimension', () => {
    const h = harness();
    expect(query<{ name: string }>(h.dbPath, "SELECT name FROM pragma_table_info('daily_counters') ORDER BY cid").map((c) => c.name)).toEqual(['day', 'metric', 'value']);
    expect(query<{ name: string }>(h.dbPath, "SELECT name FROM pragma_table_info('daily_counters') WHERE pk > 0 ORDER BY pk").map((c) => c.name)).toEqual(['day', 'metric']);
  });

  it('refuses any other metric name, a malformed day, a negative value and a duplicate primary key', () => {
    const h = harness();
    const insert = (day: string, metric: string, value: number): void => operatorSql(h.dbPath, 'INSERT INTO daily_counters (day, metric, value) VALUES (?, ?, ?)', day, metric, value);
    for (const metric of ['valuations', 'rate_refresh', 'rate_refresh_success_x', 'VALUATIONS_SERVED', '']) expect(() => insert('2030-01-15', metric, 1), metric).toThrow();
    for (const day of ['2030-1-15', '2030-02-30', '15-01-2030', '2030-01-15T00:00:00Z', '']) expect(() => insert(day, 'valuations_served', 1), day).toThrow();
    expect(() => insert('2030-01-15', 'valuations_served', -1)).toThrow();
    insert('2030-01-15', 'valuations_served', 0);
    expect(() => insert('2030-01-15', 'valuations_served', 1)).toThrow();
    expect(counters(h.dbPath)).toEqual([{ day: '2030-01-15', metric: 'valuations_served', value: 0 }]);
  });

  it('the repository raises a counter by one atomic upsert; increments accumulate per (day, metric)', () => {
    const h = harness();
    h.repository.increment('2030-01-15', 'valuations_served', 1);
    h.repository.increment('2030-01-15', 'valuations_served', 4);
    h.repository.increment('2030-01-16', 'valuations_served', 2);
    h.repository.increment('2030-01-15', 'rate_refresh_failure', 1);
    expect(counters(h.dbPath)).toEqual([
      { day: '2030-01-15', metric: 'rate_refresh_failure', value: 1 },
      { day: '2030-01-15', metric: 'valuations_served', value: 5 },
      { day: '2030-01-16', metric: 'valuations_served', value: 2 },
    ]);
    expect(h.repository.counterTotals()).toEqual({ valuations_served: 7, rate_refresh_success: 0, rate_refresh_failure: 1 });
  });

  it('no lost update, also across two connections: there is no read-modify-write in application code', () => {
    const h = harness();
    const upsert = 'INSERT INTO daily_counters (day, metric, value) VALUES (?, ?, ?) ON CONFLICT (day, metric) DO UPDATE SET value = value + excluded.value';
    for (let i = 0; i < 25; i += 1) {
      h.repository.increment('2030-01-15', 'rate_refresh_success', 2);
      operatorSql(h.dbPath, upsert, '2030-01-15', 'rate_refresh_success', 3);
    }
    expect(counters(h.dbPath)).toEqual([{ day: '2030-01-15', metric: 'rate_refresh_success', value: 125 }]);
    const source = readFileSync(join(root, 'src/server/db/metrics-repository.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(source).toMatch(/ON CONFLICT \(day, metric\) DO UPDATE SET value = value \+ excluded\.value/);
    const incrementBody = source.slice(source.indexOf('increment(day, metric, delta)'), source.indexOf('counterTotals()'));
    expect(incrementBody).not.toMatch(/\bSELECT\b/); // the increment never reads the counter: one statement, no read-modify-write
    expect(source).not.toMatch(/UPDATE daily_counters/);
  });

  it('a delta must be a positive integer', () => {
    const h = harness();
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) expect(() => h.repository.increment('2030-01-15', 'valuations_served', bad), String(bad)).toThrow(RangeError);
    expect(n(h.dbPath, 'daily_counters')).toBe(0);
  });

  it('the day is the UTC calendar day of the observation', () => {
    expect(utcDay(new Date('2030-01-15T23:59:59.999Z'))).toBe('2030-01-15');
    expect(utcDay(new Date('2030-01-16T00:00:00.000Z'))).toBe('2030-01-16');
    expect(utcDay(new Date('2030-01-15T23:30:00-05:00'))).toBe('2030-01-16'); // 04:30Z of the next day, whatever the local zone
    expect(utcDay(new Date('2030-01-16T01:30:00+05:00'))).toBe('2030-01-15');
    const h = harness();
    const counter = createMetricsCounter(h.repository, () => new Date('2030-01-15T23:59:59.999Z'));
    counter.record('valuations_served', 1);
    counter.record('valuations_served', 1, new Date('2030-01-16T00:00:00.000Z'));
    expect(counters(h.dbPath)).toEqual([
      { day: '2030-01-15', metric: 'valuations_served', value: 1 },
      { day: '2030-01-16', metric: 'valuations_served', value: 1 },
    ]);
  });

  it('the UTC day does not depend on the host time zone (checked under zones on both sides of UTC)', () => {
    const previous = process.env['TZ'];
    try {
      for (const zone of ['Pacific/Kiritimati', 'America/Los_Angeles', 'UTC']) {
        process.env['TZ'] = zone;
        expect(utcDay(new Date('2030-01-15T23:30:00Z')), `${zone} late evening UTC`).toBe('2030-01-15');
        expect(utcDay(new Date('2030-01-16T02:00:00Z')), `${zone} early morning UTC`).toBe('2030-01-16');
        expect(historyDays(new Date('2030-03-10T00:30:00Z'))[29], `${zone} history`).toBe('2030-03-10');
        expect(historyDays(new Date('2030-03-09T23:30:00Z'))[29], `${zone} history`).toBe('2030-03-09');
      }
    } finally {
      if (previous === undefined) delete process.env['TZ'];
      else process.env['TZ'] = previous;
    }
  });

  it('a failing repository never throws out of the counter (best-effort)', () => {
    const boom = createMetricsCounter({ increment: () => { throw new Error(`database exploded ${SECRET}`); } });
    expect(() => boom.record('valuations_served', 3)).not.toThrow();
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Aggregates                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('dashboard aggregates (ARC-COST-6)', () => {
  it('counts every anonymous profile in total and the rolling 7 × 24 h / 30 × 24 h windows on last_seen_at', async () => {
    const h = harness();
    const since7 = NOW - 7 * DAY;
    const since30 = NOW - 30 * DAY;
    seedUser(h.dbPath, iso(NOW)); // active in both
    seedUser(h.dbPath, iso(since7)); // exactly on the boundary: active (>=)
    seedUser(h.dbPath, iso(since7 - 1)); // 1 ms before the 7-day window: only 30d
    seedUser(h.dbPath, iso(Date.UTC(2030, 2, 3, 0, 0, 0, 0))); // start of the calendar day 7 days ago: outside a 7 × 24 h window
    seedUser(h.dbPath, iso(since30)); // boundary of 30d
    seedUser(h.dbPath, iso(since30 - 1)); // outside both
    seedUser(h.dbPath, iso(NOW - 400 * DAY), 'DISABLED'); // a disabled, long-idle profile still counts in the total
    const { users } = await metricsOf(h);
    expect(users).toEqual({ total: 7, active7d: 2, active30d: 5 });
  });

  it('counts only products that are not soft-deleted', async () => {
    const r = productRig('agg-products');
    const a = await r.create('Uno');
    await r.create('Dos', a.cookie);
    const c = await r.create('Tres', a.cookie);
    expect((await metricsOfRig(r)).products.active).toBe(3);
    expect((await handleProductRequest('delete', r.request('DELETE', `/api/products/${c.product.id}`, {}, a.cookie), c.product.id, r.options)).status).toBe(200);
    expect(n(r.env.dbPath, 'products')).toBe(3);
    expect((await metricsOfRig(r)).products.active).toBe(2);
  });

  it('the last 30 UTC days are exactly 30 zero-filled rows ending today; older days are only in the all-time totals', async () => {
    const h = harness();
    const today = utcDay(new Date(NOW));
    const dayN = (back: number): string => utcDay(new Date(NOW - back * DAY));
    h.repository.increment(today, 'valuations_served', 4);
    h.repository.increment(dayN(29), 'rate_refresh_success', 2); // the oldest day inside the window
    h.repository.increment(dayN(30), 'rate_refresh_success', 10); // one day outside
    h.repository.increment(dayN(200), 'valuations_served', 100);
    h.repository.increment(dayN(200), 'rate_refresh_failure', 7);
    const { counters: c } = await metricsOf(h);
    expect(c.last30Days).toHaveLength(30);
    expect(c.last30Days.map((row) => row.day)).toEqual(historyDays(new Date(NOW)));
    expect(c.last30Days[0]?.day).toBe(dayN(29));
    expect(c.last30Days[29]?.day).toBe(today);
    expect(c.last30Days[0]).toEqual({ day: dayN(29), valuationsServed: 0, rateRefreshSuccess: 2, rateRefreshFailure: 0 });
    expect(c.last30Days[29]).toEqual({ day: today, valuationsServed: 4, rateRefreshSuccess: 0, rateRefreshFailure: 0 });
    expect(c.last30Days.map((row) => row.day)).not.toContain(dayN(30));
    expect(c.last30Days.reduce((sum, row) => sum + row.valuationsServed, 0)).toBe(4);
    expect(c.totals).toEqual({ valuationsServed: 104, rateRefreshSuccess: 12, rateRefreshFailure: 7 });
  });

  it('the series days follow UTC across a day boundary, not the local zone', async () => {
    const h = harness();
    h.state.now = Date.UTC(2030, 2, 10, 0, 0, 0, 1); // just after UTC midnight
    h.repository.increment('2030-03-10', 'valuations_served', 1);
    h.repository.increment('2030-03-09', 'valuations_served', 1);
    const { counters: c } = await metricsOf(h);
    expect(c.last30Days[29]).toMatchObject({ day: '2030-03-10', valuationsServed: 1 });
    expect(c.last30Days[28]).toMatchObject({ day: '2030-03-09', valuationsServed: 1 });
  });

  it('database size comes from SQLite (page count × page size); uptime and version are present and typed; no path leaks', async () => {
    const h = harness();
    const pages = (query<{ page_count: number }>(h.dbPath, 'PRAGMA page_count')[0] as { page_count: number }).page_count;
    const pageSize = (query<{ page_size: number }>(h.dbPath, 'PRAGMA page_size')[0] as { page_size: number }).page_size;
    const response = handleAdminMetrics(req('GET', '/api/admin/metrics', { cookie: h.cookie }), h.options);
    const text = await response.clone().text();
    const { data } = JSON.parse(text) as ApiBody;
    expect(data.database).toEqual({ sizeBytes: pages * pageSize });
    expect(Number.isInteger(data.database.sizeBytes) && data.database.sizeBytes > 0).toBe(true);
    expect(data.runtime).toEqual({ version: '9.9.9-test', uptimeSeconds: 42 });
    expect(data.readiness).toEqual({ database: true, migrations: true });
    expect(text).not.toContain(h.env.dir);
    expect(text).not.toMatch(/\.sqlite|sacacuenta\.sqlite|\/tmp\//);
    expect(Object.keys(data).sort()).toEqual(['counters', 'database', 'products', 'readiness', 'runtime', 'users']);
  });

  it('readiness reports a failing check as false (it is data, not an error) and never calls the provider or writes', async () => {
    const h = harness({ readiness: () => ({ database: true, migrations: false }) });
    const before = [rows(h.dbPath, 'daily_counters'), rows(h.dbPath, 'provider_health'), rows(h.dbPath, 'rate_snapshots')];
    expect((await metricsOf(h)).readiness).toEqual({ database: true, migrations: false });
    expect([rows(h.dbPath, 'daily_counters'), rows(h.dbPath, 'provider_health'), rows(h.dbPath, 'rate_snapshots')]).toEqual(before);
  });

  it('a failing repository is the existing sanitized admin failure: 500, no raw error, no secret', async () => {
    const h = harness();
    const boom: AdminMetricsDeps['repository'] = { ...h.repository, activeProducts: () => { throw new Error(`disk I/O error ${SECRET}`); } };
    const response = handleAdminMetrics(req('GET', '/api/admin/metrics', { cookie: h.cookie }), { ...h.options, deps: { ...h.deps, repository: boom } });
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toMatch(/disk I\/O|canary|sk-/);
    expect(h.logs.join('')).not.toMatch(/disk I\/O|canary|sk-/);
    expect((JSON.parse(text) as ApiBody).error.code).toBe('INTERNAL_ERROR');
  });
});

const rows = (dbPath: string, table: string): unknown => query(dbPath, `SELECT * FROM ${table} ORDER BY rowid`);

/* ------------------------------------------------------------------------------------------------------------------ */
/* Valuation counter                                                                                                    */
/* ------------------------------------------------------------------------------------------------------------------ */

class ScriptedProvider implements ExchangeRateProvider {
  readonly id = 'scripted-provider';
  readonly kind = 'mock' as const;
  readonly calls: GetRatesContext[] = [];
  next: (context: GetRatesContext) => Promise<RateSet> = async (context) => ({ quotes: [usd('710.00', context.now.toISOString())] });
  getRates(context: GetRatesContext): Promise<RateSet> {
    this.calls.push(context);
    return this.next(context);
  }
}
function usd(cupPerUnit: string, observedAt: string): RateQuote {
  return { code: 'USD', cupPerUnit, observedAt, fetchedAt: observedAt, source: 'mock', isMock: true };
}

interface ProductRig {
  readonly env: ReturnType<typeof newSessionEnv>;
  readonly options: ProductHttpOptions;
  readonly provider: ScriptedProvider;
  readonly service: ReturnType<typeof composeRates>['service'];
  readonly repository: ReturnType<typeof createMetricsRepository>;
  request(method: string, path: string, body?: unknown, cookie?: string): Request;
  create(name: string, cookie?: string): Promise<{ cookie: string; product: { id: string } }>;
  decorate(response: Promise<Response> | Response, metrics?: MetricsCounter, rateService?: ReturnType<typeof composeRates>['service']): Promise<Response>;
}

function productRig(seed: string): ProductRig {
  closeDatabase();
  const env = newSessionEnv(seed);
  const provider = new ScriptedProvider();
  const rateClock = new FakeClock(T0);
  const { service } = composeRates({ dataDir: env.dir, rateProvider: 'mock', config: CONFIG, clock: rateClock, ids: seededIds(`${seed}:rates`), provider });
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  const request = (method: string, path: string, body?: unknown, cookie?: string): Request => {
    const headers: Record<string, string> = { host: 'localhost:3000' };
    if (method !== 'GET') headers['origin'] = 'http://localhost:3000';
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie !== undefined) headers['cookie'] = cookie;
    return new Request(`http://localhost:3000${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  const rig: ProductRig = {
    env,
    options,
    provider,
    service,
    repository: createMetricsRepository(env.db),
    request,
    async create(name, cookie) {
      const body = { name, quantityOnHand: 5, marginPercent: '30', acquisition: { purchaseAmount: '100', purchaseCurrency: 'USD', amountBasis: 'PER_LOT', quantityPurchased: 1, purchasedAt: '2030-01-10', rateSnapshot: { cupPerUnit: '710.00' } } };
      const response = await handleProductRequest('create', request('POST', '/api/products', body, cookie), null, options);
      expect(response.status).toBe(201);
      const product = (await response.clone().json()).data as { id: string };
      return { cookie: cookie ?? ((response.headers.get('set-cookie') as string).split(';')[0] as string), product };
    },
    decorate: async (response, metrics, rateService) => decorateProductResponse(await response, { rateService: rateService ?? service, ...(metrics === undefined ? {} : { metrics }), log: () => {} }),
  };
  return rig;
}

async function metricsOfRig(r: ProductRig): Promise<Metrics> {
  const deps: AdminMetricsDeps = { repository: r.repository, clock: { now: () => new Date(NOW) }, version: () => '1', uptimeSeconds: () => 1, readiness: () => ({ database: true, migrations: true }) };
  return buildMetrics(deps) as unknown as Metrics;
}

describe('valuations_served: one unit per product that receives a valuation object', () => {
  it('1 product → +1; a list of N products → +N; not one per request or per response', async () => {
    const r = productRig('val-count');
    const counter = metricsCounterFor(r.env.db, () => new Date(NOW));
    const base = (): number => totalOf(r.env.dbPath, 'valuations_served');
    const a = await r.create('Uno');
    const one = await r.decorate(handleProductRequest('get', r.request('GET', `/api/products/${a.product.id}`, undefined, a.cookie), a.product.id, r.options), counter);
    expect(one.status).toBe(200);
    expect(base()).toBe(1);
    await r.create('Dos', a.cookie);
    await r.create('Tres', a.cookie);
    const before = base();
    const list = await r.decorate(handleProductRequest('list', r.request('GET', '/api/products', undefined, a.cookie), null, r.options), counter);
    expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(3);
    expect(base()).toBe(before + 3);
    expect(before).toBe(1); // the two creates above were not decorated with `counter`: only explicit decorations count
  });

  it('every decoration through the default composition counts too: the create response has one valuation → +1', async () => {
    const r = productRig('val-default');
    vi.stubEnv('DATA_DIR', r.env.dir);
    await decorateProductResponse(await handleProductRequest('create', r.request('POST', '/api/products', { name: 'X', quantityOnHand: 1, marginPercent: '10', acquisition: { purchaseAmount: '10', purchaseCurrency: 'CUP', amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2030-01-10' } }), null, r.options), { rateService: r.service, log: () => {} });
    expect(totalOf(r.env.dbPath, 'valuations_served')).toBe(1);
  });

  it('counts nothing for a valuation that failed, a non-2xx response, a body that is not a product, or an empty list', async () => {
    const r = productRig('val-zero');
    const counter = metricsCounterFor(r.env.db, () => new Date(NOW));
    const a = await r.create('Uno');
    const failing = { ...r.service, getRates: async () => { throw new Error('rates exploded'); } };
    const failed = await r.decorate(handleProductRequest('get', r.request('GET', `/api/products/${a.product.id}`, undefined, a.cookie), a.product.id, r.options), counter, failing as never);
    expect(failed.status).toBe(500);
    const notFound = await r.decorate(handleProductRequest('get', r.request('GET', `/api/products/${randomUUID()}`, undefined, a.cookie), randomUUID(), r.options), counter);
    expect(notFound.status).toBe(404);
    await r.decorate(new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }), counter);
    await r.decorate(new Response(JSON.stringify({ data: [] }), { status: 200 }), counter);
    expect(totalOf(r.env.dbPath, 'valuations_served')).toBe(0);
    expect(query(r.env.dbPath, "SELECT 1 FROM daily_counters WHERE metric = 'valuations_served'")).toEqual([]);
  });

  it('a counter that throws changes nothing: same status, headers and body, no rejection, no wrapper, no extra log', async () => {
    const r = productRig('val-iso');
    const a = await r.create('Uno');
    await r.create('Dos', a.cookie);
    const respond = (): Promise<Response> => handleProductRequest('list', r.request('GET', '/api/products', undefined, a.cookie), null, r.options);
    const calls = vi.fn();
    const noop: MetricsCounter = { record: (...args) => void calls(...args) };
    const boom = createMetricsCounter({ increment: () => { throw new Error(`metrics store down ${SECRET}`); } });
    const reference = await r.decorate(respond(), noop);
    const isolated = await r.decorate(respond(), boom);
    expect(isolated.status).toBe(reference.status);
    expect(await isolated.text()).toBe(await reference.text());
    const stable = (response: Response): [string, string][] => [...response.headers.entries()].filter(([name]) => name !== 'x-request-id').sort();
    expect(stable(isolated)).toEqual(stable(reference)); // x-request-id is per request by design (ARC-API-5)
    expect(calls).toHaveBeenCalledTimes(1); // the reference was counted exactly once, with N = 2
    expect(calls.mock.calls[0]).toEqual(['valuations_served', 2]);
  });

  it('never double counts: one record call per decorated response, with the product count', async () => {
    const r = productRig('val-once');
    const a = await r.create('Uno');
    const record = vi.fn();
    const single = await r.decorate(handleProductRequest('get', r.request('GET', `/api/products/${a.product.id}`, undefined, a.cookie), a.product.id, r.options), { record });
    expect(single.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('valuations_served', 1);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Rate-refresh counters, exactly once per provider observation                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('rate_refresh_success / rate_refresh_failure: one counter per canonical provider observation', () => {
  interface RefreshRig {
    readonly env: ReturnType<typeof newSessionEnv>;
    readonly provider: ScriptedProvider;
    readonly state: { now: number };
    readonly healthCalls: string[];
    readonly service: ReturnType<typeof createRateService>;
  }
  function refreshRig(options: { counter?: MetricsCounter; snapshotError?: Error; healthError?: Error } = {}): RefreshRig {
    closeDatabase();
    const env = newSessionEnv('refresh');
    const state = { now: NOW };
    const clock = { now: () => new Date(state.now) };
    const ids = seededIds('refresh-ids');
    const provider = new ScriptedProvider();
    const healthCalls: string[] = [];
    const real = createProviderHealthRepository(env.db);
    const health: ProviderHealthRepository = {
      append: (record) => {
        healthCalls.push(record.outcome);
        if (options.healthError !== undefined) throw options.healthError;
        real.append(record);
      },
      summary: (id) => real.summary(id),
    };
    const snapshots: RateSnapshotRepository = options.snapshotError === undefined ? createRateSnapshotRepository(env.db) : { ...createRateSnapshotRepository(env.db), appendSet: () => { throw options.snapshotError; } };
    const service = createRateService({
      provider,
      snapshots,
      manualRates: createManualRateService({ repository: createManualRateRepository(env.db), clock, ids }),
      config: CONFIG,
      clock,
      ids,
      health: withRefreshCounters(health, options.counter ?? metricsCounterFor(env.db, clock.now)),
    });
    return { env, provider, state, healthCalls, service };
  }
  const totals = (r: RefreshRig): [number, number] => [totalOf(r.env.dbPath, 'rate_refresh_success'), totalOf(r.env.dbPath, 'rate_refresh_failure')];

  it('provider SUCCESS → exactly +1 success, 0 failure', async () => {
    const r = refreshRig();
    await r.service.getRates();
    expect(totals(r)).toEqual([1, 0]);
    expect(counters(r.env.dbPath)).toEqual([{ day: '2030-03-10', metric: 'rate_refresh_success', value: 1 }]);
  });

  it('provider FAILURE → exactly +1 failure, 0 success; the provider classification is the health one', async () => {
    const r = refreshRig();
    r.provider.next = async () => {
      throw new ProviderTimeout(`upstream ${SECRET}`);
    };
    await r.service.getRates();
    expect(totals(r)).toEqual([0, 1]);
    expect(query(r.env.dbPath, 'SELECT outcome, error_category FROM provider_health')).toEqual([{ outcome: 'FAILURE', error_category: 'ProviderTimeout' }]);
  });

  it('provider success + snapshot failure still counts rate_refresh_success (not a provider failure) and the snapshot error is preserved', async () => {
    const snapshotError = new Error('snapshot persistence down');
    const r = refreshRig({ snapshotError });
    await expect(r.service.getRates()).rejects.toBe(snapshotError);
    expect(totals(r)).toEqual([1, 0]);
    expect(r.healthCalls).toEqual(['SUCCESS']);
  });

  it('exactly once per observation: reads inside the interval add none, each real refresh adds one (no double count)', async () => {
    const r = refreshRig();
    await r.service.getRates();
    await r.service.getRates();
    expect(totals(r)).toEqual([1, 0]);
    r.state.now += 301_000;
    await r.service.getRates();
    expect(totals(r)).toEqual([2, 0]);
    expect(r.healthCalls).toEqual(['SUCCESS', 'SUCCESS']);
  });

  it('the day is the UTC day of the observation', async () => {
    const r = refreshRig();
    r.state.now = Date.UTC(2030, 0, 15, 23, 59, 59, 0);
    await r.service.getRates();
    r.state.now = Date.UTC(2030, 0, 16, 0, 5, 0, 0);
    await r.service.getRates();
    expect(counters(r.env.dbPath)).toEqual([
      { day: '2030-01-15', metric: 'rate_refresh_success', value: 1 },
      { day: '2030-01-16', metric: 'rate_refresh_success', value: 1 },
    ]);
  });

  it('a failing counter never alters the rates behaviour: health is still written once, the result is the same', async () => {
    const boom = createMetricsCounter({ increment: () => { throw new Error(`metrics down ${SECRET}`); } });
    const r = refreshRig({ counter: boom });
    const rates = await r.service.getRates();
    expect(rates.find((rate) => rate.code === 'USD')).toMatchObject({ status: 'FRESH', cupPerUnit: '710.00' });
    expect(r.service.lastRefresh()).toEqual({ attemptedAt: iso(NOW), outcome: 'SUCCESS', errorCategory: null });
    expect(n(r.env.dbPath, 'provider_health')).toBe(1);
    const failing = refreshRig({ counter: boom });
    failing.provider.next = async () => {
      throw new ProviderTimeout('x');
    };
    await failing.service.getRates();
    expect(failing.service.lastRefresh()).toEqual({ attemptedAt: iso(NOW), outcome: 'FAILURE', errorCategory: 'ProviderTimeout' });
    expect(n(failing.env.dbPath, 'provider_health')).toBe(1);
  });

  it('a failing health write does not stop or double the counter: one observation, one increment', async () => {
    const r = refreshRig({ healthError: new Error('health store down') });
    await r.service.getRates();
    expect(totals(r)).toEqual([1, 0]);
    expect(r.healthCalls).toEqual(['SUCCESS']);
  });

  it('composeRates (the production composition) wires the counters: a real refresh bumps the counter', async () => {
    closeDatabase();
    const env = newSessionEnv('compose');
    const provider = new ScriptedProvider();
    const { service } = composeRates({ dataDir: env.dir, rateProvider: 'mock', config: CONFIG, clock: new FakeClock(T0), ids: seededIds('compose'), provider });
    await service.getRates();
    expect(totalOf(env.dbPath, 'rate_refresh_success')).toBe(1);
    expect(totalOf(env.dbPath, 'rate_refresh_failure')).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Privacy contract                                                                                                     */
/* ------------------------------------------------------------------------------------------------------------------ */

const FORBIDDEN_KEY = /^(id|userid|user_id|profileid|profile_id|sessionid|session_id|deviceid|device_id|cookie|cookieid|token|tokenhash|token_hash|secret|authorization|ip|ipaddress|error|stack)$/i;
const FORBIDDEN_VALUE: [string, RegExp][] = [
  ['UUID', /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i],
  ['64-hex digest', /\b[0-9a-f]{64}\b/i],
  ['43-char token', /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])|\b[A-Za-z0-9_-]{43}\b/],
  ['IPv4', /\b\d{1,3}(?:\.\d{1,3}){3}\b/],
  ['IPv6', /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/i],
  ['secret/authorization material', /bearer\s|authorization|sk-[A-Za-z0-9]|api[_-]?key|password/i],
  ['raw database error', /sqlite|SQLITE_|database is locked|no such table|constraint failed|disk I\/O/i],
];

/** Returns every privacy violation found in a serialized payload: forbidden keys, id/token-like values and per-row arrays. */
function privacyViolations(text: string): string[] {
  const found: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      if (path !== '.data.counters.last30Days') found.push(`array at ${path}`);
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (FORBIDDEN_KEY.test(key)) found.push(`key ${path}.${key}`);
        walk(child, `${path}.${key}`);
      }
    }
  };
  walk(JSON.parse(text), '');
  for (const [label, pattern] of FORBIDDEN_VALUE) if (pattern.test(text)) found.push(`value ${label}`);
  return found;
}

describe('the payload is aggregates only (negative scan)', () => {
  it('the scanner itself detects each kind of leak (no false negatives)', () => {
    const clean = JSON.stringify({ data: { users: { total: 1 }, counters: { last30Days: [{ day: '2030-03-10', valuationsServed: 0 }] } } });
    expect(privacyViolations(clean)).toEqual([]);
    const leaks: [string, string][] = [
      ['key userId', JSON.stringify({ data: { users: { userId: 'x' } } })],
      ['key id', JSON.stringify({ data: { id: 5 } })],
      ['UUID value', JSON.stringify({ data: { note: randomUUID() } })],
      ['token value', JSON.stringify({ data: { note: randomBytes(32).toString('base64url') } })],
      ['digest value', JSON.stringify({ data: { note: hashAdminToken(randomBytes(32).toString('base64url')) } })],
      ['IP value', JSON.stringify({ data: { note: '203.0.113.7' } })],
      ['authorization value', JSON.stringify({ data: { note: 'Bearer abc' } })],
      ['raw DB error', JSON.stringify({ data: { note: 'SQLITE_BUSY: database is locked' } })],
      ['per-user rows', JSON.stringify({ data: { users: { rows: [{ total: 1 }] } } })],
    ];
    for (const [label, text] of leaks) expect(privacyViolations(text), label).not.toEqual([]);
  });

  it('a payload built over seeded users, sessions, products, counters and a configured secret holds none of them', async () => {
    const r = productRig('privacy');
    const a = await r.create('Uno');
    const userIds = [seedUser(r.env.dbPath, iso(NOW)), seedUser(r.env.dbPath, iso(NOW - 3 * DAY))];
    const digest = hashAdminToken(randomBytes(32).toString('base64url'));
    createAdminSessionRepository(r.env.db).create({ id: randomUUID(), tokenHash: digest, createdAt: iso(T0), expiresAt: iso(T0 + 3_600_000) });
    r.repository.increment(utcDay(new Date(NOW)), 'valuations_served', 3);
    vi.stubEnv('ADMIN_PASSWORD_HASH', SECRET);
    const deps: AdminMetricsDeps = { repository: r.repository, clock: { now: () => new Date(NOW) }, version: () => '1.0.0', uptimeSeconds: () => 5, readiness: () => ({ database: true, migrations: true }) };
    const text = await handleAdminMetrics(req('GET', '/api/admin/metrics'), { credentials: CREDENTIALS, deps }).text();
    expect(privacyViolations(text)).toEqual([]);
    for (const secret of [...userIds, digest, SECRET, a.cookie.slice('sc_admin='.length), a.product.id, r.env.dir]) expect(text, secret).not.toContain(secret);
    expect(Object.keys((JSON.parse(text) as ApiBody).data.users).sort()).toEqual(['active30d', 'active7d', 'total']);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* The real routes: authentication, read-only                                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('GET /api/admin/metrics behind requireAdmin', () => {
  type RouteModule = Record<string, (request: Request) => Response | Promise<Response>>;
  const route = (): Promise<RouteModule> => import(pathToFileURL(join(root, 'src/app/api/admin/metrics/route.ts')).href) as Promise<RouteModule>;
  function enable(dir: string): void {
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('TRUST_PROXY', 'false');
  }

  it('unauthenticated → 401 (also cross-site), disabled → 404, for every method', async () => {
    const h = harness();
    const r = await route();
    enable(h.env.dir);
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      expect(typeof r[method], method).toBe('function');
      expect((await (r[method] as RouteModule[string])(req(method, '/api/admin/metrics'))).status, method).toBe(401);
      expect((await (r[method] as RouteModule[string])(req(method, '/api/admin/metrics', { headers: { origin: 'https://evil.example' } }))).status, `${method} cross-site`).toBe(401);
    }
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    expect((await (r['GET'] as RouteModule[string])(req('GET', '/api/admin/metrics'))).status).toBe(404);
  });

  it('a valid admin session gets the aggregates; other methods are 405 with Allow: GET; repeated reads change nothing and call no provider', async () => {
    const h = harness();
    const r = await route();
    enable(h.env.dir);
    seedUser(h.dbPath, iso(Date.now()));
    const get = (): Promise<Response> => Promise.resolve((r['GET'] as RouteModule[string])(req('GET', '/api/admin/metrics', { cookie: h.cookie })));
    const tables = ['daily_counters', 'provider_health', 'rate_snapshots', 'admin_audit', 'manual_rates'];
    const before = tables.map((t) => rows(h.dbPath, t));
    const files = readdirSync(h.env.dir).sort();
    const first = await get();
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const body = (await bodyOf(first)).data;
    expect(body.users.total).toBe(1);
    expect(body.readiness).toEqual({ database: true, migrations: true }); // the real read-only checks over the migrated database
    expect(typeof body.runtime.version).toBe('string');
    expect(Number.isInteger(body.runtime.uptimeSeconds) && body.runtime.uptimeSeconds >= 0).toBe(true);
    await get();
    await get();
    expect(tables.map((t) => rows(h.dbPath, t))).toEqual(before); // no counter, health row, snapshot, audit or rate written
    expect(readdirSync(h.env.dir).sort()).toEqual(files); // no probe file, nothing written to the filesystem
    const post = await (r['POST'] as RouteModule[string])(req('POST', '/api/admin/metrics', { cookie: h.cookie }));
    expect([post.status, post.headers.get('allow')]).toEqual([405, 'GET']);
  });

  it('the service composes no provider, refresh, migration or filesystem probe: only the two read-only readiness checks', () => {
    const source = readFileSync(join(root, 'src/server/metrics/service.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(source).toMatch(/isDatabaseReachable\(dataDir\)/);
    expect(source).toMatch(/areMigrationsCurrent\(dataDir\)/);
    expect(source).not.toMatch(/probeDataDir|getReadiness|ops\/ready|runMigrations|migrateOnStartup|getRates|snapshotRates|writeFile|mkdir|appendFile|rmSync|\.record\(|increment\(/);
    expect(source).not.toMatch(/\b(INSERT|UPDATE|DELETE|SELECT)\b/);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* admin-shell: exactly two pages, no data                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('the admin-shell page GET /admin/metrics', () => {
  const SHELL_DIR = join(root, 'src/app/admin/metrics');
  const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));

  it('the admin-shell is exactly /admin/rates, /admin/eltoque, /admin/metrics and /admin/ads; the API is protected and is not a shell or ingress entry', () => {
    expect([...ADMIN_SHELL_PAGES]).toEqual(['GET /admin/rates', 'GET /admin/eltoque', 'GET /admin/metrics', 'GET /admin/ads']);
    for (const entry of ADMIN_SHELL_PAGES) expect(ADMIN_UNAUTHENTICATED_INGRESS).not.toContain(entry);
    expect(ADMIN_SHELL_PAGES.some((entry) => entry.includes('/api/'))).toBe(false);
    const pages = files(join(root, 'src/app/admin')).filter((f) => /page\.(tsx|ts)$/.test(f)).map((f) => relative(join(root, 'src/app'), f)).sort();
    expect(pages).toEqual(['admin/ads/page.tsx', 'admin/eltoque/page.tsx', 'admin/login/page.tsx', 'admin/metrics/page.tsx', 'admin/rates/page.tsx']); // the login page is the ingress, the other four the shells
  });

  it('renders no metric server-side even when data exists; a failed API answer never becomes visible data', () => {
    const h = harness();
    seedUser(h.dbPath, iso(Date.now()));
    h.repository.increment(utcDay(new Date()), 'valuations_served', 4242);
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
    const html = renderToStaticMarkup(createElement(AdminMetricsPage));
    expect(html).toContain('Métricas de administración');
    expect(html).not.toContain('4242');
    expect(html).not.toMatch(/<td|<dd/); // rows and values are filled only by the client from /api/admin/metrics
    expect(html).not.toMatch(/sizeBytes|uptime|Correcto/);
  });

  it('does not exist while admin is disabled: notFound() decided from configuration only', () => {
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    let caught: unknown;
    try {
      AdminMetricsPage();
    } catch (error) {
      caught = error;
    }
    expect(String((caught as { digest?: unknown }).digest)).toMatch(/404/);
  });

  it('static proof: no props, no request-header access, no analytics or third-party code; the client reads only /api/admin/metrics', () => {
    const page = code(readFileSync(join(SHELL_DIR, 'page.tsx'), 'utf8'));
    expect([...page.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])).toEqual(['next', 'next/navigation', '../../../server/admin/auth', './MetricsView']);
    expect(page).toMatch(/<MetricsView \/>/);
    for (const file of files(SHELL_DIR)) {
      const text = code(readFileSync(file, 'utf8'));
      expect(text, relative(root, file)).not.toMatch(/next\/headers|cookies\s*\(|headers\s*\(|process\.env|gtag|analytics|adsense|sentry|datadog|segment|mixpanel/i);
    }
    const client = code(readFileSync(join(SHELL_DIR, 'MetricsView.tsx'), 'utf8'));
    expect(client).toMatch(/'use client'/);
    const urls = [...client.matchAll(/'(\/api\/[^']*)'/g)].map((m) => m[1]);
    expect(urls).toEqual(['/api/admin/metrics']);
    expect(client).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'/);
  });

  it('nothing in the metrics feature holds SQL outside src/server/db, is elTOQUE-specific or persists a person', () => {
    const added = [...files(SHELL_DIR), ...files(join(root, 'src/server/metrics')), join(root, 'src/app/api/admin/metrics/route.ts'), join(root, 'src/domain/metrics/repository.ts')];
    for (const file of added) {
      const text = code(readFileSync(file, 'utf8'));
      expect(text, relative(root, file)).not.toMatch(/eltoque/i);
      expect(text, relative(root, file)).not.toMatch(/\bSELECT\s+[\w*,\s]+\s+FROM\b|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|PRAGMA|node:sqlite|migrationExecutor/);
    }
    expect(METRIC_NAMES).toEqual(['valuations_served', 'rate_refresh_success', 'rate_refresh_failure']);
  });

  it('requireAdmin still guards the API only through the existing mechanism (guard first, before the handler)', () => {
    const h = harness();
    expect(requireAdmin(req('GET', '/api/admin/metrics'), h.options)?.status).toBe(401);
    expect(requireAdmin(req('GET', '/api/admin/metrics', { cookie: h.cookie }), h.options)).toBeNull();
  });
});
