/** Author: Roberto Martin — www.getconnection.us */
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
};

/** The dictionary sections the rate screen reads (src/i18n). */
export type RatesDictionary = {
  readonly rates: {
    readonly title: string;
    readonly intro: string;
    readonly listLabel: string;
    readonly unit: string;
    readonly noValue: string;
    readonly mockBannerLabel: string;
    readonly mockBanner: string;
    readonly serviceUnavailable: string;
    readonly ageJustNow: string;
    readonly ageMinutes: string;
    readonly ageHours: string;
    readonly ageDays: string;
    readonly fallback: string;
    readonly observedAt: string;
    readonly notPublished: string;
    readonly notPublishedSimulated: string;
    readonly notPublishedUnverified: string;
    readonly calculationSimulated: string;
  };
  /** Notes by state and origin (`REJECTED_PROVIDER`). A state that is not here, `NOT_PUBLISHED`, has its own text in `rates`. */
  readonly rateAvailability: Readonly<Record<string, string>>;
  readonly rateCalculation: Readonly<Record<'MEDIAN' | 'EMA', string>>;
  readonly rateStatus: Readonly<Record<RateStatus, string>>;
  readonly rateStatusHelp: Readonly<Record<RateStatus, string>>;
  readonly rateSource: { readonly mock: string; readonly manual: string; readonly provider: string; readonly unknown: string };
  /** Fallback notes keyed by the recorded source id; any other source uses `rates.fallback`. */
  readonly rateFallback: Readonly<Record<string, string>>;
  /** Attribution tables keyed by the recorded source id: the line with `{0}` for the name, the name, the link target. */
  readonly rateAttribution: Readonly<Record<string, string>>;
  readonly rateAttributionName: Readonly<Record<string, string>>;
  readonly rateAttributionUrl: Readonly<Record<string, string>>;
};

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

/** "Updated N ago" copy from the service's `ageSeconds` (display only: whole minutes, hours or days, truncated). */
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

/** The note of a fallback value: a manual rate is not "the last known value" of a provider. */
export function fallbackNote(source: string | null, copy: Pick<RatesDictionary, 'rates' | 'rateFallback'>): string {
  return (source !== null && Object.hasOwn(copy.rateFallback, source) ? copy.rateFallback[source] : undefined) ?? copy.rates.fallback;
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
