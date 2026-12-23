/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createManualRateService } from '../../src/domain/rates/manual';
import type { ResolvedRate } from '../../src/domain/rates/resolver';
import { RATES_CONFIG_ROWS } from '../../src/server/config/rates';
import { closeDatabase, openDatabase } from '../../src/server/db/connection';
import { createManualRateRepository } from '../../src/server/db/manual-rate-repository';
import { runMigrations } from '../../src/server/db/migrate';
import { createProviderHealthRepository } from '../../src/server/db/provider-health-repository';
import { createRateSnapshotRepository } from '../../src/server/db/rate-repository';
import { ElToqueRateProvider } from '../../src/server/providers/eltoque';
import { composeRates } from '../../src/server/rates/http';

/**
 * elTOQUE as the primary provider of the accepted rate service.
 * Real SQLite repositories, the real `ElToqueRateProvider` over an injected fake transport, an injected clock: nothing sleeps,
 * nothing touches the network or a real credential (the token below is a visibly fake canary), and nothing probes a quota.
 */

const FAKE_TOKEN = 'test-only-not-a-secret-eltoque-integration-1f6a';
const OBSERVED = '2026-07-20T20:12:34.000Z'; // the synthetic sample's 16:12:34 read as America/Havana civil time
const T0 = '2026-07-20T21:00:00.000Z';
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
const root = fileURLToPath(new URL('../..', import.meta.url));
const SAMPLE = readFileSync(join(root, 'fixtures/eltoque/success.synthetic.json'), 'utf8');
const body = (usd: number, hour = 16) => JSON.stringify({ date: '2026-07-20', hour, minutes: 12, seconds: 34, tasas: { USD: usd, MLC: 222.22, ECU: 333.0 } });

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Step = Response | Error | (() => Promise<Response>);

