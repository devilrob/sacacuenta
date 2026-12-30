/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resultMessage } from '../../src/app/admin/eltoque/logic';
import { ProviderRateLimited, ProviderTimeout } from '../../src/domain/rates/errors';
import { handleEltoqueAction, type AdminEltoqueDeps } from '../../src/server/admin/eltoque-service';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import { createAdminAuditRepository } from '../../src/server/db/admin-audit-repository';
import { migrationExecutor } from '../../src/server/db/connection';
import { composeRates } from '../../src/server/rates/http';
import { createProviderSync } from '../../src/server/rates/sync';
import { answer, jsonResponse, makeClient, rate, scriptedFetch } from '../providers/eltoque/helpers';
import { INTERVAL, T0, cleanUp, environment, instrument, iso } from './support';

/**
 * Regressions of the second independent review of milestone 1. This file uses only what the rejected candidate (e6e9c53) already had, so it can be copied
 * over that version as it is: every test fails there, except the ones whose name starts with "control".
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  cleanUp();
});

type Env = ReturnType<typeof environment>;
const CONFIG = { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800, refreshMinIntervalSeconds: 300 };
/** What another process over the same database serves. */
const afterRestart = (env: Env, code: string, rateProvider: 'eltoque' | 'manual' = 'eltoque') =>
  composeRates({ dataDir: env.dataDir, rateProvider, config: CONFIG, clock: env.clock }).service.snapshotRates().find((entry) => entry.code === code);
const PRIMARY_500 = { cupPerUnit: '500', source: 'eltoque', status: 'FRESH', isFallback: false };
const BACKUP_555 = { cupPerUnit: '555', source: 'manual', isFallback: true };
/** Every write of this connection is refused, as with a full disk; reading still works. */
const refuseWrites = (env: Env, refused: boolean): void => migrationExecutor(env.db).exec(`PRAGMA query_only = ${refused ? 'ON' : 'OFF'}`);

/** USD 500 is current and a newer manual backup of 555 waits. */
async function currentWithBackup(): Promise<Env> {
  const env = environment();
  await env.sync.tick();
  env.advance(30);
  env.manualRate('USD', '555', 'FALLBACK');
  expect(env.rate('USD')).toMatchObject(PRIMARY_500);
  env.advance(INTERVAL - 30);
  return env;
}

describe('B1 the identity of a synchronization, never its time, says which values are current', () => {
  it.each([['the same time', 30], ['ten seconds earlier', 20]])('B1 a partial answer asked for at %s: the rejected USD is last known, so the newer backup wins', async (_name, second) => {
    const env = environment();
    env.manualRate('USD', '555', 'FALLBACK'); // 12:00:00
    env.advance(30);
    env.provider.extra = { observedAt: iso(T0 - 60_000) }; // 11:59:00
    await env.sync.syncNow(); // 12:00:30
    expect(env.rate('USD')).toMatchObject(PRIMARY_500);

    env.advance(60);
    env.adjustClock(second - 90);
    expect(env.clock.now().toISOString()).toBe(iso(T0 + second * 1000));
    env.provider.published = [instrument('EUR', '560')];
    env.provider.extra = { observedAt: iso(T0 - 60_000), rejectedCodes: ['USD'] };
    expect(await env.sync.syncNow()).toMatchObject({ outcome: 'OK', rates: 1, rejected: 1 });
    expect(env.rate('EUR')).toMatchObject({ cupPerUnit: '560', source: 'eltoque', isFallback: false });
    expect(env.rate('USD')).toMatchObject(BACKUP_555);
    expect(afterRestart(env, 'USD')).toMatchObject(BACKUP_555);
  });

  it('B1 the same when an entry could not be identified and USD is simply missing', async () => {
    const env = environment();
    env.manualRate('USD', '555', 'FALLBACK');
    env.provider.extra = { observedAt: iso(T0 - 60_000) };
    await env.sync.syncNow();
    env.advance(60);
    env.adjustClock(-60);
    env.provider.published = [instrument('EUR', '560')];
    env.provider.extra = { observedAt: iso(T0 - 60_000), unidentified: 1 };
    await env.sync.syncNow();
    expect(env.rate('USD')).toMatchObject(BACKUP_555);
  });

  it('control: a complete answer at a repeated or earlier time is current', async () => {
    const env = await currentWithBackup();
    env.adjustClock(-3 * INTERVAL);
    await env.sync.tick();
    expect(env.provider.calls).toHaveLength(2);
    expect(env.rate('USD')).toMatchObject(PRIMARY_500);
  });
});

