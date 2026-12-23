/** Author: Roberto Martin — www.getconnection.us */

import { CURRENCIES } from '../../domain/rates/currencies';
import {
  isManualRateMode,
  toManualRateQuote,
  type ManualRateMode,
  type ManualRateQuote,
  type ManualRateService,
  type ManualRateSet,
  type QuotableCurrencyCode,
} from '../../domain/rates/manual';
import { validateRateSet } from '../../domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext, RateProviderKind } from '../../domain/rates/provider';

const QUOTABLE_CODES = CURRENCIES.filter((currency) => currency.quotable).map((currency) => currency.code as QuotableCurrencyCode);

/**
 * ARC-RATE-3 `ManualRateProvider`. One instance serves ONE mode: it returns, per quotable code, the newest
 * active entry of that mode (ARC-RATE-11) as a `RateSet` with `source:"manual"` and `isMock:false`, each quote
 * carrying its entry id, mode, `createdBy` and `reason`. A single `RateSet` holds at most one quote per code, so the
 * OVERRIDE and FALLBACK sets are separate instances; deciding how they combine with other providers belongs to the resolver.
 */
export class ManualRateProvider implements ExchangeRateProvider {
  readonly kind: RateProviderKind = 'manual';
  readonly id: string;
  readonly mode: ManualRateMode;
  readonly #service: Pick<ManualRateService, 'activeFor'>;

  constructor(service: Pick<ManualRateService, 'activeFor'>, mode: ManualRateMode) {
    if (!isManualRateMode(mode)) throw new TypeError('ManualRateProvider mode must be OVERRIDE or FALLBACK');
    this.#service = service;
    this.mode = mode;
    this.id = `manual-rate-provider:${mode.toLowerCase()}`;
  }

  async getRates(context: GetRatesContext): Promise<ManualRateSet> {
    const quotes: ManualRateQuote[] = [];
    for (const code of QUOTABLE_CODES) {
      const entry = this.#service.activeFor(code, context.now)[this.mode];
      if (entry !== null) quotes.push(toManualRateQuote(entry));
    }
    const rateSet: ManualRateSet = { quotes };
    validateRateSet(rateSet);
    return rateSet;
  }
}
