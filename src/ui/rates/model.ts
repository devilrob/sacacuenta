/** Author: Roberto Martin — www.getconnection.us */
import type { Dictionary } from '../../i18n';
import { havanaDate } from '../../i18n/havana-date';

/**
 * Presentation model of the rate screen (ARC-UX-2, ARC-RATE-4/5/9). The rate fields mirror the ARC-RATE-10 API
 * representation served by the accepted rates layer; nothing here resolves, recalculates or re-classifies a rate: the
 * status is the one the rate service returned. All visible text comes from the dictionary sections passed in.
 */

export type RateStatus = 'FRESH' | 'STALE' | 'EXPIRED' | 'UNAVAILABLE';

/** One resolved rate as the API returns it (ARC-RATE-9); `cupPerUnit`, `ageSeconds` and `source` are null when UNAVAILABLE. */
export type RateView = {
  readonly code: string;
  readonly cupPerUnit: string | null;
  readonly status: RateStatus;
  readonly ageSeconds: number | null;
  /** By age alone; absent in older answers. */
  readonly freshness?: 'FRESH' | 'STALE' | null;
  readonly source: string | null;
  readonly isMock: boolean;
  readonly isFallback: boolean;
  /** When the source dates the value (UTC ISO-8601). */
  readonly observedAt?: string | null;
  /** How the provider computed it; `null` for any other source. */
  readonly calculation?: 'MEDIAN' | 'EMA' | null;
  /** The provider answers, but no longer (or not) with this currency. */
  readonly notPublished?: boolean;
  /** What is known about its publication, when there is something to tell, and who said it. */
  readonly availability?: { readonly state: 'PUBLISHED' | 'NOT_PUBLISHED' | 'REJECTED' | 'UNKNOWN'; readonly origin: 'PROVIDER' | 'SIMULATION' | 'UNKNOWN' };
  /** What was last said about this currency comes from a simulation. */
  readonly simulated?: boolean;
  /** It is not known whether that came from the real service or from a simulation. */
  readonly unverified?: boolean;
  /** What lets the server recognise this rate when a purchase is saved with it. Nothing reads it here. */
  readonly reference?: string;
};

/** The dictionary sections the rate screens read (src/i18n). The tables keyed by a source id are looked up with whatever id was recorded. */
export type RatesDictionary = Pick<Dictionary, 'rates' | 'rateStatus' | 'rateCalculation'> & {
  readonly rateAvailability: Table;
  readonly rateSource: Dictionary['rateSource'];
  readonly rateFallback: Table;
  readonly rateAttribution: Table;
  readonly rateAttributionName: Table;
  readonly rateAttributionUrl: Table;
};
type Table = Readonly<Record<string, string>>;

/** Can this rate give a price? Only the service's status says so (ARC-RATE-4). */
export const isUsable = (rate: Pick<RateView, 'status' | 'cupPerUnit'>): boolean => rate.cupPerUnit !== null && (rate.status === 'FRESH' || rate.status === 'STALE');

/** How the provider computed the value, saying so when it is invented. */
export function calculationText({ calculation, isMock }: Pick<RateView, 'calculation' | 'isMock'>, copy: RatesDictionary): string | null {
  if (!calculation) return null;
  const text = copy.rateCalculation[calculation];
  return isMock ? copy.rates.calculationSimulated.replace(PLACEHOLDER, text) : text;
}

/** Who no longer publishes the currency. Only a withdrawal known to come from the real service names it. */
export const notPublishedText = ({ simulated, unverified }: Pick<RateView, 'simulated' | 'unverified'>, copy: RatesDictionary['rates']): string =>
  simulated ? copy.notPublishedSimulated : unverified ? copy.notPublishedUnverified : copy.notPublished;

/** The note about the publication of the currency, or `null`. A discarded entry is never told as an absence, and what is not known names nobody. */
export function availabilityText(rate: Pick<RateView, 'availability' | 'notPublished' | 'simulated' | 'unverified'>, copy: Pick<RatesDictionary, 'rates' | 'rateAvailability'>): string | null {
  const { availability } = rate;
  const note = availability === undefined ? undefined : copy.rateAvailability[`${availability.state}_${availability.origin}`];
  return note ?? (rate.notPublished ? notPublishedText(rate, copy.rates) : null);
}

/** The three attribution tables of the dictionary (a whole dictionary satisfies it). */
export type RateAttributionCopy = Pick<RatesDictionary, 'rateAttribution' | 'rateAttributionName' | 'rateAttributionUrl'>;

/** The canonical attribution split around its single link: `before`, the linked `name` (to `url`), `after`. */
export type RateAttribution = { readonly before: string; readonly name: string; readonly url: string; readonly after: string };

const PLACEHOLDER = '{0}';

/** "N ago" copy from the service's `ageSeconds` (display only: whole minutes, hours or days, truncated). */
export function formatAge(ageSeconds: number, copy: RatesDictionary['rates']): string {
  const minutes = Math.floor(ageSeconds / 60);
  if (minutes < 1) return copy.ageJustNow;
  if (minutes < 60) return copy.ageMinutes.replace(PLACEHOLDER, String(minutes));
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return copy.ageHours.replace(PLACEHOLDER, String(hours));
  return copy.ageDays.replace(PLACEHOLDER, String(Math.floor(hours / 24)));
}

/** When the source dates the value, in Havana time. */
export function formatObservedAt(observedAt: string, copy: Pick<RatesDictionary['rates'], 'observedAt'>): string {
  const { date, time } = havanaDate(observedAt);
  return copy.observedAt.replace('{0}', date).replace('{1}', time);
}

