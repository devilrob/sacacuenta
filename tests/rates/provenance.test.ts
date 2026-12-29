/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { pending, resultMessage, siteText, sourceSummary, stateMessage, withdrawalNote } from '../../src/app/admin/eltoque/logic';
import { healthText, originLabel, simulationText } from '../../src/app/admin/rates/logic';
import { errorText } from '../../src/app/admin/words';
import { ProviderRateLimited, ProviderTimeout } from '../../src/domain/rates/errors';
import { es } from '../../src/i18n/es';
import { eltoqueStatus } from '../../src/server/admin/eltoque-service';
import { migrationExecutor } from '../../src/server/db/connection';
import { composeRates, handleRatesRequest } from '../../src/server/rates/http';
import type { RateView } from '../../src/ui/rates';
import { RatesLanding } from '../../src/ui/rates/RatesLanding';
import { INTERVAL, cleanUp, environment, instrument } from './support';

/** Where each stored fact comes from: records older than the marks, and what the administration says. */

afterEach(cleanUp);

const CONFIG = { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800, refreshMinIntervalSeconds: 300 };
type Env = ReturnType<typeof environment>;
const serviceOf = (env: Env) => composeRates({ dataDir: env.dataDir, rateProvider: 'manual', config: CONFIG, clock: env.clock }).service;
const statusOf = (env: Env) =>
  eltoqueStatus({ sync: env.sync, rates: env.rates, instruments: env.instruments, manualRates: env.manualRepository, health: env.health, audit: { append: () => undefined }, clock: env.clock, newId: env.ids.newId });

/** USD published and CAD withdrawn, as a version before the marks left them. */
async function legacy(): Promise<Env> {
  const env = environment();
  env.provider.published = [instrument('USD', '500'), instrument('CAD', '350')];
  await env.sync.tick();
  env.advance(INTERVAL);
  env.provider.published = [instrument('USD', '500')];
  await env.sync.tick();
  const sql = migrationExecutor(env.db);
  sql.run('UPDATE provider_instruments SET sync_id = NULL, unpublished_is_mock = NULL');
  sql.run('UPDATE provider_sync_state SET answer_is_mock = NULL, absence_is_mock = NULL');
  return env;
}

describe('records whose origin was not stored', () => {
  it('are attributed to nobody: value, withdrawal and a currency never seen', async () => {
    const env = await legacy();
    const { data } = (await (await handleRatesRequest({ service: serviceOf(env) })).json()) as { data: { rates: RateView[] } };
    const of = (code: string) => data.rates.find((entry) => entry.code === code) as RateView;
    expect(of('USD')).toMatchObject({ cupPerUnit: '500', source: 'unknown', isMock: false, unverified: true, calculation: 'MEDIAN' });
    expect(of('CAD')).toMatchObject({ cupPerUnit: null, notPublished: true, unverified: true });
    for (const code of ['USD', 'CAD', 'MLC']) {
      expect(of(code)).not.toHaveProperty('simulated');
      const html = renderToStaticMarkup(createElement(RatesLanding, { rates: [of(code)], anyMock: false, dictionary: es }));
      expect(html, code).not.toMatch(/elTOQUE|eltoque/);
      expect(html, code).toContain('sin confirmar');
    }
    expect(originLabel(of('USD'))).toBe('Sin confirmar');
  });

  it('the administration says which, counts none as elTOQUE, and the next synchronization settles them', async () => {
    const env = await legacy();
    const origins = () => Object.fromEntries(statusOf(env).instruments.map((row) => [row.code, row.origin]));
    expect(origins()).toMatchObject({ USD: 'UNKNOWN', CAD: 'UNKNOWN', MLC: 'UNKNOWN' });
    expect(statusOf(env).summary.publishedFromProvider).toBe(0);
    env.advance(INTERVAL);
    await env.sync.tick();
    expect(origins()).toMatchObject({ USD: 'PROVIDER', CAD: 'PROVIDER', MLC: 'PROVIDER' });
    expect(statusOf(env).summary.publishedFromProvider).toBe(1);
  });
});

describe('the date and the count of a withdrawal', () => {
  it('stay when the same source repeats it, and are new when another source observes it', async () => {
    const env = environment();
    const answer = async (codes: string[], isMock: boolean) => {
      env.advance(INTERVAL);
      env.provider.published = codes.map((code) => instrument(code, '500'));
      env.provider.extra = { isMock };
      return (await env.newSync().syncNow()).applied?.unpublished;
    };
    const cad = () => env.instruments.list().find((row) => row.code === 'CAD');
    await answer(['USD', 'CAD'], false);
    expect(await answer(['USD'], true)).toEqual(['CAD']);
    const first = cad()?.unpublishedAt;
    expect(await answer(['USD'], true)).toEqual([]);
    expect(cad()).toMatchObject({ unpublishedAt: first, origin: 'PROVIDER', withdrawalOrigin: 'SIMULATION' });
    expect(await answer(['USD'], false)).toEqual([]);
    expect(cad()?.withdrawalOrigin).toBe('PROVIDER');
    expect(cad()?.unpublishedAt).not.toBe(first);
    await answer(['USD', 'CAD'], false);
    expect(cad()).toMatchObject({ published: true, unpublishedAt: null, withdrawalOrigin: null });
  });
});

