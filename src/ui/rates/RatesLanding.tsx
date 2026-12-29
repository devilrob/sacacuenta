/** Author: Roberto Martin — www.getconnection.us */
import { availabilityText, calculationText, fallbackNote, formatAge, formatObservedAt, rateAttribution, shownStatus, sourceText, type RateAttribution, type RatesDictionary, type RateView } from './model';
import './rates.css';

export type RatesLandingProps = {
  /** One entry per registered quotable code, in registry order (ARC-RATE-10). */
  rates: readonly RateView[];
  /** `meta.anyMock` of the rates response (ARC-RATE-5); the banner also shows if any listed quote is mock. */
  anyMock: boolean;
  /** The rates could not be read at all (store unavailable); every code is then shown UNAVAILABLE. */
  serviceUnavailable?: boolean;
  dictionary: RatesDictionary;
};

/** Persistent, non-dismissible mock-data banner (ARC-RATE-5): shown whenever any quote is mock. */
export function MockDataBanner({ dictionary }: { dictionary: RatesDictionary }) {
  return (
    <div className="rates-banner" role="note" aria-label={dictionary.rates.mockBannerLabel}>
      <p className="rates-banner__message">{dictionary.rates.mockBanner}</p>
    </div>
  );
}

/** Visible status label; the text itself carries the state, color only reinforces it (ARC-UX-2). */
export function RateStatusBadge({ status, dictionary }: { status: RateView['status']; dictionary: RatesDictionary }) {
  return <span className={`rate-badge rate-badge--${status.toLowerCase()}`}>{dictionary.rateStatus[status]}</span>;
}

/** The canonical attribution line: only the name is a link (6.1). */
export function ProviderAttribution({ attribution }: { attribution: RateAttribution }) {
  return (
    <>
      {attribution.before}
      <a className="rate-card__source-link" href={attribution.url} rel="noreferrer">
        {attribution.name}
      </a>
      {attribution.after}
    </>
  );
}

/** One rate: code, value (or explicit absence), status label and explanation, age, source and fallback marker. */
export function RateCard({ rate, dictionary }: { rate: RateView; dictionary: RatesDictionary }) {
  const attribution = rateAttribution(rate.source, rate.isMock, dictionary);
  const source = attribution === null ? sourceText(rate, dictionary.rateSource) : null;
  const status = shownStatus(rate, dictionary);
  const availability = availabilityText(rate, dictionary);
  return (
    <li className={`rate-card rate-card--${status.toLowerCase()}`}>
      <div className="rate-card__head">
        <h2 className="rate-card__code">{rate.code}</h2>
        <RateStatusBadge status={status} dictionary={dictionary} />
      </div>
      {rate.cupPerUnit === null ? (
        <p className="rate-card__value rate-card__value--none">{dictionary.rates.noValue}</p>
      ) : (
        <p className="rate-card__value">
          <data className="rate-card__amount" value={rate.cupPerUnit}>
            {rate.cupPerUnit}
          </data>{' '}
          <span className="rate-card__unit">{dictionary.rates.unit}</span>
        </p>
      )}
      <p className="rate-card__help">{dictionary.rateStatusHelp[status]}</p>
      {rate.ageSeconds === null ? null : <p className="rate-card__meta">{formatAge(rate.ageSeconds, dictionary.rates)}</p>}
      {rate.observedAt ? (
        <p className="rate-card__meta">
          <time dateTime={rate.observedAt}>{formatObservedAt(rate.observedAt, dictionary.rates)}</time>
        </p>
      ) : null}
      {rate.calculation ? <p className="rate-card__meta">{calculationText(rate, dictionary)}</p> : null}
      {availability === null ? null : <p className="rate-card__meta">{availability}</p>}
      {source === null ? null : <p className="rate-card__meta">{source}</p>}
      {attribution === null ? null : (
        <p className="rate-card__meta rate-card__meta--attribution">
          <ProviderAttribution attribution={attribution} />
        </p>
      )}
      {rate.isFallback ? <p className="rate-card__meta rate-card__meta--fallback">{fallbackNote(rate.source, dictionary)}</p> : null}
    </li>
  );
}

/**
 * Landing screen (ARC-UX-2/3, ARC-RATE-4/5): a server-rendered list of every registered rate with its trust
 * state. Presentation only: the page supplies the rates read from the accepted rates layer and the dictionary.
 */
export function RatesLanding({ rates, anyMock, serviceUnavailable = false, dictionary }: RatesLandingProps) {
  return (
    <section className="rates">
      <h1 className="rates__title">{dictionary.rates.title}</h1>
      <p className="rates__intro">{dictionary.rates.intro}</p>
      {anyMock || rates.some((rate) => rate.isMock) ? <MockDataBanner dictionary={dictionary} /> : null}
      {serviceUnavailable ? (
        <p className="rates__alert" role="status">
          {dictionary.rates.serviceUnavailable}
        </p>
      ) : null}
      <ul className="rates__list" aria-label={dictionary.rates.listLabel}>
        {rates.map((rate) => (
          <RateCard key={rate.code} rate={rate} dictionary={dictionary} />
        ))}
      </ul>
    </section>
  );
}
