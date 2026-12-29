/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { es } from '../../src/i18n/es';
import { composeRates } from '../../src/server/rates/http';
import { createProviderSync } from '../../src/server/rates/sync';
import { RatesLanding } from '../../src/ui/rates/RatesLanding';
import type { RateView } from '../../src/ui/rates';
import { answer, jsonResponse, makeClient, rate, scriptedFetch } from '../providers/eltoque/helpers';
import { INTERVAL, cleanUp, environment, instrument } from './support';

/**
 * Regressions of the third independent review of milestone 1. This file uses only what the previous candidate (2175e52) already had, so it can be copied
 * over that version as it is: every test fails there, except the ones whose name starts with "control".
 */

afterEach(cleanUp);

type Env = ReturnType<typeof environment>;
const CONFIG = { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800, refreshMinIntervalSeconds: 300 };
const REAL = 'elTOQUE no publica esta moneda ahora.';
const SIMULATED = 'El elTOQUE simulado no publica esta moneda ahora.';

/** One synchronization with these currencies, from the real service or from a simulation. */
async function synchronize(env: Env, source: 'real' | 'simulated', codes: readonly string[]): Promise<void> {
  env.provider.published = codes.map((code) => instrument(code, '500'));
  env.provider.extra = source === 'simulated' ? { isMock: true } : {};
  expect(await env.newSync().syncNow()).toMatchObject({ outcome: 'OK' });
  env.advance(INTERVAL);
}

/** The row a visitor sees after the application restarts with this provider. */
function card(env: Env, code: string, rateProvider: 'eltoque' | 'manual' = 'manual'): string {
  const found = composeRates({ dataDir: env.dataDir, rateProvider, config: CONFIG, clock: env.clock }).service.snapshotRates().find((entry) => entry.code === code);
  return /<(tr|li) class="rate-card"[\s\S]*?<\/\1>/.exec(renderToStaticMarkup(createElement(RatesLanding, { rates: [found as RateView], anyMock: false, dictionary: es })))?.[0] ?? '';
}

describe('F5 a withdrawal has the origin of the answer that made it, not of the value before it nor of the configuration', () => {
  it.each(['manual', 'eltoque'] as const)('F5 a real value withdrawn by a simulation, after a restart with RATE_PROVIDER=%s', async (provider) => {
    const env = environment();
    await synchronize(env, 'real', ['USD', 'CAD']);
    await synchronize(env, 'simulated', ['USD']);
    expect(card(env, 'CAD', provider)).toContain(SIMULATED);
    expect(card(env, 'CAD', provider)).not.toContain(`>${REAL}`);
    env.manualRate('CAD', '345', 'FALLBACK');
    expect(card(env, 'CAD', provider)).toContain(SIMULATED);
  });

  it('F5 a simulated value that the real service does not publish is a real observation', async () => {
    const env = environment();
    await synchronize(env, 'simulated', ['USD', 'CAD']);
    await synchronize(env, 'real', ['USD']);
    expect(card(env, 'CAD')).toContain(`>${REAL}`);
  });

  it('F5 the real service confirms what a simulation had withdrawn', async () => {
    const env = environment();
    await synchronize(env, 'simulated', ['USD', 'CAD']);
    await synchronize(env, 'simulated', ['USD']);
    expect(card(env, 'CAD')).toContain(SIMULATED);
    await synchronize(env, 'real', ['USD']);
    expect(card(env, 'CAD')).toContain(`>${REAL}`);
  });

  it('F5 a currency never seen follows the last complete answer, whatever is left of an older simulation', async () => {
    const env = environment();
    await synchronize(env, 'simulated', ['USD', 'CAD']);
    await synchronize(env, 'real', ['USD']);
    expect(card(env, 'MLC')).toContain(`>${REAL}`);
  });

  it('F5 a real server does not present the success of a simulation as its own, and asks at once', async () => {
    const env = environment();
    await synchronize(env, 'simulated', ['USD']);
    env.advance(-INTERVAL + 1);
    env.provider.extra = {};
    const sync = env.newSync();
    expect(sync.status().state).toBe('PENDING');
    await sync.tick();
    expect(env.provider.calls).toHaveLength(2);
    expect(sync.status().state).toBe('OK');
  });

  it('control: withdrawals whose value and answer have the same origin', async () => {
    const env = environment();
    await synchronize(env, 'real', ['USD', 'CAD']);
    await synchronize(env, 'real', ['USD']);
    expect(card(env, 'CAD')).toContain(`>${REAL}`);
    expect(card(env, 'USD')).toContain('href="https://eltoque.com/tasas-de-cambio-cuba"');
  });

  it('control: an answer with an unreadable entry withdraws nothing', async () => {
    const env = environment();
    await synchronize(env, 'real', ['USD', 'CAD']);
    env.provider.published = [instrument('USD', '500')];
    env.provider.extra = { isMock: true, unidentified: 1 };
    await env.newSync().syncNow();
    expect(card(env, 'CAD')).not.toContain('no publica');
    expect(card(env, 'CAD')).toContain('href="https://eltoque.com/tasas-de-cambio-cuba"');
  });
});

describe('F4 every discarded entry is counted, not every discarded code', () => {
  const count = async (entries: unknown[]) => {
    const env = environment();
    const { client } = makeClient(scriptedFetch(jsonResponse(JSON.stringify(answer(entries)))).fetchImpl);
    const sync = createProviderSync({ provider: client, credential: () => env.key.current, instruments: env.instruments, health: env.health, clock: { now: () => new Date() }, newId: env.ids.newId, intervalSeconds: INTERVAL });
    return sync.testConnection();
  };

  it.each([
    ['one code twice', [rate('USD', 500), rate('EUR', 560), rate('EUR', 561)], { received: 3, rates: 1, rejected: 2 }],
    ['one code three times', [rate('USD', 500), rate('EUR', 560), rate('EUR', 561), rate('EUR', 562)], { received: 4, rates: 1, rejected: 3 }],
    ['a repeated code, a bad value and an unreadable entry', [rate('USD', 500), rate('EUR', 560), rate('EUR', 561), rate('CAD', 'x'), null], { received: 5, rates: 1, rejected: 4 }],
    ['a repeated code whose first entry was already bad', [rate('USD', 500), rate('EUR', 'x'), rate('EUR', 561)], { received: 3, rates: 1, rejected: 2 }],
  ])('F4 %s', async (_name, entries, expected) => {
    expect(await count(entries)).toMatchObject({ outcome: 'OK', ...expected });
  });

  it('control: without repeated codes', async () => {
    expect(await count([rate('USD', 500), rate('CAD', 'x'), rate('BTC', 1, { tipo: 'cripto' })])).toMatchObject({ received: 3, rates: 1, rejected: 1 });
  });
});
