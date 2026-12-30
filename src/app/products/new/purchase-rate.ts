/** Author: Roberto Martin — www.getconnection.us */
import { havanaDay } from '../../../i18n/havana-date';
import { isUsable, type RateView } from '../../../ui/rates/model';

/**
 * Which rate belongs to a purchase. Four moments, never one in place of another:
 *
 * - `purchasedAt`, the date of the purchase, a calendar day in Cuba that the reader chooses.
 * - `observedAt`, when the source dates the rate: the provider's own time, the moment a manual rate was entered, or the one a personal rate was written.
 * - `retrievedAt`, when this page got the rate from the site. It is only told to the reader: getting a rate today does not make it today's.
 * - today in Cuba, read from the clock at the moment of each change, never kept from when the page was opened.
 *
 * A rate belongs to a purchase when `observedAt` falls on `purchasedAt` in Cuba. That it can be used now, and whether it is fresh, stale or a fallback,
 * says nothing about it. Any other rate is only offered, with its origin and its date, and the reader decides.
 */
export type PurchaseQuote = Pick<RateView, 'code' | 'source' | 'isMock' | 'isFallback'> & {
  readonly cupPerUnit: string;
  readonly observedAt: string;
  /** `null` for a rate that the reader wrote. */
  readonly retrievedAt: string | null;
  /** What the site gave with its rate, for the server to recognise it. */
  readonly reference?: string;
};

/** The rates of the site as a page got them. */
export type SiteRates = { readonly rates: readonly RateView[]; readonly retrievedAt: string | null };
export const NO_SITE_RATES: SiteRates = { rates: [], retrievedAt: null };

/** The rate of the site for a currency, or `null` if it has none that can be used or its source does not date it. */
export function siteQuote(currency: string, { rates, retrievedAt }: SiteRates): PurchaseQuote | null {
  const rate = rates.find(({ code }) => code === currency);
  if (rate === undefined || !isUsable(rate) || rate.cupPerUnit === null || !rate.observedAt) return null;
  const { code, cupPerUnit, observedAt, source, isMock, isFallback, reference } = rate;
  return { code, cupPerUnit, observedAt, source, isMock, isFallback, retrievedAt, ...(reference === undefined ? {} : { reference }) };
}

export const isOfDay = ({ observedAt }: Pick<PurchaseQuote, 'observedAt'>, purchasedAt: string): boolean => havanaDay(new Date(observedAt)) === purchasedAt;

/** What can be done with a quote: it belongs to the purchase, or it can only be offered. */
export type RateChoice = { readonly belongs: boolean; readonly quote: PurchaseQuote };

/**
 * `null` when the quote has nothing to do with the purchase: it is later than it, or the purchase is still to come. A rate that was already there on
 * that day may be the one that was used, so it is offered.
 */
function choiceFor(quote: PurchaseQuote | null, purchasedAt: string, now: Date): RateChoice | null {
  if (quote === null) return null;
  if (isOfDay(quote, purchasedAt)) return { belongs: true, quote };
  return havanaDay(new Date(quote.observedAt)) < purchasedAt && purchasedAt <= havanaDay(now) ? { belongs: false, quote } : null;
}

/** Where a form can take a rate from: the calculation it started with, if any, and the site. */
export type RateSources = { readonly calculation: PurchaseQuote | null; readonly site: SiteRates };

/**
 * The rate for a purchase in `currency` on `purchasedAt`: the one of the calculation if it is of that day, or else the one of the site if it is. When
 * neither is, one of them is offered: the reader's own, or what the site has now. The calculation's older site rate is offered only if the site
 * did not answer.
 */
export function chooseRate(currency: string, purchasedAt: string, { calculation, site }: RateSources, now: Date): RateChoice | null {
  const own = choiceFor(calculation?.code === currency ? calculation : null, purchasedAt, now);
  const current = choiceFor(siteQuote(currency, site), purchasedAt, now);
  if (own?.belongs) return own;
  if (current?.belongs) return current;
  return own !== null && (own.quote.retrievedAt === null || site.retrievedAt === null) ? own : current;
}