/**
 * The status label to show. A backup with a note of its own (a manual one) is described by its age, and that note says that it is a backup: one entered
 * a minute ago is not "outdated". An automatic value that is only the last known one is never shown as recent.
 */
export function shownStatus(rate: Pick<RateView, 'status' | 'source' | 'isFallback' | 'freshness'>, copy: Pick<RatesDictionary, 'rateFallback'>): RateStatus {
  const ownBackup = rate.isFallback && rate.source !== null && Object.hasOwn(copy.rateFallback, rate.source);
  return ownBackup && rate.freshness ? rate.freshness : rate.status;
}

export type RateTone = 'ok' | 'neutral' | 'warn' | 'bad';

/** The state of a rate in a few words, `Desactualizada, hace 7 h`. A manual rate is not measured against a market, so a recent one says when it was put. */
export function rateTag(rate: Pick<RateView, 'status' | 'source' | 'isFallback' | 'freshness' | 'ageSeconds'>, copy: Pick<RatesDictionary, 'rates' | 'rateStatus' | 'rateFallback'>): { readonly status: RateStatus; readonly tone: RateTone; readonly text: string } {
  const status = shownStatus(rate, copy);
  const age = rate.ageSeconds === null ? null : formatAge(rate.ageSeconds, copy.rates);
  if (status === 'FRESH' && rate.source === 'manual' && age !== null) return { status, tone: rate.isFallback ? 'warn' : 'neutral', text: `${copy.rates.entered} ${age}` };
  const tone = status === 'FRESH' ? 'ok' : status === 'STALE' ? 'warn' : 'bad';
  return { status, tone, text: age === null ? copy.rateStatus[status] : `${copy.rateStatus[status]}, ${age}` };
}

export type RateOrigin = { readonly attribution: RateAttribution | null; readonly source: string | null; readonly note: string | null };

/** Where a rate comes from. A manual backup is told as such; any other fallback is the last value its source gave. */
export function rateOrigin(rate: Pick<RateView, 'source' | 'isMock' | 'isFallback'>, copy: RatesDictionary): RateOrigin {
  const attribution = rateAttribution(rate.source, rate.isMock, copy);
  const backup = rate.isFallback && rate.source !== null && Object.hasOwn(copy.rateFallback, rate.source) ? (copy.rateFallback[rate.source] as string) : null;
  return {
    attribution,
    source: attribution === null ? (backup ?? sourceText(rate, copy.rateSource)) : null,
    note: rate.isFallback && backup === null ? copy.rates.fallback : null,
  };
}

/**
 * What to know before using these rates, for the top of a page. It names currencies, never a culprit: a failure may be anybody's.
 * `partial` rates are only some of the site's (those of a few products), so they cannot say that there are none.
 */
export function rateNotices(rates: readonly RateView[], copy: Pick<RatesDictionary, 'rates' | 'rateFallback'>, partial = false): string[] {
  const codes = (list: readonly RateView[]) => list.map((rate) => rate.code).join(', ');
  const usable = rates.filter(isUsable);
  const isBackup = (rate: RateView) => rate.isFallback && rate.source !== null && Object.hasOwn(copy.rateFallback, rate.source);
  const backup = usable.filter(isBackup);
  const stale = usable.filter((rate) => !isBackup(rate) && rate.status === 'STALE');
  const expired = rates.filter((rate) => rate.status === 'EXPIRED');
  return [
    !partial && usable.length === 0 ? copy.rates.noticeNone : null,
    stale.length === 0 ? null : copy.rates.noticeStale.replace(PLACEHOLDER, codes(stale)),
    backup.length === 0 ? null : copy.rates.noticeBackup.replace(PLACEHOLDER, codes(backup)),
    expired.length === 0 ? null : copy.rates.noticeExpired.replace(PLACEHOLDER, codes(expired)),
  ].filter((notice) => notice !== null);
}

/**
 * The attribution a rate carries, decided ONLY by its recorded source id: none without a source, none for mock
 * data, none for an id the dictionary has no attribution for (`manual`, `user`, any other). The rate value, the status,
 * the age and the text shown never take part. The wording and link come from the dictionary (src/i18n).
 */
export function rateAttribution(source: string | null, isMock: boolean, copy: RateAttributionCopy): RateAttribution | null {
  if (source === null || isMock) return null;
  const { rateAttribution: line, rateAttributionName: name, rateAttributionUrl: url } = copy;
  if (!Object.hasOwn(line, source) || !Object.hasOwn(name, source) || !Object.hasOwn(url, source)) return null;
  const parts = (line[source] as string).split(PLACEHOLDER);
  if (parts.length !== 2) return null;
  return { before: parts[0] as string, name: name[source] as string, url: url[source] as string, after: parts[1] as string };
}

/**
 * Source line: mock data is always labelled as such (ARC-RATE-5); a source identifier with its own dictionary entry
 * (the manual rate) uses it; any other provider gets the generic provider wording. No source when UNAVAILABLE.
 */
export function sourceText(rate: Pick<RateView, 'source' | 'isMock'>, copy: RatesDictionary['rateSource']): string | null {
  if (rate.source === null) return null;
  if (rate.isMock) return copy.mock;
  const bySource: Readonly<Record<string, string>> = copy;
  return Object.hasOwn(bySource, rate.source) ? (bySource[rate.source] as string) : copy.provider;
}
