/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRates, defaultProviderSync, handleRatesRequest } from '../../src/server/rates/http';
import { hiddenCodes, isAcceptedCurrency, offeredCurrencies, quotableCodes } from '../../src/server/rates/currencies';
import { migrationExecutor } from '../../src/server/db/connection';
import { fixtureText } from '../providers/eltoque/helpers';
import { T0, cleanUp, environment, instrument, iso } from './support';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  cleanUp();
});

const HOUR = 3600;
const CONFIG = { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800, refreshMinIntervalSeconds: 300 };
const count = (env: ReturnType<typeof environment>, table: string): unknown => migrationExecutor(env.db).all(`SELECT COUNT(*) AS n FROM ${table}`)[0]?.['n'];

describe('which rate is used (the rules of 1.0.2)', () => {
  it('automatic while it is current, then marked outdated, then nothing', async () => {
    const env = environment();
    await env.sync.syncNow();
    expect(env.rate('USD')).toMatchObject({ status: 'FRESH', cupPerUnit: '500', source: 'eltoque', isMock: false, isFallback: false, calculation: 'MEDIAN', notPublished: false });
    env.advance(6 * HOUR + 1);
    expect(env.rate('USD')).toMatchObject({ status: 'STALE', cupPerUnit: '500', isFallback: true });
    env.advance(42 * HOUR);
    expect(env.rate('USD')).toMatchObject({ status: 'EXPIRED', source: 'eltoque' });
  });

  it('a manual rate set to always wins, also over a current automatic one, and never expires', async () => {
    const env = environment();
    await env.sync.syncNow();
    env.manualRate('USD', '490', 'OVERRIDE');
    expect(env.rate('USD')).toMatchObject({ status: 'FRESH', cupPerUnit: '490', source: 'manual', calculation: null });
    env.advance(400 * 86_400);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '490', source: 'manual' });
    expect(['FRESH', 'STALE']).toContain(env.rate('USD').status);
  });

  it('a backup is used only without a current automatic rate: the newer of the two while elTOQUE is outdated, and the backup after 48 h', async () => {
    const env = environment();
    env.manualRate('USD', '480', 'FALLBACK');
    env.advance(HOUR);
    await env.sync.syncNow();
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '500', source: 'eltoque' });
    env.advance(7 * HOUR);
    expect(env.rate('USD')).toMatchObject({ status: 'STALE', cupPerUnit: '500', source: 'eltoque' }); // newer than the backup
    env.advance(48 * HOUR);
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '480', source: 'manual', isFallback: true });
    env.manualRate('USD', '485', 'FALLBACK');
    expect(env.rate('USD').cupPerUnit).toBe('485');
  });

  it('a currency elTOQUE stops publishing loses its automatic rate at once; the backup applies, and it returns by itself', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('CAD', '350')];
    await env.sync.syncNow();
    env.advance(60);
    env.provider.published = [instrument('USD', '500')];
    await env.sync.syncNow();
    expect(env.rate('CAD')).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null, notPublished: true });
    expect(env.rate('USD').notPublished).toBe(false);
    env.manualRate('CAD', '345', 'FALLBACK');
    expect(env.rate('CAD')).toMatchObject({ cupPerUnit: '345', source: 'manual', isFallback: true, notPublished: true, calculation: null });
    env.advance(60);
    env.provider.published = [instrument('USD', '500'), instrument('CAD', '351')];
    await env.sync.syncNow();
    expect(env.rate('CAD')).toMatchObject({ status: 'FRESH', cupPerUnit: '351', source: 'eltoque', notPublished: false });
  });

  it('MLC, never published by v2, takes no price from old data or from another currency', async () => {
    const env = environment();
    env.snapshots.appendSet({ setId: env.ids.newId(), createdAt: iso(T0), quotes: [{ id: env.ids.newId(), ...{ code: 'MLC', cupPerUnit: '200', observedAt: iso(T0 - 60_000), fetchedAt: iso(T0 - 60_000), source: 'eltoque', isMock: false } }] });
    expect(env.rate('MLC')).toMatchObject({ cupPerUnit: '200', isFallback: true }); // before the first v2 answer
    env.provider.published = [instrument('USD', '500'), instrument('CLA', '470', { kind: 'PAYMENT_METHOD' })];
    await env.sync.syncNow();
    expect(env.rate('MLC')).toMatchObject({ status: 'UNAVAILABLE', cupPerUnit: null, notPublished: true });
    expect(env.rate('ZELLE').status).toBe('UNAVAILABLE');
  });

  it('a malformed entry is still published: its last value stays, and ages', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('CAD', '350')];
    await env.sync.syncNow();
    env.advance(HOUR);
    env.provider.published = [instrument('USD', '501')];
    env.provider.extra = { rejectedCodes: ['CAD'] };
    expect(await env.sync.syncNow()).toMatchObject({ outcome: 'OK', rejected: 1, applied: { unpublished: [] } });
    expect(env.rate('CAD')).toMatchObject({ cupPerUnit: '350', ageSeconds: HOUR, notPublished: false });
    env.advance(60);
    env.provider.extra = { unidentified: 1 }; // one entry could not be read: nobody can say CAD is gone
    await env.sync.syncNow();
    expect(env.rate('CAD').cupPerUnit).toBe('350');
  });
});

