/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pending, resultMessage, stateMessage, ago, type ActionResult, type EltoqueStatus } from '../../src/app/admin/eltoque/logic';
import { duration, value } from '../../src/app/admin/words';
import AdminEltoquePage from '../../src/app/admin/eltoque/page';
import { ProviderAuthFailed, ProviderUnavailable } from '../../src/domain/rates/errors';
import { createAdminAuditRepository } from '../../src/server/db/admin-audit-repository';
import { eltoqueStatus, handleEltoqueAction, handleEltoqueStatus, handleInstrumentVisibility, type AdminEltoqueDeps, type AdminEltoqueOptions } from '../../src/server/admin/eltoque-service';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import { migrationExecutor } from '../../src/server/db/connection';
import { T0, cleanUp, environment, instrument, iso } from '../rates/support';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanUp();
});

const HASH = formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: Buffer.alloc(16, 1), hash: Buffer.alloc(32, 2) });
const parsed = parseScryptPhc(HASH);
if (!parsed.ok) throw new Error('fixture hash must parse');
const credentials = { username: 'operator', passwordHash: parsed.value, access: 'private', secondStep: { state: 'OFF' } } as const;

function setup(overrides: Partial<AdminEltoqueDeps> = {}) {
  const env = environment();
  env.provider.published = [instrument('USD', '500'), instrument('CAD', '350', { calculation: 'EMA' }), instrument('GBP', '640'), instrument('BTC', null)];
  const deps: AdminEltoqueDeps = { sync: env.sync, rates: env.rates, instruments: env.instruments, manualRates: env.manualRepository, health: env.health, audit: createAdminAuditRepository(env.db), clock: env.clock, newId: env.ids.newId, ...overrides };
  const options: AdminEltoqueOptions = { credentials, trustProxy: false, deps, databaseHealthy: () => true, log: () => undefined };
  const request = (body: unknown = {}, headers: Record<string, string> = {}) =>
    new Request('http://localhost:3000/api/admin/eltoque', { method: 'POST', headers: { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const audit = () => migrationExecutor(env.db).all('SELECT action, target FROM admin_audit ORDER BY rowid').map((row) => [row['action'], row['target']]);
  return { ...env, deps, options, request, audit, status: () => eltoqueStatus(deps) };
}
const dataOf = async (response: Response) => ((await response.json()) as { data: { result: ActionResult; status: EltoqueStatus } }).data;
const site = (status: EltoqueStatus) => Object.fromEntries(status.instruments.map((entry) => [entry.code, entry.site]));

describe('elTOQUE status for the dashboard', () => {
  it('reports connection, instruments and what needs attention, and never the key', async () => {
    const env = setup();
    env.provider.limits = { limit: '60', remaining: '58', reset: '-4', readAt: iso(T0) };
    await env.sync.syncNow();
    env.manualRate('EUR', '560', 'FALLBACK');
    env.manualRate('USD', '490', 'OVERRIDE');
    const response = handleEltoqueStatus(env.options);
    const text = await response.text();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(text).not.toContain('test-only-key-a');
    const { data } = JSON.parse(text) as { data: EltoqueStatus };
    expect(data.connection).toEqual({
      state: 'OK', stateOrigin: 'PROVIDER', keySource: 'file', key: 'CONFIGURED', lastSuccessAt: iso(T0), lastSuccessOrigin: 'PROVIDER', lastFailureAt: null, nextSyncAt: iso(T0 + 600_000), intervalSeconds: 600,
      quota: { limit: '60', remaining: '58', reset: '-4', readAt: iso(T0) },
    });
    expect(site(data)).toEqual({ BTC: 'NOT_USABLE', CAD: 'SHOWN', GBP: 'NEW', USD: 'SHOWN', EUR: 'NOT_PUBLISHED', MLC: 'NOT_PUBLISHED', MXN: 'NOT_PUBLISHED', ZELLE: 'NOT_PUBLISHED', CLA: 'NOT_PUBLISHED' });
    expect(data.summary).toEqual({ offered: 7, priced: 3, publishedFromProvider: 1, withoutRate: ['MLC', 'MXN', 'ZELLE', 'CLA'], stale: [], manualInUse: ['USD'], fallbackInUse: ['EUR'], oldManualRates: [] });
    expect(env.provider.calls).toHaveLength(1); // looking at the page asks elTOQUE nothing
  });

  it('reminds of old manual rates, lists recent errors newest first, and works with another source', async () => {
    const env = setup();
    env.manualRate('USD', '490', 'OVERRIDE');
    env.fail(new ProviderUnavailable());
    await env.sync.tick();
    env.advance(30 * 86_400);
    env.fail(new ProviderAuthFailed());
    await env.sync.tick();
    const status = env.status();
    expect(status.summary.oldManualRates).toEqual(['USD']);
    expect(status.recentErrors.map((error) => error.category)).toEqual(['ProviderAuthFailed', 'ProviderUnavailable']);
    expect(eltoqueStatus({ ...env.deps, sync: null })).toMatchObject({ active: false, connection: null });
  });

  it('does not exist while admin is disabled', async () => {
    const env = setup();
    const disabled = { ...env.options, credentials: null };
    expect(handleEltoqueStatus(disabled).status).toBe(404);
    expect((await handleEltoqueAction(env.request(), 'sync', disabled)).status).toBe(404);
    expect((await handleInstrumentVisibility(env.request({ visible: true }), 'GBP', disabled)).status).toBe(404);
  });
});

describe('test and synchronize', () => {
  it('a test leaves no rate and no audit row; a synchronization leaves both', async () => {
    const env = setup();
    const test = await dataOf(await handleEltoqueAction(env.request(), 'test', env.options));
    expect(test.result).toMatchObject({ outcome: 'OK', rates: 3 });
    expect(test.status.instruments).toEqual([]);
    expect(env.audit()).toEqual([]);
    const sync = await dataOf(await handleEltoqueAction(env.request(), 'sync', env.options));
    expect(sync.result).toMatchObject({ outcome: 'OK', applied: { discovered: ['USD', 'CAD', 'GBP', 'BTC'] } });
    expect(sync.status.connection?.lastSuccessAt).toBe(iso(T0));
    expect(env.audit()).toEqual([['rates_sync', null]]);
  });

  it('a provider failure is a normal answer, without an audit row', async () => {
    const env = setup();
    env.fail(new ProviderAuthFailed());
    const response = await handleEltoqueAction(env.request(), 'sync', env.options);
    expect(response.status).toBe(200);
    expect((await dataOf(response)).result.outcome).toBe('AUTH_REJECTED');
    expect(env.audit()).toEqual([]);
  });

  it('refuses another origin, a wrong content type and an unexpected body before asking elTOQUE', async () => {
    const env = setup();
    expect((await handleEltoqueAction(env.request({}, { origin: 'https://evil.example' }), 'sync', env.options)).status).toBe(403);
    expect((await handleEltoqueAction(env.request('x', { 'content-type': 'text/plain' }), 'sync', env.options)).status).toBeGreaterThanOrEqual(400);
    for (const body of ['{', '[]', { token: 'x' }]) expect((await handleEltoqueAction(env.request(body), 'test', env.options)).status).toBe(400);
    expect(env.provider.calls).toEqual([]);
  });

  it('says so when elTOQUE is not the source', async () => {
    const env = setup({ sync: null });
    expect((await dataOf(await handleEltoqueAction(env.request(), 'sync', env.options))).result.outcome).toBe('DISABLED');
  });
});

describe('showing and hiding currencies', () => {
  it('activates a new one and hides it again, each with its audit row; repeating it adds none', async () => {
    const env = setup();
    await env.sync.syncNow();
    const set = (code: string, visible: unknown) => handleInstrumentVisibility(env.request({ visible }), code, env.options);
    expect(site((await dataOf(await set('GBP', true))).status)['GBP']).toBe('SHOWN');
    expect((await set('GBP', true)).status).toBe(200);
    expect(site((await dataOf(await set('GBP', false))).status)['GBP']).toBe('HIDDEN');
    expect(site((await dataOf(await set('CAD', false))).status)['CAD']).toBe('HIDDEN');
    expect(env.audit()).toEqual([['instrument_show', 'GBP'], ['instrument_hide', 'GBP'], ['instrument_hide', 'CAD']]);
    for (const code of ['BTC', 'MLC', 'NOPE', "GBP' --"]) expect((await set(code, true)).status).toBe(404);
    for (const visible of ['true', 1, null, undefined]) expect((await set('GBP', visible)).status).toBe(400);
  });
});

describe('what a synchronization did, in numbers that mean one thing (F4)', () => {
  it('received, accepted and published are different counts', async () => {
    const env = setup();
    env.instruments.applyAnswer({ observedAt: iso(T0), receivedAt: iso(T0), instruments: [instrument('CAD', '349')], rejectedCodes: [], unidentified: 0 }, env.ids.newId);
    env.instruments.setVisible('CAD', false, iso(T0));
    env.provider.extra = { unidentified: 1 };
    const { result, status } = await dataOf(await handleEltoqueAction(env.request(), 'sync', env.options));
    // USD, CAD, GBP, BTC and one unreadable entry; BTC is never a rate; CAD is hidden and GBP is not activated.
    expect(result).toMatchObject({ outcome: 'OK', received: 5, rates: 3 });
    expect(status.summary.publishedFromProvider).toBe(1);
  });

  it('three-day-old data are accepted but not published as valid, and the message says so', async () => {
    const env = setup();
    env.provider.published = [instrument('USD', '500')];
    env.provider.extra = { observedAt: iso(T0 - 3 * 86_400_000) };
    const { result, status } = await dataOf(await handleEltoqueAction(env.request(), 'sync', env.options));
    expect(env.rate('USD').status).toBe('EXPIRED');
    expect(result).toMatchObject({ received: 1, rates: 1 });
    expect(status.summary.publishedFromProvider).toBe(0);
    const message = resultMessage('sync', result, { published: status.summary.publishedFromProvider, simulated: false });
    expect(message.tone).toBe('warn');
    expect(message.text).toContain('1 tasa aceptada. Aparecen por primera vez: USD. Ahora el sitio no muestra ninguna tasa vigente de elTOQUE');
    expect(`${message.title} ${message.text}`).not.toContain('al día');
  });

  it('a click that joins an automatic synchronization is traceable by its own request (A1)', async () => {
    const env = setup();
    const [, response] = await Promise.all([env.sync.tick(), handleEltoqueAction(env.request(), 'sync', env.options), handleEltoqueAction(env.request(), 'sync', env.options)]);
    expect(response.status).toBe(200);
    expect(env.provider.calls).toHaveLength(1);
    expect(env.audit()).toEqual([['rates_sync_join', null], ['rates_sync_join', null]]);
    const ids = migrationExecutor(env.db).all('SELECT DISTINCT request_id FROM admin_audit');
    expect(ids).toHaveLength(2);
    expect(ids.map((row) => row['request_id'])).toContain(response.headers.get('x-request-id'));
  });
});

describe('a simulated elTOQUE is always labelled (F5)', () => {
  it('its values are test data everywhere, and stay so until a real answer replaces them', async () => {
    const env = setup();
    expect(env.status().simulated).toBe(false);
    env.provider.extra = { isMock: true };
    await env.sync.syncNow();
    expect(env.rate('USD')).toMatchObject({ cupPerUnit: '500', isMock: true });
    expect(env.snapshots.latest('USD')?.isMock).toBe(true);
    expect(env.status().instruments.find((entry) => entry.code === 'USD')?.isMock).toBe(true);
    env.provider.extra = {};
    env.advance(60);
    await env.sync.syncNow();
    expect(env.rate('USD').isMock).toBe(false);
    expect(env.snapshots.latest('USD')?.isMock).toBe(false); // the same value, but a new row: the history says which one was real
    expect(env.status().instruments.find((entry) => entry.code === 'USD')?.isMock).toBe(false);
  });
});

describe('the page', () => {
  it('renders no data on the server and does not exist while admin is disabled', () => {
    vi.stubEnv('ADMIN_USERNAME', 'operator');
    vi.stubEnv('ADMIN_ACCESS', 'private');
    vi.stubEnv('ADMIN_PASSWORD_HASH', HASH);
    const html = renderToStaticMarkup(createElement(AdminEltoquePage));
    expect(html).toContain('>elTOQUE</h1>');
    expect(html).toContain('Cargando…');
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    expect(() => AdminEltoquePage()).toThrow();
  });

  it('explains every state and every result in words', async () => {
    const env = setup();
    await env.sync.syncNow();
    const status = env.status();
    const states = ['OK', 'PENDING', 'NOT_CONFIGURED', 'AUTH_REJECTED', 'RATE_LIMITED', 'NO_CONNECTION', 'INVALID_RESPONSE', 'CLOCK_SKEW', 'INTERRUPTED'] as const;
    const titles = states.map((state) => stateMessage({ ...status, connection: { ...(status.connection as NonNullable<EltoqueStatus['connection']>), state } }).title);
    expect(new Set(titles).size).toBe(states.length);
    expect(stateMessage({ ...status, connection: null }).title).toBe('Apagado');
    const outcomes = ['OK', 'NOT_CONFIGURED', 'AUTH_REJECTED', 'RATE_LIMITED', 'NO_CONNECTION', 'INVALID_RESPONSE', 'CLOCK_SKEW', 'WAIT', 'DISABLED'] as const;
    const site = { published: 2, simulated: false };
    for (const outcome of outcomes) expect(resultMessage('test', { outcome, retryInSeconds: 90, received: 4, rates: 3, rejected: 0, applied: null, recorded: true }, site).title).not.toBe('');
    expect(resultMessage('sync', { outcome: 'RATE_LIMITED', retryInSeconds: 90, received: null, rates: null, rejected: null, applied: null, recorded: true }, site).text).toBe('Prueba otra vez en 2 min.');
    expect(resultMessage('sync', { outcome: 'NO_CONNECTION', retryInSeconds: null, received: null, rates: null, rejected: null, applied: null, recorded: false }, site)).toMatchObject({ tone: 'bad', text: expect.stringContaining('no pudo guardar este resultado') as string });
    expect(resultMessage('sync', { outcome: 'OK', retryInSeconds: null, received: 5, rates: 3, rejected: 1, recorded: true, applied: { changes: [{ code: 'USD', from: '500', to: '512.5' }], discovered: ['GBP'], unpublished: ['CAD'] } }, site)).toEqual({
      tone: 'warn', title: 'Sincronización terminada.',
      text: 'En esta respuesta: 5 datos recibidos, 3 tasas aceptadas. 1 dato llegó dañado y se ignoró. USD: 500 → 512,5. Aparecen por primera vez: GBP. Ya no se publican: CAD. En total, el sitio muestra ahora 2 tasas vigentes de elTOQUE, de esta respuesta o de anteriores.',
    });
    expect(pending(status)).toEqual(['Sin tasa: EUR, MLC, MXN, ZELLE, CLA. Puedes poner una a mano.', 'elTOQUE publica una moneda nueva: GBP, Nombre GBP. No es pública todavía.']);
  });

  it('writes ages and values plainly', () => {
    expect([1, 59, 60, 3600, 7200, 86_400 * 3].map(duration)).toEqual(['1 s', '59 s', '1 min', '60 min', '2 h', '3 días']);
    expect([ago(null, T0), ago(iso(T0), T0), ago(iso(T0 - 600_000), T0)]).toEqual(['Nunca', 'Ahora mismo', 'Hace 10 min']);
    expect([value('350.25'), value('501'), value(null)]).toEqual(['350,25', '501', '—']);
  });
});