describe('what the administration counts', () => {
  it('values left from a simulation are not rates of elTOQUE on a real server', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('EUR', '560')];
    env.provider.extra = { isMock: true };
    await env.sync.tick();
    env.advance(INTERVAL);
    env.provider.published = [instrument('USD', '501')];
    env.provider.extra = { rejectedCodes: ['EUR'] };
    await env.sync.tick();
    expect(statusOf(env).summary.publishedFromProvider).toBe(1);
    expect(env.rate('EUR')).toMatchObject({ cupPerUnit: '560', isMock: true, simulated: true });
  });

  it('repeated and damaged entries are told apart, and every one is counted', () => {
    const text = (rejected: number, repeated: number) =>
      resultMessage('test', { outcome: 'OK', retryInSeconds: null, received: 9, rates: 4, rejected, repeated, applied: null, recorded: true }, { published: 0, simulated: false }).text;
    expect(text(5, 3)).toContain('En esta respuesta: 9 datos recibidos, 4 tasas aceptadas. 2 datos llegaron dañados y se ignoraron. 3 datos llegaron con la moneda repetida y se descartaron todos.');
    expect(text(2, 2)).not.toContain('dañado');
    expect(text(1, 0)).not.toContain('repetida');
    expect(withdrawalNote('PROVIDER')).toBe('');
    expect(withdrawalNote('SIMULATION')).toContain('simulado');
  });
});

describe('a discarded entry, as it is stored', () => {
  const rejections = (env: Env) => env.instruments.syncState()?.rejections.map(({ code, origin }) => [code, origin]);
  const answer = async (env: Env, codes: string[], extra: object) => {
    env.advance(INTERVAL);
    env.provider.published = codes.map((code) => instrument(code, '500'));
    env.provider.extra = extra;
    await env.newSync().syncNow();
  };

  it('stays through incomplete answers and ends with a usable entry or a confirmed absence; only for currencies this site knows', async () => {
    const env = environment();
    await answer(env, ['USD'], { rejectedCodes: ['MLC', 'CAD', 'XYZ'], isMock: true });
    expect(rejections(env)).toEqual([['CAD', 'SIMULATION'], ['MLC', 'SIMULATION']]);
    await answer(env, ['USD'], { unidentified: 1 });
    expect(rejections(env)).toEqual([['CAD', 'SIMULATION'], ['MLC', 'SIMULATION']]);
    await answer(env, ['USD', 'CAD'], { rejectedCodes: ['MLC'] });
    expect(rejections(env)).toEqual([['MLC', 'PROVIDER']]);
    await answer(env, ['USD', 'CAD'], {});
    expect(rejections(env)).toEqual([]);
    expect(env.rate('MLC')).toMatchObject({ notPublished: true, availability: { state: 'NOT_PUBLISHED', origin: 'PROVIDER' } });
  });

  it('does not change the value that was there, and dates again an absence that follows it', async () => {
    const env = environment();
    await answer(env, ['USD', 'CAD'], {});
    await answer(env, ['USD'], { rejectedCodes: ['CAD'] });
    expect(env.rate('CAD')).toMatchObject({ cupPerUnit: '500', source: 'eltoque', isFallback: true, notPublished: false, availability: { state: 'REJECTED', origin: 'PROVIDER' } });
    await answer(env, ['USD'], {});
    const first = env.instruments.list().find((row) => row.code === 'CAD')?.unpublishedAt;
    await answer(env, ['USD'], { rejectedCodes: ['CAD'] });
    expect(env.rate('CAD')).toMatchObject({ status: 'UNAVAILABLE', notPublished: false });
    await answer(env, ['USD'], {});
    expect(env.instruments.list().find((row) => row.code === 'CAD')?.unpublishedAt).not.toBe(first);
  });

  it('the public answer adds `availability` only when there is something to tell', async () => {
    const env = environment();
    await answer(env, ['USD'], { rejectedCodes: ['MLC'] });
    const { data } = (await (await handleRatesRequest({ service: serviceOf(env) })).json()) as { data: { rates: RateView[] } };
    const of = (code: string) => data.rates.find((entry) => entry.code === code);
    expect(of('USD')).not.toHaveProperty('availability');
    expect(of('MLC')).toMatchObject({ notPublished: false, availability: { state: 'REJECTED', origin: 'PROVIDER' } });
    expect(of('CAD')).toMatchObject({ notPublished: true, availability: { state: 'NOT_PUBLISHED', origin: 'PROVIDER' } });
  });
});

