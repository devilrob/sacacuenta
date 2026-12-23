/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited, ProviderTimeout, ProviderUnavailable } from '../../../src/domain/rates/errors';
import { closeDatabase, openDatabase } from '../../../src/server/db/connection';
import { runMigrations } from '../../../src/server/db/migrate';
import { createProviderHealthRepository } from '../../../src/server/db/provider-health-repository';
import { createRateSnapshotRepository } from '../../../src/server/db/rate-repository';
import { ElToqueRateProvider } from '../../../src/server/providers/eltoque';
import { composeRates } from '../../../src/server/rates/http';
import { json, loopbackFetch, startStub, STUB_BASE_URL, syntheticBody, type Stub, type StubHandler } from './stub';

/**
 * Stub-server integration suite (ARC-RATE-1/7/8, ARC-SEC-1/3/4): the REAL `ElToqueRateProvider` and the
 * REAL rate service over SQLite exchange real HTTP with a local loopback stub (see ./stub.ts): success, malformed, 401, 429,
 * 5xx, timeout and slow. Nothing here reaches the network beyond 127.0.0.1, reads a real credential, or stores a live
 * response: the payloads are synthetic and the token is visibly fake (E-SEC-3) and doubles as the leak canary (E-SEC-4).
 */

const TOKEN = `test-only-not-a-secret-eltoque-p09t06-${randomUUID()}`;
const T0 = '2026-07-20T21:00:00.000Z';
const OBSERVED = '2026-07-20T20:12:34.000Z'; // the payload's 16:12:34 read as America/Havana civil time
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };

