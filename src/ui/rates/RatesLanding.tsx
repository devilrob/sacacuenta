/** Author: Roberto Martin — www.getconnection.us */
import { formatDecimalText } from '../../i18n/number';
import { EmptyPanel } from '../EmptyPanel';
import { availabilityText, calculationText, formatObservedAt, rateAttribution, rateOrigin, type RatesDictionary, type RateView } from './model';
import { MockDataBanner, ProviderAttribution, RateNotices, RateTag } from './RateParts';
import './rates.css';

/** A rate with the name and type the page shows beside its code; both are `null` when nobody has said them. */
export type NamedRate = RateView & { readonly name?: string | null; readonly kind?: string | null };

export type RatesLandingProps = {
  /** One entry per currency the site offers, in its order (ARC-RATE-10). */
  rates: readonly NamedRate[];
  /** `meta.anyMock` of the rates response (ARC-RATE-5); the banner also shows if any listed quote is mock. */
  anyMock: boolean;
  /** The rates could not be read at all (store unavailable); every code is then shown UNAVAILABLE. */
  serviceUnavailable?: boolean;
  dictionary: RatesDictionary;
};

function CurrencyName({ rate: { code, name } }: { rate: NamedRate }) {
  return (
    <>
      <strong>{code}</strong>
      {name && name !== code ? <span className="rate-card__name"> {name}</span> : null}
    </>
  );
}

function RateRow({ rate, dictionary }: { rate: NamedRate & { cupPerUnit: string }; dictionary: RatesDictionary }) {
  const { rates: copy } = dictionary;
  const { attribution, source, note } = rateOrigin(rate, dictionary);
  const details = [calculationText(rate, dictionary), note, availabilityText(rate, dictionary)].filter((text) => text !== null);
  return (
    <tr className="rate-card" data-code={rate.code}>
      <th scope="row">
        <CurrencyName rate={rate} />
      </th>
      <td className="table__number">
        <span className="table__label">{copy.columnValue}</span>
        <strong className="number">
          <data value={rate.cupPerUnit}>{formatDecimalText(rate.cupPerUnit)}</data> {copy.unit}
        </strong>
      </td>
      <td>
        <span className="table__label">{copy.columnKind}</span>
        <span className="table__value">{rate.kind}</span>
      </td>
      <td>
        <span className="table__label">{copy.columnSource}</span>
        <span className="table__value">
          {attribution === null ? (
            source
          ) : (
            <a href={attribution.url} rel="noreferrer">
              {attribution.name}
            </a>
          )}
          {details.map((detail) => (
            <small key={detail}>{detail}</small>
          ))}
        </span>
      </td>
      <td>
        <span className="table__label">{copy.columnUpdated}</span>
        <span className="table__value">
          <RateTag rate={rate} dictionary={dictionary} />
          {rate.observedAt ? (
            <small>
              <time dateTime={rate.observedAt}>{formatObservedAt(rate.observedAt, copy)}</time>
            </small>
          ) : null}
        </span>
      </td>
    </tr>
  );
}

const hasValue = (rate: NamedRate): rate is NamedRate & { cupPerUnit: string } => rate.cupPerUnit !== null;

/**
 * The rates screen (ARC-UX-2/3, ARC-RATE-4/5): every currency with its value, its source and its age, and then the ones without a value, with
 * what is known about them. Presentation only: the page supplies the rates read from the accepted rates layer and the dictionary.
 */
export function RatesLanding({ rates, anyMock, serviceUnavailable = false, dictionary }: RatesLandingProps) {
  const { rates: copy } = dictionary;
  const listed = rates.filter(hasValue);
  const missing = rates.filter((rate) => !hasValue(rate));
  const attributions = new Map(
    listed.flatMap((rate) => {
      const attribution = rateAttribution(rate.source, rate.isMock, dictionary);
      return attribution === null ? [] : [[attribution.url, attribution] as const];
    }),
  );
  return (
    <section className="rates">
      <h1 className="page-title">{copy.title}</h1>
      <p className="page-lead">{copy.intro}</p>
      {anyMock || rates.some((rate) => rate.isMock) ? <MockDataBanner dictionary={dictionary} /> : null}
      {listed.length > 0 || serviceUnavailable ? <RateNotices rates={rates} serviceUnavailable={serviceUnavailable} dictionary={dictionary} /> : null}
      {listed.length === 0 ? (
        <EmptyPanel icon="rates" title={copy.emptyTitle} text={copy.emptyText} href="/" action={copy.emptyAction} />
      ) : (
        <>
          <div className="table-box">
            <table className="table" aria-label={copy.listLabel}>
              <thead>
                <tr>
                  <th scope="col">{copy.columnCurrency}</th>
                  <th scope="col" className="table__number">
                    {copy.columnValue}
                  </th>
                  <th scope="col">{copy.columnKind}</th>
                  <th scope="col">{copy.columnSource}</th>
                  <th scope="col">{copy.columnUpdated}</th>
                </tr>
              </thead>
              <tbody>
                {listed.map((rate) => (
                  <RateRow key={rate.code} rate={rate} dictionary={dictionary} />
                ))}
              </tbody>
            </table>
          </div>
          <p className="rates__footnote">
            {[...attributions.values()].map((attribution) => (
              <span key={attribution.url} className="rates__attribution">
                <ProviderAttribution attribution={attribution} />
                {'. '}
              </span>
            ))}
            {copy.footnote}
          </p>
        </>
      )}
      {missing.length === 0 ? null : (
        <section className="panel rates__missing">
          <h2 className="section-title">{copy.withoutValueTitle}</h2>
          <ul className="rates__missing-list">
            {missing.map((rate) => (
              <li key={rate.code} className="rate-card" data-code={rate.code} data-status={rate.status}>
                <span>
                  <CurrencyName rate={rate} />
                </span>
                <span className="rate-card__note">{availabilityText(rate, dictionary) ?? copy.noValue}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
