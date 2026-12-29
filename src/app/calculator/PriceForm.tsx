/** Author: Roberto Martin — www.getconnection.us */
import { useId, useRef, useState, type Dispatch } from 'react';
import type { Dictionary } from '../../i18n';
import { CurrencySelect, NumberField } from './Fields';
import {
  EXTRA_NUMBERS,
  MARGIN_MODES,
  MARGIN_PRESETS,
  MAX_EXTRAS,
  NO_ROUNDING_STEP,
  ROUNDING_MODES,
  ROUNDING_STEPS,
  type CalculatorAction,
  type CalculatorField,
  type CalculatorForm,
  type FieldError,
  type FormErrors,
} from './logic';

const OTHER = 'other';

export type PriceFormProps = {
  form: CalculatorForm;
  dispatch: Dispatch<CalculatorAction>;
  errors: FormErrors;
  currencies: readonly string[];
  /** The field for the reader's own rate, only while the site has no usable one for the purchase currency. */
  ownRate: { readonly value: string; readonly error: FieldError | null; readonly onChange: (value: string) => void } | null;
  dictionary: Dictionary;
};

/** What the calculator asks: the cost, the profit and, folded away, the extras and the rounding. */
export function PriceForm({ form, dispatch, errors, currencies, ownRate, dictionary: d }: PriceFormProps) {
  const c = d.calculator;
  const id = useId();
  const set = (field: CalculatorField) => (value: string) => dispatch({ type: 'set', field, value });
  return (
    <form className="panel calc__form" aria-label={c.formLabel} noValidate onSubmit={(event) => event.preventDefault()}>
      <NumberField id={`${id}-amount`} label={c.amountLabel} value={form.amount} onChange={set('amount')} error={errors.amount} big dictionary={d}>
        <CurrencySelect id={`${id}-currency`} label={c.currencyLabel} value={form.currency} currencies={currencies} onChange={set('currency')} big />
      </NumberField>
      {ownRate === null ? null : (
        <NumberField id={`${id}-own-rate`} label={c.ownRateLabel.replace('{0}', form.currency)} hint={c.ownRateHint} value={ownRate.value} onChange={ownRate.onChange} error={ownRate.error} dictionary={d}>
          <span>{d.rates.unit}</span>
        </NumberField>
      )}
      <MarginFields id={id} form={form} set={set} error={errors.marginPercent} d={d} />
      <MoreFields id={id} form={form} dispatch={dispatch} set={set} errors={errors} currencies={currencies} d={d} />
    </form>
  );
}

type Setter = (field: CalculatorField) => (value: string) => void;