/** A scripted transport: the last step repeats; every call is logged. Never reaches the network. */
function transport(...steps: Step[]) {
  const calls: Array<{ url: string; headers: HeadersInit | undefined }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), headers: init?.headers });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error('no scripted step');
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step();
    return step.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function harness(fetchImpl: typeof fetch, options: { maxRetries?: number; refreshMinIntervalSeconds?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-eltoque-integration-'));
  dirs.push(dir);
  const db = openDatabase({ dataDir: dir });
  runMigrations(db);
  let current = new Date(T0).getTime();
  const clock = { now: () => new Date(current) };
  const ids = { newId: () => randomUUID() };
  const sleeps: number[] = [];
  const provider = new ElToqueRateProvider({
    apiToken: FAKE_TOKEN,
    fetch: fetchImpl,
    random: () => 0,
    sleep: async (ms) => { sleeps.push(ms); },
    ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
  });
  const config = { ...CONFIG, ...(options.refreshMinIntervalSeconds === undefined ? {} : { refreshMinIntervalSeconds: options.refreshMinIntervalSeconds }) };
  const { service, provider: identity } = composeRates({ dataDir: dir, rateProvider: 'eltoque', config, clock, ids, provider });
  return {
    service,
    identity,
    snapshots: createRateSnapshotRepository(db),
    health: createProviderHealthRepository(db),
    manual: createManualRateService({ repository: createManualRateRepository(db), clock, ids }),
    advance: (seconds: number) => { current += seconds * 1000; },
    dir,
  };
}

const usd = (rates: readonly ResolvedRate[]) => rates.find((rate) => rate.code === 'USD');
const ok = (usdValue = 111) => new Response(body(usdValue), { status: 200 });
const unavailable = () => new Response(null, { status: 503 });

describe('Composition: elTOQUE selected through the single runtime composition point', () => {
  it('RATE_PROVIDER=eltoque composes the accepted provider from the validated config and the process fetch (stubbed here)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-eltoque-compose-'));
    dirs.push(dir);
    runMigrations(openDatabase({ dataDir: dir }));
    vi.stubEnv('ELTOQUE_API_TOKEN', FAKE_TOKEN);
    vi.stubEnv('ELTOQUE_BASE_URL', '');
    const { fetchImpl, calls } = transport(new Response(SAMPLE, { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);
    const { service, provider } = composeRates({ dataDir: dir, rateProvider: 'eltoque', config: CONFIG, clock: { now: () => new Date(T0) } });
    expect(provider).toEqual({ id: 'eltoque-rate-provider', kind: 'eltoque' });
    const rates = await service.getRates();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://tasas.eltoque.com/v1/trmi');
    expect(calls[0]?.headers).toEqual({ Authorization: `Bearer ${FAKE_TOKEN}`, Accept: 'application/json' });
    expect(usd(rates)).toEqual({ code: 'USD', status: 'FRESH', cupPerUnit: '111', observedAt: OBSERVED, ageSeconds: 2846, source: 'eltoque', isMock: false, isFallback: false });
  });

  it('an unconfigured credential fails closed with a constant message instead of degrading to another source', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-eltoque-compose-'));
    dirs.push(dir);
    runMigrations(openDatabase({ dataDir: dir }));
    vi.stubEnv('ELTOQUE_API_TOKEN', '');
    expect(() => composeRates({ dataDir: dir, rateProvider: 'eltoque', config: CONFIG })).toThrow('credential is not configured');
    expect(() => composeRates({ dataDir: dir, rateProvider: 'eltoque', config: CONFIG })).not.toThrow(/ELTOQUE_API_TOKEN/);
  });

  it('mock and manual keep their previous composition', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-eltoque-compose-'));
    dirs.push(dir);
    runMigrations(openDatabase({ dataDir: dir }));
    expect(composeRates({ dataDir: dir, rateProvider: 'mock', config: CONFIG }).provider?.kind).toBe('mock');
    expect(composeRates({ dataDir: dir, rateProvider: 'manual', config: CONFIG }).provider).toBeNull();
  });

  it('composition lives in one place: only src/server/rates/http.ts imports the provider, and the valuation consumer reuses it', () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });
    const importers = files(join(root, 'src'))
      .filter((file) => /from '[^']*providers\/eltoque'/.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(root.length));
    expect(importers).toEqual(['src/server/rates/http.ts']);
    expect(readFileSync(join(root, 'src/server/inventory/valuation-service.ts'), 'utf8')).toMatch(/composeRateService/);
  });
});

describe('Refresh, persistence and history', () => {
  it('a successful refresh persists one append-only snapshot set with source "eltoque", the provider observedAt and the validated rates', async () => {
    const t = transport(ok());
    const h = harness(t.fetchImpl);
    expect(h.identity).toEqual({ id: 'eltoque-rate-provider', kind: 'eltoque' });
    const rates = await h.service.getRates();
    expect(t.calls).toHaveLength(1);
    expect(usd(rates)).toMatchObject({ status: 'FRESH', cupPerUnit: '111', source: 'eltoque', isMock: false, isFallback: false, observedAt: OBSERVED });
    expect(rates.find((rate) => rate.code === 'MLC')).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null, source: null });
    const row = h.snapshots.latest('USD');
    expect(row).toMatchObject({ code: 'USD', cupPerUnit: '111', source: 'eltoque', isMock: false, observedAt: OBSERVED, fetchedAt: T0 });
    expect((h.snapshots.latestSet() ?? []).map((r) => [r.code, r.cupPerUnit, r.source]).sort()).toEqual([['USD', '111', 'eltoque']]);
    expect(rates.find((rate) => rate.code === 'EUR')?.status).toBe('UNAVAILABLE');
  });

  it('history is append-only: a later refresh adds a set and leaves the earlier rows byte-identical', async () => {
    const t = transport(ok(111), ok(790));
    const h = harness(t.fetchImpl);
    await h.service.getRates();
    const [first] = h.snapshots.history('USD');
    expect(first).toMatchObject({ cupPerUnit: '111', source: 'eltoque' });
    h.advance(300);
    await h.service.getRates();
    const after = h.snapshots.history('USD');
    expect(after.map((row) => row.cupPerUnit)).toEqual(['790', '111']);
    expect(after[1]).toEqual(first);
  });

  it('observedAt is the provider instant: a payload the provider rejects as later than fetchedAt persists nothing', async () => {
    const t = transport(new Response(body(111, 23), { status: 200 }));
    const h = harness(t.fetchImpl);
    const rates = await h.service.getRates();
    expect(usd(rates)?.status).toBe('UNAVAILABLE');
    expect(h.snapshots.history('USD')).toHaveLength(0);
    expect(h.health.summary('eltoque-rate-provider').lastFailure?.errorCategory).toBe('ProviderInvalidResponse');
  });
});