describe('B1 what cannot be stored never makes a value current', () => {
  it.each(['automatic', 'asked for by the administrator'])('B1 a timeout whose row in the health log is refused once (%s)', async (kind) => {
    const env = await currentWithBackup();
    env.fail(new ProviderTimeout());
    vi.spyOn(env.health, 'append').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    if (kind === 'automatic') await env.sync.tick();
    else expect(await env.sync.syncNow()).toMatchObject({ outcome: 'NO_CONNECTION' });
    expect(env.rate('USD')).toMatchObject(BACKUP_555);
    expect(afterRestart(env, 'USD')).toMatchObject(BACKUP_555);
    expect(env.sync.status().state).toBe('NO_CONNECTION');
    expect(env.newSync().status().state).toBe('NO_CONNECTION');
    expect(env.errors).toHaveLength(1); // reported, not swallowed
  });

  it('B1 a timeout that cannot be stored at all: not current, said to the administrator, and unfinished after a restart', async () => {
    const env = await currentWithBackup();
    env.provider.next = async () => {
      refuseWrites(env, true);
      throw new ProviderTimeout();
    };
    const result = await env.sync.syncNow();
    refuseWrites(env, false);
    expect(env.rate('USD')).toMatchObject(BACKUP_555);
    expect(afterRestart(env, 'USD')).toMatchObject(BACKUP_555);
    expect(result).toMatchObject({ outcome: 'NO_CONNECTION', recorded: false });
    expect(env.sync.status().state).toBe('NO_CONNECTION');
    const restarted = env.newSync();
    expect(restarted.status().state).toBe('INTERRUPTED');
    env.recover();
    await restarted.tick(); // at once
    expect(env.rate('USD')).toMatchObject(PRIMARY_500);
  });

  it('B1 a good answer that cannot be stored completely stores nothing and leaves no value current', async () => {
    const env = await currentWithBackup();
    env.provider.published = [instrument('USD', '600'), instrument('EUR', '560')];
    vi.spyOn(env.health, 'append').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(env.sync.syncNow()).rejects.toThrow('disk full');
    expect(env.instruments.list().map((entry) => [entry.code, entry.cupPerUnit])).toEqual([['USD', '500']]);
    expect(env.rate('USD')).toMatchObject(BACKUP_555);
    expect(env.sync.status().state).toBe('INTERRUPTED');
    env.advance(INTERVAL);
    await env.sync.tick();
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '600', status: 'FRESH', isFallback: false });
    expect(env.sync.status().state).toBe('OK');
  });

  it('B1 when the database refuses every write nothing is sent, and it goes on by itself afterwards', async () => {
    const env = await currentWithBackup();
    refuseWrites(env, true);
    await env.sync.tick();
    await expect(env.sync.syncNow()).rejects.toThrow();
    expect(env.provider.calls).toHaveLength(1);
    expect(env.errors).toHaveLength(1);
    refuseWrites(env, false);
    env.advance(60);
    await env.sync.tick();
    expect(env.provider.calls).toHaveLength(2);
    expect(env.rate('USD')).toMatchObject(PRIMARY_500);
  });
});

describe('B1 a process that ends in the middle of a synchronization', () => {
  it('B1 current values stay while this process waits; for the next process that synchronization was interrupted, and it asks again at once', async () => {
    const env = await currentWithBackup();
    env.provider.next = () => new Promise<void>(() => undefined); // the answer never arrives
    void env.sync.tick();
    await vi.waitFor(() => expect(env.provider.calls).toHaveLength(2));
    expect(env.rate('USD')).toMatchObject(PRIMARY_500);
    expect(env.sync.status().state).toBe('OK');

    expect(afterRestart(env, 'USD')).toMatchObject(BACKUP_555);
    env.recover();
    const restarted = env.newSync();
    await restarted.tick();
    expect(env.provider.calls).toHaveLength(3);
    expect(afterRestart(env, 'USD')).toMatchObject(PRIMARY_500);
  });

  it('control: after a failure, values are not current while the next answer is awaited', async () => {
    const env = await currentWithBackup();
    env.fail(new ProviderTimeout());
    await env.sync.tick();
    env.advance(INTERVAL);
    env.provider.next = () => new Promise<void>(() => undefined);
    void env.sync.tick();
    await vi.waitFor(() => expect(env.provider.calls).toHaveLength(3));
    expect(env.rate('USD')).toMatchObject(BACKUP_555);
  });
});

