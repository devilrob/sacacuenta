/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useId, useReducer, type ChangeEvent } from 'react';
import type { Dictionary } from '../../i18n';
import { RatesUsedList, ResultFigures, ResultMessage, type RateUsedRow } from '../../ui/calculator';
import { fallbackNote, formatAge, rateAttribution, shownStatus } from '../../ui/rates/model';
import { serializeDecimal } from '../../domain/calc';
import {
  calculate,
  calculatorReducer,
  formatCup,
  MARGIN_MODES,
  MAX_EXTRAS,
  ROUNDING_MODES,
  type CalculatorField,
  type CalculatorForm,
  type CalculatorOutcome,
  type CalculatorRate,
  type FieldError,
} from './logic';

export type CalculatorProps = {
  /** Registry codes offered in the currency selects (CUP first, then the quotable codes). */
  currencies: readonly string[];
  /** Current rates from the public rates layer (ARC-RATE-10). */
  rates: readonly CalculatorRate[];
  initialForm: CalculatorForm;
  dictionary: Dictionary;
};

/**
 * Source / fallback / mock notes of a rate row, from dictionary copy (ARC-RATE-5, ARC-UX-2). A rate with the canonical
 * attribution (decided by its recorded source only) carries it instead of the generic provider note.
 */
function notesFor(rate: CalculatorRate, d: Dictionary, attributed: boolean): string[] {
  const notes: string[] = [];
  if (rate.source !== null && !attributed) notes.push(rate.isMock ? d.rateSource.mock : rate.source === 'manual' ? d.rateSource.manual : d.rateSource.provider);
  if (rate.ageSeconds !== null) notes.push(formatAge(rate.ageSeconds, d.rates));
  if (rate.isFallback) notes.push(fallbackNote(rate.source, d));
  return notes;
}

const attribution = (rate: CalculatorRate, d: Dictionary) => rateAttribution(rate.source, rate.isMock, d);

function rowsFor(rates: readonly CalculatorRate[], d: Dictionary): RateUsedRow[] {
  return rates.map((rate) => ({
    code: rate.code,
    value: rate.status === 'UNAVAILABLE' ? null : rate.cupPerUnit,
    status: shownStatus(rate, d),
    statusLabel: d.rateStatus[shownStatus(rate, d)],
    statusHelp: d.rateStatusHelp[shownStatus(rate, d)],
    notes: notesFor(rate, d, attribution(rate, d) !== null),
    attribution: attribution(rate, d),
  }));
}

/** The result area for an outcome: figures only for `ok`; otherwise an explanatory message and no numbers. */
function Result({ outcome, d }: { outcome: CalculatorOutcome; d: Dictionary }) {
  const c = d.calculator;
  const rates = (list: readonly CalculatorRate[]) => (
    <RatesUsedList label={c.ratesUsedLabel} rows={rowsFor(list, d)} emptyMessage={c.noRateNeeded} unit={d.rates.unit} noValue={d.rates.noValue} />
  );
  switch (outcome.kind) {
    case 'incomplete':
      return <ResultMessage tone="info" message={c.incomplete} />;
    case 'invalid':
      return <ResultMessage tone="error" message={c.invalid} />;
    case 'error':
      return <ResultMessage tone="error" message={c.calcError} />;
    case 'unavailable':
      return (
        <>
          <ResultMessage tone="warning" message={c.ratesUnavailable.replace('{0}', outcome.codes.join(', '))} />
          {rates(outcome.rates)}
        </>
      );
    case 'expired':
      return (
        <>
          <ResultMessage tone="warning" message={c.ratesExpired.replace('{0}', outcome.codes.join(', '))} />
          {rates(outcome.rates)}
        </>
      );
    case 'priceNotPositive':
      return (
        <>
          <ResultMessage tone="warning" message={c.priceNotPositive} />
          {rates(outcome.rates)}
        </>
      );
    case 'ok': {
      const { current, price } = outcome.valuation;
      return (
        <>
          <ResultFigures
            costLabel={c.costLabel}
            cost={formatCup(current.unitCostCup)}
            costValue={serializeDecimal(current.unitCostCup)}
            priceLabel={c.priceLabel}
            price={formatCup(price.price)}
            priceValue={serializeDecimal(price.price)}
            unit={d.rates.unit}
          />
          {outcome.rates.some((rate) => rate.isMock) ? <ResultMessage tone="info" message={c.mockNote} /> : null}
          {rates(outcome.rates)}
        </>
      );
    }
  }
}

/**
 * Quick calculator (client). Every control is a labelled native control whose change updates the form state;
 * the outcome is derived from that state on every render (no effect, no submit, no server round trip), so the result
 * is recalculated as the user types. The math is the engine's `valuate()` (through `./logic`).
 */