describe('discovered instruments', () => {
  it('a new currency is stored but not offered; the administrator turns it on, off and on again', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('GBP', '640'), instrument('BTC', null)];
    await env.sync.syncNow();
    const codes = () => quotableCodes(env.instruments) as readonly string[];
    expect(codes()).not.toContain('GBP');
    expect(() => env.manualRate('GBP', '600', 'FALLBACK')).toThrow();
    expect(env.instruments.setVisible('GBP', true, iso(T0))).toBe(true);
    expect(codes()).toContain('GBP');
    expect(env.rate('GBP')).toMatchObject({ status: 'FRESH', cupPerUnit: '640', hidden: false });
    env.manualRate('GBP', '600', 'OVERRIDE');
    expect(env.rate('GBP').cupPerUnit).toBe('600');

    expect(env.instruments.setVisible('GBP', false, iso(T0))).toBe(true);
    expect(codes()).toContain('GBP'); // products that use it keep their rate
    expect(env.rate('GBP').hidden).toBe(true);
    expect([...hiddenCodes(env.instruments)]).toEqual(['GBP']);
    env.advance(60);
    await env.sync.syncNow();
    expect(env.rate('GBP').hidden).toBe(true); // a synchronization does not undo the choice
    env.provider.published = [instrument('USD', '500')];
    env.advance(60);
    await env.sync.syncNow();
    expect(codes()).toContain('GBP');
  });

  it('cryptocurrencies and unknown codes can never be offered', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('BTC', null), instrument('XYZ', null, { kind: 'OTHER' })];
    await env.sync.syncNow();
    for (const code of ['BTC', 'XYZ', 'NOPE']) expect(env.instruments.setVisible(code, true, iso(T0))).toBe(false);
    expect(env.instruments.setVisible('USD', true, iso(T0))).toBe(false); // already offered: nothing to do
    expect(() => migrationExecutor(env.db).run("UPDATE provider_instruments SET visible = 1 WHERE code = 'BTC'")).toThrow(/CHECK/);
    expect(() => migrationExecutor(env.db).run("DELETE FROM provider_instruments WHERE code = 'BTC'")).toThrow(/never deleted/);
  });

  it('history grows only when a value changes, or once a day', async () => {
    const env = environment();
    for (let cycle = 0; cycle < 10; cycle += 1) {
      await env.sync.syncNow();
      env.advance(600);
    }
    expect(count(env, 'rate_snapshots')).toBe(1);
    env.provider.published = [instrument('USD', '501')];
    await env.sync.syncNow();
    expect(count(env, 'rate_snapshots')).toBe(2);
    env.advance(86_400);
    await env.sync.syncNow();
    expect(count(env, 'rate_snapshots')).toBe(3);
    expect(env.snapshots.latest('USD')?.observedAt).toBe(iso(T0 + 6_000_000 + 86_400_000));
  });
});

