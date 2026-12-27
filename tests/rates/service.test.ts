/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProviderAuthFailed,
  ProviderInvalidResponse,
  ProviderRateLimited,
  ProviderTimeout,
  ProviderUnavailable,
} from '../../src/domain/rates/errors';
import { createManualRateService, type ManualRateService } from '../../src/domain/rates/manual';
import type { RateQuote, RateSet } from '../../src/domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext } from '../../src/domain/rates/provider';
import type { RateSnapshotRepository } from '../../src/domain/rates/repository';
import { ConfigError, loadConfig, readRatesConfig } from '../../src/server/config';
import { closeDatabase, openDatabase } from '../../src/server/db/connection';
import { createManualRateRepository } from '../../src/server/db/manual-rate-repository';
import { runMigrations } from '../../src/server/db/migrate';
import { createRateSnapshotRepository } from '../../src/server/db/rate-repository';
import { MockRateProvider, type MockRateFixture } from '../../src/server/providers/mock';
import type { ResolvedRate } from '../../src/domain/rates/resolver';
import { createRateService, providerErrorCategory, type RateService } from '../../src/server/rates/service';

/**
 * Rate service (ARC-RATE-4/6/9/10/11, ARC-STACK-3): on-demand refresh with single-flight and a minimum refresh
 * interval, persistence of successful fetches in the append-only `rate_snapshots`, provider failure degrading instead of
 * throwing, and manual OVERRIDE/FALLBACK integration. Real SQLite repositories, fake providers, and an injected clock:
 * nothing sleeps or reads wall-clock time. Also the rate configuration (CFG-X6).
 */

const T0 = '2026-09-23T12:00:00.000Z';
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
const fixture = JSON.parse(readFileSync(new URL('../../fixtures/rates/mock-rates.dev.json', import.meta.url), 'utf8')) as MockRateFixture;

const dirs: string[] = [];
afterEach(() => {
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A controllable fetched provider: scripted results per call, and a call log. */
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

function usd(cupPerUnit: string, observedAt: string, overrides: Partial<RateQuote> = {}): RateQuote {
  return { code: 'USD', cupPerUnit, observedAt, fetchedAt: observedAt, source: 'mock', isMock: true, ...overrides };
}

interface Harness {
  readonly service: RateService;
  readonly provider: ScriptedProvider;
  readonly snapshots: RateSnapshotRepository;
  readonly manual: ManualRateService;
  /** Moves the injected clock forward by whole seconds. */
  advance(seconds: number): void;
  now(): Date;
}

function harness(options: { provider?: ExchangeRateProvider | null; snapshots?: RateSnapshotRepository } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-rates-service-'));
  dirs.push(dir);
  const db = openDatabase({ dataDir: dir });
  runMigrations(db);
  let current = new Date(T0).getTime();
  const clock = { now: () => new Date(current) };
  const ids = { newId: () => randomUUID() };
  const provider = new ScriptedProvider();
  const snapshots = options.snapshots ?? createRateSnapshotRepository(db);
  const manual = createManualRateService({ repository: createManualRateRepository(db), clock, ids });
  const service = createRateService({
    provider: options.provider === undefined ? provider : options.provider,
    snapshots,
    manualRates: manual,
    config: CONFIG,
    clock,
    ids,
  });
  return { service, provider, snapshots, manual, advance: (seconds) => { current += seconds * 1000; }, now: () => new Date(current) };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const byCode = (rates: readonly ResolvedRate[], code: string): ResolvedRate | undefined => rates.find((rate) => rate.code === code);

describe('refresh on demand and persistence (ARC-RATE-6)', () => {
  it('the first read fetches, persists the validated set append-only, and resolves the fresh provider quote', async () => {
    const h = harness();
    const rates = await h.service.getRates();
    expect(h.provider.calls).toHaveLength(1);
    expect(h.provider.calls[0]!.now.toISOString()).toBe(T0);
    expect(byCode(rates, 'USD')).toEqual({
      code: 'USD', status: 'FRESH', cupPerUnit: '710.00', observedAt: T0, ageSeconds: 0, freshness: 'FRESH', source: 'mock', isMock: true, isFallback: false,
    });
    expect(byCode(rates, 'EUR')?.status).toBe('UNAVAILABLE');
    const stored = h.snapshots.latestSet();
    expect(stored?.map((row) => [row.code, row.cupPerUnit, row.observedAt, row.source, row.isMock, row.createdAt])).toEqual([['USD', '710.00', T0, 'mock', true, T0]]);
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: T0, outcome: 'SUCCESS', errorCategory: null });
  });

  it('resolves every quotable registry code in registry order (CUP is never quoted)', async () => {
    const rates = await harness().service.getRates();
    expect(rates.map((rate) => rate.code)).toEqual(['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']);
  });

  it('with the deterministic MockRateProvider fixture every code is FRESH mock data, persisted verbatim', async () => {
    const h = harness({ provider: new MockRateProvider(fixture) });
    const rates = await h.service.getRates();
    expect(rates.every((rate) => rate.status === 'FRESH' && rate.isMock && rate.source === 'mock' && !rate.isFallback)).toBe(true);
    for (const [code, value] of Object.entries(fixture.rates)) {
      expect(byCode(rates, code)?.cupPerUnit).toBe(value);
      expect(h.snapshots.latest(code as 'USD')?.cupPerUnit).toBe(value);
    }
  });

  it('every successful refresh appends a new snapshot set; history keeps the older sets', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(300);
    h.provider.next = async (context) => ({ quotes: [usd('720.00', context.now.toISOString())] });
    const rates = await h.service.getRates();
    expect(byCode(rates, 'USD')?.cupPerUnit).toBe('720.00');
    expect(h.snapshots.history('USD').map((row) => row.cupPerUnit)).toEqual(['720.00', '710.00']);
  });

  it('getRate resolves one code through the same refresh path and rejects a non-quotable code', async () => {
    const h = harness();
    expect((await h.service.getRate('USD')).status).toBe('FRESH');
    expect(h.provider.calls).toHaveLength(1);
    await expect(h.service.getRate('CUP' as never)).rejects.toThrow(TypeError);
  });
});

