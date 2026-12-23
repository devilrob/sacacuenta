/** Author: Roberto Martin — www.getconnection.us */

import { isQuotableCurrency, type CurrencyCode } from './currencies';

/** ARC-NUM-3 rate grammar: plain, positive decimal strings, up to 9 integer and 6 fractional digits. */
export const CUP_PER_UNIT_PATTERN = /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/;

export interface RateQuote {
  readonly code: CurrencyCode;
  readonly cupPerUnit: string;
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly source: string;
  readonly sourceRef?: string;
  readonly isMock: boolean;
}

/** A provider's complete set of normalized, non-CUP quotes. */
export interface RateSet {
  readonly quotes: readonly RateQuote[];
}

export class RateValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateValidationError';
  }
}

function isUtcIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

/** Validates one normalized provider quote without coercing or normalizing any decimal input. */
export function validateRateQuote(quote: RateQuote): RateQuote {
  if (!isQuotableCurrency(quote.code)) throw new RateValidationError('Rate quote code must be a known quotable currency');
  if (
    typeof quote.cupPerUnit !== 'string'
    || !CUP_PER_UNIT_PATTERN.test(quote.cupPerUnit)
    || !/[1-9]/.test(quote.cupPerUnit)
  ) {
    throw new RateValidationError('cupPerUnit must be a positive plain decimal rate');
  }
  if (!isUtcIsoTimestamp(quote.observedAt) || !isUtcIsoTimestamp(quote.fetchedAt)) {
    throw new RateValidationError('Rate quote timestamps must be ISO-8601 UTC');
  }
  if (typeof quote.source !== 'string' || quote.source.length === 0) throw new RateValidationError('Rate quote source is required');
  if (quote.sourceRef !== undefined && typeof quote.sourceRef !== 'string') throw new RateValidationError('Rate quote sourceRef must be a string');
  if (typeof quote.isMock !== 'boolean') throw new RateValidationError('Rate quote isMock must be boolean');
  return quote;
}

/** Validates every quote and rejects duplicate currency codes in a provider result. */
export function validateRateSet(rateSet: RateSet): RateSet {
  const codes = new Set<string>();
  for (const quote of rateSet.quotes) {
    validateRateQuote(quote);
    if (codes.has(quote.code)) throw new RateValidationError('Rate set contains a duplicate currency code');
    codes.add(quote.code);
  }
  return rateSet;
}
