/** Author: Roberto Martin — www.getconnection.us */

import { ProviderTimeout, ProviderUnavailable } from '../../domain/rates/errors';
import { validateRateSet, type RateSet } from '../../domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext, RateProviderKind } from '../../domain/rates/provider';

type FixtureRates = Record<string, string>;

export interface MockRateFixture {
  readonly _meta: {
    readonly mock: boolean;
    readonly notLiveMarketData?: boolean;
    readonly description?: string;
  };
  readonly rates: FixtureRates;
}

type MockScenario = 'normal' | 'fail' | 'timeout';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateFixture(fixture: unknown): FixtureRates {
  if (!isRecord(fixture) || !isRecord(fixture._meta) || fixture._meta.mock !== true || !isRecord(fixture.rates)) {
    throw new TypeError('Mock fixture must declare _meta.mock exactly true and provide rates');
  }

  const rates: FixtureRates = {};
  for (const [code, value] of Object.entries(fixture.rates)) {
    if (typeof value !== 'string') throw new TypeError('Mock fixture rates must be strings');
    rates[code] = value;
  }
  return rates;
}

/** ARC-RATE-3 deterministic fixture provider. Fixture data is injected to keep production builds fixture-independent. */
export class MockRateProvider implements ExchangeRateProvider {
  readonly id = 'mock-rate-provider';
  readonly kind: RateProviderKind = 'mock';
  #rates: FixtureRates;
  #scenario: MockScenario = 'normal';

  constructor(fixture: MockRateFixture | unknown) {
    this.#rates = validateFixture(fixture);
    this.validateConfiguredRates(this.#rates);
  }

  fail(): void {
    this.#scenario = 'fail';
  }

  timeout(): void {
    this.#scenario = 'timeout';
  }

  changeRates(changes: Record<string, unknown>): void {
    if (!isRecord(changes)) throw new TypeError('Mock rate changes must be an object');
    const nextRates = { ...this.#rates };
    for (const [code, value] of Object.entries(changes)) {
      if (!(code in nextRates) || typeof value !== 'string') throw new TypeError('Mock rate changes must target configured currencies with string rates');
      nextRates[code] = value;
    }
    this.validateConfiguredRates(nextRates);
    this.#rates = nextRates;
  }

  async getRates(context: GetRatesContext): Promise<RateSet> {
    if (this.#scenario === 'fail') throw new ProviderUnavailable('Mock provider configured to fail');
    if (this.#scenario === 'timeout') throw new ProviderTimeout('Mock provider configured to time out');
    const timestamp = context.now.toISOString();
    return validateRateSet({
      quotes: Object.entries(this.#rates).map(([code, cupPerUnit]) => ({
        code: code as RateSet['quotes'][number]['code'],
        cupPerUnit,
        observedAt: timestamp,
        fetchedAt: timestamp,
        source: 'mock',
        isMock: true,
      })),
    });
  }

  private validateConfiguredRates(rates: FixtureRates): void {
    validateRateSet({
      quotes: Object.entries(rates).map(([code, cupPerUnit]) => ({
        code: code as RateSet['quotes'][number]['code'],
        cupPerUnit,
        observedAt: '2000-01-01T00:00:00.000Z',
        fetchedAt: '2000-01-01T00:00:00.000Z',
        source: 'mock',
        isMock: true,
      })),
    });
  }
}
