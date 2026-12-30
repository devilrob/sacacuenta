/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderInvalidResponse, ProviderRateLimited, ProviderTimeout, ProviderUnavailable } from '../../src/domain/rates/errors';
import { eltoqueStatus, handleEltoqueAction, type AdminEltoqueDeps } from '../../src/server/admin/eltoque-service';
import { createAdminAuditRepository } from '../../src/server/db/admin-audit-repository';
import { migrationExecutor } from '../../src/server/db/connection';
import { composeRates, handleRatesRequest } from '../../src/server/rates/http';
import { createProviderSync } from '../../src/server/rates/sync';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import { CANARY_TOKEN, answer, describeError, jsonResponse, makeClient, rate, scriptedFetch } from '../providers/eltoque/helpers';
import { INTERVAL, cleanUp, environment, instrument } from './support';

/**
 * Regressions of the independent review of milestone 1. This file uses only what the rejected candidate (7eb2126) already had, so it can be
 * copied over that version as it is: every test whose name starts with B1 to B5, Q1 to Q3 or A1 fails there.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  cleanUp();
});

type Env = ReturnType<typeof environment>;
const CONFIG = { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800, refreshMinIntervalSeconds: 300 };
const publicRates = async (env: Env, service: Env['rates']) =>
  ((await (await handleRatesRequest({ service, clock: env.clock })).json()) as { data: { rates: { code: string; cupPerUnit: string | null; status: string; source: string | null }[] } }).data.rates;
const manualProvider = (env: Env) => composeRates({ dataDir: env.dataDir, rateProvider: 'manual', config: CONFIG, clock: env.clock }).service;
const sync = async (env: Env, seconds = INTERVAL): Promise<void> => {
  env.advance(seconds);
  await env.sync.tick();
};

describe('B1: current and last known are different after a failure (the order of 1.0.2)', () => {
  it('B1 a backup entered after the last good value wins once a refresh fails, also after a restart', async () => {
    const env = environment();
    await env.sync.tick();
    env.advance(30);
    env.manualRate('USD', '555', 'FALLBACK');
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '500', source: 'eltoque', status: 'FRESH', isFallback: false }); // still current
    env.fail(new ProviderTimeout());
    await sync(env, 570);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '555', source: 'manual', isFallback: true });
    // Another process over the same database.
    const { service } = composeRates({ dataDir: env.dataDir, rateProvider: 'eltoque', config: CONFIG, clock: env.clock });
    expect((await service.getRates()).find((entry) => entry.code === 'USD')).toMatchObject({ cupPerUnit: '555', source: 'manual', isFallback: true });
    env.recover();
    await sync(env);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '500', source: 'eltoque', status: 'FRESH', isFallback: false });
  });

  it('B1 without a manual rate the last known value is served as a fallback, never FRESH, also after a restart', async () => {
    const env = environment();
    await env.sync.tick();
    env.fail(new ProviderUnavailable());
    await sync(env);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '500', source: 'eltoque', status: 'STALE', isFallback: true, ageSeconds: INTERVAL });
    const { service } = composeRates({ dataDir: env.dataDir, rateProvider: 'eltoque', config: CONFIG, clock: env.clock });
    expect((await service.getRates())[0]).toMatchObject({ cupPerUnit: '500', status: 'STALE', isFallback: true });
  });

  it('a backup older than the last known value still loses, and an override still wins', async () => {
    const env = environment();
    env.manualRate('USD', '480', 'FALLBACK');
    env.advance(60);
    await env.sync.tick();
    env.fail(new ProviderTimeout());
    await sync(env);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '500', source: 'eltoque', isFallback: true });
    env.manualRate('USD', '490', 'OVERRIDE');
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '490', source: 'manual', isFallback: false });
  });

  it('B1 a failure is recognized although the server clock was moved back before it', async () => {
    const env = environment();
    await env.sync.tick();
    env.fail(new ProviderTimeout());
    env.advance(-3600);
    await env.sync.syncNow();
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '500', isFallback: true });
  });

  it('B1 a value whose entry came malformed in the last answer is last known, while the others are current', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('CAD', '350')];
    await env.sync.tick();
    env.advance(30);
    env.manualRate('CAD', '360', 'FALLBACK');
    env.provider.published = [instrument('USD', '501')];
    env.provider.extra = { rejectedCodes: ['CAD'] };
    await sync(env);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '501', status: 'FRESH', isFallback: false });
    expect(env.rate('CAD')).toMatchObject({ cupPerUnit: '360', source: 'manual', isFallback: true });
  });

  it('B1 when synchronizations stop without a failure (the key was removed), the stored value is no longer current', async () => {
    const env = environment();
    await env.sync.tick();
    env.key.current = { status: 'MISSING', source: 'file' };
    env.advance(30);
    env.manualRate('USD', '555', 'FALLBACK');
    await sync(env);
    expect(env.rate('USD').cupPerUnit).toBe('500'); // one missed synchronization is not enough
    await sync(env, 2 * INTERVAL);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '555', isFallback: true });
  });
});

describe('B2: a change of type', () => {
  const asCrypto = { kind: 'CRYPTO' as const };

  it('B2 gives no price from any source while it is not a currency, and does not undo the owner hiding it', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('GBP', '640')];
    await env.sync.tick();
    env.instruments.setVisible('GBP', true, env.clock.now().toISOString());
    env.manualRate('GBP', '620', 'OVERRIDE');
    env.instruments.setVisible('GBP', false, env.clock.now().toISOString());

    env.provider.published = [instrument('USD', '500'), instrument('GBP', null, asCrypto)];
    await sync(env);
    expect((await publicRates(env, env.rates)).map((entry) => entry.code)).not.toContain('GBP');
    expect(env.rate('GBP')).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null, source: null });
    expect((await publicRates(env, manualProvider(env))).map((entry) => entry.code)).not.toContain('GBP');

    env.provider.published = [instrument('USD', '500'), instrument('GBP', '641')];
    await sync(env);
    expect((await publicRates(env, env.rates)).map((entry) => entry.code)).not.toContain('GBP');
    expect(env.rate('GBP')).toMatchObject({ hidden: true, cupPerUnit: '620', source: 'manual' }); // products that use it have a price again
  });

  it('a currency the owner shows comes back shown; one never activated comes back waiting', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('GBP', '640'), instrument('CHF', '700')];
    await env.sync.tick();
    env.instruments.setVisible('GBP', true, env.clock.now().toISOString());
    env.provider.published = [instrument('USD', '500'), instrument('GBP', null, asCrypto), instrument('CHF', null, asCrypto)];
    await sync(env);
    expect(env.instruments.setVisible('GBP', true, env.clock.now().toISOString())).toBe(false);
    env.provider.published = [instrument('USD', '500'), instrument('GBP', '640'), instrument('CHF', '700')];
    await sync(env);
    const codes = (await publicRates(env, env.rates)).map((entry) => entry.code);
    expect(codes).toContain('GBP');
    expect(codes).not.toContain('CHF');
  });

  it('B2 a built-in currency the owner hid stays hidden; its manual rate, which does not depend on the provider, still values products', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('CAD', '350')];
    await env.sync.tick();
    env.instruments.setVisible('CAD', false, env.clock.now().toISOString());
    env.provider.published = [instrument('USD', '500'), instrument('CAD', null, asCrypto)];
    await sync(env);
    expect(env.rate('CAD')).toMatchObject({ hidden: true, status: 'UNAVAILABLE' });
    env.manualRate('CAD', '345', 'OVERRIDE');
    expect(env.rate('CAD')).toMatchObject({ hidden: true, cupPerUnit: '345', source: 'manual' });
  });
});

describe('B3: changing RATE_PROVIDER from eltoque to manual', () => {
  it('B3 does not bring back a withdrawn and hidden rate', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('EUR', '560')];
    await env.sync.tick();
    env.instruments.setVisible('USD', false, env.clock.now().toISOString());
    env.provider.published = [instrument('EUR', '570')];
    await sync(env);
    const service = manualProvider(env);
    const usd = service.snapshotRates().find((entry) => entry.code === 'USD');
    expect(usd).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null, hidden: true });
    expect((await publicRates(env, service)).map((entry) => entry.code)).not.toContain('USD');
    expect(JSON.stringify(await publicRates(env, service))).not.toContain('"500"');
    // A real manual entry still gives the products that use USD a price, and the decision to hide it holds.
    env.manualRate('USD', '495', 'FALLBACK');
    expect(service.snapshotRates().find((entry) => entry.code === 'USD')).toMatchObject({ cupPerUnit: '495', source: 'manual', hidden: true });
  });

  it('B3 a rate that is only withdrawn is not public either; one that is only hidden keeps valuing products', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('EUR', '560'), instrument('CAD', '350')];
    await env.sync.tick();
    env.instruments.setVisible('CAD', false, env.clock.now().toISOString());
    env.provider.published = [instrument('EUR', '560'), instrument('CAD', '350')];
    await sync(env);
    const service = manualProvider(env);
    const rates = service.snapshotRates();
    expect(rates.find((entry) => entry.code === 'USD')).toMatchObject({ status: 'UNAVAILABLE' });
    expect(rates.find((entry) => entry.code === 'CAD')).toMatchObject({ cupPerUnit: '350', source: 'eltoque', isFallback: true, hidden: true });
    expect((await publicRates(env, service)).map((entry) => entry.code)).not.toContain('CAD');
    expect(rates.find((entry) => entry.code === 'EUR')).toMatchObject({ cupPerUnit: '560', source: 'eltoque', isFallback: true });
  });

  it('B3 the last known value keeps its real date although its history row is older', async () => {
    const env = environment();
    await env.sync.tick();
    env.advance(60);
    env.manualRate('USD', '555', 'FALLBACK');
    await sync(env); // 500 again: published later than the backup, with no new history row
    expect(manualProvider(env).snapshotRates()[0]).toMatchObject({ cupPerUnit: '500', source: 'eltoque', ageSeconds: 0 });
  });
});

const HASH = formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: Buffer.alloc(16, 1), hash: Buffer.alloc(32, 2) });
const parsed = parseScryptPhc(HASH);
if (!parsed.ok) throw new Error('fixture hash must parse');
const credentials = { username: 'operator', passwordHash: parsed.value, access: 'private', secondStep: { state: 'OFF' } } as const;

/** The real client, synchronization, database and administration, over a scripted transport. */
function withClient(response: Response, token = CANARY_TOKEN) {
  cleanUp(); // one open database at a time
  const env = environment();
  const { client, get } = makeClient(scriptedFetch(response).fetchImpl);
  const providerSync = createProviderSync({ provider: client, credential: () => ({ status: 'CONFIGURED', token, source: 'file' }), instruments: env.instruments, health: env.health, clock: env.clock, newId: env.ids.newId, intervalSeconds: INTERVAL });
  const deps: AdminEltoqueDeps = { sync: providerSync, rates: env.rates, instruments: env.instruments, manualRates: env.manualRepository, health: env.health, audit: createAdminAuditRepository(env.db), clock: env.clock, newId: env.ids.newId };
  const everythingStored = () => {
    const sql = migrationExecutor(env.db);
    return JSON.stringify(sql.all("SELECT name FROM sqlite_schema WHERE type = 'table'").map((table) => sql.all(`SELECT * FROM "${String(table['name'])}"`)));
  };
  return { ...env, client, get, providerSync, deps, everythingStored };
}

