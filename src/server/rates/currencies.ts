/** Author: Roberto Martin — www.getconnection.us */
import { availabilityOf, isEligible, isUsableInstrument, isWantedVisible, type Availability, type InstrumentRepository, type Origin, type StoredInstrument } from '../../domain/rates/catalog';
import { CURRENCIES, isCurrencyCode, isQuotableCurrency } from '../../domain/rates/currencies';
import type { QuotableCurrencyCode } from '../../domain/rates/manual';
import type { RateQuote } from '../../domain/rates/model';
import { readRuntimeConfig } from '../config';
import { openDatabase } from '../db';
import { createInstrumentRepository } from '../db/instrument-repository';

/**
 * Which currencies exist here: the built-in list plus the instruments an administrator activated. An activated one stays valid for ever, even
 * hidden or no longer published, because products may already use it. Read from the database every time, so an activation is effective at once.
 */

type Catalog = Pick<InstrumentRepository, 'list'>;

/** `source` of an automatic value stored before its origin was recorded. It is not an id of any provider, so nothing attributes it. */
export const UNKNOWN_SOURCE = 'unknown';

const BUILT_IN = CURRENCIES.filter((currency) => currency.quotable).map((currency) => currency.code as QuotableCurrencyCode);

/** Every code that can have a rate, built-in ones first. */
export function quotableCodes(catalog: Catalog): readonly QuotableCurrencyCode[] {
  const activated = catalog.list().filter((instrument) => instrument.activatedAt !== null && !isQuotableCurrency(instrument.code));
  return activated.length === 0 ? BUILT_IN : [...BUILT_IN, ...activated.map((instrument) => instrument.code as QuotableCurrencyCode)];
}

/** Codes that can have a rate and the public site does not offer: hidden by the administrator, whatever their value or type is now, or not eligible for a price. */
export function hiddenCodes(catalog: Catalog): ReadonlySet<string> {
  const known = new Set<string>(quotableCodes(catalog));
  return new Set(catalog.list().filter((instrument) => known.has(instrument.code) && (!isEligible(instrument) || !isWantedVisible(instrument))).map((instrument) => instrument.code));
}

/** What the catalog says about one code. Every composition of the rate service follows it, whichever provider is configured now. */
export interface CatalogRule {
  readonly instrument: StoredInstrument | undefined;
  readonly hidden: boolean;
  readonly ineligible: boolean;
  /** Whether the provider publishes it, and who said so. */
  readonly availability: Availability;
  /** Who gave its value while it is published; otherwise, who said what `availability` tells. */
  readonly origin: Origin;
  /** The last automatic value that may still be used, or `null`. */
  readonly lastKnown: RateQuote | null;
}

/**
 * The rules of the catalog as it is now. Once a valid answer exists, elTOQUE's value of a code is the one in the catalog and only while it is published:
 * a history row of a withdrawn currency is never a price again. Before the first answer (`null` here) the history is all there is.
 */
export function catalogRules(catalog: Pick<InstrumentRepository, 'list' | 'syncState'>): ((code: string, latestSnapshot: () => RateQuote | null) => CatalogRule) | null {
  const instruments = catalog.list();
  if (instruments.length === 0) return null;
  const stored = new Map(instruments.map((instrument) => [instrument.code, instrument]));
  const hidden = hiddenCodes({ list: () => instruments });
  const state = catalog.syncState();
  return (code, latestSnapshot) => {
    const instrument = stored.get(code);
    const snapshot = latestSnapshot();
    const availability = availabilityOf(code, instrument, state);
    return {
      instrument,
      hidden: hidden.has(code),
      ineligible: instrument !== undefined && !isEligible(instrument),
      availability,
      origin: instrument?.published === true ? instrument.origin : availability.origin,
      lastKnown: snapshot !== null && snapshot.source !== 'eltoque' ? snapshot : publishedQuote(instrument),
    };
  };
}

/** What a resolved rate says about the catalog, whichever source its value has. */
export const catalogProvenance = ({ availability, hidden, origin }: CatalogRule) => ({ availability, notPublished: availability.state === 'NOT_PUBLISHED', hidden, simulated: origin === 'SIMULATION', unverified: origin === 'UNKNOWN' });

/** Is it an automatic value of the catalog? Only those have a calculation. */
export const isCatalogSource = (source: string | null): boolean => source === 'eltoque' || source === UNKNOWN_SOURCE;

/** The value of a published, usable instrument as a quote; otherwise `null`. */
function publishedQuote(instrument: StoredInstrument | undefined): RateQuote | null {
  if (instrument === undefined || !instrument.published || instrument.cupPerUnit === null || !isUsableInstrument(instrument.kind, instrument.code)) return null;
  return {
    code: instrument.code as QuotableCurrencyCode,
    cupPerUnit: instrument.cupPerUnit,
    observedAt: instrument.observedAt,
    fetchedAt: instrument.fetchedAt,
    source: instrument.origin === 'UNKNOWN' ? UNKNOWN_SOURCE : 'eltoque',
    isMock: instrument.isMock,
  };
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

export type CurrencyLabel = { readonly name: string | null; readonly kind: 'CURRENCY' | 'PAYMENT_METHOD' | null };

/** Name and type of each currency for the public pages. The name of a built-in one is `null`: it belongs to the dictionary of the site. */
export function currencyLabels(): ReadonlyMap<string, CurrencyLabel> {
  const labels = new Map<string, CurrencyLabel>(CURRENCIES.map(({ code, kind }) => [code, { name: null, kind }]));
  try {
    for (const { code, name, kind } of defaultCatalog().list()) {
      const usable = kind === 'CURRENCY' || kind === 'PAYMENT_METHOD' ? kind : null;
      if (!isCurrencyCode(code)) labels.set(code, { name, kind: usable });
      else if (usable !== null) labels.set(code, { name: null, kind: usable });
    }
  } catch {
    // Without the database the built-in ones are enough to open the page.
  }
  return labels;
}

/** Is this a currency a product may use? The database is read only for a code outside the built-in list. */
export function isAcceptedCurrency(code: string): boolean {
  return isCurrencyCode(code) || (/^[A-Z][A-Z0-9]{2,7}$/.test(code) && (quotableCodes(defaultCatalog()) as readonly string[]).includes(code));
}
