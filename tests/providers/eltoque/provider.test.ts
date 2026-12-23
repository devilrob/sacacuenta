/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited, ProviderTimeout, ProviderUnavailable } from '../../../src/domain/rates/errors';
import type { ManualRate } from '../../../src/domain/rates/manual';
import type { RateQuote } from '../../../src/domain/rates/model';
import { ElToqueRateProvider, parseRetryAfter } from '../../../src/server/providers/eltoque';
import { selectExchangeRateProvider } from '../../../src/server/providers/registry';
import { createRateService, type RateServiceDependencies } from '../../../src/server/rates/service';
import { CANARY_TOKEN, NOW, context, describeError, fixtureJson, fixtureText, jsonResponse, makeProvider, scriptedFetch } from './helpers';

interface Descriptor { readonly status: number; readonly headers: Record<string, string>; readonly body?: unknown }
const descriptorResponse = (name: string): Response => {
  const d = fixtureJson<Descriptor>(name);
  return new Response(d.body === undefined ? null : JSON.stringify(d.body), { status: d.status, headers: d.headers });
};
const success = () => jsonResponse(fixtureText('success.synthetic.json'));

afterEach(() => {
  vi.useRealTimers();
});

describe('ElToqueRateProvider success path (ARC-RATE-1/2, CR-1…CR-8 contract tests over the fixtures)', () => {
  it('normalizes the synthetic success fixture: source eltoque, isMock false, provider timestamp as observedAt, injected now as fetchedAt', async () => {
    const { fetchImpl } = scriptedFetch(success());
    const { provider } = makeProvider({ fetch: fetchImpl });
    expect(provider.kind).toBe('eltoque');
    expect(provider.id).toBe('eltoque-rate-provider');
    const rates = await provider.getRates(context());
    expect(rates.quotes).toEqual([
      { code: 'USD', cupPerUnit: '111', observedAt: '2026-07-20T20:12:34.000Z', fetchedAt: NOW.toISOString(), source: 'eltoque', isMock: false },
    ]);
  });

  it('sends one GET to the contract endpoint with the Bearer credential, no query, no redirect following', async () => {
    const { fetchImpl, calls } = scriptedFetch(success());
    await makeProvider({ fetch: fetchImpl }).provider.getRates(context());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://tasas.eltoque.com/v1/trmi');
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.redirect).toBe('manual');
    expect(calls[0]?.init.headers).toEqual({ Authorization: `Bearer ${CANARY_TOKEN}`, Accept: 'application/json' });
    expect(calls[0]?.url).not.toContain('?');
    expect(calls[0]?.url).not.toContain(CANARY_TOKEN);
  });

  it('accepts the synthetic partial fixture and joins a base URL that has a path and a trailing slash', async () => {
    const { fetchImpl, calls } = scriptedFetch(jsonResponse(fixtureText('partial.synthetic.json')));
    const { provider } = makeProvider({ fetch: fetchImpl, baseUrl: 'https://proxy.example.test/api/' });
    expect((await provider.getRates(context())).quotes.map((q) => q.code)).toEqual(['USD']);
    expect(calls[0]?.url).toBe('https://proxy.example.test/api/v1/trmi');
  });

  it('uses only the injected transport (the global fetch is never called) and the injected clock', async () => {
    const globalFetch = vi.fn(() => { throw new Error('network access is forbidden'); });
    vi.stubGlobal('fetch', globalFetch);
    try {
      const { fetchImpl } = scriptedFetch(success());
      await makeProvider({ fetch: fetchImpl }).provider.getRates(context());
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('plugs into the provider registry by kind and the registry validates its output (ARC-LAYER-2)', async () => {
    const { fetchImpl } = scriptedFetch(success());
    const { provider } = makeProvider({ fetch: fetchImpl });
    const selected = selectExchangeRateProvider('eltoque', [provider]);
    expect(selected.kind).toBe('eltoque');
    expect((await selected.getRates(context())).quotes).toHaveLength(1);
    expect(() => selectExchangeRateProvider('eltoque', [])).toThrow(ProviderUnavailable);
  });
});

describe('Invalid responses (contract section 12: strict validation)', () => {
  it('maps the malformed fixture, non-JSON, oversized and badly encoded bodies to ProviderInvalidResponse without retrying', async () => {
    for (const response of [
      jsonResponse(fixtureText('malformed.synthetic.json')),
      jsonResponse('<html>not json</html>'),
      jsonResponse(''),
      new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), { status: 200 }),
    ]) {
      const { fetchImpl, calls } = scriptedFetch(response);
      await expect(makeProvider({ fetch: fetchImpl }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
      expect(calls).toHaveLength(1);
    }
  });

  it('caps the body: a large Content-Length and an over-long stream are rejected', async () => {
    const huge = 'x'.repeat(2048);
    const declared = jsonResponse('{}', { headers: { 'Content-Length': '999999' } });
    await expect(makeProvider({ fetch: scriptedFetch(declared).fetchImpl, maxBodyBytes: 1024 }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
    await expect(makeProvider({ fetch: scriptedFetch(jsonResponse(huge)).fetchImpl, maxBodyBytes: 1024 }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
  });

  it.each([
    ['USD zero', { date: '2026-07-20', hour: 1, minutes: 1, seconds: 1, tasas: { USD: 0 } }],
    ['USD negative', { date: '2026-07-20', hour: 1, minutes: 1, seconds: 1, tasas: { USD: -5 } }],
    ['USD string', { date: '2026-07-20', hour: 1, minutes: 1, seconds: 1, tasas: { USD: '111' } }],
    ['no supported key', { date: '2026-07-20', hour: 1, minutes: 1, seconds: 1, tasas: { ECU: 333 } }],
    ['bad clock', { date: '2026-07-20', hour: 99, minutes: 1, seconds: 1, tasas: { USD: 1 } }],
  ])('rejects %s', async (_name, body) => {
    await expect(makeProvider({ fetch: scriptedFetch(jsonResponse(body)).fetchImpl }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
  });

  it('a civil time in the DST gap, in the DST overlap, or later than fetchedAt is an invalid response, never adjusted or clamped', async () => {
    const body = (date: string, hour: number, minutes: number) => jsonResponse({ date, hour, minutes, seconds: 0, tasas: { USD: 111 } });
    for (const response of [body('2026-03-08', 0, 30), body('2026-11-01', 0, 30), body('2026-07-20', 17, 1)]) {
      const { fetchImpl, calls } = scriptedFetch(response);
      await expect(makeProvider({ fetch: fetchImpl }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
      expect(calls).toHaveLength(1);
    }
  });

  it('The synthetic sample is rejected for a fetchedAt before the payload time and accepted from 2026-07-20T20:12:34Z, keeping the provider instant', async () => {
    const early = scriptedFetch(success());
    await expect(makeProvider({ fetch: early.fetchImpl }).provider.getRates({ now: new Date('2026-07-20T20:08:00.000Z'), signal: new AbortController().signal })).rejects.toBeInstanceOf(ProviderInvalidResponse);
    for (const now of ['2026-07-20T20:12:34.000Z', '2026-07-20T21:00:00.000Z']) {
      const { fetchImpl } = scriptedFetch(success());
      const rates = await makeProvider({ fetch: fetchImpl }).provider.getRates({ now: new Date(now), signal: new AbortController().signal });
      expect(rates.quotes.map((q) => [q.observedAt, q.fetchedAt])).toEqual([['2026-07-20T20:12:34.000Z', now]]);
    }
  });

  it('treats unexpected statuses (400, 404, a 302 redirect) as invalid responses, never follows a redirect, never retries', async () => {
    for (const status of [400, 404, 302]) {
      const { fetchImpl, calls } = scriptedFetch(new Response(null, { status, headers: status === 302 ? { Location: 'https://elsewhere.example.test/' } : {} }));
      await expect(makeProvider({ fetch: fetchImpl }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
      expect(calls).toHaveLength(1);
    }
  });
});

describe('Authentication and quota (contract section 6, 7)', () => {
  it.each([['error-401.synthetic.json'], ['error-403.synthetic.json']])('%s → ProviderAuthFailed with no retry', async (name) => {
    const { fetchImpl, calls } = scriptedFetch(descriptorResponse(name));
    const { provider, sleeps } = makeProvider({ fetch: fetchImpl });
    await expect(provider.getRates(context())).rejects.toBeInstanceOf(ProviderAuthFailed);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('422 (documented as a token problem, not a date error) → ProviderAuthFailed with no retry', async () => {
    const { fetchImpl, calls } = scriptedFetch(new Response('{}', { status: 422 }));
    await expect(makeProvider({ fetch: fetchImpl }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderAuthFailed);
    expect(calls).toHaveLength(1);
  });

  it('429 honors Retry-After (seconds), surfaces ProviderRateLimited and is never retried', async () => {
    const { fetchImpl, calls } = scriptedFetch(descriptorResponse('error-429.synthetic.json'));
    const { provider, sleeps } = makeProvider({ fetch: fetchImpl });
    const error = await provider.getRates(context()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderRateLimited);
    expect((error as ProviderRateLimited).retryAfter).toBe(30);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('429 without a usable Retry-After reports it as unknown instead of guessing', async () => {
    for (const header of [undefined, 'Wed, 21 Oct 2026 07:28:00 GMT', '-1', '1.5', '', '99999999999', 'abc']) {
      const { fetchImpl } = scriptedFetch(new Response(null, { status: 429, headers: header === undefined ? {} : { 'Retry-After': header } }));
      const error = await makeProvider({ fetch: fetchImpl }).provider.getRates(context()).catch((e: unknown) => e);
      expect(error, String(header)).toBeInstanceOf(ProviderRateLimited);
      expect((error as ProviderRateLimited).retryAfter, String(header)).toBeUndefined();
    }
    expect(parseRetryAfter('0')).toBe(0);
    expect(parseRetryAfter('120')).toBe(120);
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe('Bounded retries: only timeouts and 5xx, with jitter (fake timers, injected sleep and random)', () => {
  it('5xx is retried up to maxRetries with exponential full jitter, then ProviderUnavailable', async () => {
    const { fetchImpl, calls } = scriptedFetch(descriptorResponse('error-5xx.synthetic.json'));
    const { provider, sleeps } = makeProvider({ fetch: fetchImpl, random: () => 0.5 });
    await expect(provider.getRates(context())).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it('the jitter ceiling is capped by backoffMaxMs and scaled by the injected random', async () => {
    const { fetchImpl, calls } = scriptedFetch(new Response(null, { status: 503 }));
    const { provider, sleeps } = makeProvider({ fetch: fetchImpl, maxRetries: 4, backoffBaseMs: 1000, backoffMaxMs: 2500, random: () => 0.999 });
    await expect(provider.getRates(context())).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(calls).toHaveLength(5);
    expect(sleeps).toEqual([999, 1998, 2497, 2497]);
  });

  it('recovers when a later attempt succeeds', async () => {
    const { fetchImpl, calls } = scriptedFetch(new Response(null, { status: 500 }), new Response(null, { status: 502 }), success());
    const { provider } = makeProvider({ fetch: fetchImpl });
    expect((await provider.getRates(context())).quotes).toHaveLength(1);
    expect(calls).toHaveLength(3);
  });

  it('maxRetries 0 means a single attempt', async () => {
    const { fetchImpl, calls } = scriptedFetch(new Response(null, { status: 503 }));
    await expect(makeProvider({ fetch: fetchImpl, maxRetries: 0 }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(calls).toHaveLength(1);
  });

  it('a network failure that is not a timeout is ProviderUnavailable and is not retried', async () => {
    const { fetchImpl, calls } = scriptedFetch(new TypeError('connect ECONNREFUSED'));
    await expect(makeProvider({ fetch: fetchImpl }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(calls).toHaveLength(1);
  });

  const hanging = (call: { init: RequestInit }): Promise<Response> =>
    new Promise((_resolve, reject) => {
      call.init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });

  it('a per-attempt timeout is retried (fake timers) and ends as ProviderTimeout; retry count asserted', async () => {
    vi.useFakeTimers();
    const { fetchImpl, calls } = scriptedFetch(hanging);
    const { provider, sleeps } = makeProvider({ fetch: fetchImpl, timeoutMs: 1000 });
    const outcome = provider.getRates(context()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBeInstanceOf(ProviderTimeout);
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a timeout that is followed by a success returns the rates', async () => {
    vi.useFakeTimers();
    const { fetchImpl, calls } = scriptedFetch(hanging, success());
    const { provider } = makeProvider({ fetch: fetchImpl, timeoutMs: 500 });
    const outcome = provider.getRates(context());
    await vi.advanceTimersByTimeAsync(500);
    expect((await outcome).quotes).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('a body that stalls after the headers is covered by the same timeout', async () => {
    vi.useFakeTimers();
    const stalled = async (call: { init: RequestInit }): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          call.init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true });
        },
      });
      return new Response(stream, { status: 200 });
    };
    const { fetchImpl, calls } = scriptedFetch(stalled);
    const { provider } = makeProvider({ fetch: fetchImpl, timeoutMs: 400, maxRetries: 0 });
    const outcome = provider.getRates(context()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(400);
    expect(await outcome).toBeInstanceOf(ProviderTimeout);
    expect(calls).toHaveLength(1);
  });

  it('an aborted caller signal stops immediately and is not retried', async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetchImpl, calls } = scriptedFetch(success());
    await expect(makeProvider({ fetch: fetchImpl }).provider.getRates(context(controller.signal))).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(calls).toHaveLength(0);

    const late = new AbortController();
    const slow = scriptedFetch(hanging);
    const outcome = makeProvider({ fetch: slow.fetchImpl }).provider.getRates(context(late.signal)).catch((e: unknown) => e);
    await Promise.resolve();
    late.abort();
    expect(await outcome).toBeInstanceOf(ProviderUnavailable);
    expect(slow.calls).toHaveLength(1);
  });
});

describe('Sanity bound against the previous accepted value (configurable, exact)', () => {
  const body = (usd: number) => jsonResponse({ date: '2026-07-20', hour: 1, minutes: 1, seconds: 1, tasas: { USD: usd } });

  it('is disabled by default', async () => {
    const { fetchImpl } = scriptedFetch(body(100), body(100000));
    const { provider } = makeProvider({ fetch: fetchImpl });
    await provider.getRates(context());
    expect((await provider.getRates(context())).quotes[0]?.cupPerUnit).toBe('100000');
  });

  it('rejects a move larger than the configured percentage, keeps the last accepted baseline, allows the exact boundary', async () => {
    const { fetchImpl } = scriptedFetch(body(100), body(110), body(121.000001), body(110), body(120.9));
    const { provider } = makeProvider({ fetch: fetchImpl, maxChangePercent: 10 });
    expect((await provider.getRates(context())).quotes[0]?.cupPerUnit).toBe('100');
    expect((await provider.getRates(context())).quotes[0]?.cupPerUnit).toBe('110');
    await expect(provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
    expect((await provider.getRates(context())).quotes[0]?.cupPerUnit).toBe('110');
    expect((await provider.getRates(context())).quotes[0]?.cupPerUnit).toBe('120.9');
  });

  it('applies downward moves too', async () => {
    const { fetchImpl } = scriptedFetch(body(100), body(89.999999));
    const { provider } = makeProvider({ fetch: fetchImpl, maxChangePercent: 10 });
    await provider.getRates(context());
    await expect(provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
  });
});

describe('Construction guards and secret hygiene (ARC-SEC-3/4/12, E-SEC-4 canary)', () => {
  const okFetch = scriptedFetch(success()).fetchImpl;

  it.each([
    ['empty token', { apiToken: '' }], ['token with a space', { apiToken: `has space ${CANARY_TOKEN}` }], ['token with a newline', { apiToken: `${CANARY_TOKEN}\n` }],
    ['non-string token', { apiToken: undefined as unknown as string }],
    ['http base URL', { baseUrl: 'http://tasas.eltoque.com' }], ['base URL with userinfo', { baseUrl: `https://user:${CANARY_TOKEN}@tasas.eltoque.com` }],
    ['base URL with query', { baseUrl: 'https://tasas.eltoque.com?x=1' }], ['base URL with fragment', { baseUrl: 'https://tasas.eltoque.com#x' }], ['relative base URL', { baseUrl: '/v1' }],
    ['timeout zero', { timeoutMs: 0 }], ['negative retries', { maxRetries: -1 }], ['too many retries', { maxRetries: 6 }], ['fractional backoff', { backoffBaseMs: 1.5 }],
    ['body cap zero', { maxBodyBytes: 0 }], ['bound zero', { maxChangePercent: 0 }], ['bound above 1000', { maxChangePercent: 1001 }],
    ['missing fetch', { fetch: undefined as unknown as typeof fetch }],
  ])('rejects %s without echoing the credential', (_name, override) => {
    let caught: unknown;
    try {
      new ElToqueRateProvider({ apiToken: CANARY_TOKEN, fetch: okFetch, ...override });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect(describeError(caught)).not.toContain(CANARY_TOKEN);
  });

  it('never lets the canary reach any error, result or serialized object on any failure path', async () => {
    const leaky = new Error(`socket hang up while sending Authorization: Bearer ${CANARY_TOKEN}`);
    const scenarios: Array<Response | Error> = [
      leaky, new Response(`{"echo":"${CANARY_TOKEN}"}`, { status: 401 }), new Response(`{"echo":"${CANARY_TOKEN}"}`, { status: 403 }),
      new Response(`${CANARY_TOKEN}`, { status: 429, headers: { 'Retry-After': '7' } }), new Response(`${CANARY_TOKEN}`, { status: 503 }),
      new Response(`${CANARY_TOKEN}`, { status: 200 }), new Response(`{"date":"${CANARY_TOKEN}","tasas":{"USD":"${CANARY_TOKEN}"}}`, { status: 200 }),
      new Response(null, { status: 302, headers: { Location: `https://x.example.test/?t=${CANARY_TOKEN}` } }),
    ];
    for (const scenario of scenarios) {
      const { fetchImpl } = scriptedFetch(scenario);
      const { provider } = makeProvider({ fetch: fetchImpl, maxRetries: 1 });
      const outcome = await provider.getRates(context()).catch((e: unknown) => e);
      expect(outcome).toBeInstanceOf(Error);
      expect(describeError(outcome)).not.toContain(CANARY_TOKEN);
    }
    const { fetchImpl } = scriptedFetch(success());
    const { provider } = makeProvider({ fetch: fetchImpl });
    expect(JSON.stringify(await provider.getRates(context()))).not.toContain(CANARY_TOKEN);
    expect(JSON.stringify(provider)).not.toContain(CANARY_TOKEN);
    expect(Object.keys(provider)).toEqual(['id', 'kind']);
    expect(String(provider)).not.toContain(CANARY_TOKEN);
  });

  it('writes nothing to the console while working or failing', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    try {
      await makeProvider({ fetch: scriptedFetch(success()).fetchImpl }).provider.getRates(context());
      await makeProvider({ fetch: scriptedFetch(new Response(null, { status: 503 })).fetchImpl }).provider.getRates(context()).catch(() => undefined);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('Receipt clock: fetchedAt is the instant the 200 body was received', () => {
  // The request starts at 20:59:59.952Z; the provider stamps 21:00:00Z while serving it; the body is complete at 21:00:01.300Z.
  const started = new Date('2026-07-20T20:59:59.952Z');
  const received = new Date('2026-07-20T21:00:01.300Z');
  const stamped = (seconds: number, tasas: unknown = { USD: 111, MLC: 222.22 }) => jsonResponse({ date: '2026-07-20', hour: 17, minutes: 0, seconds, tasas });
  const run = (response: Response, at: Date = received) => {
    const clock = vi.fn(() => at);
    const { provider } = makeProvider({ fetch: scriptedFetch(response).fetchImpl, clock });
    return { clock, result: provider.getRates({ now: started, signal: new AbortController().signal }) };
  };

  it('accepts a payload stamped after the request started and before it was received, across a second boundary', async () => {
    const { clock, result } = run(stamped(0));
    expect((await result).quotes.map((q) => [q.code, q.observedAt, q.fetchedAt])).toEqual([
      ['USD', '2026-07-20T21:00:00.000Z', received.toISOString()],
    ]);
    expect(clock).toHaveBeenCalledTimes(1);
  });

  it('reads the clock only after the whole body has arrived', async () => {
    const events: string[] = [];
    const chunks = [JSON.stringify({ date: '2026-07-20', hour: 17, minutes: 0, seconds: 0, tasas: { USD: 111 } })].flatMap((t) => [t.slice(0, 20), t.slice(20)]);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk === undefined) {
          events.push('end');
          controller.close();
        } else {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
      },
    });
    const { provider } = makeProvider({ fetch: scriptedFetch(async () => new Response(body)).fetchImpl, clock: () => { events.push('clock'); return received; } });
    expect((await provider.getRates({ now: started, signal: new AbortController().signal })).quotes).toHaveLength(1);
    expect(events).toEqual(['end', 'clock']);
  });

  it('accepts a payload stamped exactly at receipt', async () => {
    const at = new Date('2026-07-20T21:00:01.000Z');
    expect((await run(stamped(1), at).result).quotes[0]).toMatchObject({ observedAt: at.toISOString(), fetchedAt: at.toISOString() });
  });

  it.each([['the next whole second', 2], ['many seconds ahead', 30]])('still rejects a payload later than receipt, without tolerance: %s', async (_name, seconds) => {
    await expect(run(stamped(seconds)).result).rejects.toBeInstanceOf(ProviderInvalidResponse);
  });

  it('still rejects a payload exactly one second later than receipt', async () => {
    await expect(run(stamped(2), new Date('2026-07-20T21:00:01.000Z')).result).rejects.toBeInstanceOf(ProviderInvalidResponse);
  });

  it('accepts a response that omits currencies but carries a mapped one', async () => {
    expect((await run(stamped(0, { USD: 111 })).result).quotes.map((q) => q.code)).toEqual(['USD']);
    await expect(run(stamped(0, { MLC: 222.22, BTC: 1 })).result).rejects.toBeInstanceOf(ProviderInvalidResponse);
  });

  it.each([['null', { USD: 111, MLC: null }], ['a string', { USD: 111, MLC: '222.22' }], ['an unmapped null', { USD: 111, BTC: null }], ['no mapped currency', { BTC: 1 }], ['a non-object', [111]]])(
    'still rejects malformed currency data: %s',
    async (_name, tasas) => {
      await expect(run(stamped(0, tasas)).result).rejects.toBeInstanceOf(ProviderInvalidResponse);
    },
  );
});

describe('Discontinued elTOQUE MLC: validated, never quoted', () => {
  const answer = (tasas: unknown) => jsonResponse({ date: '2026-07-20', hour: 16, minutes: 12, seconds: 34, tasas });
  const get = (tasas: unknown) => makeProvider({ fetch: scriptedFetch(answer(tasas)).fetchImpl }).provider.getRates(context());

  it.each([['USD first', { USD: 111, MLC: 222.22 }], ['MLC first', { MLC: 222.22, USD: 111 }], ['no MLC', { USD: 111 }]])('quotes USD only: %s', async (_name, tasas) => {
    expect((await get(tasas)).quotes).toEqual([
      { code: 'USD', cupPerUnit: '111', observedAt: '2026-07-20T20:12:34.000Z', fetchedAt: NOW.toISOString(), source: 'eltoque', isMock: false },
    ]);
  });

  it('rejects a valid answer whose only mapped currency is MLC, without retrying', async () => {
    const { fetchImpl, calls } = scriptedFetch(answer({ MLC: 222.22, BTC: 1 }));
    await expect(makeProvider({ fetch: fetchImpl }).provider.getRates(context())).rejects.toBeInstanceOf(ProviderInvalidResponse);
    expect(calls).toHaveLength(1);
  });

  it.each([['null', null], ['a string', '222.22'], ['zero', 0], ['negative', -1], ['too many decimals', 222.1234567]])('a malformed MLC still rejects the whole answer: %s', async (_name, MLC) => {
    await expect(get({ USD: 111, MLC })).rejects.toBeInstanceOf(ProviderInvalidResponse);
  });

  /** The real rate service over in-memory ports: what a caller sees for USD and MLC after one refresh. */
  async function resolved(tasas: unknown, ports: { readonly stored?: RateQuote; readonly override?: ManualRate } = {}) {
    const persisted: string[] = [];
    const service = createRateService({
      provider: makeProvider({ fetch: scriptedFetch(answer(tasas)).fetchImpl }).provider,
      snapshots: {
        appendSet: (set: { readonly quotes: readonly RateQuote[] }) => { persisted.push(...set.quotes.map((quote) => quote.code)); },
        latest: (code: string) => (ports.stored?.code === code ? ports.stored : null),
      } as unknown as RateServiceDependencies['snapshots'],
      manualRates: { activeFor: (code) => ({ OVERRIDE: ports.override?.code === code ? ports.override : null, FALLBACK: null }) },
      config: { freshMaxAgeSeconds: 7200, staleMaxAgeSeconds: 86_400, refreshMinIntervalSeconds: 300 },
      clock: { now: () => NOW },
      ids: { newId: () => 'id' },
    });
    return { usd: await service.getRate('USD'), mlc: await service.getRate('MLC'), outcome: service.lastRefresh(), persisted };
  }
  const stored: RateQuote = { code: 'MLC', cupPerUnit: '470.00', observedAt: '2026-07-20T20:59:00.000Z', fetchedAt: '2026-07-20T20:59:01.000Z', source: 'eltoque', isMock: false };

  it('the service serves USD FRESH, leaves MLC UNAVAILABLE and stores no MLC snapshot', async () => {
    const { usd, mlc, outcome, persisted } = await resolved({ USD: 111, MLC: 222.22 });
    expect(usd).toMatchObject({ status: 'FRESH', cupPerUnit: '111', source: 'eltoque', isFallback: false });
    expect(mlc).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null, source: null });
    expect(outcome?.outcome).toBe('SUCCESS');
    expect(persisted).toEqual(['USD']);
  });

  it('a stored elTOQUE MLC, however recent, is fallback data and never FRESH', async () => {
    expect((await resolved({ USD: 111, MLC: 222.22 }, { stored })).mlc).toMatchObject({ status: 'STALE', cupPerUnit: '470.00', source: 'eltoque', isFallback: true });
  });

  it('an MLC-only answer is a failed refresh, not a successful quote set', async () => {
    const { usd, mlc, outcome, persisted } = await resolved({ MLC: 222.22 });
    expect([usd.status, mlc.status]).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
    expect(outcome).toMatchObject({ outcome: 'FAILURE', errorCategory: 'ProviderInvalidResponse' });
    expect(persisted).toEqual([]);
  });

  it('a manual MLC rate is served unchanged', async () => {
    const override = { id: 'm1', code: 'MLC', mode: 'OVERRIDE', cupPerUnit: '455.50', createdAt: '2026-07-20T20:30:00.000Z' } as unknown as ManualRate;
    expect((await resolved({ USD: 111, MLC: 222.22 }, { override, stored })).mlc).toMatchObject({ status: 'FRESH', cupPerUnit: '455.50', source: 'manual', isFallback: false });
  });
});