const parsed = parseScryptPhc(formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: Buffer.alloc(16, 1), hash: Buffer.alloc(32, 2) }));
if (!parsed.ok) throw new Error('fixture hash must parse');
const credentials = { username: 'operator', passwordHash: parsed.value, access: 'private', secondStep: { state: 'OFF' } } as const;
const administration = (env: Env, sync: AdminEltoqueDeps['sync'] = env.sync) => {
  const deps: AdminEltoqueDeps = { sync, rates: env.rates, instruments: env.instruments, manualRates: env.manualRepository, health: env.health, audit: createAdminAuditRepository(env.db), clock: env.clock, newId: env.ids.newId };
  return async (action: 'test' | 'sync') => {
    const request = new Request('http://localhost:3000/api/admin/eltoque', { method: 'POST', headers: { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' }, body: '{}' });
    return (await handleEltoqueAction(request, action, { credentials, trustProxy: false, deps, databaseHealthy: () => true, log: () => undefined })).text();
  };
};

describe('B4 a numeric credential reflected in Retry-After', () => {
  /** Synthetic canaries: digits only, so that reading them as a number does not break them. */
  const limitedBy = (token: string, header: string) => {
    const env = environment();
    const { client } = makeClient(scriptedFetch(new Response(null, { status: 429, headers: { 'Retry-After': header } })).fetchImpl);
    const sync = createProviderSync({ provider: client, credential: () => ({ status: 'CONFIGURED', token, source: 'file' }), instruments: env.instruments, health: env.health, clock: env.clock, monotonic: () => 0, newId: env.ids.newId, intervalSeconds: INTERVAL });
    const stored = () => {
      const sql = migrationExecutor(env.db);
      return JSON.stringify(sql.all("SELECT name FROM sqlite_schema WHERE type = 'table'").map((table) => sql.all(`SELECT * FROM "${String(table['name'])}"`)));
    };
    return { act: administration(env, sync), stored };
  };

  it.each([
    ['as it is', '271828182', '271828182', '271828182'],
    ['with leading zeros, which a number loses', '000271828', '000271828', '271828'],
    ['already without its leading zeros', '000271828', '271828', '271828'],
    ['inside a longer number', '2718281', '92718281', '92718281'],
  ].flatMap(([name, token, header, canary]) => (['test', 'sync'] as const).map((action) => [name, action, token, header, canary] as const)))(
    'B4 %s (%s): the wait is unknown, and the digits reach no answer, row or log',
    async (_name, action, token, header, canary) => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
      const { act, stored } = limitedBy(token as string, header as string);
      const text = await act(action);
      expect(JSON.parse(text)).toMatchObject({ data: { result: { outcome: 'RATE_LIMITED', retryInSeconds: 60 } } });
      expect(text).not.toContain(canary);
      expect(await act(action)).not.toContain(canary); // the page and the next click
      expect(stored()).not.toContain(canary);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    },
  );

  it('control: an ordinary time is respected', async () => {
    const { act } = limitedBy('271828182', '90');
    expect(JSON.parse(await act('test'))).toMatchObject({ data: { result: { outcome: 'RATE_LIMITED', retryInSeconds: 90 } } });
  });

  it('B4 a value whose digits only appear when the number is written out in full', async () => {
    const body = JSON.stringify(answer([rate('USD', 'DIGITS'), rate('EUR', 560)])).replace('"DIGITS"', '2.71828182e8');
    const { get } = makeClient(scriptedFetch(jsonResponse(body)).fetchImpl);
    await expect(get(0, '271828182')).rejects.toThrow('Rate provider returned an invalid response');
  });
});

describe('Q the wait a connection test got survives a restart', () => {
  it('Q neither the buttons nor the automatic synchronization ask before it ends', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(1500));
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 1500 });
    env.recover();
    env.advance(300);
    const restarted = env.newSync();
    await restarted.tick();
    expect(await restarted.testConnection()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 1200 });
    expect(await restarted.syncNow()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 1200 });
    expect(restarted.status()).toMatchObject({ state: 'RATE_LIMITED', nextSyncAt: iso(T0 + 1_500_000) });
    expect(env.provider.calls).toHaveLength(1);
    env.advance(1200);
    await restarted.tick();
    expect(env.provider.calls).toHaveLength(2);
    expect(restarted.status().state).toBe('OK');
  });

  it('Q a longer wait from a synchronization is respected whole, not only one interval', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(172_800));
    await env.sync.tick();
    env.recover();
    env.advance(172_799);
    await env.newSync().tick();
    expect(env.provider.calls).toHaveLength(1);
    env.advance(1);
    await env.newSync().tick();
    expect(env.provider.calls).toHaveLength(2);
  });

  it('control: a clock moved back does not make it longer than it was', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(90));
    await env.sync.testConnection();
    env.adjustClock(-86_400);
    expect(await env.newSync().testConnection()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 90 });
  });

  it('Q without a usable time, the wait goes on doubling after a restart, and a success starts it again', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited());
    const waits: (number | null)[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { retryInSeconds } = await env.newSync().testConnection();
      waits.push(retryInSeconds);
      env.advance(retryInSeconds ?? 0);
    }
    expect(waits).toEqual([60, 120, 240]);
    env.recover();
    await env.newSync().testConnection();
    env.fail(new ProviderRateLimited());
    expect(await env.newSync().testConnection()).toMatchObject({ retryInSeconds: 60 });
  });
});

