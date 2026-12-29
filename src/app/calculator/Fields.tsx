/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode } from 'react';
import type { Dictionary } from '../../i18n';
import type { FieldError } from './logic';

/** The fields that the calculator and the converter share. They hold no state. */

const describe = (...ids: (string | null)[]): string | undefined => ids.filter((id) => id !== null).join(' ') || undefined;

export type NumberFieldProps = {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error: FieldError | null | undefined;
  hint?: string;
  big?: boolean;
  /** For a field that the reader has just asked for. */
  autoFocus?: boolean;
  dictionary: Dictionary;
  /** What goes beside the number, usually its currency. */
  children?: ReactNode;
};

/** A labelled number, with its error said in words under it. */
export function NumberField({ id, label, value, onChange, error, hint, big = false, autoFocus, dictionary, children }: NumberFieldProps) {
  const input = (
    <input
      id={id}
      className={`input${big ? ' input--big' : ''}`}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      autoFocus={autoFocus}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      aria-invalid={error ? true : undefined}
      aria-describedby={describe(error ? `${id}-error` : null, hint === undefined ? null : `${id}-hint`)}
    />
  );
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {children === undefined ? (
        input
      ) : (
        <div className="joined">
          {input}
          {children}
        </div>
      )}
      {error ? (
        <p id={`${id}-error`} className="field__error">
          {dictionary.calculatorError[error]}
        </p>
      ) : null}
      {hint === undefined ? null : (
        <p id={`${id}-hint`} className="field__hint">
          {hint}
        </p>
      )}
    </div>
  );
}

export function CurrencySelect({ id, label, value, currencies, onChange, big = false }: { id: string; label?: string; value: string; currencies: readonly string[]; onChange: (value: string) => void; big?: boolean }) {
  return (
    <select id={id} className={`input${big ? ' input--big' : ''}`} aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      {currencies.map((code) => (
        <option key={code} value={code}>
          {code}
        </option>
      ))}
    </select>
  );
}