describe('single-flight and minimum refresh interval', () => {
  it('N concurrent reads share one provider call and all see the same result', async () => {
    const h = harness();
    const pending = deferred<RateSet>();
    h.provider.next = () => pending.promise;
    const reads = Array.from({ length: 25 }, (_, index) => (index % 2 === 0 ? h.service.getRates() : h.service.getRate('USD')));
    expect(h.provider.calls).toHaveLength(1);
    pending.resolve({ quotes: [usd('711.00', T0)] });
    const results = await Promise.all(reads);
    expect(h.provider.calls).toHaveLength(1);
    for (const result of results) {
      const usdRate = Array.isArray(result) ? byCode(result, 'USD') : result;
      expect(usdRate).toMatchObject({ code: 'USD', cupPerUnit: '711.00', status: 'FRESH' });
    }
    expect(h.snapshots.history('USD')).toHaveLength(1);
  });

  it('within the interval no provider call is made; at exactly the interval a new refresh happens', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(299);
    await h.service.getRates();
    await h.service.getRate('USD');
    expect(h.provider.calls).toHaveLength(1);
    h.advance(1);
    await h.service.getRates();
    expect(h.provider.calls).toHaveLength(2);
    expect(h.provider.calls[1]!.now.toISOString()).toBe('2026-09-23T12:05:00.000Z');
  });

  it('the interval also throttles retries after a failure (no provider hammering)', async () => {
    const h = harness();
    h.provider.next = async () => { throw new ProviderUnavailable(); };
    await h.service.getRates();
    h.advance(120);
    await h.service.getRates();
    expect(h.provider.calls).toHaveLength(1);
    h.advance(180);
    h.provider.next = async (context) => ({ quotes: [usd('712.00', context.now.toISOString())] });
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'FRESH', cupPerUnit: '712.00' });
    expect(h.provider.calls).toHaveLength(2);
  });

  it('within the interval the last successful provider result keeps being used, and ages with the clock', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(250);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'FRESH', ageSeconds: 250, isFallback: false });
  });
});