describe('Interval gating and single-flight (N=50, deterministic)', () => {
  it('50 concurrent reads share one refresh: exactly one upstream call, one persisted set, identical results', async () => {
    const gate = deferred<Response>();
    const t = transport(() => gate.promise);
    const h = harness(t.fetchImpl);
    const readers = Array.from({ length: 50 }, () => h.service.getRates());
    await Promise.resolve();
    expect(t.calls).toHaveLength(1);
    gate.resolve(ok());
    const results = await Promise.all(readers);
    expect(t.calls).toHaveLength(1);
    expect(new Set(results.map((rates) => JSON.stringify(rates))).size).toBe(1);
    expect(h.snapshots.history('USD')).toHaveLength(1);
    expect(h.health.summary('eltoque-rate-provider').lastSuccess).not.toBeNull();
  });

  it('within the interval no call is made; at exactly the interval one new refresh happens, again single-flight for 50 readers', async () => {
    const t = transport(ok(111), ok(780));
    const h = harness(t.fetchImpl);
    await h.service.getRates();
    h.advance(299);
    await Promise.all(Array.from({ length: 50 }, () => h.service.getRates()));
    expect(t.calls).toHaveLength(1);
    h.advance(1);
    await Promise.all(Array.from({ length: 50 }, () => h.service.getRates()));
    expect(t.calls).toHaveLength(2);
  });

  it('a failed refresh does not leave a rejected or stuck in-flight promise: the next due read refreshes and recovers', async () => {
    const t = transport(unavailable(), unavailable(), unavailable(), ok(777));
    const h = harness(t.fetchImpl);
    const readers = Array.from({ length: 50 }, () => h.service.getRates());
    await Promise.all(readers);
    expect(t.calls).toHaveLength(3); // one refresh = the provider's accepted bounded attempts (1 + 2 retries), shared by all 50
    expect(h.health.summary('eltoque-rate-provider').lastFailure?.errorCategory).toBe('ProviderUnavailable');
    h.advance(10);
    await h.service.getRates(); // still inside the 300 s interval: gated, no new call
    expect(t.calls).toHaveLength(3);
    h.advance(290);
    const recovered = await h.service.getRates();
    expect(t.calls).toHaveLength(4);
    expect(usd(recovered)).toMatchObject({ status: 'FRESH', cupPerUnit: '777', source: 'eltoque' });
    expect(h.health.summary('eltoque-rate-provider').lastSuccess?.outcome).toBe('SUCCESS');
  });
});

