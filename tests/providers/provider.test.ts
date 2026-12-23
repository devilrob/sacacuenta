/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import {
  ProviderAuthFailed,
  ProviderInvalidResponse,
  ProviderRateLimited,
  ProviderTimeout,
  ProviderUnavailable,
} from '../../src/domain/rates/errors';
import { RateValidationError } from '../../src/domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext } from '../../src/domain/rates/provider';
import { selectExchangeRateProvider } from '../../src/server/providers/registry';

const rateSet = {
  quotes: [{ code: 'USD' as const, cupPerUnit: '710.00', observedAt: '2026-09-21T20:00:00.000Z', fetchedAt: '2026-09-21T20:00:00.000Z', source: 'fake', isMock: true }],
};

const fakeProvider: ExchangeRateProvider = {
  id: 'fake-mock',
  kind: 'mock',
  async getRates(context: GetRatesContext) {
    expect(context.now.toISOString()).toBe('2026-09-21T20:00:00.000Z');
    expect(context.signal.aborted).toBe(false);
    return rateSet;
  },
};

describe('ExchangeRateProvider port and errors (ARC-RATE-1, ARC-RATE-3, ARC-RATE-10)', () => {
  it('is sufficient for an injected fake provider returning the accepted RateSet model', async () => {
    const provider = selectExchangeRateProvider('mock', [fakeProvider]);
    const result = await provider.getRates({ now: new Date('2026-09-21T20:00:00.000Z'), signal: new AbortController().signal });
    expect(result).toBe(rateSet);
    expect(result.quotes[0]?.cupPerUnit).toBe('710.00');
  });

  it('selects only a matching injected provider and reports an unavailable configured kind', () => {
    expect(selectExchangeRateProvider('mock', [fakeProvider])).toMatchObject({ id: fakeProvider.id, kind: 'mock' });
    expect(() => selectExchangeRateProvider('manual', [fakeProvider])).toThrow(ProviderUnavailable);
  });

  it('applies the accepted RateSet validation boundary to an injected provider result', async () => {
    const invalidProvider: ExchangeRateProvider = {
      ...fakeProvider,
      async getRates() {
        return { quotes: [{ ...rateSet.quotes[0], cupPerUnit: 0 }] } as unknown as typeof rateSet;
      },
    };
    await expect(selectExchangeRateProvider('mock', [invalidProvider]).getRates({ now: new Date('2026-09-21T20:00:00.000Z'), signal: new AbortController().signal })).rejects.toBeInstanceOf(RateValidationError);
  });

  it('exposes the required typed provider error taxonomy', () => {
    expect(new ProviderUnavailable()).toBeInstanceOf(ProviderUnavailable);
    expect(new ProviderTimeout()).toBeInstanceOf(ProviderTimeout);
    expect(new ProviderAuthFailed()).toBeInstanceOf(ProviderAuthFailed);
    expect(new ProviderInvalidResponse()).toBeInstanceOf(ProviderInvalidResponse);
    expect(new ProviderRateLimited(30).retryAfter).toBe(30);
  });
});
