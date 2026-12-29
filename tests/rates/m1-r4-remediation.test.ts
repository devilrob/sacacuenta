/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { pending, stateMessage } from '../../src/app/admin/eltoque/logic';
import type { ProviderAnswer } from '../../src/domain/rates/catalog';
import { ProviderInvalidResponse, ProviderRateLimited, ProviderUnavailable } from '../../src/domain/rates/errors';
import { es } from '../../src/i18n/es';
import { eltoqueStatus } from '../../src/server/admin/eltoque-service';
import { composeRates } from '../../src/server/rates/http';
import type { RateView } from '../../src/ui/rates';
import { RatesLanding } from '../../src/ui/rates/RatesLanding';
import { INTERVAL, cleanUp, environment, instrument } from './support';

/**
 * Regressions of the fourth review of milestone 1, as a matrix: what was observed × who said it × what is configured after the restart. This file uses
 * only what the previous candidate (75a46d4) already had, so it can be copied over that version as it is. The rows marked "control" pass there too.
 */

afterEach(cleanUp);

type Env = ReturnType<typeof environment>;
type Source = 'real' | 'simulated';
const CONFIG = { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800, refreshMinIntervalSeconds: 300 };
const ABSENT = /no publica esta moneda|No se publica ahora/;
const SOURCES = ['real', 'simulated'] as const;
const AFTER = ['manual', 'eltoque'] as const;

/** From now on this source is the configured one, as after a restart. */
function configure(env: Env, source: Source) {
  Object.assign(env.provider, { simulated: source === 'simulated' });
  return env.newSync();
}

async function observe(env: Env, source: Source, codes: readonly string[], extra: Partial<ProviderAnswer> = {}): Promise<void> {
  env.recover();
  env.provider.published = codes.map((code) => instrument(code, '500'));
  env.provider.extra = { ...extra, ...(source === 'simulated' ? { isMock: true } : {}) };
  expect(await configure(env, source).syncNow()).toMatchObject({ outcome: 'OK' });
  env.advance(INTERVAL);
}

/** The words of the row a visitor sees after a restart with this provider. */
function card(env: Env, code: string, rateProvider: (typeof AFTER)[number]): string {
  const rate = composeRates({ dataDir: env.dataDir, rateProvider, config: CONFIG, clock: env.clock }).service.snapshotRates().find((entry) => entry.code === code);
  return (/<(tr|li) class="rate-card"[\s\S]*?<\/\1>/.exec(renderToStaticMarkup(createElement(RatesLanding, { rates: [rate as RateView], anyMock: false, dictionary: es })))?.[0] ?? '').replace(/<[^>]+>/g, ' ');
}

const statusOf = (env: Env, sync: Env['sync'] | null) =>
  eltoqueStatus({ sync, rates: env.rates, instruments: env.instruments, manualRates: env.manualRepository, health: env.health, audit: { append: () => undefined }, clock: env.clock, newId: env.ids.newId });
/** elTOQUE by its own name, not as "elTOQUE simulado". */
const NAMES_REAL = /elTOQUE(?! simulado)/;
const names = (source: Source, text: string): void => {
  if (source === 'simulated') expect(text).not.toMatch(NAMES_REAL);
  else expect(text).not.toContain('simulado');
};

