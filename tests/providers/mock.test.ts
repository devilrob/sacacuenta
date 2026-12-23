/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ProviderTimeout, ProviderUnavailable } from '../../src/domain/rates/errors';
import { RateValidationError } from '../../src/domain/rates/model';
import { MockRateProvider, type MockRateFixture } from '../../src/server/providers/mock';

const fixture = JSON.parse(readFileSync(new URL('../../fixtures/rates/mock-rates.dev.json', import.meta.url), 'utf8')) as MockRateFixture;
const fixedContext = () => ({ now: new Date('2026-09-21T20:00:00.000Z'), signal: new AbortController().signal });

describe('MockRateProvider (ARC-RATE-5, ARC-RATE-7, E-TEST-1)', () => {
  it('returns byte-identical deterministic fixture output with mock marking and source', async () => {
    const provider = new MockRateProvider(fixture);
    const first = await provider.getRates(fixedContext());
    const second = await provider.getRates(fixedContext());
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.quotes.every((quote) => quote.isMock && quote.source === 'mock')).toBe(true);
    expect(first.quotes.map(({ code, cupPerUnit }) => [code, cupPerUnit])).toEqual([
      ['USD', '710.00'], ['EUR', '810.00'], ['MLC', '448.09'], ['CAD', '467.11'], ['MXN', '49.94'], ['ZELLE', '696.83'], ['CLA', '621.90'],
    ]);
    expect(first.quotes.every((quote) => quote.observedAt === fixedContext().now.toISOString() && quote.fetchedAt === fixedContext().now.toISOString())).toBe(true);
  });

  it.each([false, undefined, 'true', 1])('rejects fixture metadata when _meta.mock is not exactly true: %p', (mock) => {
    expect(() => new MockRateProvider({ ...fixture, _meta: { ...fixture._meta, mock } })).toThrow(TypeError);
  });

  it('uses no network access', async () => {
    const originalFetch = globalThis.fetch;
    const forbiddenFetch = vi.fn(() => { throw new Error('network access is forbidden'); });
    globalThis.fetch = forbiddenFetch;
    try {
      await new MockRateProvider(fixture).getRates(fixedContext());
      expect(forbiddenFetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('models deterministic fail and timeout scenarios without sleeping', async () => {
    const failed = new MockRateProvider(fixture);
    failed.fail();
    await expect(failed.getRates(fixedContext())).rejects.toBeInstanceOf(ProviderUnavailable);
    const timedOut = new MockRateProvider(fixture);
    timedOut.timeout();
    await expect(timedOut.getRates(fixedContext())).rejects.toBeInstanceOf(ProviderTimeout);
  });

  it('changes valid rates deterministically and rejects invalid changes through the accepted model validator', async () => {
    const provider = new MockRateProvider(fixture);
    provider.changeRates({ USD: '711.25' });
    expect((await provider.getRates(fixedContext())).quotes.find((quote) => quote.code === 'USD')?.cupPerUnit).toBe('711.25');
    expect(() => provider.changeRates({ USD: '0.0' })).toThrow(RateValidationError);
    expect(() => provider.changeRates({ USD: 710 })).toThrow(TypeError);
    expect(() => provider.changeRates({ CUP: '1.00' })).toThrow(TypeError);
    expect(() => provider.changeRates({ USD: '1e3' })).toThrow(RateValidationError);
  });

  it('proves fixture documentation labels values as not live market data', () => {
    const readme = readFileSync(new URL('../../fixtures/rates/README.md', import.meta.url), 'utf8');
    expect(readme).toMatch(/mock data/i);
    expect(readme).toMatch(/development and tests/i);
    expect(readme).toMatch(/not live market data/i);
    expect(readme).toMatch(/never be presented as a live external rate feed/i);
  });
});
