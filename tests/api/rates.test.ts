/** Author: Roberto Martin — www.getconnection.us */
import * as fs from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ratesRoute from '../../src/app/api/rates/route';
import { createManualRateService } from '../../src/domain/rates/manual';
import type { RateSet } from '../../src/domain/rates/model';
import type { ExchangeRateProvider } from '../../src/domain/rates/provider';
import { DatabaseError, openDatabase } from '../../src/server/db';
import { createManualRateRepository } from '../../src/server/db/manual-rate-repository';
import { MockRateProvider, type MockRateFixture } from '../../src/server/providers/mock';
import { composeRateService, handleRatesRequest } from '../../src/server/rates/http';
import type { RateService } from '../../src/server/rates/service';
import { FakeClock, T0, count, installMigratedTemplate, newMigratedDataDir, query, seededIds, tempDir } from '../identity/support';

// Pass-through spy on readFileSync: proves the mock fixture is read only in mock mode.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

/**
 * `GET /api/rates`: ARC-RATE-10 provider state as data (200 for every service outcome, no failure category in the
 * body), ARC-RATE-4/5 statuses and `isMock`, ARC-API-2/4/5/6/9 envelope, no-store, request id, 405/500/503 and decimal strings,
 * ARC-ID-7 (a public route never creates a user), and the composition boundary (direct provider composition,
 * `manual` → no provider, registry unused, fixture read at runtime only in mock mode, thin route).
 */

installMigratedTemplate();
beforeEach(() => {
  vi.mocked(fs.readFileSync).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

const root = fileURLToPath(new URL('../..', import.meta.url));
const CODES = ['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA'];
const RATE_KEYS = ['code', 'cupPerUnit', 'status', 'ageSeconds', 'freshness', 'observedAt', 'source', 'isMock', 'isFallback', 'calculation', 'notPublished'];
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const ISO_MS_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
const CATEGORIES = /Provider(Unavailable|Timeout|AuthFailed|RateLimited|InvalidResponse)/;
const fixture = JSON.parse(fs.readFileSync(join(root, 'fixtures/rates/mock-rates.dev.json'), 'utf8')) as MockRateFixture;

interface Body {
  data: { rates: Record<string, unknown>[] };
  meta: { providerStatus: string; generatedAt: string; anyMock: boolean };
}

async function bodyOf(response: Response): Promise<Body> {
  return JSON.parse(await response.clone().text()) as Body;
}

const fixtureReads = (): number => vi.mocked(fs.readFileSync).mock.calls.filter(([path]) => String(path).includes('mock-rates')).length;
const snapshotRows = (dataDir: string): number => (query<{ n: number }>(join(dataDir, 'sacacuenta.sqlite'), 'SELECT COUNT(*) AS n FROM rate_snapshots')[0] as { n: number }).n;

/** The composition over a migrated database, with an injected clock and provider (deterministic). */
function composed(provider: ExchangeRateProvider | null, clock = new FakeClock(T0)) {
  const dataDir = newMigratedDataDir();
  const service = composeRateService({ dataDir, rateProvider: 'mock', config: CONFIG, clock, ids: seededIds('rates'), provider });
  const get = (): Promise<Response> => handleRatesRequest({ service, clock, databaseHealthy: () => true, log: () => {} });
  return { dataDir, service, clock, get };
}

/** Every per-code entry has exactly the contract keys, in the registry order, and decimals are strings (ARC-API-9). */
async function expectContractShape(response: Response): Promise<Body> {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-request-id')).toMatch(REQUEST_ID);
  expect(response.headers.getSetCookie()).toEqual([]);
  const body = await bodyOf(response);
  expect(Object.keys(body).sort()).toEqual(['data', 'meta']);
  expect(Object.keys(body.meta).sort()).toEqual(['anyMock', 'generatedAt', 'providerStatus']);
  expect(body.meta.generatedAt).toMatch(ISO_MS_Z);
  expect(body.data.rates.map((rate) => rate.code)).toEqual(CODES);
  for (const rate of body.data.rates) {
    expect(Object.keys(rate)).toEqual(RATE_KEYS);
    expect(rate.cupPerUnit === null || typeof rate.cupPerUnit === 'string', String(rate.code)).toBe(true);
  }
  const text = await response.clone().text();
  expect(text).not.toMatch(/"cupPerUnit":\s*-?\d/);
  expect(text).not.toMatch(CATEGORIES);
  return body;
}

describe('GET /api/rates with the mock provider (ARC-RATE-5, ARC-API-2/4/9)', () => {
  it('route → default composition (RATE_PROVIDER=mock): 200, all 7 fixture codes FRESH, rates as strings, isMock visible, no-store', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const response = await ratesRoute.GET();
    const body = await expectContractShape(response);
    for (const rate of body.data.rates) {
      expect(rate.cupPerUnit).toBe(fixture.rates[rate.code as string]);
      expect(rate).toMatchObject({ status: 'FRESH', source: 'mock', isMock: true, isFallback: false });
      expect(rate.observedAt).toMatch(ISO_MS_Z);
      expect(Number.isInteger(rate.ageSeconds) && (rate.ageSeconds as number) >= 0).toBe(true);
    }
    expect(body.meta).toMatchObject({ providerStatus: 'OK', anyMock: true });
    expect(fixtureReads()).toBe(1);
    // the successful fetch went through the accepted snapshot repository: one set of 7 rows
    expect(snapshotRows(dataDir)).toBe(7);
  });

  it('the composed service is reused across requests: a second read inside the refresh interval neither refetches nor re-reads the fixture', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'mock');
    await ratesRoute.GET();
    const second = await ratesRoute.GET();
    expect((await bodyOf(second)).meta.providerStatus).toBe('OK');
    expect(snapshotRows(dataDir)).toBe(7);
    expect(fixtureReads()).toBe(1);
  });
});