describe('failures and waits stored before their origin was recorded', () => {
  it('name nobody, and the wait is still respected', async () => {
    const env = environment();
    env.fail(new ProviderTimeout());
    await env.sync.tick();
    env.advance(INTERVAL);
    env.fail(new ProviderRateLimited(3600));
    await env.sync.tick();
    const sql = migrationExecutor(env.db);
    sql.run('UPDATE provider_sync_state SET attempt_is_mock = NULL, wait_is_mock = NULL');
    // The log is append-only: a row as the previous version wrote it.
    sql.run("INSERT INTO provider_health (id, provider_id, at, outcome, error_category) VALUES (?, 'eltoque-v2', ?, 'FAILURE', 'ProviderTimeout')", env.ids.newId(), new Date(env.clock.now().getTime() + 1000).toISOString());
    const sync = env.newSync();
    const status = eltoqueStatus({ sync, rates: env.rates, instruments: env.instruments, manualRates: env.manualRepository, health: env.health, audit: { append: () => undefined }, clock: env.clock, newId: env.ids.newId });
    expect(stateMessage(status)).toMatchObject({ title: 'En espera', text: 'El proveedor pidió esperar. Las tasas guardadas se siguen usando.' });
    expect(status.recentErrors.map((error) => errorText(error.category, error.origin, false))).toEqual(['El proveedor tardó demasiado en responder (sin confirmar)', 'Límite de peticiones alcanzado', 'elTOQUE tardó demasiado en responder']);
    expect((await sync.syncNow()).outcome).toBe('RATE_LIMITED');
  });
});

describe('the words of the administration, by who did it and not by what is configured', () => {
  it('failures and the last success', () => {
    expect((['PROVIDER', 'SIMULATION', 'UNKNOWN'] as const).map((origin) => errorText('ProviderUnavailable', origin, false))).toEqual(['elTOQUE no respondió', 'elTOQUE simulado no respondió', 'El proveedor no respondió (sin confirmar)']);
    expect(errorText('ProviderUnavailable', 'PROVIDER', true)).toBe('elTOQUE no respondió (real)');
    expect(errorText('ProviderRateLimited', 'SIMULATION', false)).toBe('Límite de peticiones alcanzado (simulado)');
    const health = { lastSuccessAt: 'A', lastSuccessOrigin: 'SIMULATION', lastFailureAt: 'B', lastFailureCategory: 'ProviderTimeout', lastFailureOrigin: 'PROVIDER' } as const;
    expect(healthText({ health, provider: { id: 'eltoque-v2', kind: 'eltoque' } }, String)).toBe('Última respuesta correcta: A (simulado) · Último fallo: B (elTOQUE tardó demasiado en responder) · Hora de La Habana');
    expect(simulationText({ anyMock: true, provider: null })).toContain('los que la tabla marca así');
    expect(simulationText({ anyMock: false, provider: null })).toBe('');
  });

  it('the table: a discarded entry, and whose values it shows', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('GBP', '640')];
    env.provider.extra = { rejectedCodes: ['MLC'], isMock: true };
    await env.sync.tick();
    env.advance(INTERVAL);
    env.provider.published = [instrument('USD', '500')];
    env.provider.extra = { rejectedCodes: ['GBP'], unidentified: 1 };
    await env.sync.tick();
    const status = statusOf(env);
    const text = (code: string) => siteText(status.instruments.find((row) => row.code === code) as (typeof status.instruments)[number], false, env.clock.now().getTime());
    expect(text('USD')).toBe('Activa');
    expect(text('GBP')).toBe('Nueva, sin activar. Su último dato llegó dañado o repetido y se descartó, ahora mismo');
    expect(text('MLC')).toBe('Dato descartado (simulado), hace 10 min. Llegó dañado o repetido');
    expect(text('EUR')).toBe('No publicada (simulado)');
    expect(pending(status).join()).toContain('elTOQUE simulado publica una moneda nueva: GBP');
    expect(sourceSummary(status.instruments)).toEqual({ real: true, text: 'Lo marcado como simulado es inventado, no de elTOQUE.' });
    expect(sourceSummary([{ site: 'SHOWN', valueOrigin: 'SIMULATION' }])).toMatchObject({ real: false, text: expect.stringContaining('Fuente: simulación') as string });
    expect(sourceSummary([{ site: 'SHOWN', valueOrigin: 'UNKNOWN' }])).toMatchObject({ real: false, text: expect.stringContaining('sin confirmar') as string });
  });
});