function MarginFields({ id, form, set, error, d }: { id: string; form: CalculatorForm; set: Setter; error: FieldError | undefined; d: Dictionary }) {
  const c = d.calculator;
  return (
    <fieldset className="field calc-group">
      <legend className="field__label">{c.marginLegend}</legend>
      <div className="choices" role="radiogroup" aria-label={c.marginModeLabel}>
        {MARGIN_MODES.map((mode) => (
          <label key={mode} className="choice">
            <input className="choice__input" id={`${id}-${mode}`} type="radio" name={`${id}-margin-mode`} value={mode} checked={form.marginMode === mode} onChange={() => set('marginMode')(mode)} />
            {d.calculatorMarginMode[mode]}
          </label>
        ))}
      </div>
      <div className="calc-chips">
        {MARGIN_PRESETS.map((percent) => (
          <button key={percent} type="button" className="button calc-chip" aria-pressed={form.marginPercent === percent} onClick={() => set('marginPercent')(percent)}>
            {c.marginPreset.replace('{0}', percent)}
          </button>
        ))}
        <input
          id={`${id}-margin-percent`}
          className="input calc-chips__other"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          aria-label={c.marginPercentLabel}
          value={form.marginPercent}
          onChange={(event) => set('marginPercent')(event.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-margin-error` : `${id}-margin-hint`}
        />
      </div>
      {error ? (
        <p id={`${id}-margin-error`} className="field__error">
          {d.calculatorError[error]}
        </p>
      ) : null}
      <p id={`${id}-margin-hint`} className="field__hint">
        {d.calculatorMarginHint[form.marginMode]}
      </p>
    </fieldset>
  );
}

function MoreFields({ id, form, dispatch, set, errors, currencies, d }: { id: string; form: CalculatorForm; dispatch: Dispatch<CalculatorAction>; set: Setter; errors: FormErrors; currencies: readonly string[]; d: Dictionary }) {
  const c = d.calculator;
  const [customStep, setCustomStep] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const known = form.roundingStep === NO_ROUNDING_STEP || (ROUNDING_STEPS as readonly string[]).includes(form.roundingStep);
  const other = customStep || !known;
  /** Only what the reader had when this screen opened: closing it is up to them. */
  const [startsOpen] = useState(form.extras.length > 0);
  const chooseStep = (value: string) => {
    setCustomStep(value === OTHER);
    set('roundingStep')(value === OTHER ? '' : value);
  };
  return (
    <details className="calc-more" open={startsOpen}>
      <summary className="calc-more__summary">{c.moreLabel}</summary>
      {form.extras.map((extra, index) => {
        const number = EXTRA_NUMBERS[index] as string;
        const error = errors.extras?.[index];
        const field = `${id}-extra-${index}`;
        return (
          <div key={index} className="calc-extra">
            <NumberField
              id={field}
              label={c.extraLabel.replace('{0}', number)}
              value={extra.amount}
              onChange={(value) => dispatch({ type: 'setExtra', index, field: 'amount', value })}
              error={error}
              autoFocus={extra.amount === ''}
              dictionary={d}
            >
              <CurrencySelect
                id={`${field}-currency`}
                label={c.extraCurrencyLabel.replace('{0}', number)}
                value={extra.currency}
                currencies={currencies}
                onChange={(value) => dispatch({ type: 'setExtra', index, field: 'currency', value })}
              />
            </NumberField>
            <button
              type="button"
              className="button button--text"
              aria-label={c.removeExtraLabel.replace('{0}', number)}
              onClick={() => {
                dispatch({ type: 'removeExtra', index });
                addButton.current?.focus();
              }}
            >
              {c.removeExtra}
            </button>
          </div>
        );
      })}
      <button
        ref={addButton}
        type="button"
        className="button"
        disabled={form.extras.length >= MAX_EXTRAS}
        onClick={() => dispatch({ type: 'addExtra', label: c.extraLabel.replace('{0}', EXTRA_NUMBERS[form.extras.length] ?? '') })}
      >
        {c.addExtra}
      </button>
      <div className="field calc-more__rounding">
        <label className="field__label" htmlFor={`${id}-step`}>
          {c.roundingStepLabel}
        </label>
        <select id={`${id}-step`} className="input" value={other ? OTHER : form.roundingStep} onChange={(event) => chooseStep(event.target.value)}>
          <option value={NO_ROUNDING_STEP}>{c.roundingNone}</option>
          {ROUNDING_STEPS.map((step) => (
            <option key={step} value={step}>
              {c.roundingStep.replace('{0}', step)}
            </option>
          ))}
          <option value={OTHER}>{c.roundingOther}</option>
        </select>
      </div>
      {other ? <NumberField id={`${id}-other-step`} label={c.roundingOtherLabel} value={form.roundingStep} onChange={set('roundingStep')} error={errors.roundingStep} dictionary={d} /> : null}
      <div className="field">
        <label className="field__label" htmlFor={`${id}-rounding-mode`}>
          {c.roundingModeLabel}
        </label>
        <select id={`${id}-rounding-mode`} className="input" value={form.roundingMode} onChange={(event) => set('roundingMode')(event.target.value)}>
          {ROUNDING_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {d.calculatorRoundingMode[mode]}
            </option>
          ))}
        </select>
      </div>
    </details>
  );
}