describe('provider failure is data, not an HTTP error (ARC-RATE-10, ARC-RATE-4)', () => {
  it('after a success, a failing provider → 200 with last-known statuses (isFallback, STALE then EXPIRED), DEGRADED, no category in the body', async () => {
    const provider = new MockRateProvider(fixture);
    const h = composed(provider);
    expect((await bodyOf(await h.get())).meta.providerStatus).toBe('OK');

    provider.fail();
    h.clock.set(T0 + 301_000); // past the refresh interval: a refresh is attempted and fails
    let body = await expectContractShape(await h.get());
    expect(h.service.lastRefresh()).toMatchObject({ outcome: 'FAILURE', errorCategory: 'ProviderUnavailable' });
    for (const rate of body.data.rates) {
      // ARC-RATE-4: last-known data is fallback data and is never presented as FRESH, even when young
      expect(rate).toMatchObject({ status: 'STALE', source: 'mock', isMock: true, isFallback: true, ageSeconds: 301 });
      expect(rate.cupPerUnit).toBe(fixture.rates[rate.code as string]);
    }
    expect(body.meta).toMatchObject({ providerStatus: 'DEGRADED', anyMock: true, generatedAt: new Date(T0 + 301_000).toISOString() });

    h.clock.set(T0 + (CONFIG.freshMaxAgeSeconds + 1) * 1000);
    body = await expectContractShape(await h.get());
    expect(body.data.rates.every((rate) => rate.status === 'STALE' && rate.isFallback === true)).toBe(true);
    expect(body.meta.providerStatus).toBe('DEGRADED');

    h.clock.set(T0 + (CONFIG.staleMaxAgeSeconds + 1) * 1000);
    body = await expectContractShape(await h.get());
    expect(body.data.rates.every((rate) => rate.status === 'EXPIRED' && rate.isFallback === true)).toBe(true);
    expect(body.meta.providerStatus).toBe('DEGRADED');
  });

  it.each([
    ['ProviderTimeout', (): ExchangeRateProvider => {
      const provider = new MockRateProvider(fixture);
      provider.timeout();
      return provider;
    }],
    ['ProviderInvalidResponse', (): ExchangeRateProvider => ({ id: 'malformed', kind: 'mock', getRates: async () => ({ quotes: [null] }) as unknown as RateSet })],
  ] as const)('a provider failure recorded as %s is likewise 200 and the category never appears in the body', async (category, make) => {
    const h = composed(make());
    const body = await expectContractShape(await h.get());
    expect(h.service.lastRefresh()?.errorCategory).toBe(category);
    expect(body.meta.providerStatus).toBe('UNAVAILABLE');
  });

  it('nothing available → 200 with every one of the 7 codes UNAVAILABLE (nulls present, not omitted), providerStatus UNAVAILABLE — never 500', async () => {
    const provider = new MockRateProvider(fixture);
    provider.fail();
    const h = composed(provider);
    const body = await expectContractShape(await h.get());
    for (const rate of body.data.rates) {
      expect(rate).toEqual({ code: rate.code, cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, freshness: null, observedAt: null, source: null, isMock: false, isFallback: false, calculation: null, notPublished: false });
    }
    expect(body.meta).toEqual({ providerStatus: 'UNAVAILABLE', generatedAt: new Date(T0).toISOString(), anyMock: false });
  });
});