describe.each(SOURCES)('public card: said by the %s service', (source) => {
  describe.each(AFTER)('after a restart with RATE_PROVIDER=%s', (after) => {
    it.each([
      ['two conflicting entries of a currency never seen', { rejectedCodes: ['MLC'], repeated: 2, received: 3 }],
      ['a damaged entry of a currency never seen', { rejectedCodes: ['MLC'], received: 2 }],
    ])('%s are not an absence', async (_name, extra) => {
      const env = environment();
      await observe(env, source, ['USD'], extra);
      const text = card(env, 'MLC', after);
      expect(text).not.toMatch(ABSENT);
      expect(text).toContain('se descartó');
      names(source, text);
    });

    it('an answer with an unreadable entry says nothing about a currency never seen', async () => {
      const env = environment();
      await observe(env, source, ['USD'], { unidentified: 1 });
      const text = card(env, 'MLC', after);
      expect(text).not.toMatch(ABSENT);
      expect(text).toContain('sin confirmar');
      expect(text).not.toContain('elTOQUE');
    });

    it('a withdrawn currency that comes again, damaged, is not absent any more', async () => {
      const env = environment();
      await observe(env, source, ['USD', 'CAD']);
      await observe(env, source, ['USD']);
      await observe(env, source, ['USD'], { rejectedCodes: ['CAD'] });
      const text = card(env, 'CAD', after);
      expect(text).not.toMatch(ABSENT);
      expect(text).toContain('se descartó');
      expect(text).not.toContain('CUP'); // listed among the currencies without a value
    });

    it('a manual rate keeps the note about the entry that was discarded', async () => {
      const env = environment();
      await observe(env, source, ['USD'], { rejectedCodes: ['MLC'] });
      env.manualRate('MLC', '215', 'FALLBACK');
      const text = card(env, 'MLC', after);
      expect(text).toMatch(/215[^]*Tasa manual/);
      expect(text).not.toMatch(ABSENT);
    });

    it('control: published, withdrawn and never announced', async () => {
      const env = environment();
      await observe(env, source, ['USD', 'CAD']);
      await observe(env, source, ['USD']);
      expect(card(env, 'USD', after)).toMatch(source === 'real' ? /De dónde sale\s+elTOQUE/ : /De dónde sale\s+Datos de prueba/);
      for (const code of ['CAD', 'MLC']) {
        expect(card(env, code, after)).toMatch(ABSENT);
        names(source, card(env, code, after));
      }
    });

    it('control: an absence confirmed after a discarded entry is an absence', async () => {
      const env = environment();
      await observe(env, source, ['USD'], { rejectedCodes: ['MLC'] });
      await observe(env, source, ['USD']);
      expect(card(env, 'MLC', after)).toMatch(ABSENT);
    });
  });
});

describe('public card: observations of different sources', () => {
  it.each([['real', 'simulated'], ['simulated', 'real']] as const)('a %s value whose next entry, from the %s service, was discarded keeps its own source', async (first, second) => {
    const env = environment();
    await observe(env, first, ['USD', 'CAD']);
    await observe(env, second, ['USD'], { rejectedCodes: ['CAD'] });
    const text = card(env, 'CAD', 'manual');
    expect(text).toMatch(first === 'real' ? /De dónde sale\s+elTOQUE/ : /De dónde sale\s+Datos de prueba/);
    expect(text).toContain(second === 'real' ? 'que envió elTOQUE llegó' : 'que envió el elTOQUE simulado llegó');
  });
});

describe.each([['real', 'simulated'], ['simulated', 'real']] as const)('administration: done by the %s service, read after configuring the %s one', (did, configured) => {
  it('a wait after a 429 is attributed to the one that asked for it, and still respected', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(3600));
    await configure(env, did).syncNow();
    const sync = configure(env, configured);
    const message = stateMessage(statusOf(env, sync));
    expect(message.title).toBe('En espera');
    names(did, message.text);
    expect(await sync.syncNow()).toMatchObject({ outcome: 'RATE_LIMITED' });
    expect(env.provider.calls).toHaveLength(1);
  });

  it.each([['no answer', () => new ProviderUnavailable()], ['an unusable answer', () => new ProviderInvalidResponse()]])('a failure (%s) is not told as one of the configured service', async (_name, error) => {
    const env = environment();
    env.fail(error());
    await configure(env, did).syncNow();
    const status = statusOf(env, configure(env, configured));
    expect(status.connection?.state).toBe('PENDING');
    expect(statusOf(env, configure(env, did)).connection?.state).not.toBe('PENDING'); // control: the same service does tell it
  });

  it('a new currency is announced in the name of the one that sent it', async () => {
    const env = environment();
    await observe(env, did, ['USD', 'GBP']);
    for (const sync of [configure(env, configured), null]) {
      const line = pending(statusOf(env, sync)).find((item) => item.includes('GBP')) ?? '';
      expect(line).toContain('publica una moneda nueva: GBP');
      names(did, line);
    }
  });

  it('a discarded entry is not listed as "not published"', async () => {
    const env = environment();
    await observe(env, did, ['USD'], { rejectedCodes: ['MLC'] });
    expect(statusOf(env, configure(env, configured)).instruments.find((row) => row.code === 'MLC')?.site).not.toBe('NOT_PUBLISHED');
  });
});