describe('Failure, fallback and provider health (semantics reused)', () => {
  it('failure with last-known data: the last-known snapshot is served as fallback, never FRESH, and nothing valid is overwritten', async () => {
    const t = transport(ok(111), unavailable());
    const h = harness(t.fetchImpl);
    await h.service.getRates();
    h.advance(300);
    const rates = await h.service.getRates();
    expect(usd(rates)).toMatchObject({ cupPerUnit: '111', source: 'eltoque', isFallback: true });
    expect(usd(rates)?.status).not.toBe('FRESH');
    expect(h.snapshots.history('USD').map((row) => row.cupPerUnit)).toEqual(['111']);
    expect(h.service.lastRefresh()).toMatchObject({ outcome: 'FAILURE', errorCategory: 'ProviderUnavailable' });
    expect(h.health.summary('eltoque-rate-provider')).toMatchObject({
      lastSuccess: { outcome: 'SUCCESS', errorCategory: null },
      lastFailure: { outcome: 'FAILURE', errorCategory: 'ProviderUnavailable' },
    });
  });

  it('failure with no last-known data but a manual FALLBACK: the manual entry is served and keeps its own source (never relabelled eltoque)', async () => {
    const t = transport(unavailable());
    const h = harness(t.fetchImpl);
    const entry = h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode: 'FALLBACK', reason: 'integration test', createdBy: 'admin:owner' });
    const rates = await h.service.getRates();
    expect(usd(rates)).toMatchObject({ cupPerUnit: '690.00', source: 'manual', isFallback: true, isMock: false, observedAt: entry.createdAt });
    expect(h.snapshots.history('USD')).toHaveLength(0);
  });

  it('with neither last-known data nor a manual entry the code is UNAVAILABLE, not invented', async () => {
    const t = transport(unavailable());
    const h = harness(t.fetchImpl);
    expect(usd(await h.service.getRates())?.status).toBe('UNAVAILABLE');
  });

  it('manual OVERRIDE still wins over a fresh elTOQUE quote', async () => {
    const t = transport(ok(111));
    const h = harness(t.fetchImpl);
    h.manual.create({ code: 'USD', cupPerUnit: '800.00', mode: 'OVERRIDE', reason: 'integration test', createdBy: 'admin:owner', expiresAt: '2026-07-21T21:00:00.000Z' });
    expect(usd(await h.service.getRates())).toMatchObject({ cupPerUnit: '800.00', source: 'manual' });
    expect(h.snapshots.latest('USD')).toMatchObject({ cupPerUnit: '111', source: 'eltoque' });
  });

  it.each([
    ['401', new Response(null, { status: 401 }), 'ProviderAuthFailed'],
    ['429 with Retry-After', new Response(null, { status: 429, headers: { 'Retry-After': '30' } }), 'ProviderRateLimited'],
    ['malformed body', new Response('{"date":"2026-07-20","hour":1,"minutes":1,"seconds":1,"tasas":"x"}', { status: 200 }), 'ProviderInvalidResponse'],
  ])('%s is recorded once, as its category only, with no retry loop and no extra throttling', async (_name, response, category) => {
    const t = transport(response);
    const h = harness(t.fetchImpl);
    await h.service.getRates();
    expect(t.calls).toHaveLength(1);
    expect(h.health.summary('eltoque-rate-provider').lastFailure).toMatchObject({ outcome: 'FAILURE', errorCategory: category });
    expect(JSON.stringify(h.health.summary('eltoque-rate-provider'))).not.toContain(FAKE_TOKEN);
    h.advance(299);
    await h.service.getRates();
    expect(t.calls).toHaveLength(1); // still gated by the interval only; a 429 Retry-After adds no wait of its own
  });

  it('rate-limit headers on a 200, including a negative Retry-After, drive nothing: the refresh succeeds and only the interval gates the next one', async () => {
    const t = transport(new Response(body(111), { status: 200, headers: { 'X-RateLimit-Limit': '10', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '1', 'Retry-After': '-5' } }), ok(776));
    const h = harness(t.fetchImpl);
    expect(usd(await h.service.getRates())).toMatchObject({ status: 'FRESH', cupPerUnit: '111' });
    h.advance(299);
    await h.service.getRates();
    expect(t.calls).toHaveLength(1);
    h.advance(1);
    expect(usd(await h.service.getRates())).toMatchObject({ status: 'FRESH', cupPerUnit: '776' });
    expect(t.calls).toHaveLength(2);
  });
});