const stubs: Stub[] = [];
const dirs: string[] = [];
afterEach(async () => {
  closeDatabase();
  for (const stub of stubs.splice(0)) await stub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function stubWith(handler: StubHandler): Promise<Stub> {
  const stub = await startStub(TOKEN, handler);
  stubs.push(stub);
  return stub;
}

/** A provider wired to the stub; the backoff wait is injected (recorded, not slept) so retries cost no time. */
function providerFor(stub: Stub, options: { timeoutMs?: number; maxRetries?: number } = {}) {
  const sleeps: number[] = [];
  const provider = new ElToqueRateProvider({
    apiToken: TOKEN,
    fetch: loopbackFetch(stub),
    baseUrl: STUB_BASE_URL,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return { provider, sleeps };
}

const context = () => ({ now: new Date(T0), signal: new AbortController().signal });

/** Everything observable about a thrown value, to prove the canary never appears in it (ARC-SEC-4). */
function observable(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return JSON.stringify({ name: error.name, message: error.message, stack: error.stack, own: Object.fromEntries(Object.entries(error)) });
}

async function failureOf(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error('expected the provider to fail');
}

/** The rate service of the production composition over a migrated temporary database, driven by an injected clock. */
function chain(provider: ElToqueRateProvider) {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-eltoque-stub-'));
  dirs.push(dir);
  const db = openDatabase({ dataDir: dir });
  runMigrations(db);
  let current = new Date(T0).getTime();
  const { service } = composeRates({ dataDir: dir, rateProvider: 'eltoque', config: CONFIG, clock: { now: () => new Date(current) }, ids: { newId: () => randomUUID() }, provider });
  return {
    service,
    snapshots: createRateSnapshotRepository(db),
    health: createProviderHealthRepository(db),
    advance: (seconds: number) => {
      current += seconds * 1000;
    },
  };
}

describe('Stub integration: success (ARC-RATE-1/7, real HTTP exchange)', () => {
  it('one GET with the bearer credential returns the normalized quotes, source eltoque, observedAt the provider instant', async () => {
    const stub = await stubWith((_req, res) => json(res, 200, syntheticBody()));
    const { provider } = providerFor(stub);
    const set = await provider.getRates(context());
    expect(stub.requests).toEqual([{ method: 'GET', path: '/v1/trmi', authorized: true, accept: 'application/json' }]);
    expect(set.quotes.map((quote) => [quote.code, quote.cupPerUnit, quote.source, quote.isMock, quote.observedAt, quote.fetchedAt]).sort()).toEqual([
      ['USD', '111', 'eltoque', false, OBSERVED, T0],
    ]);
  });

  it('end to end: the rate service fetches over the stub, persists one eltoque snapshot set and serves FRESH rates', async () => {
    const stub = await stubWith((_req, res) => json(res, 200, syntheticBody()));
    const h = chain(providerFor(stub).provider);
    const rates = await h.service.getRates();
    expect(stub.requests).toHaveLength(1);
    expect(rates.find((rate) => rate.code === 'USD')).toMatchObject({ status: 'FRESH', cupPerUnit: '111', source: 'eltoque', isMock: false, isFallback: false, observedAt: OBSERVED });
    expect(h.snapshots.latest('USD')).toMatchObject({ cupPerUnit: '111', source: 'eltoque', isMock: false });
    expect(h.health.summary('eltoque-rate-provider').lastSuccess).not.toBeNull();
  });
});

describe('Stub integration: malformed (ARC-RATE-8: invalid data is never accepted silently)', () => {
  it.each([
    ['a JSON body of the wrong shape', '{"tasas":"not-an-object"}'],
    ['a body that is not JSON', '<html>not json</html>'],
    ['a 200 with an empty body', ''],
    ['a rate that is not a positive number', JSON.stringify({ date: '2026-07-20', hour: 16, minutes: 12, seconds: 34, tasas: { USD: -5 } })],
    ['a timestamp that is not a real civil time', JSON.stringify({ date: '2026-13-45', hour: 99, minutes: 12, seconds: 34, tasas: { USD: 111 } })],
  ])('%s → ProviderInvalidResponse, not retried, nothing stored, no secret in the error', async (_name, body) => {
    const stub = await stubWith((_req, res) => json(res, 200, body));
    const { provider } = providerFor(stub);
    const error = await failureOf(() => provider.getRates(context()));
    expect(error).toBeInstanceOf(ProviderInvalidResponse);
    expect(stub.requests).toHaveLength(1);
    expect(observable(error)).not.toContain(TOKEN);
  });

  it('end to end: a malformed payload persists nothing and the service reports the category only', async () => {
    const stub = await stubWith((_req, res) => json(res, 200, '{"tasas":"x"}'));
    const h = chain(providerFor(stub).provider);
    const rates = await h.service.getRates();
    expect(rates.every((rate) => rate.status === 'UNAVAILABLE')).toBe(true);
    expect(h.snapshots.history('USD')).toHaveLength(0);
    expect(h.health.summary('eltoque-rate-provider').lastFailure?.errorCategory).toBe('ProviderInvalidResponse');
  });
});

describe('Stub integration: HTTP 401 (ARC-SEC-4)', () => {
  it('401 → ProviderAuthFailed: not retried, the fake credential appears in no error detail', async () => {
    const stub = await stubWith((_req, res) => json(res, 401, '{"error":"unauthorized"}'));
    const { provider, sleeps } = providerFor(stub);
    const error = await failureOf(() => provider.getRates(context()));
    expect(error).toBeInstanceOf(ProviderAuthFailed);
    expect(stub.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(stub.requests[0]?.authorized).toBe(true); // the stub saw the credential, as a server would
    expect(observable(error)).not.toContain(TOKEN);
  });

  it('end to end: the service degrades to UNAVAILABLE and records the category only (no body, no credential)', async () => {
    const stub = await stubWith((_req, res) => json(res, 401, '{"error":"unauthorized"}'));
    const h = chain(providerFor(stub).provider);
    expect((await h.service.getRates()).every((rate) => rate.status === 'UNAVAILABLE')).toBe(true);
    const failure = h.health.summary('eltoque-rate-provider').lastFailure;
    expect(failure?.errorCategory).toBe('ProviderAuthFailed');
    expect(JSON.stringify(failure)).not.toContain(TOKEN);
  });
});

describe('Stub integration: HTTP 429 (ARC-RATE-7: no retry; Retry-After honoured as data)', () => {
  it('429 with delta-seconds → ProviderRateLimited carrying the seconds, exactly one request, no backoff wait', async () => {
    const stub = await stubWith((_req, res) => json(res, 429, '{"error":"too many"}', { 'retry-after': '7' }));
    const { provider, sleeps } = providerFor(stub);
    const error = await failureOf(() => provider.getRates(context()));
    expect(error).toBeInstanceOf(ProviderRateLimited);
    expect((error as ProviderRateLimited).retryAfter).toBe(7);
    expect(stub.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it.each([['an HTTP date', 'Wed, 21 Oct 2026 07:28:00 GMT'], ['garbage', 'soon'], ['absent', null]])('429 with Retry-After %s → unknown (undefined), never guessed', async (_name, header) => {
    const stub = await stubWith((_req, res) => json(res, 429, '{}', header === null ? {} : { 'retry-after': header }));
    const error = await failureOf(() => providerFor(stub).provider.getRates(context()));
    expect(error).toBeInstanceOf(ProviderRateLimited);
    expect((error as ProviderRateLimited).retryAfter).toBeUndefined();
  });

  it('end to end: after a 429 the service makes no further upstream call within the Retry-After window (quota respected)', async () => {
    const stub = await stubWith((_req, res, call) => (call === 1 ? json(res, 429, '{}', { 'retry-after': '600' }) : json(res, 200, syntheticBody())));
    const h = chain(providerFor(stub).provider);
    await h.service.getRates();
    expect(stub.requests).toHaveLength(1);
    h.advance(400); // past the 300 s refresh interval but inside the 600 s Retry-After
    await h.service.getRates();
    expect(stub.requests).toHaveLength(1);
    h.advance(300); // 700 s after the 429: both the interval and the Retry-After have elapsed
    const rates = await h.service.getRates();
    expect(stub.requests).toHaveLength(2);
    expect(rates.find((rate) => rate.code === 'USD')?.cupPerUnit).toBe('111');
  });
});

describe('Stub integration: HTTP 5xx (retried a bounded number of times, then ProviderUnavailable)', () => {
  it('503 on every attempt → 1 + maxRetries requests with jittered backoff waits, then ProviderUnavailable', async () => {
    const stub = await stubWith((_req, res) => json(res, 503, '{"error":"down"}'));
    const { provider, sleeps } = providerFor(stub, { maxRetries: 2 });
    const error = await failureOf(() => provider.getRates(context()));
    expect(error).toBeInstanceOf(ProviderUnavailable);
    expect(stub.requests).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(observable(error)).not.toContain(TOKEN);
  });

  it('500 then a good answer → recovers on the retry (two requests)', async () => {
    const stub = await stubWith((_req, res, call) => (call === 1 ? json(res, 500, '{}') : json(res, 200, syntheticBody())));
    const { provider } = providerFor(stub, { maxRetries: 2 });
    const set = await provider.getRates(context());
    expect(stub.requests).toHaveLength(2);
    expect(set.quotes.length).toBeGreaterThan(0);
  });

  it('end to end: with last-known data a failing upstream is served as STALE fallback, never FRESH', async () => {
    const stub = await stubWith((_req, res, call) => (call === 1 ? json(res, 200, syntheticBody()) : json(res, 503, '{}')));
    const h = chain(providerFor(stub, { maxRetries: 0 }).provider);
    await h.service.getRates();
    h.advance(21600 + 300); // beyond the fresh window and the refresh interval
    const usd = (await h.service.getRates()).find((rate) => rate.code === 'USD');
    expect(stub.requests).toHaveLength(2);
    expect(usd).toMatchObject({ status: 'STALE', isFallback: true, cupPerUnit: '111', source: 'eltoque' });
    expect(h.health.summary('eltoque-rate-provider').lastFailure?.errorCategory).toBe('ProviderUnavailable');
  });
});

describe('Stub integration: timeout (a server that does not answer within the per-attempt limit)', () => {
  it('no response at all → ProviderTimeout after the retries, measured on the real socket', async () => {
    const stub = await stubWith(() => {
      /* accepts the request and never answers */
    });
    const { provider } = providerFor(stub, { timeoutMs: 150, maxRetries: 1 });
    const started = Date.now();
    const error = await failureOf(() => provider.getRates(context()));
    expect(error).toBeInstanceOf(ProviderTimeout);
    expect(stub.requests).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(observable(error)).not.toContain(TOKEN);
  });

  it('headers sent but the body stalls forever → ProviderTimeout (the limit covers the body too)', async () => {
    const stub = await stubWith((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"date":"2026-07-20",');
    });
    const error = await failureOf(() => providerFor(stub, { timeoutMs: 150, maxRetries: 0 }).provider.getRates(context()));
    expect(error).toBeInstanceOf(ProviderTimeout);
    expect(stub.requests).toHaveLength(1);
  });

  it('end to end: a timing-out upstream degrades to UNAVAILABLE with the category only', async () => {
    const stub = await stubWith(() => undefined);
    const h = chain(providerFor(stub, { timeoutMs: 100, maxRetries: 0 }).provider);
    expect((await h.service.getRates()).every((rate) => rate.status === 'UNAVAILABLE')).toBe(true);
    expect(h.health.summary('eltoque-rate-provider').lastFailure?.errorCategory).toBe('ProviderTimeout');
  });
});

describe('Stub integration: slow (late but inside the limit: NOT a timeout)', () => {
  it('slow headers: the answer arrives after 300 ms with a 3000 ms limit → success on the first attempt', async () => {
    const stub = await stubWith((_req, res) => {
      setTimeout(() => json(res, 200, syntheticBody()), 300);
    });
    const started = Date.now();
    const set = await providerFor(stub, { timeoutMs: 3000, maxRetries: 0 }).provider.getRates(context());
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(stub.requests).toHaveLength(1);
    expect(set.quotes.map((quote) => quote.code).sort()).toEqual(['USD']);
  });

  it('slow body: the payload trickles in over several chunks inside the limit → success, one request', async () => {
    const body = syntheticBody();
    const stub = await stubWith((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const third = Math.ceil(body.length / 3);
      const chunks = [body.slice(0, third), body.slice(third, 2 * third), body.slice(2 * third)];
      chunks.forEach((chunk, index) => {
        setTimeout(() => (index === chunks.length - 1 ? res.end(chunk) : res.write(chunk)), 100 * (index + 1));
      });
    });
    const set = await providerFor(stub, { timeoutMs: 3000, maxRetries: 0 }).provider.getRates(context());
    expect(stub.requests).toHaveLength(1);
    expect(set.quotes.find((quote) => quote.code === 'USD')?.cupPerUnit).toBe('111');
  });
});

describe('Isolation: nothing leaves the machine and no credential or payload is kept (ARC-SEC-1)', () => {
  it('the transport only ever targets the stub name; a foreign host is refused before any request exists', async () => {
    const stub = await stubWith((_req, res) => json(res, 200, syntheticBody()));
    await providerFor(stub).provider.getRates(context());
    expect(new Set(stub.targets)).toEqual(new Set(['eltoque-stub.invalid']));
    expect(stub.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await expect(loopbackFetch(stub)('https://tasas.eltoque.com/v1/trmi')).rejects.toThrow('blocked');
    expect(stub.requests).toHaveLength(1); // the refused call never reached the stub
  });

  it('the provider still demands an https base URL: the stub does not weaken it', () => {
    expect(() => new ElToqueRateProvider({ apiToken: TOKEN, fetch: globalThis.fetch, baseUrl: 'http://127.0.0.1:1' })).toThrow('https');
  });
});