describe('provider failure degrades, never throws (ARC-RATE-4/10)', () => {
  const failures: [string, () => unknown, string][] = [
    ['ProviderUnavailable', () => new ProviderUnavailable(), 'ProviderUnavailable'],
    ['ProviderTimeout', () => new ProviderTimeout(), 'ProviderTimeout'],
    ['ProviderAuthFailed', () => new ProviderAuthFailed(), 'ProviderAuthFailed'],
    ['ProviderRateLimited', () => new ProviderRateLimited(30), 'ProviderRateLimited'],
    ['ProviderInvalidResponse', () => new ProviderInvalidResponse(), 'ProviderInvalidResponse'],
    ['an unclassified error', () => new Error('boom'), 'ProviderUnavailable'],
  ];

  it.each(failures)('without last-known data: %s -> every code UNAVAILABLE, category recorded, nothing persisted', async (_name, make, category) => {
    const h = harness();
    h.provider.next = async () => { throw make(); };
    const rates = await h.service.getRates();
    expect(rates.every((rate) => rate.status === 'UNAVAILABLE' && rate.source === null)).toBe(true);
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: T0, outcome: 'FAILURE', errorCategory: category });
    expect(h.snapshots.latestSet()).toBeNull();
    expect(JSON.stringify(rates)).not.toContain(category);
  });

  it('an invalid provider response (bad decimal) is ProviderInvalidResponse and is not persisted', async () => {
    const h = harness();
    h.provider.next = async () => ({ quotes: [usd('0', T0)] });
    expect(byCode(await h.service.getRates(), 'USD')?.status).toBe('UNAVAILABLE');
    expect(h.service.lastRefresh()?.errorCategory).toBe('ProviderInvalidResponse');
    expect(h.snapshots.latestSet()).toBeNull();
  });

  // the port is typed, but a provider result is external data. A malformed result shape is an invalid
  // response, never "provider unavailable" (the TypeError it would cause while being read is not a provider-call failure).
  const malformedResults: [string, () => unknown][] = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['a string', () => 'USD 710.00'],
    ['{}', () => ({})],
    ['{ quotes: null }', () => ({ quotes: null })],
    ['{ quotes: undefined }', () => ({ quotes: undefined })],
    ['{ quotes: "not-an-array" }', () => ({ quotes: 'not-an-array' })],
    ['{ quotes: {} }', () => ({ quotes: {} })],
    ['{ quotes: [null] }', () => ({ quotes: [null] })],
    ['{ quotes: [undefined] }', () => ({ quotes: [undefined] })],
    ['{ quotes: [<hole>] } (sparse array)', () => ({ quotes: new Array(1) })],
    ['{ quotes: [42] }', () => ({ quotes: [42] })],
    ['{ quotes: [valid, null] }', () => ({ quotes: [usd('710.00', T0), null] })],
    ['a quote without cupPerUnit', () => ({ quotes: [{ code: 'USD', observedAt: T0, fetchedAt: T0, source: 'mock', isMock: true }] })],
    ['a numeric cupPerUnit', () => ({ quotes: [usd(710 as unknown as string, T0)] })],
    ['a non-UTC observedAt', () => ({ quotes: [usd('710.00', '2026-09-23 12:00:00')] })],
    ['an unsupported code', () => ({ quotes: [usd('710.00', T0, { code: 'XYZ' as 'USD' })] })],
    ['a string isMock', () => ({ quotes: [usd('710.00', T0, { isMock: 'true' as unknown as boolean })] })],
    ['a duplicate code', () => ({ quotes: [usd('710.00', T0), usd('711.00', T0)] })],
  ];

  it.each(malformedResults)('malformed provider result %s -> ProviderInvalidResponse, not thrown, nothing persisted, UNAVAILABLE', async (_name, make) => {
    const h = harness();
    h.provider.next = async () => make() as RateSet;
    const rates = await h.service.getRates();
    expect(rates.every((rate) => rate.status === 'UNAVAILABLE' && rate.source === null)).toBe(true);
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: T0, outcome: 'FAILURE', errorCategory: 'ProviderInvalidResponse' });
    expect(h.snapshots.latestSet()).toBeNull();
    expect(h.provider.calls).toHaveLength(1);
  });

  it('a malformed result after a success keeps the last-known snapshot (fallback) and appends no set', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(600);
    h.provider.next = async () => ({ quotes: [null] }) as unknown as RateSet;
    expect(byCode(await h.service.getRates(), 'USD')).toEqual({
      code: 'USD', status: 'STALE', cupPerUnit: '710.00', observedAt: T0, ageSeconds: 600, freshness: 'FRESH', source: 'mock', isMock: true, isFallback: true,
    });
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: '2026-09-23T12:10:00.000Z', outcome: 'FAILURE', errorCategory: 'ProviderInvalidResponse' });
    expect(h.snapshots.history('USD').map((row) => row.cupPerUnit)).toEqual(['710.00']);
    expect(h.provider.calls).toHaveLength(2);
  });

  it('a malformed result with an active FALLBACK and no last-known serves the FALLBACK', async () => {
    const h = harness();
    h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode: 'FALLBACK', reason: 'floor', createdBy: 'admin:owner' });
    h.provider.next = async () => null as unknown as RateSet;
    const rates = await h.service.getRates();
    expect(byCode(rates, 'USD')).toMatchObject({ cupPerUnit: '690.00', source: 'manual', isFallback: true, status: 'STALE' });
    expect(byCode(rates, 'EUR')?.status).toBe('UNAVAILABLE');
    expect(h.service.lastRefresh()?.errorCategory).toBe('ProviderInvalidResponse');
    expect(h.snapshots.latestSet()).toBeNull();
  });

  const thrownByCall: [string, string, () => unknown][] = [
    ['a TypeError', 'ProviderUnavailable', () => new TypeError('provider bug')],
    ['ProviderUnavailable', 'ProviderUnavailable', () => new ProviderUnavailable()],
    ['ProviderTimeout', 'ProviderTimeout', () => new ProviderTimeout()],
  ];

  it.each(thrownByCall)('%s thrown by the provider call itself is recorded as %s, not ProviderInvalidResponse', async (_name, category, make) => {
    const h = harness();
    h.provider.next = async () => { throw make(); };
    await h.service.getRates();
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: T0, outcome: 'FAILURE', errorCategory: category });
  });

  it('with last-known data: a later failure serves the last-known snapshot as fallback, never FRESH', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(600);
    h.provider.next = async () => { throw new ProviderTimeout(); };
    const usdRate = byCode(await h.service.getRates(), 'USD');
    expect(usdRate).toEqual({
      code: 'USD', status: 'STALE', cupPerUnit: '710.00', observedAt: T0, ageSeconds: 600, freshness: 'FRESH', source: 'mock', isMock: true, isFallback: true,
    });
    expect(h.service.lastRefresh()).toEqual({ attemptedAt: '2026-09-23T12:10:00.000Z', outcome: 'FAILURE', errorCategory: 'ProviderTimeout' });
    h.advance(3 * 86400);
    await h.service.getRates();
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'EXPIRED', isFallback: true });
  });

  it('a provider result that is not fresh is persisted but served from step 3 (fallback), not as FRESH', async () => {
    const h = harness();
    const old = new Date(new Date(T0).getTime() - 7 * 3600 * 1000).toISOString();
    h.provider.next = async () => ({ quotes: [usd('705.00', old)] });
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'STALE', cupPerUnit: '705.00', isFallback: true });
    expect(h.snapshots.latest('USD')?.observedAt).toBe(old);
  });

  it('a persistence error is not a provider failure: it propagates instead of being swallowed', async () => {
    const failing: RateSnapshotRepository = {
      appendSet: () => { throw new Error('disk full'); },
      latest: () => null,
      latestSet: () => null,
      history: () => [],
    };
    const h = harness({ snapshots: failing });
    await expect(h.service.getRates()).rejects.toThrow('disk full');
  });

  it('providerErrorCategory maps exactly the ARC-RATE-10 categories', () => {
    expect(providerErrorCategory(new ProviderRateLimited())).toBe('ProviderRateLimited');
    expect(providerErrorCategory(new TypeError('x'))).toBe('ProviderUnavailable');
    expect(providerErrorCategory('not an error')).toBe('ProviderUnavailable');
  });
});

