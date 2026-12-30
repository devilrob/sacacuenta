/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminRatesUnitOfWork } from '../../src/domain/admin/repository';
import { ProviderTimeout, ProviderUnavailable } from '../../src/domain/rates/errors';
import { createManualRateService, type ManualRate } from '../../src/domain/rates/manual';
import type { RateQuote, RateSet } from '../../src/domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext } from '../../src/domain/rates/provider';
import type { ProviderHealthRecord, ProviderHealthRepository } from '../../src/domain/rates/provider-health';
import type { RateSnapshotRepository } from '../../src/domain/rates/repository';
import AdminRatesPage from '../../src/app/admin/rates/page';
import { ADMIN_SHELL_PAGES, requireAdmin } from '../../src/server/admin/guard';
import { settleAdminSessions, createAdminLoginState, hashAdminToken, type AdminAuthOptions } from '../../src/server/admin/auth';
import { handleAdminManualRateCreate, handleAdminManualRateRevoke, handleAdminRatesStatus, type AdminRatesDeps, type AdminRatesOptions } from '../../src/server/admin/rates-service';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import type { AdminCredentials } from '../../src/server/config';
import { closeDatabase, type Database } from '../../src/server/db';
import { createAdminSessionRepository } from '../../src/server/db/admin-session-repository';
import { createAdminRatesUnitOfWork, createManualRateRepository } from '../../src/server/db/manual-rate-repository';
import { createRateSnapshotRepository } from '../../src/server/db/rate-repository';
import { createProviderHealthRepository } from '../../src/server/db/provider-health-repository';
import { handleRatesRequest } from '../../src/server/rates/http';
import { createRateService } from '../../src/server/rates/service';
import { fileBytesContain, installMigratedTemplate, newSessionEnv, operatorSql, query, seededIds } from '../identity/support';

