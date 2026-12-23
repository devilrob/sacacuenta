/** Author: Roberto Martin — www.getconnection.us */

import { ProviderUnavailable } from '../../domain/rates/errors';
import { validateRateSet } from '../../domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext, RateProviderKind } from '../../domain/rates/provider';

/** Selects an injected provider by the already-validated RATE_PROVIDER kind (ARC-LAYER-2). */
export function selectExchangeRateProvider(
  kind: RateProviderKind,
  providers: readonly ExchangeRateProvider[],
): ExchangeRateProvider {
  const provider = providers.find((candidate) => candidate.kind === kind);
  if (provider === undefined) throw new ProviderUnavailable(`Configured rate provider ${kind} is unavailable`);
  return Object.freeze({
    id: provider.id,
    kind: provider.kind,
    async getRates(context: GetRatesContext) {
      return validateRateSet(await provider.getRates(context));
    },
  });
}
