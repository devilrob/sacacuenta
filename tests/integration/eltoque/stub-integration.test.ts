/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited, ProviderTimeout, ProviderUnavailable } from '../../../src/domain/rates/errors';
import { EltoqueClient } from '../../../src/server/providers/eltoque';
import { createProviderSync } from '../../../src/server/rates/sync';
import { cleanUp, environment } from '../../rates/support';
import { json, loopbackFetch, startStub, STUB_BASE_URL, syntheticBody, type Stub, type StubHandler } from './stub';

/**
 * The real client and synchronization over real HTTP with a local loopback stub (./stub.ts). Nothing reaches the network beyond 127.0.0.1;
 * the values are invented and the key is visibly fake.
 */

const TOKEN = `test-only-not-a-secret-eltoque-stub-${randomUUID()}`;
const stubs: Stub[] = [];
afterEach(async () => {
  cleanUp();
  for (const stub of stubs.splice(0)) await stub.close();
});

async function setup(handler: StubHandler, timeoutMs = 3000) {
  const stub = await startStub(TOKEN, handler);
  stubs.push(stub);
  const sleeps: number[] = [];
  const client = new EltoqueClient({ fetch: loopbackFetch(stub), baseUrl: STUB_BASE_URL, timeoutMs, random: () => 0.5, sleep: async (ms) => void sleeps.push(ms), clock: () => new Date('2026-07-20T21:00:00Z') });
  const get = (retries = 0, token = TOKEN) => client.fetchCurrent({ token, retries, signal: new AbortController().signal });
  return { stub, sleeps, client, get };
}
const failure = (promise: Promise<unknown>): Promise<Error> => promise.then(() => expect.unreachable(), (error: Error) => error);

describe('real HTTP exchange', () => {
  it('one authorized GET returns the rates, and the synchronization stores them', async () => {
    const { stub, client, get } = await setup((_request, response) => json(response, 200, syntheticBody()));
    expect((await get()).instruments.map((instrument) => [instrument.code, instrument.cupPerUnit])).toEqual([['USD', '111'], ['ZELLE', '109'], ['BTC', null]]);
    expect(stub.requests).toEqual([{ method: 'GET', path: '/v2/tasas', authorized: true, accept: 'application/json' }]);
    expect(stub.targets).toEqual(['eltoque-stub.invalid']);
    const env = environment();
    const sync = createProviderSync({ provider: client, credential: () => ({ status: 'CONFIGURED', token: TOKEN, source: 'env' }), instruments: env.instruments, health: env.health, clock: env.clock, newId: env.ids.newId, intervalSeconds: 600 });
    await sync.tick();
    expect(env.instruments.list().map((instrument) => instrument.code)).toEqual(['BTC', 'USD', 'ZELLE']);
    expect(env.health.summary('eltoque-v2').lastSuccess).not.toBeNull();
  });

  it.each([
    ['401', 401, {}, ProviderAuthFailed], ['429', 429, { 'retry-after': '30' }, ProviderRateLimited], ['200 without JSON', 200, {}, ProviderInvalidResponse],
  ] as const)('%s: one request, a typed error without the key', async (_name, status, headers, type) => {
    const { stub, get } = await setup((_request, response) => json(response, status, `echo ${TOKEN}`, headers));
    const error = await failure(get(2));
    expect(error).toBeInstanceOf(type);
    expect(`${error.message}${error.stack}${JSON.stringify(error)}`).not.toContain(TOKEN);
    expect(stub.requests).toHaveLength(1);
  });

  it('503: a bounded number of attempts; a later good answer recovers', async () => {
    const down = await setup((_request, response) => json(response, 503, '{}'));
    expect(await failure(down.get(2))).toBeInstanceOf(ProviderUnavailable);
    expect(down.stub.requests).toHaveLength(3);
    expect(down.sleeps).toEqual([375, 750]);
    const recovering = await setup((_request, response, call) => (call === 1 ? json(response, 500, '{}') : json(response, 200, syntheticBody())));
    expect((await recovering.get(2)).instruments).toHaveLength(3);
  });

  it('a dropped connection is retried', async () => {
    const { stub, get } = await setup((request, response, call) => (call === 1 ? void request.socket.destroy() : json(response, 200, syntheticBody())));
    expect((await get(1)).instruments).toHaveLength(3);
    expect(stub.requests).toHaveLength(2);
  });

  it('silence and a body that never ends are timeouts on the real socket', async () => {
    const silent = await setup(() => undefined, 150);
    expect(await failure(silent.get(1))).toBeInstanceOf(ProviderTimeout);
    expect(silent.stub.requests).toHaveLength(2);
    const stalled = await setup((_request, response) => void response.writeHead(200).write('{"fecha":'), 150);
    expect(await failure(stalled.get())).toBeInstanceOf(ProviderTimeout);
  });

  it('a slow answer inside the limit works', async () => {
    const { get } = await setup((_request, response) => {
      const text = syntheticBody();
      response.writeHead(200);
      response.write(text.slice(0, 30));
      setTimeout(() => response.end(text.slice(30)), 200);
    });
    expect((await get()).instruments).toHaveLength(3);
  });

  it('the transport of these tests refuses any other host', async () => {
    const { stub } = await setup((_request, response) => json(response, 200, syntheticBody()));
    await expect(loopbackFetch(stub)('https://tasas.eltoque.com/v2/tasas')).rejects.toThrow('blocked');
    expect(stub.requests).toEqual([]);
  });
});
