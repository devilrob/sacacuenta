/** Author: Roberto Martin — www.getconnection.us */

import type { RateSet } from './model';

/** ARC-RATE-3 local provider identities supported by the domain port. */
export const RATE_PROVIDER_KINDS = ['mock', 'manual', 'eltoque'] as const;

export type RateProviderKind = (typeof RATE_PROVIDER_KINDS)[number];

/** Injected context keeps provider time and cancellation outside the domain port. */
export interface GetRatesContext {
  readonly now: Date;
  readonly signal: AbortSignal;
}

/** ARC-RATE-1 port: all rate access flows through this normalized domain boundary. */
export interface ExchangeRateProvider {
  readonly id: string;
  readonly kind: RateProviderKind;
  getRates(context: GetRatesContext): Promise<RateSet>;
}