describe('manual mode: no external provider (RATE_PROVIDER=manual → null)', () => {
  it('route → default composition with an empty store: 200, all UNAVAILABLE, and the mock fixture is never read', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const body = await expectContractShape(await ratesRoute.GET());
    expect(body.data.rates.every((rate) => rate.status === 'UNAVAILABLE')).toBe(true);
    expect(body.meta).toMatchObject({ providerStatus: 'UNAVAILABLE', anyMock: false });
    expect(fixtureReads()).toBe(0);
    expect(snapshotRows(dataDir)).toBe(0);
  });

  it('an active manual OVERRIDE is served through the manual-rate service (source "manual", isMock false); the rest stay UNAVAILABLE → DEGRADED', async () => {
    const clock = new FakeClock(T0);
    const h = composed(null, clock);
    createManualRateService({ repository: createManualRateRepository(openDatabase({ dataDir: h.dataDir })), clock, ids: seededIds('manual') }).create({
      code: 'USD',
      cupPerUnit: '715.50',
      mode: 'OVERRIDE',
      reason: 'test-only override',
      createdBy: 'admin:owner',
    });
    const body = await expectContractShape(await h.get());
    const [usd, ...others] = body.data.rates;
    expect(usd).toEqual({ code: 'USD', cupPerUnit: '715.50', status: 'FRESH', ageSeconds: 0, freshness: 'FRESH', observedAt: new Date(T0).toISOString(), source: 'manual', isMock: false, isFallback: false, calculation: null, notPublished: false });
    expect(others.every((rate) => rate.status === 'UNAVAILABLE')).toBe(true);
    expect(body.meta).toMatchObject({ providerStatus: 'DEGRADED', anyMock: false });
    expect(h.service.lastRefresh()).toBeNull();
  });
});

