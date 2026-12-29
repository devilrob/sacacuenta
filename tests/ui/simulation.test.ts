/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RootLayout from '../../src/app/layout';
import { pending, resultMessage, stateMessage, type EltoqueStatus } from '../../src/app/admin/eltoque/logic';
import { providerLabel } from '../../src/app/admin/rates/logic';
import { getDictionary } from '../../src/i18n';
import { eltoqueStatus } from '../../src/server/admin/eltoque-service';
import { handleRatesRequest } from '../../src/server/rates/http';
import { RatesLanding, type RateView } from '../../src/ui/rates';
import { cleanUp, environment, instrument } from '../rates/support';

/** A demonstration never passes its invented rates off as elTOQUE's, and says what it is before the first one (F5). */

afterEach(() => {
  vi.unstubAllEnvs();
  cleanUp();
});

const d = getDictionary();
const layout = () => renderToStaticMarkup(createElement(RootLayout, null, 'CONTENT'));
const simulate = (env: Record<string, string> = {}) => {
  for (const [name, value] of Object.entries({ RATE_PROVIDER: 'eltoque', ELTOQUE_SIMULATED: 'true', ELTOQUE_BASE_URL: 'https://127.0.0.1:9', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-simulated', ...env })) vi.stubEnv(name, value);
};
/** The name elTOQUE, unless what follows says that it is a simulated one. */
const REAL = /elTOQUE(?! simulado)/;

describe('a server with a simulated elTOQUE', () => {
  it('says so on every page, before any content', () => {
    simulate();
    const html = layout();
    expect(html).toContain(d.simulation.notice);
    expect(html.indexOf(d.simulation.notice)).toBeLessThan(html.indexOf('CONTENT'));
  });

  it.each([[{ ELTOQUE_SIMULATED: 'false' }], [{ RATE_PROVIDER: 'manual' }]])('a server with %o does not', (env) => {
    simulate(env);
    expect(layout()).not.toContain(d.simulation.label);
  });

  it('the public answer says so with an empty database', async () => {
    const env = environment();
    simulate({ DATA_DIR: env.dataDir });
    const read = async () => ((await (await handleRatesRequest()).json()) as { meta: object }).meta;
    expect(await read()).toMatchObject({ anyMock: false, simulated: true });
    vi.stubEnv('ELTOQUE_SIMULATED', 'false');
    expect(await read()).not.toHaveProperty('simulated');
  });

  it('the administration never calls it just elTOQUE, whatever happened', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('GBP', '640')];
    env.provider.extra = { isMock: true };
    Object.assign(env.provider, { simulated: true });
    const sync = env.newSync();
    await sync.tick();
    env.manualRate('EUR', '560', 'FALLBACK');
    const status = eltoqueStatus({ sync, rates: env.rates, instruments: env.instruments, manualRates: env.manualRepository, health: env.health, audit: { append: () => undefined }, clock: env.clock, newId: env.ids.newId });
    const connection = status.connection as NonNullable<EltoqueStatus['connection']>;
    const states = ['OK', 'PENDING', 'INTERRUPTED', 'NOT_CONFIGURED', 'AUTH_REJECTED', 'RATE_LIMITED', 'NO_CONNECTION', 'INVALID_RESPONSE', 'CLOCK_SKEW'] as const;
    const outcomes = ['OK', 'NOT_CONFIGURED', 'AUTH_REJECTED', 'RATE_LIMITED', 'NO_CONNECTION', 'INVALID_RESPONSE', 'CLOCK_SKEW', 'WAIT'] as const;
    const empty = { retryInSeconds: null, received: 2, rates: 2, rejected: 0, applied: null, recorded: true };
    const texts = [
      ...states.map((state) => stateMessage({ ...status, connection: { ...connection, state } })),
      ...outcomes.flatMap((outcome) => (['test', 'sync'] as const).flatMap((action) => [0, 1].map((published) => resultMessage(action, { ...empty, outcome }, { published, simulated: true })))),
      ...pending(status),
      providerLabel({ id: 'eltoque-v2', kind: 'eltoque', simulated: true }),
    ].map((text) => JSON.stringify(text));
    expect(texts.some((text) => text.includes('elTOQUE simulado'))).toBe(true);
    for (const text of texts) expect(text).not.toMatch(REAL);
  });
});

describe('the rate cards', () => {
  const base: RateView = { code: 'USD', cupPerUnit: '500', status: 'FRESH', ageSeconds: 0, source: 'eltoque', isMock: true, isFallback: false, calculation: 'MEDIAN', notPublished: false, simulated: true };
  const card = (rate: Partial<RateView>) => renderToStaticMarkup(createElement(RatesLanding, { rates: [{ ...base, ...rate }], anyMock: false, dictionary: d }));

  it('a simulated value, its calculation and a simulated withdrawal are never attributed to elTOQUE', () => {
    expect(card({})).toContain('(cálculo simulado)');
    expect(card({})).not.toMatch(REAL);
    const gone = card({ cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, source: null, isMock: false, calculation: null, notPublished: true });
    expect(gone).toContain(d.rates.notPublishedSimulated);
    expect(gone).not.toMatch(REAL);
  });

  it('real ones are, as before', () => {
    const real = card({ isMock: false, simulated: false, notPublished: true });
    expect(real).toContain(d.rates.notPublished);
    expect(real).toContain(d.rateCalculation.MEDIAN);
    expect(real).not.toContain('simulad');
  });
});