export function Calculator({ currencies, rates, initialForm, dictionary: d }: CalculatorProps) {
  const [form, dispatch] = useReducer(calculatorReducer, initialForm);
  const outcome = calculate(form, rates);
  const errors = outcome.kind === 'invalid' ? outcome.errors : {};
  const id = useId();
  const c = d.calculator;
  const set = (field: CalculatorField) => (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => dispatch({ type: 'set', field, value: event.target.value });
  const errorId = (name: string) => `${id}-${name}-error`;
  const hintId = `${id}-hint`;
  const describedBy = (name: string, error: FieldError | undefined) => (error ? `${hintId} ${errorId(name)}` : hintId);
  const fieldError = (name: string, error: FieldError | undefined) =>
    error ? (
      <p id={errorId(name)} className="calc-field__error">
        {d.calculatorError[error]}
      </p>
    ) : null;
  const currencyOptions = currencies.map((code) => (
    <option key={code} value={code}>
      {code}
    </option>
  ));

  return (
    <section className="calc">
      <h1 className="calc__title">{c.title}</h1>
      <p className="calc__intro">{c.intro}</p>
      <form className="calc__form" aria-label={c.formLabel} noValidate onSubmit={(event) => event.preventDefault()}>
        <p id={hintId} className="calc__hint">
          {c.decimalHint}
        </p>
        <div className="calc-field">
          <label className="calc-field__label" htmlFor={`${id}-amount`}>
            {c.amountLabel}
          </label>
          <input
            id={`${id}-amount`}
            className="calc-field__input"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={form.amount}
            onChange={set('amount')}
            aria-invalid={errors.amount ? true : undefined}
            aria-describedby={describedBy('amount', errors.amount)}
          />
          {fieldError('amount', errors.amount)}
        </div>
        <div className="calc-field">
          <label className="calc-field__label" htmlFor={`${id}-currency`}>
            {c.currencyLabel}
          </label>
          <select id={`${id}-currency`} className="calc-field__input" value={form.currency} onChange={set('currency')}>
            {currencyOptions}
          </select>
        </div>

        <fieldset className="calc-group">
          <legend className="calc-group__legend">{c.extrasLegend}</legend>
          <p className="calc-group__help">{c.extrasHelp}</p>
          {form.extras.length > 0 ? (
            <ol className="calc-extras">
              {form.extras.map((extra, index) => {
                const extraError = errors.extras?.[index];
                const name = `extra-${index}`;
                return (
                  <li key={index} className="calc-extras__item">
                    <div className="calc-field">
                      <label className="calc-field__label" htmlFor={`${id}-${name}-amount`}>
                        {c.extraAmountLabel}
                      </label>
                      <input
                        id={`${id}-${name}-amount`}
                        className="calc-field__input"
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        value={extra.amount}
                        onChange={(event) => dispatch({ type: 'setExtra', index, field: 'amount', value: event.target.value })}
                        aria-invalid={extraError ? true : undefined}
                        aria-describedby={describedBy(name, extraError)}
                      />
                      {fieldError(name, extraError)}
                    </div>
                    <div className="calc-field">
                      <label className="calc-field__label" htmlFor={`${id}-${name}-currency`}>
                        {c.extraCurrencyLabel}
                      </label>
                      <select
                        id={`${id}-${name}-currency`}
                        className="calc-field__input"
                        value={extra.currency}
                        onChange={(event) => dispatch({ type: 'setExtra', index, field: 'currency', value: event.target.value })}
                      >
                        {currencyOptions}
                      </select>
                    </div>
                    <button type="button" className="calc-button calc-button--secondary" onClick={() => dispatch({ type: 'removeExtra', index })}>
                      {c.removeExtra}
                    </button>
                  </li>
                );
              })}
            </ol>
          ) : null}
          <button
            type="button"
            className="calc-button"
            disabled={form.extras.length >= MAX_EXTRAS}
            onClick={() => dispatch({ type: 'addExtra', label: c.extraName })}
          >
            {c.addExtra}
          </button>
        </fieldset>

        <fieldset className="calc-group">
          <legend className="calc-group__legend">{c.marginLegend}</legend>
          <div className="calc-field">
            <label className="calc-field__label" htmlFor={`${id}-margin-mode`}>
              {c.marginModeLabel}
            </label>
            <select id={`${id}-margin-mode`} className="calc-field__input" value={form.marginMode} onChange={set('marginMode')}>
              {MARGIN_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {d.calculatorMarginMode[mode]}
                </option>
              ))}
            </select>
          </div>
          <div className="calc-field">
            <label className="calc-field__label" htmlFor={`${id}-margin-percent`}>
              {c.marginPercentLabel}
            </label>
            <input
              id={`${id}-margin-percent`}
              className="calc-field__input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={form.marginPercent}
              onChange={set('marginPercent')}
              aria-invalid={errors.marginPercent ? true : undefined}
              aria-describedby={describedBy('margin-percent', errors.marginPercent)}
            />
            {fieldError('margin-percent', errors.marginPercent)}
          </div>
        </fieldset>

        <fieldset className="calc-group">
          <legend className="calc-group__legend">{c.roundingLegend}</legend>
          <div className="calc-field">
            <label className="calc-field__label" htmlFor={`${id}-rounding-mode`}>
              {c.roundingModeLabel}
            </label>
            <select id={`${id}-rounding-mode`} className="calc-field__input" value={form.roundingMode} onChange={set('roundingMode')}>
              {ROUNDING_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {d.calculatorRoundingMode[mode]}
                </option>
              ))}
            </select>
          </div>
          <div className="calc-field">
            <label className="calc-field__label" htmlFor={`${id}-rounding-step`}>
              {c.roundingStepLabel}
            </label>
            <input
              id={`${id}-rounding-step`}
              className="calc-field__input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={form.roundingStep}
              onChange={set('roundingStep')}
              aria-invalid={errors.roundingStep ? true : undefined}
              aria-describedby={describedBy('rounding-step', errors.roundingStep)}
            />
            {fieldError('rounding-step', errors.roundingStep)}
          </div>
        </fieldset>
      </form>

      <section className="calc-result" aria-live="polite" aria-label={c.resultTitle}>
        <h2 className="calc-result__title">{c.resultTitle}</h2>
        <Result outcome={outcome} d={d} />
      </section>
    </section>
  );
}