describe('request id, methods and failures (ARC-API-2/5/6/8)', () => {
  it('ARC-API-5: a fresh req_<32 hex> per response; an inbound X-Request-Id is ignored', async () => {
    const h = composed(new MockRateProvider(fixture));
    const first = await h.get();
    const second = await h.get();
    expect(first.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(second.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(first.headers.get('x-request-id')).not.toBe(second.headers.get('x-request-id'));
    // the route handler takes no request at all, so no inbound header (X-Request-Id, Cookie) can reach the rates layer
    expect(ratesRoute.GET.length).toBe(0);
    expect(handleRatesRequest.length).toBe(0);
  });

  it.each(['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const)('ARC-API-6: %s → 405 METHOD_NOT_ALLOWED with Allow: GET and the error envelope', async (method) => {
    const response = ratesRoute[method]();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const requestId = response.headers.get('x-request-id');
    expect(requestId).toMatch(REQUEST_ID);
    expect(JSON.parse(await response.text())).toEqual({ error: { code: 'METHOD_NOT_ALLOWED', message: 'The method is not allowed for this endpoint.', requestId } });
  });

  it('ARC-API-6: an unusable DATA_DIR → 503 SERVICE_UNAVAILABLE, sanitized (no path, no driver message)', async () => {
    const missing = join(tempDir('sacacuenta-rates-'), 'does-not-exist');
    vi.stubEnv('DATA_DIR', missing);
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const lines: string[] = [];
    const response = await handleRatesRequest({ log: (line) => lines.push(line) });
    expect(response.status).toBe(503);
    const text = await response.text();
    const requestId = response.headers.get('x-request-id');
    expect(JSON.parse(text)).toEqual({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable.', requestId } });
    expect(text).not.toContain(missing);
    expect(lines).toEqual([JSON.stringify({ level: 'error', msg: 'rates request failed', code: 'SERVICE_UNAVAILABLE', requestId })]);
  });

  it('ARC-API-6: a database that is not migrated → 503 SERVICE_UNAVAILABLE, sanitized', async () => {
    const empty = tempDir('sacacuenta-rates-unmigrated-');
    vi.stubEnv('DATA_DIR', empty);
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const response = await handleRatesRequest({ log: () => {} });
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text).error.code).toBe('SERVICE_UNAVAILABLE');
    expect(text).not.toMatch(/no such table|sqlite|rate_snapshots|manual_rates/i);
    expect(text).not.toContain(empty);
  });

  it('ARC-API-6: a DatabaseError from the store → 503; an unexpected failure with a healthy database → 500 INTERNAL_ERROR; no cause leaks', async () => {
    const canary = 'canary-not-a-secret-/internal/path/sacacuenta.sqlite';
    const failing = (error: unknown): RateService => ({ getRates: async () => { throw error; }, getRate: async () => { throw error; }, lastRefresh: () => null });

    const lines: string[] = [];
    const unavailable = await handleRatesRequest({ service: failing(new DatabaseError('CLOSED', canary)), databaseHealthy: () => true, log: (line) => lines.push(line) });
    expect(unavailable.status).toBe(503);

    const internal = await handleRatesRequest({ service: failing(new Error(canary)), databaseHealthy: () => true, log: (line) => lines.push(line) });
    expect(internal.status).toBe(500);
    const text = await internal.text();
    expect(JSON.parse(text)).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', requestId: internal.headers.get('x-request-id') } });
    expect(internal.headers.get('cache-control')).toBe('no-store');

    for (const output of [text, await unavailable.text(), ...lines]) expect(output).not.toContain('canary');
    expect(lines.map((line) => JSON.parse(line).code)).toEqual(['SERVICE_UNAVAILABLE', 'INTERNAL_ERROR']);
  });
});

describe('ARC-ID-7: GET /api/rates is public and never creates a user', () => {
  it('repeated reads leave users and sessions empty and set no cookie', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'mock');
    for (let i = 0; i < 3; i += 1) expect((await ratesRoute.GET()).headers.getSetCookie()).toEqual([]);
    const dbPath = join(dataDir, 'sacacuenta.sqlite');
    expect(count(dbPath, 'users')).toBe(0);
    expect(count(dbPath, 'sessions')).toBe(0);
  });
});

describe('Composition boundary (ARC-LAYER-2/3, ARC-DB-4, ARC-CFG-1)', () => {
  const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const specifiers = (text: string): string[] => [...code(text).matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1] as string);
  const read = (path: string): string => fs.readFileSync(join(root, path), 'utf8');

  it('the route is thin: it imports only the rates HTTP layer (no config, DB, provider, identity or SQL)', () => {
    const files = fs.readdirSync(join(root, 'src/app/api/rates'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files.map((entry) => relative(join(root, 'src/app/api/rates'), join(entry.parentPath, entry.name)))).toEqual(['route.ts']);
    const route = read('src/app/api/rates/route.ts');
    expect(specifiers(route)).toEqual(['../../../server/rates/http', '../../../server/log']); // The route wrapper
    expect(route).not.toMatch(/server\/config|process\.env|\bSELECT\b|INSERT\s+INTO/);
  });

  it('src/server/rates/http.ts composes only accepted modules: no registry, no identity, no connection internals, no process.env, no SQL, no static fixture import', () => {
    const http = read('src/server/rates/http.ts');
    expect(specifiers(http).sort()).toEqual([
      '../../domain/rates/manual',
      '../../domain/rates/provider',
      '../../domain/rates/resolver',
      '../config',
      '../db',
      '../db/instrument-repository',
      '../db/manual-rate-repository',
      '../db/migrate',
      '../db/provider-health-repository',
      '../db/rate-repository',
      '../log', // 
      '../metrics/counters',
      '../providers/eltoque',
      '../providers/mock',
      './currencies',
      './reference', // milestone 3: what lets the server recognise its own rate later
      './service',
      './simulation',
      './stored-service',
      './sync',
      'node:crypto',
      'node:fs',
      'node:path',
    ]);
    const source = code(http);
    expect(source).not.toMatch(/registry|identity|db\/connection|migrationExecutor|process\.env|\bSELECT\b|INSERT\s+INTO|UPDATE\s+\w+\s+SET/);
    // the fixture is read only inside the mock branch of provider selection
    expect(source).toMatch(/kind === 'mock' \? loadMockProvider\(\) : null/);
  });
});