/**
 * Admin rates (ARC-ADM-3/4, ARC-RATE-10/11, ARC-ENT-13, ARC-SEC-8, ARC-API-10,
 * ARC-DB-4): the read-only status, manual OVERRIDE/FALLBACK create and revoke with their audit row in ONE SQLite
 * transaction, the append-only `provider_health` log written by real refreshes, and the `admin-shell` page. Every check runs
 * against real SQLite (the migrated template) with the real repositories, a scripted provider and an injected clock.
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const T0 = Date.UTC(2030, 0, 15, 12, 0, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
const USERNAME = 'rates.operator';
const SECRET = 'sk-canary-provider-secret-0123456789';
const DB_SECRET = 'DB exploded: canary-db-secret-987';
const REASON = 'canary reason text for the audit check';
const ORIGIN = { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' };

const parsedHash = parseScryptPhc(formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
if (!parsedHash.ok) throw new Error('fixture hash must parse');
const CREDENTIALS: AdminCredentials = { username: USERNAME, passwordHash: parsedHash.value, access: 'private', secondStep: { state: 'OFF' } };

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

interface Harness {
  readonly dbPath: string;
  readonly dir: string;
  readonly db: Database;
  readonly provider: ScriptedProvider;
  readonly deps: AdminRatesDeps;
  readonly options: AdminRatesOptions;
  readonly logs: string[];
  readonly cookie: string;
  clock: number;
  advance(seconds: number): void;
  readonly service: ReturnType<typeof createRateService>;
}

function harness(overrides: { health?: ProviderHealthRepository; unitOfWork?: AdminRatesUnitOfWork } = {}): Harness {
  closeDatabase();
  const env = newSessionEnv('rates-admin');
  const ids = seededIds('rates-admin-ids');
  const h = { dbPath: env.dbPath, dir: env.dir, db: env.db, provider: new ScriptedProvider(), logs: [] as string[], clock: T0 } as Harness & { clock: number };
  const clock = { now: () => new Date(h.clock) };
  const health = createProviderHealthRepository(env.db);
  const manualRepository = createManualRateRepository(env.db);
  const service = createRateService({
    provider: h.provider,
    snapshots: createRateSnapshotRepository(env.db),
    manualRates: createManualRateService({ repository: manualRepository, clock, ids }),
    config: CONFIG,
    clock,
    ids,
    health: overrides.health ?? health,
  });
  const deps: AdminRatesDeps = {
    rates: service,
    provider: { id: h.provider.id, kind: h.provider.kind },
    health,
    manualRates: manualRepository,
    unitOfWork: overrides.unitOfWork ?? createAdminRatesUnitOfWork(env.db),
    clock,
    ids,
  };
  const sessions = createAdminSessionRepository(env.db);
  const token = randomBytes(32).toString('base64url');
  sessions.create({ id: randomUUID(), tokenHash: hashAdminToken(token), createdAt: iso(T0), expiresAt: iso(T0 + 4 * 3_600_000) });
  const options: AdminRatesOptions & AdminAuthOptions = {
    credentials: CREDENTIALS,
    sessions,
    state: createAdminLoginState(),
    trustProxy: false,
    now: () => h.clock,
    log: (line) => h.logs.push(line),
    databaseHealthy: () => true,
    deps,
  };
  Object.assign(h, { deps, options, cookie: `sc_admin=${token}`, service, advance: (seconds: number) => { h.clock += seconds * 1000; } });
  return h;
}

const req = (method: string, path: string, init: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Request =>
  new Request(`http://localhost:3000${path}`, {
    method,
    headers: { ...ORIGIN, ...(init.cookie === undefined ? {} : { cookie: init.cookie }), ...init.headers },
    ...(init.body === undefined ? {} : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }),
  });

interface ApiRate {
  code: string;
  status: string;
  source: string | null;
}
interface ApiBody {
  data: { rates: ApiRate[]; manualRate: { id: string }; manualRates: { id: string }[]; provider: unknown; health: { lastSuccessAt: string | null }; anyMock: boolean };
  meta: { providerStatus: string };
  error: { code: string; requestId: string; details: { fields: unknown[] } };
}
const bodyOf = async (response: Response): Promise<ApiBody> => JSON.parse(await response.clone().text()) as ApiBody;
const n = (dbPath: string, table: string): number => (query<{ n: number }>(dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;
const rows = (dbPath: string, table: string): unknown => query(dbPath, `SELECT * FROM ${table} ORDER BY rowid`);
const audit = (dbPath: string): { action: string; target: string | null; summary: string; request_id: string; at: string }[] =>
  query(dbPath, 'SELECT action, target, summary, request_id, at FROM admin_audit ORDER BY rowid');
const VALID = { code: 'USD', mode: 'OVERRIDE', cupPerUnit: '999.50', reason: REASON };
const create = (h: Harness, body: unknown, init: { headers?: Record<string, string>; cookie?: string } = {}): Promise<Response> =>
  handleAdminManualRateCreate(req('POST', '/api/admin/rates/manual', { cookie: h.cookie, body, ...init }), h.options);
const revoke = (h: Harness, id: string, init: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> =>
  handleAdminManualRateRevoke(req('POST', `/api/admin/rates/manual/${id}/revoke`, { cookie: h.cookie, body: '{}', ...init }), id, h.options);
const status = (h: Harness): Response => handleAdminRatesStatus(req('GET', '/api/admin/rates', { cookie: h.cookie }), h.options);
const publicRates = async (h: Harness): Promise<ApiBody> => bodyOf(await handleRatesRequest({ service: h.service, clock: { now: () => new Date(h.clock) } }));
const usdOf = (body: ApiBody): ApiRate | undefined => body.data.rates.find((r) => r.code === 'USD');

/* ------------------------------------------------------------------------------------------------------------------ */
/* Provider health (ARC-ENT-13, ARC-RATE-10)                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('provider_health: append-only, written by real refreshes, category only', () => {
  it('the table has no column for an error text and the repository appends success and failure rows', () => {
    const h = harness();
    expect(query<{ name: string }>(h.dbPath, "SELECT name FROM pragma_table_info('provider_health') ORDER BY cid").map((c) => c.name)).toEqual(['id', 'provider_id', 'at', 'outcome', 'error_category', 'is_mock']);
    const repo = createProviderHealthRepository(h.db);
    const newId = seededIds('health-repo').newId;
    repo.append({ id: newId(), providerId: 'p', at: iso(T0), outcome: 'SUCCESS', errorCategory: null });
    repo.append({ id: newId(), providerId: 'p', at: iso(T0 + 1000), outcome: 'FAILURE', errorCategory: 'ProviderRateLimited' });
    repo.append({ id: newId(), providerId: 'p', at: iso(T0 + 2000), outcome: 'FAILURE', errorCategory: 'ProviderAuthFailed' });
    expect(repo.summary('p')).toEqual({
      lastSuccess: expect.objectContaining({ at: iso(T0), outcome: 'SUCCESS', errorCategory: null }),
      lastFailure: expect.objectContaining({ at: iso(T0 + 2000), outcome: 'FAILURE', errorCategory: 'ProviderAuthFailed' }),
    });
    expect(repo.summary('other')).toEqual({ lastSuccess: null, lastFailure: null });
  });

  it('one row per real refresh: success and failure (category only), none for reads inside the refresh interval', async () => {
    const h = harness();
    await h.service.getRates();
    await h.service.getRates();
    expect(n(h.dbPath, 'provider_health')).toBe(1);
    h.advance(301);
    h.provider.next = async () => {
      throw new ProviderTimeout(`upstream said: ${SECRET}`);
    };
    await h.service.getRates();
    const stored = query<{ provider_id: string; at: string; outcome: string; error_category: string | null }>(h.dbPath, 'SELECT provider_id, at, outcome, error_category FROM provider_health ORDER BY at');
    expect(stored).toEqual([
      { provider_id: 'scripted-provider', at: iso(T0), outcome: 'SUCCESS', error_category: null },
      { provider_id: 'scripted-provider', at: iso(T0 + 301_000), outcome: 'FAILURE', error_category: 'ProviderTimeout' },
    ]);
    expect(fileBytesContain(h.dbPath, SECRET)).toBe(false);
    expect(h.provider.calls).toHaveLength(2);
  });

  it('every failure category is stored as its category, never its message', async () => {
    const h = harness();
    h.provider.next = async () => {
      throw new ProviderUnavailable(`connect failed ${SECRET}`);
    };
    await h.service.getRates();
    expect(query(h.dbPath, 'SELECT outcome, error_category FROM provider_health')).toEqual([{ outcome: 'FAILURE', error_category: 'ProviderUnavailable' }]);
    expect(fileBytesContain(h.dbPath, SECRET)).toBe(false);
  });

  it('UPDATE and DELETE are rejected, and a row that breaks the outcome/category rule is refused', async () => {
    const h = harness();
    await h.service.getRates();
    expect(() => operatorSql(h.dbPath, "UPDATE provider_health SET outcome = 'FAILURE'")).toThrow(/provider_health is append-only: UPDATE is not allowed/);
    expect(() => operatorSql(h.dbPath, 'DELETE FROM provider_health')).toThrow(/provider_health is append-only: DELETE is not allowed/);
    const insert = (outcome: string, category: string | null): void =>
      operatorSql(h.dbPath, 'INSERT INTO provider_health (id, provider_id, at, outcome, error_category) VALUES (?, ?, ?, ?, ?)', seededIds('bad-rows').newId(), 'p', iso(T0), outcome, category as string);
    expect(() => insert('FAILURE', null)).toThrow();
    expect(() => insert('SUCCESS', 'ProviderTimeout')).toThrow();
    expect(() => insert('FAILURE', 'free text error')).toThrow();
    expect(n(h.dbPath, 'provider_health')).toBe(1);
  });

  it('the health write is attempted once per refresh; if it fails after a provider success the public result is the success', async () => {
    const append = vi.fn(() => {
      throw new Error(DB_SECRET);
    });
    const h = harness({ health: { append, summary: () => ({ lastSuccess: null, lastFailure: null }) } });
    const body = await publicRates(h);
    expect(append).toHaveBeenCalledTimes(1);
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: iso(T0), outcome: 'SUCCESS', errorCategory: null });
    expect(usdOf(body)).toMatchObject({ status: 'FRESH', cupPerUnit: '710.00', source: 'mock' });
    expect(JSON.stringify(body)).not.toContain('canary-db-secret');
    expect(n(h.dbPath, 'rate_snapshots')).toBeGreaterThan(0);
  });

  it('if the health write fails after a provider failure the caller still observes that provider failure', async () => {
    const append = vi.fn(() => {
      throw new Error(DB_SECRET);
    });
    const h = harness({ health: { append, summary: () => ({ lastSuccess: null, lastFailure: null }) } });
    h.provider.next = async () => {
      throw new ProviderTimeout(SECRET);
    };
    const body = await publicRates(h);
    expect(append).toHaveBeenCalledTimes(1);
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: iso(T0), outcome: 'FAILURE', errorCategory: 'ProviderTimeout' });
    expect(body.meta.providerStatus).toBe('UNAVAILABLE');
    expect(JSON.stringify(body)).not.toMatch(/canary|ProviderTimeout/);
    expect(h.logs).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* One provider_health write per real refresh, whatever else fails                                                      */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('Exactly one health write per real refresh; the primary error is never replaced', () => {
  const SNAPSHOT_ERROR = new Error('snapshot persistence down');

  function refreshHarness(failures: { snapshot?: Error; health?: Error; provider?: Error } = {}) {
    const h = harness();
    const ids = seededIds('b001-ids');
    const clock = { now: () => new Date(h.clock) };
    const calls: ProviderHealthRecord[] = [];
    const health: ProviderHealthRepository = {
      append: (record) => {
        calls.push(record);
        if (failures.health !== undefined) throw failures.health;
      },
      summary: () => ({ lastSuccess: null, lastFailure: null }),
    };
    const real = createRateSnapshotRepository(h.db);
    const snapshots: RateSnapshotRepository = failures.snapshot === undefined ? real : { ...real, appendSet: () => { throw failures.snapshot; } };
    if (failures.provider !== undefined) {
      const error = failures.provider;
      h.provider.next = async () => {
        throw error;
      };
    }
    const service = createRateService({
      provider: h.provider,
      snapshots,
      manualRates: createManualRateService({ repository: createManualRateRepository(h.db), clock, ids }),
      config: CONFIG,
      clock,
      ids,
      health,
    });
    return { h, service, calls };
  }

  it('provider success + snapshot append failure: the caller gets the ORIGINAL snapshot error and the health port gets exactly one SUCCESS', async () => {
    const { h, service, calls } = refreshHarness({ snapshot: SNAPSHOT_ERROR });
    await expect(service.getRates()).rejects.toBe(SNAPSHOT_ERROR);
    expect(h.provider.calls).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ id: expect.any(String), providerId: 'scripted-provider', at: iso(T0), outcome: 'SUCCESS', errorCategory: null, origin: 'SIMULATION' });
    // the health write does not turn the refresh into a success: no snapshot, no refresh record
    expect(service.lastRefresh()).toBeNull();
    expect(n(h.dbPath, 'rate_snapshots')).toBe(0);
  });

  it('provider success + snapshot failure + health failure: one attempt, the snapshot error is still the one observed, the health error never emerges', async () => {
    const { service, calls } = refreshHarness({ snapshot: SNAPSHOT_ERROR, health: new Error(DB_SECRET) });
    const failure = await service.getRates().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBe(SNAPSHOT_ERROR);
    expect(String((failure as Error).message)).not.toContain('canary-db-secret');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ outcome: 'SUCCESS', errorCategory: null });
  });

  it('provider failure + health success: one FAILURE with the safe category, the provider failure is preserved', async () => {
    const { h, service, calls } = refreshHarness({ provider: new ProviderTimeout(`upstream ${SECRET}`) });
    await expect(service.getRates()).resolves.toBeDefined();
    expect(h.provider.calls).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ id: expect.any(String), providerId: 'scripted-provider', at: iso(T0), outcome: 'FAILURE', errorCategory: 'ProviderTimeout', origin: 'SIMULATION' });
    expect(service.lastRefresh()).toEqual({ attemptedAt: iso(T0), outcome: 'FAILURE', errorCategory: 'ProviderTimeout' });
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  it('provider failure + health failure: one attempt, the original provider failure is preserved and the health error never emerges', async () => {
    const { service, calls } = refreshHarness({ provider: new ProviderUnavailable(SECRET), health: new Error(DB_SECRET) });
    await expect(service.getRates()).resolves.toBeDefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ outcome: 'FAILURE', errorCategory: 'ProviderUnavailable' });
    expect(service.lastRefresh()).toEqual({ attemptedAt: iso(T0), outcome: 'FAILURE', errorCategory: 'ProviderUnavailable' });
  });

  it('provider success + snapshot success + health failure: the normal functional result, one attempt', async () => {
    const { service, calls } = refreshHarness({ health: new Error(DB_SECRET) });
    const rates = await service.getRates();
    expect(rates.find((r) => r.code === 'USD')).toMatchObject({ status: 'FRESH', cupPerUnit: '710.00' });
    expect(calls).toHaveLength(1);
    expect(service.lastRefresh()).toEqual({ attemptedAt: iso(T0), outcome: 'SUCCESS', errorCategory: null });
  });

  it('provider success + snapshot success + health success: one SUCCESS and the snapshot persists', async () => {
    const { h, service, calls } = refreshHarness();
    await service.getRates();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ outcome: 'SUCCESS', errorCategory: null });
    expect(n(h.dbPath, 'rate_snapshots')).toBeGreaterThan(0);
  });

  it('never zero and never two writes: reads inside the interval add none, each further real refresh adds exactly one', async () => {
    for (const failures of [{}, { snapshot: SNAPSHOT_ERROR }, { provider: new ProviderTimeout('x') }, { health: new Error(DB_SECRET) }, { snapshot: SNAPSHOT_ERROR, health: new Error(DB_SECRET) }]) {
      const { h, service, calls } = refreshHarness(failures);
      const settle = (): Promise<unknown> => service.getRates().then((r) => r, (e: unknown) => e);
      await settle();
      expect(calls, JSON.stringify(Object.keys(failures))).toHaveLength(1);
      await settle(); // inside the refresh interval: no refresh
      expect(calls).toHaveLength(1);
      expect(h.provider.calls).toHaveLength(1);
      h.advance(301);
      await settle(); // a second real refresh
      expect(calls).toHaveLength(2);
      expect(h.provider.calls).toHaveLength(2);
    }
  });

  it('the read-only admin status still neither refreshes nor writes health, even after a failed refresh', async () => {
    const { h, service, calls } = refreshHarness({ snapshot: SNAPSHOT_ERROR });
    await service.getRates().catch(() => undefined);
    const options = { ...h.options, deps: { ...h.deps, rates: service, health: { summary: () => ({ lastSuccess: null, lastFailure: null }) } } };
    handleAdminRatesStatus(req('GET', '/api/admin/rates', { cookie: h.cookie }), options);
    handleAdminRatesStatus(req('GET', '/api/admin/rates', { cookie: h.cookie }), options);
    expect(h.provider.calls).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Status: observational, read-only, no secrets                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('GET /api/admin/rates status', () => {
  it('reports provider, per-code state, health and anyMock after a real refresh', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(120);
    const response = status(h);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { data } = await bodyOf(response);
    expect(Object.keys(data).sort()).toEqual(['afterRemoval', 'anyMock', 'health', 'manualRates', 'provider', 'rates']);
    expect(data.provider).toEqual({ id: 'scripted-provider', kind: 'mock' });
    expect(data.anyMock).toBe(true);
    expect(data.health).toEqual({ lastSuccessAt: iso(T0), lastSuccessOrigin: 'SIMULATION', lastFailureAt: null, lastFailureCategory: null, lastFailureOrigin: null });
    const usdRate = data.rates.find((r: { code: string }) => r.code === 'USD');
    expect(usdRate).toEqual({ code: 'USD', status: 'FRESH', ageSeconds: 120, source: 'mock', observedAt: iso(T0), cupPerUnit: '710.00', isMock: true, isFallback: false, freshness: 'FRESH', notPublished: false, hidden: false, eligible: true });
    expect(data.rates.length).toBeGreaterThan(1);
  });

  it('reports the last failure category and timestamp, and never the provider error text or any secret', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(301);
    h.provider.next = async () => {
      throw new ProviderTimeout(`Authorization: Bearer ${SECRET}`);
    };
    await h.service.getRates();
    const text = await status(h).text();
    const { data } = JSON.parse(text);
    expect(data.health).toEqual({ lastSuccessAt: iso(T0), lastSuccessOrigin: 'SIMULATION', lastFailureAt: iso(T0 + 301_000), lastFailureCategory: 'ProviderTimeout', lastFailureOrigin: 'SIMULATION' });
    expect(text).not.toContain(SECRET);
    expect(text).not.toMatch(/bearer|authorization|password|token|secret|cookie|hash/i);
  });

  it('before any refresh it resolves from stored data (UNAVAILABLE) with empty health; it never starts a refresh or writes a health row', async () => {
    const h = harness();
    const before = [rows(h.dbPath, 'provider_health'), rows(h.dbPath, 'rate_snapshots'), rows(h.dbPath, 'admin_audit')];
    const first = await bodyOf(status(h));
    const second = await bodyOf(status(h));
    expect(h.provider.calls).toHaveLength(0);
    expect(h.service.lastRefresh()).toBeNull();
    expect(first.data.health).toEqual({ lastSuccessAt: null, lastSuccessOrigin: null, lastFailureAt: null, lastFailureCategory: null, lastFailureOrigin: null });
    expect(first.data.rates.every((r: { status: string }) => r.status === 'UNAVAILABLE')).toBe(true);
    expect(second.data).toEqual(first.data);
    expect([rows(h.dbPath, 'provider_health'), rows(h.dbPath, 'rate_snapshots'), rows(h.dbPath, 'admin_audit')]).toEqual(before);
  });

  it('two status requests after a refresh cause no further provider fetch and no further health row', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(10_000); // far past the refresh interval: only a public read may refresh
    status(h);
    status(h);
    expect(h.provider.calls).toHaveLength(1);
    expect(n(h.dbPath, 'provider_health')).toBe(1);
  });

  it('lists only ACTIVE manual entries (not revoked, not expired)', async () => {
    const h = harness();
    const a = await bodyOf(await create(h, VALID));
    await create(h, { ...VALID, code: 'EUR', mode: 'FALLBACK', cupPerUnit: '1000', expiresAt: iso(T0 + 60_000) });
    const revokedId = (await bodyOf(await create(h, { ...VALID, code: 'MLC', cupPerUnit: '5' }))).data.manualRate.id;
    await revoke(h, revokedId);
    h.advance(120); // the EUR fallback expired
    const { data } = await bodyOf(status(h));
    expect(data.manualRates.map((m: { id: string }) => m.id)).toEqual([a.data.manualRate.id]);
    expect(Object.keys(data.manualRates[0]).sort()).toEqual(['code', 'cupPerUnit', 'createdAt', 'expiresAt', 'id', 'mode', 'reason', 'revokedAt'].sort());
  });

  it('a manual OVERRIDE shows as source manual in the status view', async () => {
    const h = harness();
    await create(h, VALID);
    const { data } = await bodyOf(status(h));
    expect(data.rates.find((r: { code: string }) => r.code === 'USD')).toMatchObject({ source: 'manual', cupPerUnit: '999.50', status: 'FRESH', isFallback: false });
  });

  it('with no fetched provider the provider is null and health is empty', async () => {
    const h = harness();
    const { data } = await bodyOf(handleAdminRatesStatus(req('GET', '/api/admin/rates', { cookie: h.cookie }), { ...h.options, deps: { ...h.deps, provider: null } }));
    expect(data.provider).toBeNull();
    expect(data.health).toEqual({ lastSuccessAt: null, lastSuccessOrigin: null, lastFailureAt: null, lastFailureCategory: null, lastFailureOrigin: null });
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Create                                                                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('POST /api/admin/rates/manual', () => {
  it('creates an OVERRIDE: 201, one manual_rates row, one audit row (fixed summary, target = the rate id), /api/rates reflects it', async () => {
    const h = harness();
    await h.service.getRates();
    const response = await create(h, VALID);
    expect(response.status).toBe(201);
    const { data } = await bodyOf(response);
    expect(data.manualRate).toMatchObject({ code: 'USD', mode: 'OVERRIDE', cupPerUnit: '999.50', reason: REASON, createdAt: iso(T0), expiresAt: null, revokedAt: null });
    expect(query(h.dbPath, 'SELECT id, code, cup_per_unit, mode, reason, created_by, created_at, expires_at, revoked_at FROM manual_rates')).toEqual([
      { id: data.manualRate.id, code: 'USD', cup_per_unit: '999.50', mode: 'OVERRIDE', reason: REASON, created_by: `admin:${USERNAME}`, created_at: iso(T0), expires_at: null, revoked_at: null },
    ]);
    const log = audit(h.dbPath);
    expect(log).toEqual([{ action: 'manual_rate_create', target: data.manualRate.id, summary: 'Manual rate created.', request_id: response.headers.get('x-request-id'), at: iso(T0) }]);
    expect(usdOf(await publicRates(h))).toMatchObject({ source: 'manual', cupPerUnit: '999.50', isFallback: false });
  });

  it('creates a FALLBACK with an optional expiry (used only when the provider is not fresh)', async () => {
    const h = harness();
    const response = await create(h, { ...VALID, mode: 'FALLBACK', cupPerUnit: '640', expiresAt: iso(T0 + 3_600_000) });
    expect(response.status).toBe(201);
    expect((await bodyOf(response)).data.manualRate).toMatchObject({ mode: 'FALLBACK', expiresAt: iso(T0 + 3_600_000) });
    await h.service.getRates(); // the provider is fresh: the fallback does not win
    expect(usdOf(await publicRates(h))).toMatchObject({ source: 'mock', cupPerUnit: '710.00' });
  });

  it('expiresAt may be null or omitted', async () => {
    const h = harness();
    expect((await create(h, { ...VALID, expiresAt: null })).status).toBe(201);
    expect((await create(h, VALID)).status).toBe(201);
    expect(n(h.dbPath, 'manual_rates')).toBe(2);
  });

  it('the audit row never holds the reason, the rate or any submitted value', async () => {
    const h = harness();
    await create(h, VALID);
    expect(JSON.stringify(rows(h.dbPath, 'admin_audit'))).not.toMatch(/canary reason|999\.50|OVERRIDE|USD/);
  });

  it('a new entry supersedes the old one; the old row is never edited', async () => {
    const h = harness();
    const first = (await bodyOf(await create(h, VALID))).data.manualRate;
    h.advance(1);
    await create(h, { ...VALID, cupPerUnit: '1001' });
    expect(query(h.dbPath, 'SELECT id, cup_per_unit, revoked_at FROM manual_rates ORDER BY created_at')).toEqual([
      { id: first.id, cup_per_unit: '999.50', revoked_at: null },
      { id: expect.any(String) as unknown as string, cup_per_unit: '1001', revoked_at: null },
    ]);
    expect(usdOf(await publicRates(h))).toMatchObject({ source: 'manual', cupPerUnit: '1001' });
  });

  const invalid: [string, Record<string, unknown>, string, string][] = [
    ['invalid decimal', { ...VALID, cupPerUnit: '12,5' }, 'cupPerUnit', 'INVALID_DECIMAL'],
    ['zero rate', { ...VALID, cupPerUnit: '0' }, 'cupPerUnit', 'INVALID_DECIMAL'],
    ['non-string rate', { ...VALID, cupPerUnit: 12.5 }, 'cupPerUnit', 'INVALID_TYPE'],
    ['invalid mode', { ...VALID, mode: 'EDIT' }, 'mode', 'INVALID_ENUM'],
    ['non-string mode', { ...VALID, mode: 1 }, 'mode', 'INVALID_TYPE'],
    ['unknown code', { ...VALID, code: 'XXX' }, 'code', 'INVALID_ENUM'],
    ['CUP is not quotable', { ...VALID, code: 'CUP' }, 'code', 'INVALID_ENUM'],
    ['missing reason', { code: 'USD', mode: 'OVERRIDE', cupPerUnit: '5' }, 'reason', 'REQUIRED'],
    ['blank reason', { ...VALID, reason: '   ' }, 'reason', 'TOO_SHORT'],
    ['over-long reason', { ...VALID, reason: 'x'.repeat(501) }, 'reason', 'TOO_LONG'],
    ['invalid expiry', { ...VALID, expiresAt: 'tomorrow' }, 'expiresAt', 'INVALID_FORMAT'],
    ['expiry in the past', { ...VALID, expiresAt: iso(T0 - 1000) }, 'expiresAt', 'INVALID_FORMAT'],
    ['non-string expiry', { ...VALID, expiresAt: 5 }, 'expiresAt', 'INVALID_TYPE'],
    ['unknown field', { ...VALID, createdBy: 'admin:someone' }, 'createdBy', 'UNKNOWN_FIELD'],
    ['value edit attempt', { ...VALID, id: randomUUID() }, 'id', 'UNKNOWN_FIELD'],
  ];
  for (const [label, body, path, code] of invalid) {
    it(`${label} → 400 VALIDATION_FAILED on ${path}; nothing is written`, async () => {
      const h = harness();
      const response = await create(h, body);
      expect(response.status).toBe(400);
      const parsed = await bodyOf(response);
      expect(parsed.error.code).toBe('VALIDATION_FAILED');
      expect(parsed.error.details.fields).toEqual(expect.arrayContaining([expect.objectContaining({ path, code })]));
      expect(JSON.stringify(parsed)).not.toContain(REASON);
      expect(n(h.dbPath, 'manual_rates')).toBe(0);
      expect(n(h.dbPath, 'admin_audit')).toBe(0);
    });
  }

  it('malformed JSON, a non-object body and an oversized body are refused with nothing written', async () => {
    const h = harness();
    expect((await bodyOf(await create(h, '{not json'))).error.code).toBe('MALFORMED_JSON');
    expect((await bodyOf(await create(h, '[1]'))).error.code).toBe('VALIDATION_FAILED');
    expect((await bodyOf(await create(h, JSON.stringify({ ...VALID, reason: 'x'.repeat(70_000) })))).error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(n(h.dbPath, 'manual_rates') + n(h.dbPath, 'admin_audit')).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Revoke                                                                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('POST /api/admin/rates/manual/{id}/revoke', () => {
  async function overridden(h: Harness): Promise<string> {
    await h.service.getRates();
    const id = (await bodyOf(await create(h, VALID))).data.manualRate.id as string;
    h.advance(5);
    return id;
  }

  it('revokes: 200, SET-ONCE revoked_at, other columns unchanged, one audit row, /api/rates reverts to the provider', async () => {
    const h = harness();
    const id = await overridden(h);
    const before = query<Record<string, unknown>>(h.dbPath, 'SELECT * FROM manual_rates')[0] as Record<string, unknown>;
    expect(usdOf(await publicRates(h))).toMatchObject({ source: 'manual' });
    const response = await revoke(h, id);
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data.manualRate).toMatchObject({ id, revokedAt: iso(T0 + 5000) });
    expect(query<Record<string, unknown>>(h.dbPath, 'SELECT * FROM manual_rates')[0]).toEqual({ ...before, revoked_at: iso(T0 + 5000) });
    expect(audit(h.dbPath).map((a) => [a.action, a.target, a.summary])).toEqual([
      ['manual_rate_create', id, 'Manual rate created.'],
      ['manual_rate_revoke', id, 'Manual rate revoked.'],
    ]);
    expect(audit(h.dbPath)[1]?.request_id).toBe(response.headers.get('x-request-id'));
    expect(usdOf(await publicRates(h))).toMatchObject({ source: 'mock', cupPerUnit: '710.00' });
  });

  it('a second revoke is 404 NOT_FOUND: no mutation, no new entry, no audit row, no side effect', async () => {
    const h = harness();
    const id = await overridden(h);
    expect((await revoke(h, id)).status).toBe(200);
    h.advance(5);
    const before = ['manual_rates', 'admin_audit', 'provider_health', 'rate_snapshots'].map((t) => rows(h.dbPath, t));
    const again = await revoke(h, id);
    expect(again.status).toBe(404);
    const body = await bodyOf(again);
    expect(body.error).toMatchObject({ code: 'NOT_FOUND' });
    expect(body.error.requestId).toBe(again.headers.get('x-request-id'));
    expect(['manual_rates', 'admin_audit', 'provider_health', 'rate_snapshots'].map((t) => rows(h.dbPath, t))).toEqual(before);
    expect(n(h.dbPath, 'manual_rates')).toBe(1);
  });

  it('an unknown or malformed id is the same 404 with nothing written', async () => {
    const h = harness();
    const before = rows(h.dbPath, 'admin_audit');
    for (const id of [randomUUID(), 'not-a-uuid', '../session']) expect((await revoke(h, id)).status, id).toBe(404);
    expect(rows(h.dbPath, 'admin_audit')).toEqual(before);
  });

  it('a revoked record is never reused as editable: its value cannot change and revoke is final', async () => {
    const h = harness();
    const id = await overridden(h);
    await revoke(h, id);
    expect(() => operatorSql(h.dbPath, "UPDATE manual_rates SET cup_per_unit = '1'")).toThrow(/immutable/);
    expect(() => operatorSql(h.dbPath, 'UPDATE manual_rates SET revoked_at = NULL')).toThrow(/immutable/);
    expect((await revoke(h, id)).status).toBe(404);
  });

  it('refuses a body that carries fields', async () => {
    const h = harness();
    const id = await overridden(h);
    const response = await revoke(h, id, { body: { cupPerUnit: '1' } });
    expect(response.status).toBe(400);
    expect(query(h.dbPath, 'SELECT revoked_at FROM manual_rates')).toEqual([{ revoked_at: null }]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Atomicity (ARC-ADM-3): one SQLite transaction                                                                        */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('manual-rate mutation and audit row: ONE transaction', () => {
  const rate = (id = randomUUID()): ManualRate => ({ id, code: 'USD', cupPerUnit: '1', mode: 'OVERRIDE', reason: 'r', createdBy: `admin:${USERNAME}`, createdAt: iso(T0), expiresAt: null, revokedAt: null });
  const auditRecord = { id: randomUUID(), at: iso(T0), action: 'manual_rate_create', target: null, summary: 'Manual rate created.', requestId: `req_${'a'.repeat(32)}` };

  it('both writes stay invisible to another connection until the one COMMIT, then both appear', () => {
    const h = harness();
    h.deps.unitOfWork.transaction((tx) => {
      tx.manualRates.insert(rate());
      tx.audit.append(auditRecord);
      expect(n(h.dbPath, 'manual_rates') + n(h.dbPath, 'admin_audit')).toBe(0);
    });
    expect([n(h.dbPath, 'manual_rates'), n(h.dbPath, 'admin_audit')]).toEqual([1, 1]);
  });

  it('revoke and its audit row share the same transaction and roll back together', () => {
    const h = harness();
    const id = randomUUID();
    h.deps.unitOfWork.transaction((tx) => tx.manualRates.insert(rate(id)));
    expect(() =>
      h.deps.unitOfWork.transaction((tx) => {
        tx.manualRates.setRevokedAt(id, iso(T0 + 1000));
        tx.audit.append({ ...auditRecord, action: 'manual_rate_revoke', target: id });
        throw new Error('after both writes');
      }),
    ).toThrow('after both writes');
    expect(query(h.dbPath, 'SELECT revoked_at FROM manual_rates')).toEqual([{ revoked_at: null }]);
    expect(n(h.dbPath, 'admin_audit')).toBe(0);
    h.deps.unitOfWork.transaction((tx) => {
      tx.manualRates.setRevokedAt(id, iso(T0 + 1000));
      tx.audit.append({ ...auditRecord, action: 'manual_rate_revoke', target: id });
    });
    expect(query(h.dbPath, 'SELECT revoked_at FROM manual_rates')).toEqual([{ revoked_at: iso(T0 + 1000) }]);
    expect(n(h.dbPath, 'admin_audit')).toBe(1);
  });

  it('the audit insert fails after the mutation succeeded → the manual rate is rolled back too (create → 500, nothing persisted)', async () => {
    const h = harness();
    operatorSql(h.dbPath, "CREATE TRIGGER audit_sabotage BEFORE INSERT ON admin_audit BEGIN SELECT RAISE(ABORT, 'audit sabotage'); END");
    const response = await create(h, VALID);
    expect(response.status).toBe(500);
    expect(n(h.dbPath, 'manual_rates')).toBe(0);
    expect(n(h.dbPath, 'admin_audit')).toBe(0);
    expect(JSON.stringify(await bodyOf(response))).not.toMatch(/sabotage/);
    expect(h.logs.join('')).not.toMatch(/sabotage/);
  });

  it('the audit insert fails on revoke → the revocation is rolled back (rate stays active)', async () => {
    const h = harness();
    const id = (await bodyOf(await create(h, VALID))).data.manualRate.id as string;
    operatorSql(h.dbPath, "CREATE TRIGGER audit_sabotage BEFORE INSERT ON admin_audit BEGIN SELECT RAISE(ABORT, 'audit sabotage'); END");
    const response = await revoke(h, id);
    expect(response.status).toBe(500);
    expect(query(h.dbPath, 'SELECT revoked_at FROM manual_rates')).toEqual([{ revoked_at: null }]);
    expect(n(h.dbPath, 'admin_audit')).toBe(1);
  });

  it('the mutation fails → no audit row exists (create and revoke)', async () => {
    const h = harness();
    operatorSql(h.dbPath, "CREATE TRIGGER mutation_sabotage BEFORE INSERT ON manual_rates BEGIN SELECT RAISE(ABORT, 'mutation sabotage'); END");
    expect((await create(h, VALID)).status).toBe(500);
    expect([n(h.dbPath, 'manual_rates'), n(h.dbPath, 'admin_audit')]).toEqual([0, 0]);
    operatorSql(h.dbPath, 'DROP TRIGGER mutation_sabotage');
    const id = (await bodyOf(await create(h, VALID))).data.manualRate.id as string;
    operatorSql(h.dbPath, "CREATE TRIGGER revoke_sabotage BEFORE UPDATE ON manual_rates BEGIN SELECT RAISE(ABORT, 'revoke sabotage'); END");
    expect((await revoke(h, id)).status).toBe(500);
    expect(audit(h.dbPath).map((a) => a.action)).toEqual(['manual_rate_create']);
  });

  it('keeps the hardened runner contract: a Promise result is refused and rolled back; the handle closes with the transaction', () => {
    const h = harness();
    expect(() =>
      h.deps.unitOfWork.transaction(async (tx) => {
        tx.manualRates.insert(rate());
      }),
    ).toThrow(/must be synchronous/);
    expect(n(h.dbPath, 'manual_rates')).toBe(0);
    let captured: Parameters<Parameters<AdminRatesUnitOfWork['transaction']>[0]>[0] | undefined;
    h.deps.unitOfWork.transaction((tx) => {
      captured = tx;
    });
    expect(() => captured?.manualRates.insert(rate())).toThrow(/scope has ended/);
    expect(() => captured?.audit.append(auditRecord)).toThrow(/scope has ended/);
    expect(n(h.dbPath, 'manual_rates')).toBe(0);
  });

  it('the standalone manual-rate repository still opens its own transaction for a revoke (unchanged for existing callers)', () => {
    const h = harness();
    const id = randomUUID();
    const repo = createManualRateRepository(h.db);
    repo.insert(rate(id));
    repo.setRevokedAt(id, iso(T0 + 1000));
    expect(repo.findById(id)?.revokedAt).toBe(iso(T0 + 1000));
    expect(() => repo.setRevokedAt(id, iso(T0 + 2000))).toThrow(/did not apply/);
    expect(repo.findById(id)?.revokedAt).toBe(iso(T0 + 1000));
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Security: disabled 404, guard 401, CSRF                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('security (ARC-ADM-1, ARC-API-10, ARC-SEC-8)', () => {
  it('admin disabled → 404 NOT_FOUND from every handler, nothing written', async () => {
    const h = harness();
    const off = { ...h.options, credentials: null };
    const id = randomUUID();
    const responses = [
      handleAdminRatesStatus(req('GET', '/api/admin/rates'), off),
      await handleAdminManualRateCreate(req('POST', '/api/admin/rates/manual', { body: VALID }), off),
      await handleAdminManualRateRevoke(req('POST', `/api/admin/rates/manual/${id}/revoke`, { body: '{}' }), id, off),
    ];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect((await bodyOf(response)).error.code).toBe('NOT_FOUND');
    }
    expect(n(h.dbPath, 'manual_rates') + n(h.dbPath, 'admin_audit')).toBe(0);
  });

  it('the guard runs first: no cookie → 401 UNAUTHENTICATED (also cross-site); a live session passes; safe methods do not touch the session', () => {
    const h = harness();
    const guard = (request: Request): Response | null => requireAdmin(request, h.options);
    expect(guard(req('GET', '/api/admin/rates'))?.status).toBe(401);
    expect(guard(req('POST', '/api/admin/rates/manual', { headers: { origin: 'https://evil.example' } }))?.status).toBe(401);
    expect(guard(req('GET', '/api/admin/rates', { cookie: h.cookie }))).toBeNull();
  });

  it('unsafe methods need the CSRF check: a cross-site origin is 403 and a non-JSON content type is 415, with nothing written', async () => {
    const h = harness();
    const id = (await bodyOf(await create(h, VALID))).data.manualRate.id as string;
    const before = ['manual_rates', 'admin_audit'].map((t) => rows(h.dbPath, t));
    const cross = { origin: 'https://evil.example' };
    const crossCreate = await create(h, { ...VALID, code: 'EUR' }, { headers: cross });
    const crossRevoke = await revoke(h, id, { headers: cross });
    expect([crossCreate.status, crossRevoke.status]).toEqual([403, 403]);
    expect((await bodyOf(crossCreate)).error.code).toBe('FORBIDDEN_ORIGIN');
    const textCreate = await create(h, JSON.stringify(VALID), { headers: { 'content-type': 'text/plain' } });
    expect(textCreate.status).toBe(415);
    const noOrigin = await handleAdminManualRateCreate(
      new Request('http://localhost:3000/api/admin/rates/manual', { method: 'POST', headers: { host: 'localhost:3000', 'content-type': 'application/json', cookie: h.cookie, 'sec-fetch-site': 'cross-site' }, body: JSON.stringify(VALID) }),
      h.options,
    );
    expect(noOrigin.status).toBe(403);
    expect(['manual_rates', 'admin_audit'].map((t) => rows(h.dbPath, t))).toEqual(before);
  });

  it('no response carries a secret, a token hash, the session cookie or a raw provider error', async () => {
    const h = harness();
    h.provider.next = async () => {
      throw new ProviderTimeout(`${SECRET} https://api.example/?token=${SECRET}`);
    };
    await h.service.getRates();
    const texts = [await status(h).text(), await (await create(h, VALID)).text()];
    for (const text of texts) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(h.cookie.slice('sc_admin='.length));
      expect(text).not.toMatch(/createdBy|created_by|token_hash|password/i);
    }
  });

  it('the public GET /api/rates keeps its contract: no admin or health field, no failure category', async () => {
    const h = harness();
    h.provider.next = async () => {
      throw new ProviderTimeout(SECRET);
    };
    const body = await publicRates(h);
    expect(Object.keys(body).sort()).toEqual(['data', 'meta']);
    expect(Object.keys(body.meta).sort()).toEqual(['anyMock', 'generatedAt', 'providerStatus']);
    expect(JSON.stringify(body)).not.toMatch(/health|ProviderTimeout|scripted-provider|manualRates|reason/);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Routes (real modules): guard before anything, end to end                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

/** Through the default wiring, a session is good only if it was opened after this process took charge of them. */
function sessionOfThisProcess(h: Harness): string {
  settleAdminSessions();
  const token = randomBytes(32).toString('base64url');
  createAdminSessionRepository(h.db).create({ id: randomUUID(), tokenHash: hashAdminToken(token), createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  return `sc_admin=${token}`;
}

describe('the real routes behind requireAdmin', () => {
  async function routes() {
    const at = (path: string) => import(pathToFileURL(join(root, 'src/app/api/admin', path)).href) as Promise<Record<string, (request: Request, context?: unknown) => Response | Promise<Response>>>;
    return { status: await at('rates/route.ts'), create: await at('rates/manual/route.ts'), revoke: await at('rates/manual/[id]/revoke/route.ts') };
  }
  function enable(dir: string): void {
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_ACCESS', 'private');
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('TRUST_PROXY', 'false');
  }

  it('unauthenticated → 401 and disabled → 404 for every route and method, before CSRF, before the parameters', async () => {
    const h = harness();
    const r = await routes();
    enable(h.dir);
    const ctx = { params: Promise.reject(new Error('the guard must run before the params are read')) };
    ctx.params.catch(() => undefined);
    for (const [name, mod] of Object.entries(r)) {
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const handler = mod[method] as (request: Request, context?: unknown) => Response | Promise<Response>;
        expect(typeof handler, `${name} ${method}`).toBe('function');
        const plain = await handler(req(method, '/api/admin/rates/manual/x', { body: method === 'GET' || method === 'HEAD' ? undefined : '{}' }), ctx);
        expect(plain.status, `${name} ${method}`).toBe(401);
        const cross = await handler(req(method, '/api/admin/rates/manual/x', { headers: { origin: 'https://evil.example' } }), ctx);
        expect(cross.status, `${name} ${method} cross-site`).toBe(401);
      }
    }
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    for (const mod of Object.values(r)) expect((await (mod['POST'] as (request: Request, context?: unknown) => Promise<Response>)(req('POST', '/x', { body: '{}' }), ctx)).status).toBe(404);
  });

  it('authenticated non-supported methods are 405 with Allow; an authenticated admin creates, reads, revokes end to end', async () => {
    const h = harness();
    const r = await routes();
    enable(h.dir);
    const cookie = sessionOfThisProcess(h);
    // authenticate with the session the harness stored (the default wiring reads the same database through DATA_DIR)
    const put = await (r.status['PUT'] as (request: Request) => Response)(req('PUT', '/api/admin/rates', { cookie }));
    expect([put.status, put.headers.get('allow')]).toEqual([405, 'GET']);
    const get405 = await (r.create['GET'] as (request: Request) => Response)(req('GET', '/api/admin/rates/manual', { cookie }));
    expect([get405.status, get405.headers.get('allow')]).toEqual([405, 'POST']);

    const before = await (r.status['GET'] as (request: Request) => Response)(req('GET', '/api/admin/rates', { cookie }));
    expect(before.status).toBe(200);
    expect(n(h.dbPath, 'provider_health')).toBe(0); // reading the status wrote no health row and did not refresh
    const created = await (r.create['POST'] as (request: Request) => Promise<Response>)(req('POST', '/api/admin/rates/manual', { cookie, body: VALID }));
    expect(created.status).toBe(201);
    const id = (await bodyOf(created)).data.manualRate.id as string;
    const publicBody = await bodyOf(await handleRatesRequest());
    expect(usdOf(publicBody)).toMatchObject({ source: 'manual', cupPerUnit: '999.50' });
    const revoked = await (r.revoke['POST'] as (request: Request, context: unknown) => Promise<Response>)(req('POST', `/api/admin/rates/manual/${id}/revoke`, { cookie, body: '{}' }), { params: Promise.resolve({ id }) });
    expect(revoked.status).toBe(200);
    expect(usdOf(await bodyOf(await handleRatesRequest()))).toMatchObject({ source: 'mock' });
    const again = await (r.revoke['POST'] as (request: Request, context: unknown) => Promise<Response>)(req('POST', `/api/admin/rates/manual/${id}/revoke`, { cookie, body: '{}' }), { params: Promise.resolve({ id }) });
    expect(again.status).toBe(404);
    expect(audit(h.dbPath).map((a) => a.action)).toEqual(['sessions_close_all', 'manual_rate_create', 'manual_rate_revoke']);
    const after = await bodyOf((await (r.status['GET'] as (request: Request) => Response)(req('GET', '/api/admin/rates', { cookie }))) as Response);
    expect(after.data.provider).toEqual({ id: 'mock-rate-provider', kind: 'mock' });
    expect(after.data.health.lastSuccessAt).toEqual(expect.any(String)); // the PUBLIC read refreshed once and wrote one health row
    expect(n(h.dbPath, 'provider_health')).toBe(1);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* admin-shell: /admin/rates carries no administrative data                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('the admin-shell page (GET /admin/rates)', () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
  const SHELL_DIR = join(root, 'src/app/admin/rates');

  it('is declared as an admin-shell entry (exactly these)', () => {
    expect([...ADMIN_SHELL_PAGES]).toEqual(['GET /admin', 'GET /admin/rates', 'GET /admin/eltoque', 'GET /admin/metrics', 'GET /admin/security', 'GET /admin/system', 'GET /admin/ads']);
  });

  it('renders no administrative data server-side even when provider state, manual rates and health rows exist', async () => {
    const h = harness();
    await h.service.getRates();
    await create(h, VALID);
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_ACCESS', 'private');
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
    const html = renderToStaticMarkup(createElement(AdminRatesPage));
    expect(html).toContain('>Tasas</h1>');
    for (const leak of [REASON, '999.50', '710.00', 'scripted-provider', 'mock-rate-provider', 'FRESH', 'UNAVAILABLE', 'ProviderTimeout', USERNAME, 'sc_admin']) expect(html, leak).not.toContain(leak);
    expect(html).not.toMatch(/<td|<li/); // no data rows: the tables and lists are filled only by the client from /api/admin/rates
  });

  it('does not exist while admin is disabled: notFound() decided from configuration only', () => {
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    let caught: unknown;
    try {
      AdminRatesPage();
    } catch (error) {
      caught = error;
    }
    expect(String((caught as { digest?: unknown }).digest)).toMatch(/404/);
  });

  it('static proof: the page passes no props, imports no data source, uses no request-header access; the client talks only to /api/admin/rates', () => {
    const page = readFileSync(join(SHELL_DIR, 'page.tsx'), 'utf8');
    const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect([...code(page).matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])).toEqual(['next', 'next/navigation', '../../../server/admin/auth', './RatesAdmin']);
    expect(code(page)).toMatch(/<RatesAdmin \/>/);
    for (const file of files(SHELL_DIR)) {
      const text = code(readFileSync(file, 'utf8'));
      expect(text, relative(root, file)).not.toMatch(/next\/headers|cookies\s*\(|headers\s*\(|process\.env|eltoque/i);
    }
    const client = code(readFileSync(join(SHELL_DIR, 'RatesAdmin.tsx'), 'utf8')) + code(readFileSync(join(SHELL_DIR, 'logic.ts'), 'utf8'));
    expect(client).toMatch(/^'use client'|'use client'/);
    const urls = [...client.matchAll(/'(\/api\/[^']*)'|`(\/api\/[^`$]*)/g)].map((m) => m[1] ?? m[2] ?? '');
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^\/api\/admin\/rates/);
    expect(readFileSync(join(SHELL_DIR, 'RatesAdmin.tsx'), 'utf8')).toMatch(/'use client'/);
  });

  it('nothing in the admin rates feature is elTOQUE-specific, reads a secret, or holds SQL outside src/server/db', () => {
    const added = [...files(SHELL_DIR), ...files(join(root, 'src/app/api/admin/rates')), join(root, 'src/server/admin/rates-service.ts'), join(root, 'src/domain/rates/provider-health.ts')];
    for (const file of added) {
      const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(text, relative(root, file)).not.toMatch(/eltoque/i);
      expect(text, relative(root, file)).not.toMatch(/\bSELECT\s+[\w*,\s]+\s+FROM\b|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|node:sqlite|migrationExecutor/);
    }
  });
});
