/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useState } from 'react';
import type { Dictionary } from '../../i18n';
import { formatDecimalText } from '../../i18n/number';
import { rateOrigin, type RateView } from '../../ui/rates/model';
import { ProviderAttribution, RateTag } from '../../ui/rates/RateParts';
import { attributionsOf, equivalentPrices, textToCopy, type Equivalent } from './model';
import './equivalents.css';

const currencyName = (code: string, names: Readonly<Record<string, string>>): string | null => (Object.hasOwn(names, code) ? (names[code] as string) : null);

function Row({ item: { rate, text, value }, dictionary: d }: { item: Equivalent; dictionary: Dictionary }) {
  const name = currencyName(rate.code, d.currencyName);
  const { source, note } = rateOrigin(rate, d);
  return (
    <li className="equivalent" data-code={rate.code}>
      <span className="equivalent__currency">
        <strong>{rate.code}</strong>
        {name === null || name === rate.code ? null : <span> {name}</span>}
      </span>
      <strong className="equivalent__price number">
        <data value={value}>{text}</data> {rate.code}
      </strong>
      <span className="equivalent__rate">
        <span className="number">{d.calculator.rateLine.replace('{0}', rate.code).replace('{1}', formatDecimalText(rate.cupPerUnit))}</span>{' '}
        {[source, note].map((line) => (line === null ? null : <span key={line}>{`${line}. `}</span>))}
        {rate.ageSeconds === null ? null : <RateTag rate={rate} dictionary={d} />}
      </span>
    </li>
  );
}

/** Copies the prices as text. Where the browser does not allow it, the text is shown so that the reader can copy it. */
function CopyPrices({ text, dictionary: d }: { text: string; dictionary: Dictionary }) {
  const c = d.equivalents;
  /** The outcome belongs to one text: when the price changes, what was copied is no longer this one. */
  const [outcome, setOutcome] = useState<{ readonly text: string; readonly copied: boolean } | null>(null);
  const current = outcome?.text === text ? outcome : null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setOutcome({ text, copied: true });
    } catch {
      setOutcome({ text, copied: false });
    }
  };
  return (
    <>
      <button type="button" className="button button--wide" onClick={() => void copy()}>
        {c.copy}
      </button>
      <p className="equivalents__status" role="status">
        {current === null ? null : current.copied ? c.copied : c.copyFailed}
      </p>
      {current?.copied === false ? <textarea className="input" aria-label={c.listLabel} readOnly rows={text.split('\n').length} value={text} onFocus={(event) => event.currentTarget.select()} /> : null}
    </>
  );
}

export type EquivalentPricesProps = {
  /** The final suggested price in CUP, as the engine wrote it. */
  price: string;
  /** The rates the site offers, in its order. */
  rates: readonly RateView[];
  open: boolean;
  onToggle: (open: boolean) => void;
  dictionary: Dictionary;
};

function OpenPrices({ price, rates, dictionary: d }: Pick<EquivalentPricesProps, 'price' | 'rates' | 'dictionary'>) {
  const c = d.equivalents;
  const { prices, missing, expired } = equivalentPrices(price, rates);
  const without = [missing.length === 0 ? null : c.missing.replace('{0}', missing.join(', ')), expired.length === 0 ? null : c.expired.replace('{0}', expired.join(', '))].filter((note) => note !== null);
  return (
    <>
      {prices.length === 0 ? (
        <p className="equivalents__note">{c.none}</p>
      ) : (
        <ul className="equivalents__list" aria-label={c.listLabel}>
          {prices.map((item) => (
            <Row key={item.rate.code} item={item} dictionary={d} />
          ))}
        </ul>
      )}
      {attributionsOf(prices, d).map((attribution) => (
        <p key={attribution.url} className="equivalents__note">
          <ProviderAttribution attribution={attribution} />
        </p>
      ))}
      {without.map((note) => (
        <p key={note} className="equivalents__note">
          {note}
        </p>
      ))}
      {prices.length === 0 ? null : <CopyPrices text={textToCopy(price, prices, d)} dictionary={d} />}
    </>
  );
}

/** The selling price in every currency with a usable rate, folded away, and not even worked out, until the reader wants it. It is not read aloud on every key typed. */
export function EquivalentPrices({ price, rates, open, onToggle, dictionary: d }: EquivalentPricesProps) {
  return (
    <details className="equivalents" open={open} onToggle={(event) => onToggle(event.currentTarget.open)} aria-live="off">
      <summary className="equivalents__summary">{d.equivalents.title}</summary>
      {open ? <OpenPrices price={price} rates={rates} dictionary={d} /> : null}
    </details>
  );
}