describe('Quota compliance, shown numerically (baseline 60 requests/minute, 10 requests/second burst, per API key)', () => {
  const BASELINE_PER_MINUTE = 60;
  const BASELINE_BURST_PER_SECOND = 10;
  const interval = RATES_CONFIG_ROWS.find((row) => row.variable === 'RATES_REFRESH_MIN_INTERVAL_SECONDS');

  it('measures the real upstream requests of one refresh: 1 when it succeeds, at most 3 when the provider exhausts its accepted bounded retries', async () => {
    const good = transport(ok());
    await harness(good.fetchImpl).service.getRates();
    closeDatabase();
    const bad = transport(unavailable());
    await harness(bad.fetchImpl).service.getRates();
    closeDatabase();
    const rateLimited = transport(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }));
    await harness(rateLimited.fetchImpl).service.getRates();
    expect(good.calls).toHaveLength(1);
    expect(bad.calls).toHaveLength(3);
    expect(rateLimited.calls).toHaveLength(1);
  });

  it('the configured floor (10 s) and default (300 s) both stay under the baseline, whatever the refresh costs (success 1, worst case 3)', () => {
    expect(interval).toBeDefined();
    const worstRequestsPerRefresh = 3;
    for (const seconds of [interval!.min, interval!.defaultValue]) {
      const perMinuteSuccess = (1 * 60) / seconds;
      const perMinuteWorst = (worstRequestsPerRefresh * 60) / seconds;
      expect(perMinuteSuccess).toBeLessThanOrEqual(BASELINE_PER_MINUTE);
      expect(perMinuteWorst).toBeLessThanOrEqual(BASELINE_PER_MINUTE);
    }
    expect((1 * 60) / interval!.min).toBe(6);
    expect((worstRequestsPerRefresh * 60) / interval!.min).toBe(18);
    expect((1 * 60) / interval!.defaultValue).toBe(0.2);
    // The burst bound. Refreshes never overlap (single-flight: the next one starts only after the in-flight one ended and at least
    // one interval after the previous start), each costs at most 3 requests, and the provider's jittered backoff may be ~0, so
    // even the tail of one refresh plus a whole following refresh inside the same second is at most 3 + 3 requests.
    expect(worstRequestsPerRefresh).toBeLessThanOrEqual(BASELINE_BURST_PER_SECOND);
    expect(2 * worstRequestsPerRefresh).toBeLessThanOrEqual(BASELINE_BURST_PER_SECOND);
  });

  it('under the minimum interval, 50 concurrent readers across 6 consecutive intervals make at most one refresh per interval', async () => {
    const t = transport(ok());
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: interval!.min });
    for (let step = 0; step < 6; step += 1) {
      await Promise.all(Array.from({ length: 50 }, () => h.service.getRates()));
      h.advance(interval!.min);
    }
    expect(t.calls).toHaveLength(6); // 6 per 60 s with 1 request each, versus the 60/minute baseline
    expect(t.calls.length).toBeLessThanOrEqual(BASELINE_PER_MINUTE);
  });

  it('every call goes to the documented host only: nothing probes, bursts or reaches another URL', async () => {
    const t = transport(unavailable());
    const h = harness(t.fetchImpl);
    await Promise.all(Array.from({ length: 50 }, () => h.service.getRates()));
    expect(new Set(t.calls.map((call) => call.url))).toEqual(new Set(['https://tasas.eltoque.com/v1/trmi']));
    expect(t.calls.length).toBeLessThanOrEqual(3);
  });
});

