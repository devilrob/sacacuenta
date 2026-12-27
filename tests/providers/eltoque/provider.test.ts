/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited, ProviderTimeout, ProviderUnavailable } from '../../../src/domain/rates/errors';
import { EltoqueClient, parseRetryAfter, type EltoqueClientOptions } from '../../../src/server/providers/eltoque';
import { CANARY_TOKEN, NOW, answer, describeError, fixtureJson, fixtureText, jsonResponse, makeClient, scriptedFetch } from './helpers';

const success = (init: ResponseInit = {}) => new Response(fixtureText('success.synthetic.json'), { status: 200, ...init });
const status = (code: number, headers: Record<string, string> = {}) => new Response(null, { status: code, headers });
const failure = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => expect.unreachable(), (error: unknown) => error);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('request', () => {
  it('is one GET to /v2/tasas with the bearer key, no query, no cache and no redirect following', async () => {
    const { fetchImpl, calls } = scriptedFetch(success());
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    expect((await makeClient(fetchImpl).get()).instruments).toHaveLength(9);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://tasas.eltoque.com/v2/tasas');
    expect(calls[0]?.init).toMatchObject({ method: 'GET', redirect: 'manual', cache: 'no-store', headers: { Authorization: `Bearer ${CANARY_TOKEN}`, Accept: 'application/json' } });
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('joins a base URL that has a path and a trailing slash', async () => {
    const { fetchImpl, calls } = scriptedFetch(success());
    await makeClient(fetchImpl, { baseUrl: 'https://proxy.example.test/eltoque/' }).get();
    expect(calls[0]?.url).toBe('https://proxy.example.test/eltoque/v2/tasas');
  });

  it('reads the clock only after the whole body has arrived', async () => {
    const events: string[] = [];
    const chunks = [fixtureText('success.synthetic.json').slice(0, 20), fixtureText('success.synthetic.json').slice(20)];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk !== undefined) return controller.enqueue(new TextEncoder().encode(chunk));
        events.push('end');
        return controller.close();
      },
    });
    const { get } = makeClient(scriptedFetch(async () => new Response(body)).fetchImpl, { clock: () => (events.push('clock'), NOW) });
    await get();
    expect(events).toEqual(['end', 'clock']);
  });
});

