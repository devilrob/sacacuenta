/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resultMessage, withdrawalNote } from '../../src/app/admin/eltoque/logic';
import { originLabel } from '../../src/app/admin/rates/logic';
import { es } from '../../src/i18n/es';
import { eltoqueStatus } from '../../src/server/admin/eltoque-service';
import { migrationExecutor } from '../../src/server/db/connection';
import { composeRates, handleRatesRequest } from '../../src/server/rates/http';
import type { RateView } from '../../src/ui/rates';
import { RateCard } from '../../src/ui/rates/RatesLanding';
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
      const html = renderToStaticMarkup(createElement(RateCard, { rate: of(code), dictionary: es }));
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
