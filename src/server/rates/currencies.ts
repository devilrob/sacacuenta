/** Author: Roberto Martin — www.getconnection.us */
import type { InstrumentRepository } from '../../domain/rates/catalog';
import { CURRENCIES, isCurrencyCode, isQuotableCurrency } from '../../domain/rates/currencies';
import type { QuotableCurrencyCode } from '../../domain/rates/manual';
import { readRuntimeConfig } from '../config';
import { openDatabase } from '../db';
import { createInstrumentRepository } from '../db/instrument-repository';

/**
 * Which currencies exist here: the built-in list plus the instruments an administrator activated. An activated one stays valid for ever, even
 * hidden or no longer published, because products may already use it. Read from the database every time, so an activation is effective at once.
 */

type Catalog = Pick<InstrumentRepository, 'list'>;

const BUILT_IN = CURRENCIES.filter((currency) => currency.quotable).map((currency) => currency.code as QuotableCurrencyCode);

/** Every code that can have a rate, built-in ones first. */
export function quotableCodes(catalog: Catalog): readonly QuotableCurrencyCode[] {
  const activated = catalog.list().filter((instrument) => instrument.activatedAt !== null && !isQuotableCurrency(instrument.code));
  return activated.length === 0 ? BUILT_IN : [...BUILT_IN, ...activated.map((instrument) => instrument.code as QuotableCurrencyCode)];
}

/** Codes the administrator took off the public site. */
export function hiddenCodes(catalog: Catalog): ReadonlySet<string> {
  return new Set(catalog.list().filter((instrument) => instrument.cupPerUnit !== null && !instrument.visible).map((instrument) => instrument.code));
}

const defaultCatalog = (): Catalog => createInstrumentRepository(openDatabase({ dataDir: readRuntimeConfig().dataDir }));

/** The currencies a page offers, CUP included. `all` adds the hidden ones, for forms that edit a product which may already use them. */
export function offeredCurrencies(scope: 'site' | 'all' = 'site'): string[] {
  try {
    const catalog = defaultCatalog();
    const hidden = scope === 'all' ? new Set<string>() : hiddenCodes(catalog);
    return ['CUP', ...quotableCodes(catalog).filter((code) => !hidden.has(code))];
  } catch {
    // The page still opens while the database is unavailable; it shows that state itself.
    return CURRENCIES.map((currency) => currency.code);
  }
}

/** Is this a currency a product may use? The database is read only for a code outside the built-in list. */
export function isAcceptedCurrency(code: string): boolean {
  return isCurrencyCode(code) || (/^[A-Z][A-Z0-9]{2,7}$/.test(code) && (quotableCodes(defaultCatalog()) as readonly string[]).includes(code));
}