describe('composition in the application', () => {
  const use = (env: ReturnType<typeof environment>, extra: Record<string, string> = {}) => {
    const values = { DATA_DIR: env.dataDir, RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-composition', ELTOQUE_API_TOKEN_FILE: '', ELTOQUE_BASE_URL: 'https://eltoque-stub.invalid', ...extra };
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  };

  it('reading rates never contacts elTOQUE, even with nothing stored', async () => {
    const env = environment();
    use(env);
    const fetchSpy = vi.fn(() => Promise.reject(new Error('no request expected')));
    vi.stubGlobal('fetch', fetchSpy);
    const { service, provider } = composeRates({ dataDir: env.dataDir, rateProvider: 'eltoque', config: CONFIG });
    expect(provider).toEqual({ id: 'eltoque-v2', kind: 'eltoque' });
    const rates = await service.getRates();
    expect(rates.map((rate) => rate.status)).toEqual(Array.from({ length: 7 }, () => 'UNAVAILABLE'));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('one synchronization per process, and the public answer shows the result without hidden currencies', async () => {
    const env = environment();
    use(env);
    const now = new Date();
    const havana = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Havana', dateStyle: 'short', timeStyle: 'medium' }).format(now);
    const [fecha, hora] = havana.split(' ');
    const body = { ...(JSON.parse(fixtureText('success.synthetic.json')) as object), fecha, hora, ventana: { hasta: havana } };
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(body));
    });
    const sync = defaultProviderSync();
    expect(defaultProviderSync()).toBe(sync);
    expect(await sync?.syncNow()).toMatchObject({ outcome: 'OK', rates: 6 });
    expect(urls).toEqual(['https://eltoque-stub.invalid/v2/tasas']);

    env.instruments.setVisible('CAD', false, now.toISOString());
    const { data } = (await (await handleRatesRequest()).json()) as { data: { provider: unknown; rates: Record<string, unknown>[] } };
    expect(data.rates.map((rate) => rate['code'])).toEqual(['USD', 'EUR', 'MLC', 'MXN', 'ZELLE', 'CLA']);
    expect(data.rates[0]).toEqual({ code: 'USD', status: 'FRESH', cupPerUnit: '111', observedAt: expect.any(String), ageSeconds: expect.any(Number), freshness: 'FRESH', source: 'eltoque', isMock: false, isFallback: false, calculation: 'MEDIAN', notPublished: false });
    expect(data.rates.find((rate) => rate['code'] === 'MLC')).toMatchObject({ status: 'UNAVAILABLE', notPublished: true });
    expect(offeredCurrencies()).not.toContain('CAD');
    expect(offeredCurrencies('all')).toContain('CAD');
    expect(isAcceptedCurrency('CAD')).toBe(true);
    expect(isAcceptedCurrency('GBP')).toBe(false);
    expect(isAcceptedCurrency("X' OR 1")).toBe(false);
  });

  it('another source has no synchronization, and mock and manual are composed as before', () => {
    const env = environment();
    use(env, { RATE_PROVIDER: 'manual' });
    expect(defaultProviderSync()).toBeNull();
    expect(composeRates({ dataDir: env.dataDir, rateProvider: 'mock', config: CONFIG }).provider?.kind).toBe('mock');
    expect(composeRates({ dataDir: env.dataDir, rateProvider: 'manual', config: CONFIG }).provider).toBeNull();
  });

  it('only the composition root knows the adapter: a new API version touches nothing else', () => {
    const root = fileURLToPath(new URL('../../src', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => /\.(ts|tsx)$/.test(name));
    const importers = files.filter((name) => /from '[^']*providers\/eltoque/.test(readFileSync(join(root, name), 'utf8')));
    expect(importers.map((name) => relative('.', name))).toEqual([join('server', 'rates', 'http.ts')]);
  });
});
