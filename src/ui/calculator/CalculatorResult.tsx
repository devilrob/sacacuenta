/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode, Ref } from 'react';
import { formatDecimalText } from '../../i18n/number';
import { RateSourceLine, RateTag } from '../rates/RateParts';
import { availabilityText, type RatesDictionary, type RateView } from '../rates/model';

/**
 * The written-out sum (ARC-UX-2, ARC-NUM-10). These pieces receive values that the engine computed, already written for the reader, and copy
 * from the dictionary; they compute nothing and hold no state.
 */

/** A figure: what the reader sees and the engine's own value, kept machine-readable. */
export type Figure = { readonly text: string; readonly value: string };

export type SumLine = { readonly label: string; readonly sign?: string; readonly figure: Figure };

export type ResultFiguresProps = { lines: readonly SumLine[]; unit: string; total: { readonly label: string; readonly figure: Figure; readonly unit: string }; totalRef?: Ref<HTMLElement> };

/** The sum as it is written on paper, with the answer under the double rule. */
export function ResultFigures({ lines, unit, total, totalRef }: ResultFiguresProps) {
  return (
    <dl className="calc-figures">
      {lines.map((line) => (
        <div key={line.label} className="calc-figures__line">
          <dt>{line.label}</dt>
          <dd className="number">
            {line.sign}
            <data value={line.figure.value}>{line.figure.text}</data> {unit}
          </dd>
        </div>
      ))}
      <div className={`calc-figures__total${lines.length === 0 ? ' calc-figures__total--alone' : ''}`}>
        <dt>{total.label}</dt>
        <dd ref={totalRef} className="number">
          <data value={total.figure.value}>{total.figure.text}</data> <small>{total.unit}</small>
        </dd>
      </div>
    </dl>
  );
}

/** Every rate a result uses, or could not use, each with its value, its source and its state. */
export function RatesUsed({ rates, rateLine, dictionary }: { rates: readonly RateView[]; rateLine: string; dictionary: RatesDictionary }) {
  if (rates.length === 0) return null;
  return (
    <ul className="calc-rates">
      {rates.map((rate) => (
        <li key={rate.code} className="calc-rate" data-code={rate.code}>
          {rate.cupPerUnit === null ? null : <span className="number">{rateLine.replace('{0}', rate.code).replace('{1}', formatDecimalText(rate.cupPerUnit))} </span>}
          <RateSourceLine rate={rate} dictionary={dictionary} /> {rate.ageSeconds === null && rate.cupPerUnit !== null ? null : <RateTag rate={rate} dictionary={dictionary} />}
          {rate.cupPerUnit === null ? <span className="calc-rate__note"> {availabilityText(rate, dictionary)}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** Why there is no result yet, and what to do about it. */
export function ResultMessage({ message, help, tone = 'info' }: { message: string; help?: string; tone?: 'info' | 'warning' | 'error' }) {
  return (
    <>
      <p className={`calc-message calc-message--${tone}`}>{message}</p>
      {help === undefined ? null : <p className="calc-message calc-message--info">{help}</p>}
    </>
  );
}

/** The panel that holds the result. Changes are read aloud when the reader stops typing. */
export function ResultPanel({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="panel calc-result" aria-live="polite" aria-label={label}>
      {children}
    </section>
  );
}