describe('answers that are never retried', () => {
  it.each([
    ['401', status(401), ProviderAuthFailed], ['403', status(403), ProviderAuthFailed], ['422 (malformed key)', status(422), ProviderAuthFailed],
    ['429', status(429, { 'Retry-After': '30' }), ProviderRateLimited], ['400', status(400), ProviderInvalidResponse], ['404', status(404), ProviderInvalidResponse],
    ['a redirect', status(302, { Location: 'https://x.example.test/' }), ProviderInvalidResponse], ['not JSON', new Response('<html>'), ProviderInvalidResponse],
    ['bad encoding', new Response(new Uint8Array([0xff, 0xfe, 0x7b])), ProviderInvalidResponse], ['an empty body', new Response(''), ProviderInvalidResponse],
    ['a wrong shape', jsonResponse(fixtureJson('malformed.synthetic.json')), ProviderInvalidResponse],
  ])('%s', async (_name, response, type) => {
    const { fetchImpl, calls } = scriptedFetch(response);
    const { get, sleeps } = makeClient(fetchImpl);
    expect(await failure(get(2))).toBeInstanceOf(type);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('caps the body, with or without Content-Length', async () => {
    expect(await failure(makeClient(scriptedFetch(success({ headers: { 'Content-Length': '999999' } })).fetchImpl, { maxBodyBytes: 5000 }).get())).toBeInstanceOf(ProviderInvalidResponse);
    expect(await failure(makeClient(scriptedFetch(success()).fetchImpl, { maxBodyBytes: 100 }).get())).toBeInstanceOf(ProviderInvalidResponse);
  });

  it('Retry-After: positive seconds, however long; zero, negative, dates and text are unknown', async () => {
    expect(['1', '30', '86400', '172800', '999999999', '99999999999999'].map(parseRetryAfter)).toEqual([1, 30, 86400, 172_800, 999_999_999, 999_999_999]);
    for (const header of [null, '', '0', '-3', '1.5', 'soon', 'Wed, 21 Oct 2026 07:28:00 GMT']) expect(parseRetryAfter(header)).toBeUndefined();
    expect(await failure(makeClient(scriptedFetch(status(429, { 'Retry-After': '30' })).fetchImpl).get())).toMatchObject({ retryAfter: 30 });
    expect(await failure(makeClient(scriptedFetch(status(429, { 'Retry-After': '-3' })).fetchImpl).get())).toMatchObject({ retryAfter: undefined });
  });
});

describe('controlled retries: no answer, timeouts and 5xx', () => {
  it.each([['5xx', status(503)], ['a network failure', new TypeError('fetch failed')]])('%s: the extra attempts wait longer each time, with jitter, and end as unavailable', async (_name, step) => {
    const { fetchImpl, calls } = scriptedFetch(step);
    const { get, sleeps } = makeClient(fetchImpl);
    expect(await failure(get(2))).toBeInstanceOf(ProviderUnavailable);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([375, 750]);
  });

  it('the wait is capped and stays between half and all of its ceiling', async () => {
    for (const [random, expected] of [[0, [250, 400, 400]], [0.999, [499, 799, 799]]] as const) {
      const { get, sleeps } = makeClient(scriptedFetch(status(500)).fetchImpl, { random: () => random, backoffMaxMs: 800 });
      await failure(get(3));
      expect(sleeps).toEqual(expected);
    }
  });

  it('recovers when a later attempt works, and 0 retries means one request', async () => {
    const recovering = scriptedFetch(status(502), success());
    expect((await makeClient(recovering.fetchImpl).get(2)).instruments).toHaveLength(9);
    expect(recovering.calls).toHaveLength(2);
    const single = scriptedFetch(status(502));
    await failure(makeClient(single.fetchImpl).get(0));
    expect(single.calls).toHaveLength(1);
  });

  it('a timeout covers the headers and the body, and is retried', async () => {
    vi.useFakeTimers();
    const silent = (call: { init: RequestInit }) => new Promise<Response>((_resolve, reject) => call.init.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError'))));
    const stalled = async (call: { init: RequestInit }) =>
      new Response(new ReadableStream({ start: (controller) => call.init.signal?.addEventListener('abort', () => controller.error(new DOMException('x', 'AbortError'))) }));
    for (const step of [silent, stalled]) {
      const { fetchImpl, calls } = scriptedFetch(step);
      const result = failure(makeClient(fetchImpl, { timeoutMs: 1000 }).get(2));
      await vi.advanceTimersByTimeAsync(3000);
      expect(await result).toBeInstanceOf(ProviderTimeout);
      expect(calls).toHaveLength(3);
    }
  });

  it('a cancelled call stops at once', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = scriptedFetch(async () => {
      controller.abort();
      throw new DOMException('x', 'AbortError');
    });
    expect(await failure(makeClient(fetchImpl).get(2, CANARY_TOKEN, controller.signal))).toBeInstanceOf(ProviderUnavailable);
    expect(await failure(makeClient(fetchImpl).get(2, CANARY_TOKEN, controller.signal))).toBeInstanceOf(ProviderUnavailable);
    expect(calls).toHaveLength(1);
  });
});

describe('a simulated API', () => {
  it('marks its answers as invented; the real one never does', async () => {
    expect((await makeClient(scriptedFetch(success()).fetchImpl, { simulated: true, baseUrl: 'https://127.0.0.1:41443' }).get()).isMock).toBe(true);
    expect((await makeClient(scriptedFetch(success()).fetchImpl).get()).isMock).toBeUndefined();
  });
});

describe('reported limits', () => {
  it('keeps the raw header values of the last answer, also of a refused one', async () => {
    const { client, get } = makeClient(scriptedFetch(success({ headers: { 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '59', 'X-RateLimit-Reset': '-4' } }), status(429, { 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '0' }), success()).fetchImpl);
    expect(client.quota()).toBeNull();
    await get();
    expect(client.quota()).toEqual({ limit: '60', remaining: '59', reset: '-4', readAt: NOW.toISOString() });
    await failure(get());
    expect(client.quota()).toEqual({ limit: '60', remaining: '0', reset: null, readAt: NOW.toISOString() });
    await get();
    expect(client.quota()?.remaining).toBe('0'); // an answer without the headers does not erase the last reading
  });

  it('ignores a value that is not a number', async () => {
    const { client, get } = makeClient(scriptedFetch(success({ headers: { 'X-RateLimit-Limit': '<script>' } })).fetchImpl);
    await get();
    expect(client.quota()).toBeNull();
  });
});

describe('configuration guards and secrecy', () => {
  it.each<[string, Partial<EltoqueClientOptions>]>([
    ['http', { baseUrl: 'http://tasas.eltoque.com' }], ['userinfo', { baseUrl: `https://user:${CANARY_TOKEN}@tasas.eltoque.com` }], ['a query', { baseUrl: 'https://tasas.eltoque.com?x=1' }],
    ['a fragment', { baseUrl: 'https://tasas.eltoque.com#x' }], ['a relative URL', { baseUrl: '/v2' }], ['a zero timeout', { timeoutMs: 0 }], ['a fractional wait', { backoffBaseMs: 1.5 }],
    ['a zero body cap', { maxBodyBytes: 0 }], ['no transport', { fetch: undefined as unknown as typeof fetch }],
  ])('refuses %s without echoing it', (_name, override) => {
    let caught: unknown;
    try {
      new EltoqueClient({ fetch: scriptedFetch(success()).fetchImpl, ...override });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect(describeError(caught)).not.toContain(CANARY_TOKEN);
  });

  it.each(['', `has space ${CANARY_TOKEN}`, `${CANARY_TOKEN}\n`])('a key that cannot be a header value sends nothing', async (token) => {
    const { fetchImpl, calls } = scriptedFetch(success());
    expect(await failure(makeClient(fetchImpl).get(2, token))).toBeInstanceOf(ProviderAuthFailed);
    expect(calls).toEqual([]);
  });

  it('the key reaches no error, result, serialized object or console on any path', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const echo = (code: number, headers: Record<string, string> = {}) => new Response(`{"echo":"${CANARY_TOKEN}"}`, { status: code, headers });
    const steps = [
      new Error(`hang up while sending Authorization: Bearer ${CANARY_TOKEN}`), echo(200), echo(401), echo(403), echo(422), echo(429, { 'Retry-After': '7' }), echo(503),
      echo(302, { Location: `https://x.example.test/?t=${CANARY_TOKEN}` }), jsonResponse(answer(undefined, { fecha: CANARY_TOKEN })),
    ];
    for (const step of steps) {
      const error = await failure(makeClient(scriptedFetch(step).fetchImpl).get(1));
      expect(error).toBeInstanceOf(Error);
      expect(describeError(error)).not.toContain(CANARY_TOKEN);
    }
    const { client, get } = makeClient(scriptedFetch(success()).fetchImpl);
    expect(JSON.stringify([await get(), client, client.quota()])).not.toContain(CANARY_TOKEN);
    expect(Object.keys(client)).toEqual(['id', 'apiVersion']);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
