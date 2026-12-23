/** Author: Roberto Martin — www.getconnection.us */

/**
 * Presentational pieces of the calculator result (ARC-UX-2, ARC-NUM-10). They receive display-ready values
 * and dictionary copy as props; they compute nothing and hold no state. The interactive form lives in the route
 * (`src/app/calculator`), which is where the engine is called.
 */

export type CalculatorRateStatus = 'FRESH' | 'STALE' | 'EXPIRED' | 'UNAVAILABLE';

/** One rate the calculation uses, with its service status (never re-derived) and its source/fallback notes. */
export type RateUsedRow = {
  readonly code: string;
  /** Verbatim decimal string (ARC-NUM-8), or null when unavailable. */
  readonly value: string | null;
  readonly status: CalculatorRateStatus;
  readonly statusLabel: string;
  readonly statusHelp: string;
  readonly notes: readonly string[];
  /** The canonical attribution of a provider rate: the text around the one link, and the link. */
  readonly attribution?: { readonly before: string; readonly name: string; readonly url: string; readonly after: string } | null;
};

export type RatesUsedListProps = {
  label: string;
  rows: readonly RateUsedRow[];
  /** Shown when the calculation needs no rate (everything in CUP). */
  emptyMessage: string;
  unit: string;
  noValue: string;
};

/** The rates a calculation uses; every row shows its status as text (color only reinforces it). */
export function RatesUsedList({ label, rows, emptyMessage, unit, noValue }: RatesUsedListProps) {
  return (
    <div className="calc-rates">
      <h3 className="calc-rates__title">{label}</h3>
      {rows.length === 0 ? (
        <p className="calc-rates__empty">{emptyMessage}</p>
      ) : (
        <ul className="calc-rates__list">
          {rows.map((row) => (
            <li key={row.code} className={`calc-rate calc-rate--${row.status.toLowerCase()}`}>
              <span className="calc-rate__code">{row.code}</span>{' '}
              {row.value === null ? (
                <span className="calc-rate__value calc-rate__value--none">{noValue}</span>
              ) : (
                <span className="calc-rate__value">
                  <data value={row.value}>{row.value}</data> {unit}
                </span>
              )}{' '}
              <span className={`calc-badge calc-badge--${row.status.toLowerCase()}`}>{row.statusLabel}</span>
              <span className="calc-rate__help">{row.statusHelp}</span>
              {row.notes.map((note) => (
                <span key={note} className="calc-rate__note">
                  {note}
                </span>
              ))}
              {row.attribution ? (
                <span className="calc-rate__note calc-rate__attribution">
                  {row.attribution.before}
                  <a href={row.attribution.url} rel="noreferrer">
                    {row.attribution.name}
                  </a>
                  {row.attribution.after}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export type ResultFiguresProps = {
  costLabel: string;
  /** Display string (ARC-NUM-10) and the engine's canonical value, kept machine-readable. */
  cost: string;
  costValue: string;
  priceLabel: string;
  price: string;
  priceValue: string;
  unit: string;
};

/** CUP cost and suggested price, shown only for a successful calculation. */
export function ResultFigures({ costLabel, cost, costValue, priceLabel, price, priceValue, unit }: ResultFiguresProps) {
  return (
    <dl className="calc-figures">
      <div className="calc-figures__item">
        <dt className="calc-figures__label">{costLabel}</dt>
        <dd className="calc-figures__value">
          <data value={costValue}>{cost}</data> {unit}
        </dd>
      </div>
      <div className="calc-figures__item calc-figures__item--price">
        <dt className="calc-figures__label">{priceLabel}</dt>
        <dd className="calc-figures__value">
          <data value={priceValue}>{price}</data> {unit}
        </dd>
      </div>
    </dl>
  );
}

/** A result message (incomplete, invalid, unavailable, expired…); `tone` is a style identifier. */
export function ResultMessage({ message, tone }: { message: string; tone: 'info' | 'warning' | 'error' }) {
  return <p className={`calc-message calc-message--${tone}`}>{message}</p>;
}