describe('manual OVERRIDE / FALLBACK integration (ARC-RATE-11 activeFor)', () => {
  it('an active OVERRIDE beats a fresh provider quote; after revocation the provider quote is served again', async () => {
    const h = harness();
    const entry = h.manual.create({ code: 'USD', cupPerUnit: '800.00', mode: 'OVERRIDE', reason: 'Owner price', createdBy: 'admin:owner' });
    expect(byCode(await h.service.getRates(), 'USD')).toEqual({
      code: 'USD', status: 'FRESH', cupPerUnit: '800.00', observedAt: T0, ageSeconds: 0, freshness: 'FRESH', source: 'manual', isMock: false, isFallback: false,
    });
    h.manual.revoke(entry.id);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ cupPerUnit: '710.00', source: 'mock' });
  });

  it('an expired OVERRIDE no longer participates', async () => {
    const h = harness();
    h.manual.create({ code: 'USD', cupPerUnit: '800.00', mode: 'OVERRIDE', reason: 'short', createdBy: 'admin:owner', expiresAt: '2026-09-23T12:01:00.000Z' });
    expect(byCode(await h.service.getRates(), 'USD')?.source).toBe('manual');
    h.advance(60);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ source: 'mock', cupPerUnit: '710.00' });
  });

  it('a FALLBACK is not used while the provider quote is FRESH', async () => {
    const h = harness();
    h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode: 'FALLBACK', reason: 'floor', createdBy: 'admin:owner' });
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ cupPerUnit: '710.00', isFallback: false, status: 'FRESH' });
  });

  it('provider down: a FALLBACK newer than last-known wins; an older one loses to last-known', async () => {
    const h = harness();
    await h.service.getRates();
    h.advance(600);
    const fallback = h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode: 'FALLBACK', reason: 'newer floor', createdBy: 'admin:owner' });
    h.provider.next = async () => { throw new ProviderUnavailable(); };
    expect(byCode(await h.service.getRates(), 'USD')).toEqual({
      code: 'USD', status: 'STALE', cupPerUnit: '690.00', observedAt: fallback.createdAt, ageSeconds: 0, freshness: 'FRESH', source: 'manual', isMock: false, isFallback: true,
    });
    h.manual.revoke(fallback.id);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ cupPerUnit: '710.00', source: 'mock', isFallback: true });
  });

  const DAY = 86400;
  const outages: [string, (context: { now: Date }) => unknown][] = [
    ['no response', () => { throw new ProviderTimeout(); }],
    ['rejected key', () => { throw new ProviderAuthFailed(); }],
    ['request limit', () => { throw new ProviderRateLimited(30); }],
    ['invalid data', () => { throw new ProviderInvalidResponse(); }],
    ['currency missing from the answer', (context) => ({ quotes: [{ ...usd('810.00', context.now.toISOString()), code: 'EUR' }] })],
  ];
  it.each(outages)('%s: the last automatic rate until it expires, then the old manual FALLBACK, then the provider again', async (_name, answer) => {
    const h = harness();
    h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode: 'FALLBACK', reason: 'floor', createdBy: 'admin:owner' });
    h.advance(7 * DAY);
    const working = h.provider.next;
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'FRESH', source: 'mock', cupPerUnit: '710.00' });
    h.provider.next = async (context) => answer(context) as Awaited<ReturnType<typeof working>>;
    h.advance(2 * DAY);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'STALE', source: 'mock', cupPerUnit: '710.00', ageSeconds: 2 * DAY, isFallback: true });
    h.advance(1);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'STALE', source: 'manual', cupPerUnit: '690.00', ageSeconds: 9 * DAY + 1, isFallback: true });
    h.provider.next = working;
    h.advance(300);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'FRESH', source: 'mock', isFallback: false });
  });

  it.each(['OVERRIDE', 'FALLBACK'] as const)('a manual %s is served for 30 days without expiring; removal takes effect on the next read', async (mode) => {
    const h = harness({ provider: null });
    const entry = h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode, reason: 'permanent', createdBy: 'admin:owner' });
    h.advance(30 * DAY);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'STALE', source: 'manual', cupPerUnit: '690.00', ageSeconds: 30 * DAY });
    h.manual.revoke(entry.id);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null, source: null });
  });

  it.each(['OVERRIDE', 'FALLBACK'] as const)('a manual %s with an end date is served until the second before it and not from it on', async (mode) => {
    const h = harness({ provider: null });
    const expiresAt = new Date(Date.parse(T0) + 3 * DAY * 1000).toISOString();
    h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode, reason: 'limited', createdBy: 'admin:owner', expiresAt });
    h.advance(3 * DAY - 1);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'STALE', source: 'manual' });
    h.advance(1);
    expect(byCode(await h.service.getRates(), 'USD')).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null });
  });

  it('with no primary provider (manual operation) nothing is fetched and manual entries resolve', async () => {
    const h = harness({ provider: null });
    h.manual.create({ code: 'EUR', cupPerUnit: '810.00', mode: 'OVERRIDE', reason: 'manual mode', createdBy: 'admin:owner' });
    h.manual.create({ code: 'MLC', cupPerUnit: '448.09', mode: 'FALLBACK', reason: 'manual floor', createdBy: 'admin:owner' });
    const rates = await h.service.getRates();
    expect(byCode(rates, 'EUR')).toMatchObject({ status: 'FRESH', source: 'manual', isFallback: false });
    expect(byCode(rates, 'MLC')).toMatchObject({ status: 'STALE', source: 'manual', isFallback: true });
    expect(byCode(rates, 'USD')?.status).toBe('UNAVAILABLE');
    expect(h.service.lastRefresh()).toBeNull();
    expect(h.provider.calls).toHaveLength(0);
  });

  it('a manual provider cannot be the primary fetched provider (its quotes are not snapshots, ARC-ENT-5)', () => {
    const manualKind: ExchangeRateProvider = { id: 'manual-rate-provider:override', kind: 'manual', getRates: async () => ({ quotes: [] }) };
    expect(() => harness({ provider: manualKind })).toThrow('The primary rate provider must be a fetched provider');
  });

  it('is deterministic for identical state and time', async () => {
    const h = harness();
    h.manual.create({ code: 'CAD', cupPerUnit: '467.11', mode: 'FALLBACK', reason: 'cad', createdBy: 'admin:owner' });
    expect(await h.service.getRates()).toEqual(await h.service.getRates());
  });
});