describe('F4 the counts of an answer and the rates of the site are different things', () => {
  it('F4 rates kept from earlier answers are not subtracted from the ones this answer brought', async () => {
    const env = environment();
    const act = administration(env);
    const message = async () => {
      const { data } = JSON.parse(await act('sync')) as { data: { result: never; status: { summary: { publishedFromProvider: number } } } };
      return { data, text: resultMessage('sync', data.result, { published: data.status.summary.publishedFromProvider, simulated: false }).text };
    };
    env.provider.published = [instrument('USD', '500'), instrument('CAD', '350'), instrument('EUR', '560')];
    await message();
    env.advance(60);
    env.provider.published = [instrument('USD', '501'), instrument('GBP', '640')]; // GBP waits to be activated
    env.provider.extra = { rejectedCodes: ['CAD', 'EUR'] };
    const { data, text } = await message();
    expect(data).toMatchObject({ result: { received: 4, rates: 2, rejected: 2 }, status: { summary: { publishedFromProvider: 3 } } });
    expect(data.result).not.toHaveProperty('published');
    expect(text).toContain('En esta respuesta: 4 datos recibidos, 2 tasas aceptadas. 2 datos llegaron dañados y se ignoraron.');
    expect(text).toContain('En total, el sitio muestra ahora 3 tasas vigentes de elTOQUE, de esta respuesta o de anteriores.');
    expect(text).not.toContain('no se ve');
  });
});

describe('B3 changing RATE_PROVIDER from eltoque to manual keeps what is known about each currency', () => {
  it('B3 the notice of a withdrawn currency, also with a manual rate, and how each remaining value was calculated', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('EUR', '560', { calculation: 'EMA' }), instrument('CAD', '350')];
    await env.sync.tick();
    env.advance(INTERVAL);
    env.provider.published = [instrument('USD', '500'), instrument('EUR', '560', { calculation: 'EMA' })];
    await env.sync.tick();
    expect(afterRestart(env, 'CAD', 'manual')).toMatchObject({ status: 'UNAVAILABLE', notPublished: true });
    expect(afterRestart(env, 'USD', 'manual')).toMatchObject({ cupPerUnit: '500', notPublished: false, calculation: 'MEDIAN' });
    expect(afterRestart(env, 'EUR', 'manual')).toMatchObject({ cupPerUnit: '560', notPublished: false, calculation: 'EMA' });
    env.manualRate('CAD', '345', 'FALLBACK');
    env.manualRate('EUR', '570', 'OVERRIDE');
    expect(afterRestart(env, 'CAD', 'manual')).toMatchObject({ cupPerUnit: '345', source: 'manual', notPublished: true, calculation: null });
    expect(afterRestart(env, 'EUR', 'manual')).toMatchObject({ cupPerUnit: '570', source: 'manual', calculation: null }); // never said of a manual rate
  });

  it('control: without anything from elTOQUE a manual server says nothing about it', () => {
    const env = environment();
    expect(afterRestart(env, 'USD', 'manual')?.notPublished ?? false).toBe(false);
  });
});