describe('B4: an answer that repeats the credential', () => {
  const token = CANARY_TOKEN;
  const escaped = [...token].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  const named = (nombre: string) => JSON.stringify(answer([rate('USD', 500, { nombre }), rate('EUR', 560)]));
  it.each([
    ['as a name', named(token)],
    ['inside a name', named(`Bearer ${token}`)],
    ['in another letter case', named(token.toUpperCase())],
    ['cut short', named(token.slice(0, 24))],
    ['in base64', named(Buffer.from(token).toString('base64'))],
    ['with JSON escapes', named('ESCAPED').replace('ESCAPED', escaped)],
  ])('B4 %s: it is refused whole and the credential reaches no database row, administration answer, public answer or log', async (_name, body) => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const env = withClient(jsonResponse(body));
    const request = () => new Request('http://localhost:3000/api/admin/eltoque', { method: 'POST', headers: { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' }, body: '{}' });
    const options = { credentials, trustProxy: false, deps: env.deps, databaseHealthy: () => true, log: () => undefined };
    const response = await (await handleEltoqueAction(request(), 'sync', options)).text();
    const error: unknown = await env.get().then(() => null, (reason: unknown) => reason);
    const seen = [response, JSON.stringify(eltoqueStatus(env.deps)), JSON.stringify(await publicRates(env, env.rates)), env.everythingStored(), describeError(error)].join('\n').toLowerCase();
    for (const form of [token, token.slice(0, 24), Buffer.from(token).toString('base64')]) expect(seen).not.toContain(form.toLowerCase());
    expect(error).toBeInstanceOf(ProviderInvalidResponse);
    expect(response).toContain('INVALID_RESPONSE');
    expect(env.instruments.list()).toEqual([]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('B4 also in a code, an unknown field, a key or a rate-limit header', async () => {
    const other = (extra: Record<string, unknown>) => withClient(jsonResponse(answer([rate('USD', 500)], extra))).providerSync.syncNow();
    expect(await other({ eco: { profundo: [token] } })).toMatchObject({ outcome: 'INVALID_RESPONSE' });
    expect(await other({ [token]: 1 })).toMatchObject({ outcome: 'INVALID_RESPONSE' });
    const numeric = '123456789012';
    const env = withClient(jsonResponse(answer(), { headers: { 'X-RateLimit-Limit': numeric, 'X-RateLimit-Remaining': '59' } }), numeric);
    await env.providerSync.syncNow();
    expect(JSON.stringify(eltoqueStatus(env.deps))).not.toContain(numeric);
    const code = withClient(jsonResponse(answer([rate('USD', 500), rate('CLAVE_PRUEBA_0001', 5, { tipo: 'cripto' })])), 'CLAVE_PRUEBA_0001');
    await code.providerSync.syncNow();
    expect(code.everythingStored()).not.toContain('CLAVE_PRUEBA_0001');
  });

  it('an ordinary answer is not mistaken for one', async () => {
    const env = withClient(jsonResponse(named('Dólar estadounidense')));
    expect(await env.providerSync.syncNow()).toMatchObject({ outcome: 'OK', rates: 2 });
  });
});

describe('B5: published digits are never rounded', () => {
  const raw = (valor: string) => JSON.stringify(answer([rate('USD', 'DIGITS'), rate('EUR', 560)])).replace('"DIGITS"', valor);

  it.each([['B5', '500.00000000000001'], ['B5', '499.99999999999999999'], ['already refused before:', '500.0000001'], ['already refused before:', '1e-7']])('%s %s is skipped and reported, and the others are kept', async (_mark, valor) => {
    const env = withClient(new Response(raw(valor)));
    expect(await env.providerSync.syncNow()).toMatchObject({ outcome: 'OK', rates: 1, rejected: 1 });
    expect(env.instruments.list().map((entry) => [entry.code, entry.cupPerUnit])).toEqual([['EUR', '560']]);
    expect((await env.get()).rejectedCodes).toEqual(['USD']);
  });

  it.each([['500.0', '500'], ['5e2', '500'], ['350.2500', '350.25'], ['123456789.123456', '123456789.123456']])('%s is exactly %s', async (valor, expected) => {
    const { get } = withClient(new Response(raw(valor)));
    expect((await get()).instruments[0]?.cupPerUnit).toBe(expected);
  });
});

describe('limits and traceability', () => {
  it('Q1 a clock moved back does not shorten the wait the provider asked for', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(86_400));
    await env.sync.tick();
    env.advance(-1);
    expect(await env.sync.syncNow()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 86_400 });
    await env.sync.tick();
    expect(env.provider.calls).toHaveLength(1);
  });

  it('Q2 a wait longer than a day is respected whole', async () => {
    const env = withClient(new Response(null, { status: 429, headers: { 'Retry-After': '172800' } }));
    expect(await env.providerSync.syncNow()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 172_800 });
  });

  it('Q3 after a restart a 429 is not followed by an immediate request', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(300));
    await env.sync.tick();
    env.recover();
    const restarted = env.newSync();
    env.advance(30);
    await restarted.tick();
    expect(env.provider.calls).toHaveLength(1);
    env.advance(INTERVAL - 30);
    await restarted.tick();
    expect(env.provider.calls).toHaveLength(2);
  });

  it('A1 a click that joins an automatic synchronization leaves its own audit row, only if it worked', async () => {
    const env = environment();
    const audit = vi.fn();
    await Promise.all([env.sync.tick(), env.sync.syncNow(audit)]);
    expect(env.provider.calls).toHaveLength(1);
    expect(audit.mock.calls).toEqual([[true]]);
    env.advance(INTERVAL);
    env.fail(new ProviderTimeout());
    await Promise.all([env.sync.tick(), env.sync.syncNow(audit)]);
    expect(audit).toHaveBeenCalledTimes(1);
    env.recover();
    env.advance(INTERVAL);
    await env.sync.syncNow(audit);
    expect(audit.mock.calls).toEqual([[true], [false]]);
  });
});