describe('rates configuration (ARC-CFG-6/7 CFG-X6)', () => {
  const issuesOf = (env: Record<string, string>) => {
    try {
      loadConfig(env);
      return [];
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return (error as ConfigError).issues;
    }
  };

  it('defaults are the registry defaults and the reader returns typed numbers', () => {
    expect(readRatesConfig({})).toEqual({ freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 });
    expect(readRatesConfig({ RATES_FRESH_MAX_AGE_SECONDS: '3600', RATES_STALE_MAX_AGE_SECONDS: '7200', RATES_REFRESH_MIN_INTERVAL_SECONDS: '10' }))
      .toEqual({ freshMaxAgeSeconds: 3600, staleMaxAgeSeconds: 7200, refreshMinIntervalSeconds: 10 });
  });

  it('accepts the registry range boundaries', () => {
    const accepted: Record<string, string>[] = [
      { RATES_FRESH_MAX_AGE_SECONDS: '60', RATES_STALE_MAX_AGE_SECONDS: '61' },
      { RATES_FRESH_MAX_AGE_SECONDS: '86400', RATES_STALE_MAX_AGE_SECONDS: '2592000' },
      { RATES_REFRESH_MIN_INTERVAL_SECONDS: '10' },
      { RATES_REFRESH_MIN_INTERVAL_SECONDS: '3600' },
    ];
    for (const env of accepted) expect(issuesOf(env), JSON.stringify(env)).toEqual([]);
  });

  it.each([
    ['RATES_FRESH_MAX_AGE_SECONDS', '59', 'RATES_FRESH_MAX_AGE_SECONDS_RANGE'],
    ['RATES_FRESH_MAX_AGE_SECONDS', '86401', 'RATES_FRESH_MAX_AGE_SECONDS_RANGE'],
    ['RATES_FRESH_MAX_AGE_SECONDS', '', 'RATES_FRESH_MAX_AGE_SECONDS_DIGITS'],
    ['RATES_FRESH_MAX_AGE_SECONDS', '6h', 'RATES_FRESH_MAX_AGE_SECONDS_DIGITS'],
    ['RATES_STALE_MAX_AGE_SECONDS', '59', 'RATES_STALE_MAX_AGE_SECONDS_RANGE'],
    ['RATES_STALE_MAX_AGE_SECONDS', '2592001', 'RATES_STALE_MAX_AGE_SECONDS_RANGE'],
    ['RATES_STALE_MAX_AGE_SECONDS', '-1', 'RATES_STALE_MAX_AGE_SECONDS_DIGITS'],
    ['RATES_REFRESH_MIN_INTERVAL_SECONDS', '9', 'RATES_REFRESH_MIN_INTERVAL_SECONDS_RANGE'],
    ['RATES_REFRESH_MIN_INTERVAL_SECONDS', '3601', 'RATES_REFRESH_MIN_INTERVAL_SECONDS_RANGE'],
    ['RATES_REFRESH_MIN_INTERVAL_SECONDS', '1.5', 'RATES_REFRESH_MIN_INTERVAL_SECONDS_DIGITS'],
    ['RATES_REFRESH_MIN_INTERVAL_SECONDS', ' 300', 'RATES_REFRESH_MIN_INTERVAL_SECONDS_DIGITS'],
  ])('%s=%j is rejected at startup with %s', (variable, value, rule) => {
    expect(issuesOf({ [variable]: value })).toEqual([{ variable, rule }]);
  });

  it('CFG-X6: fresh must be strictly less than stale (passing and failing cases)', () => {
    expect(issuesOf({ RATES_FRESH_MAX_AGE_SECONDS: '3600', RATES_STALE_MAX_AGE_SECONDS: '3601' })).toEqual([]);
    expect(issuesOf({ RATES_FRESH_MAX_AGE_SECONDS: '3600', RATES_STALE_MAX_AGE_SECONDS: '3600' })).toEqual([{ variable: 'RATES_STALE_MAX_AGE_SECONDS', rule: 'CFG-X6' }]);
    expect(issuesOf({ RATES_FRESH_MAX_AGE_SECONDS: '7200', RATES_STALE_MAX_AGE_SECONDS: '3600' })).toEqual([{ variable: 'RATES_STALE_MAX_AGE_SECONDS', rule: 'CFG-X6' }]);
    // Default stale (172800) is above any valid fresh value, so a lone fresh value never trips CFG-X6.
    expect(issuesOf({ RATES_FRESH_MAX_AGE_SECONDS: '86400' })).toEqual([]);
  });

  it('CFG-X6 is evaluated only after per-variable rules pass (the per-variable issue is reported instead)', () => {
    expect(issuesOf({ RATES_FRESH_MAX_AGE_SECONDS: 'x', RATES_STALE_MAX_AGE_SECONDS: '60' })).toEqual([
      { variable: 'RATES_FRESH_MAX_AGE_SECONDS', rule: 'RATES_FRESH_MAX_AGE_SECONDS_DIGITS' },
    ]);
  });

  it('never echoes the rejected value (ARC-CFG-2 canary)', () => {
    const CANARY = 'CANARY-7f3a9c';
    for (const variable of ['RATES_FRESH_MAX_AGE_SECONDS', 'RATES_STALE_MAX_AGE_SECONDS', 'RATES_REFRESH_MIN_INTERVAL_SECONDS']) {
      let caught: unknown;
      try {
        loadConfig({ [variable]: CANARY });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect(String((caught as Error).message)).not.toContain(CANARY);
      expect(JSON.stringify((caught as ConfigError).issues)).not.toContain(CANARY);
    }
  });

  it('Design A: the general Config shape is unchanged; the rate values are read only through readRatesConfig', () => {
    expect(Object.keys(loadConfig({ RATES_FRESH_MAX_AGE_SECONDS: '3600' })).sort()).toEqual([
      'adsEnabled', 'appVersion', 'buildSha', 'buildTime', 'dataDir', 'logLevel', 'nodeEnv', 'port', 'rateProvider',
    ]);
  });
});
