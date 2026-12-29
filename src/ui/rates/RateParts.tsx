/** Author: Roberto Martin — www.getconnection.us */
import { rateNotices, rateOrigin, rateTag, type RateAttribution, type RatesDictionary, type RateView } from './model';

/** The pieces that every screen uses to say how old a rate is and where it comes from, so that no two screens tell it differently. */

/** The state as text; the color only repeats it (ARC-UX-2). */
export function RateTag({ rate, dictionary }: { rate: Pick<RateView, 'status' | 'source' | 'isFallback' | 'freshness' | 'ageSeconds'>; dictionary: RatesDictionary }) {
  const { status, tone, text } = rateTag(rate, dictionary);
  return (
    <span className={`tag tag--${tone}`} data-status={status}>
      {text}
    </span>
  );
}

/** The canonical attribution line: only the name is a link (6.1). */
export function ProviderAttribution({ attribution }: { attribution: RateAttribution }) {
  return (
    <>
      {attribution.before}
      <a href={attribution.url} rel="noreferrer">
        {attribution.name}
      </a>
      {attribution.after}
    </>
  );
}

/** Source of a rate in one sentence, with the canonical attribution only for a rate recorded as the provider's. */
export function RateSourceLine({ rate, dictionary }: { rate: Pick<RateView, 'source' | 'isMock' | 'isFallback'>; dictionary: RatesDictionary }) {
  const { attribution, source, note } = rateOrigin(rate, dictionary);
  if (attribution === null && source === null) return null;
  return (
    <span className="rate-source">
      {attribution === null ? source : <ProviderAttribution attribution={attribution} />}
      {note === null ? null : `. ${note}`}
      {'.'}
    </span>
  );
}

/** Persistent, non-dismissible mock-data banner (ARC-RATE-5): shown whenever any quote is mock. */
export function MockDataBanner({ dictionary }: { dictionary: RatesDictionary }) {
  return (
    <div className="notice notice--warn rates-banner" role="note" aria-label={dictionary.rates.mockBannerLabel}>
      <p className="notice__message">{dictionary.rates.mockBanner}</p>
    </div>
  );
}

export function RateNotices({ rates, partial = false, serviceUnavailable = false, dictionary }: { rates: readonly RateView[]; partial?: boolean; serviceUnavailable?: boolean; dictionary: RatesDictionary }) {
  const notices = serviceUnavailable ? [dictionary.rates.serviceUnavailable] : rateNotices(rates, dictionary, partial);
  if (notices.length === 0) return null;
  return (
    <div className="notice notice--warn rates-notice" role="status">
      {notices.map((notice) => (
        <p key={notice} className="notice__message">
          {notice}
        </p>
      ))}
    </div>
  );
}
