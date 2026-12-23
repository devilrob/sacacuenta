/** Author: Roberto Martin — www.getconnection.us */

/**
 * In-memory currency/payment-reference registry (ARC-ENT-4). Membership is data rather than a database
 * table. CUP is the base currency and deliberately has no quote.
 */
export const CURRENCIES = [
  { code: 'CUP', displayName: 'Cuban peso', quotable: false },
  { code: 'USD', displayName: 'United States dollar', quotable: true },
  { code: 'EUR', displayName: 'Euro', quotable: true },
  { code: 'MLC', displayName: 'Moneda Libremente Convertible', quotable: true },
  { code: 'CAD', displayName: 'Canadian dollar', quotable: true },
  { code: 'MXN', displayName: 'Mexican peso', quotable: true },
  { code: 'ZELLE', displayName: 'Zelle', quotable: true },
  { code: 'CLA', displayName: 'Clasico', quotable: true },
] as const;

/** A stable registry code. CUP is valid currency data but is not quotable. */
export type CurrencyCode = (typeof CURRENCIES)[number]['code'];

export function isCurrencyCode(value: unknown): value is CurrencyCode {
  return typeof value === 'string' && CURRENCIES.some((currency) => currency.code === value);
}

export function isQuotableCurrency(value: unknown): value is Exclude<CurrencyCode, 'CUP'> {
  return value !== 'CUP' && isCurrencyCode(value);
}