describe('a 429 Retry-After is honored before the next provider invocation', () => {
  const limited = (retryAfter?: number) => new Response(null, { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) } });
  /** Reads once and returns how many upstream (transport) calls have happened so far. */
  const read = async (h: ReturnType<typeof harness>, t: ReturnType<typeof transport>) => {
    await h.service.getRates();
    return t.calls.length;
  };

  it.each([[30], [45], [12]])('Retry-After %i s longer than the 10 s interval: no provider call at +10 s or +20 s, and none before the deadline', async (retryAfter) => {
    const t = transport(limited(retryAfter), ok(777));
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    expect(await read(h, t)).toBe(1); // t=0: the 429
    h.advance(10);
    expect(await read(h, t)).toBe(1); // t=10: the interval alone would allow it; the 429 forbids it
    if (retryAfter > 20) {
      h.advance(10);
      expect(await read(h, t)).toBe(1); // t=20
    }
    h.advance(retryAfter - 1 - (retryAfter > 20 ? 20 : 10));
    expect(await read(h, t)).toBe(1); // one second before the deadline
    h.advance(1);
    expect(await read(h, t)).toBe(2); // exactly at the deadline: allowed, no extra tick
    expect(usd(await h.service.getRates())).toMatchObject({ status: 'FRESH', cupPerUnit: '777', source: 'eltoque' });
  });

  it('Retry-After shorter than the interval does not shorten it (30 s interval, 10 s Retry-After)', async () => {
    const t = transport(limited(10), ok());
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 30 });
    expect(await read(h, t)).toBe(1);
    h.advance(10);
    expect(await read(h, t)).toBe(1);
    h.advance(19);
    expect(await read(h, t)).toBe(1);
    h.advance(1);
    expect(await read(h, t)).toBe(2);
  });

  it('Retry-After equal to the interval adds no double wait (30 s and 30 s)', async () => {
    const t = transport(limited(30), ok());
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 30 });
    expect(await read(h, t)).toBe(1);
    h.advance(29);
    expect(await read(h, t)).toBe(1);
    h.advance(1);
    expect(await read(h, t)).toBe(2);
    h.advance(29);
    expect(await read(h, t)).toBe(2); // normal interval again, no leftover cooldown
    h.advance(1);
    expect(await read(h, t)).toBe(3);
  });

  it('a missing Retry-After adds no cooldown: only the interval gates (the previous behavior)', async () => {
    const t = transport(limited(), ok());
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    expect(await read(h, t)).toBe(1);
    h.advance(9);
    expect(await read(h, t)).toBe(1);
    h.advance(1);
    expect(await read(h, t)).toBe(2);
  });

  it('reads blocked during the cooldown do not slide the deadline: 429 at t=0 with 30 s, reads at +10 and +20, allowed again at +30 (not +40 or +50)', async () => {
    const t = transport(limited(30), ok());
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    await read(h, t);
    h.advance(10);
    await Promise.all(Array.from({ length: 5 }, () => h.service.getRates()));
    h.advance(10);
    await Promise.all(Array.from({ length: 5 }, () => h.service.getRates()));
    expect(t.calls).toHaveLength(1);
    h.advance(10);
    await h.service.getRates();
    expect(t.calls).toHaveLength(2);
  });

  it('recovery: 429, many reads in the cooldown cost nothing, the next due refresh succeeds and persists, then the normal interval rules again', async () => {
    const t = transport(limited(30), ok(781));
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    await h.service.getRates();
    expect(h.health.summary('eltoque-rate-provider').lastFailure).toMatchObject({ errorCategory: 'ProviderRateLimited' });
    for (const step of [5, 5, 5, 5, 5]) {
      h.advance(step);
      await Promise.all(Array.from({ length: 10 }, () => h.service.getRates()));
    }
    expect(t.calls).toHaveLength(1); // t=25, still inside the 30 s cooldown
    h.advance(5);
    const recovered = await h.service.getRates();
    expect(t.calls).toHaveLength(2);
    expect(usd(recovered)).toMatchObject({ status: 'FRESH', cupPerUnit: '781', source: 'eltoque', isFallback: false });
    expect(h.snapshots.history('USD').map((row) => row.cupPerUnit)).toEqual(['781']);
    expect(h.health.summary('eltoque-rate-provider').lastSuccess).toMatchObject({ outcome: 'SUCCESS' });
    h.advance(9);
    await h.service.getRates();
    expect(t.calls).toHaveLength(2); // only the 10 s interval after the success; no stuck rate-limit state
    h.advance(1);
    await h.service.getRates();
    expect(t.calls).toHaveLength(3);
  });

  it('a second 429 sets a new cooldown from that failure and replaces the old deadline', async () => {
    const t = transport(limited(30), limited(20), ok());
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    await h.service.getRates(); // t=0, first 429 (30 s)
    h.advance(30);
    await h.service.getRates(); // t=30, allowed, second 429 (20 s)
    expect(t.calls).toHaveLength(2);
    h.advance(10);
    await h.service.getRates(); // t=40: the old deadline (30) has passed, the new one is 50
    h.advance(9);
    await h.service.getRates(); // t=49
    expect(t.calls).toHaveLength(2);
    h.advance(1);
    await h.service.getRates(); // t=50
    expect(t.calls).toHaveLength(3);
  });

  it('50 concurrent readers when the cooldown expires share exactly one refresh: one provider invocation, one upstream call', async () => {
    const gate = deferred<Response>();
    const t = transport(limited(30), () => gate.promise);
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    await h.service.getRates();
    h.advance(29);
    await Promise.all(Array.from({ length: 50 }, () => h.service.getRates()));
    expect(t.calls).toHaveLength(1);
    h.advance(1);
    const readers = Array.from({ length: 50 }, () => h.service.getRates());
    await Promise.resolve();
    expect(t.calls).toHaveLength(2);
    gate.resolve(ok(790));
    const results = await Promise.all(readers);
    expect(t.calls).toHaveLength(2);
    expect(new Set(results.map((rates) => JSON.stringify(rates))).size).toBe(1);
    expect(usd(results[0]!)).toMatchObject({ status: 'FRESH', cupPerUnit: '790' });
  });

  it('during the cooldown the last-known snapshot keeps being served as fallback, unchanged, with no new snapshot and no extra health row', async () => {
    const t = transport(ok(111), limited(30), ok(800));
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    await h.service.getRates(); // success
    h.advance(10);
    const first = usd(await h.service.getRates()); // 429 (30 s)
    expect(first).toMatchObject({ cupPerUnit: '111', source: 'eltoque', isFallback: true });
    expect(first?.status).not.toBe('FRESH');
    const failureAt = h.health.summary('eltoque-rate-provider').lastFailure?.at;
    const historyBefore = JSON.stringify(h.snapshots.history('USD'));
    for (const step of [10, 10]) {
      h.advance(step);
      const during = usd(await h.service.getRates());
      expect(during).toMatchObject({ cupPerUnit: '111', source: 'eltoque', isFallback: true });
      expect(during?.status).not.toBe('FRESH');
    }
    expect(t.calls).toHaveLength(2);
    expect(JSON.stringify(h.snapshots.history('USD'))).toBe(historyBefore);
    expect(h.health.summary('eltoque-rate-provider').lastFailure?.at).toBe(failureAt);
    expect(h.health.summary('eltoque-rate-provider').lastFailure?.errorCategory).toBe('ProviderRateLimited');
    h.advance(10);
    expect(usd(await h.service.getRates())).toMatchObject({ status: 'FRESH', cupPerUnit: '800' });
  });

  it('during the cooldown a manual FALLBACK keeps being served with its own source, and nothing is persisted as eltoque', async () => {
    const t = transport(limited(30), ok());
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    h.manual.create({ code: 'USD', cupPerUnit: '690.00', mode: 'FALLBACK', reason: 'integration test', createdBy: 'admin:owner' });
    await h.service.getRates();
    h.advance(10);
    expect(usd(await h.service.getRates())).toMatchObject({ cupPerUnit: '690.00', source: 'manual', isFallback: true });
    expect(t.calls).toHaveLength(1);
    expect(h.snapshots.history('USD')).toHaveLength(0);
  });

  it('quota consequence: over one minute of one read per second at a 10 s interval, a 30 s Retry-After lowers the upstream calls from 7 to 3', async () => {
    const t = transport(limited(30));
    const h = harness(t.fetchImpl, { refreshMinIntervalSeconds: 10 });
    for (let second = 0; second <= 60; second += 1) {
      await h.service.getRates();
      h.advance(1);
    }
    expect(t.calls).toHaveLength(3); // t=0, 30 and 60; the rejected behavior called at 0, 10, 20, 30, 40, 50 and 60 (7)
    expect(t.calls.length).toBeLessThan(7);
  });
});
