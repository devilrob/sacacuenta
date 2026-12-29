/** Author: Roberto Martin — www.getconnection.us */
import { useId, type Ref } from 'react';
import { serializeDecimal } from '../../domain/calc';
import type { Dictionary } from '../../i18n';
import { formatDecimalText } from '../../i18n/number';
import { RatesUsed, ResultFigures, ResultMessage, ResultPanel } from '../../ui/calculator';
import { AnswerBar } from './AnswerBar';
import { convertAmount, formatResult, swapped, type ConversionForm, type ConversionOutcome } from './conversion';
import { CurrencySelect, NumberField } from './Fields';
import type { CalculatorRate } from './logic';
import { useAnswerInView } from './useAnswerInView';

export type ConverterProps = { form: ConversionForm; onChange: (form: ConversionForm) => void; currencies: readonly string[]; rates: readonly CalculatorRate[]; dictionary: Dictionary };

function ConversionResult({ outcome, form, totalRef, dictionary: d }: { outcome: ConversionOutcome; form: ConversionForm; totalRef: Ref<HTMLElement>; dictionary: Dictionary }) {
  const c = d.converter;
  const rateLine = d.calculator.rateLine;
  switch (outcome.kind) {
    case 'incomplete':
      return <ResultMessage message={c.incomplete} />;
    case 'invalid':
      return <ResultMessage message={d.calculatorError[outcome.error]} tone="error" />;
    case 'error':
      return <ResultMessage message={d.calculator.calcError} tone="error" />;
    case 'missing':
      return (
        <>
          <ResultMessage tone="warning" message={(outcome.expired ? c.ratesExpired : c.ratesUnavailable).replace('{0}', outcome.code)} help={c.help} />
          <RatesUsed rates={outcome.rates} rateLine={rateLine} dictionary={d} />
        </>
      );
    case 'ok':
      return (
        <>
          <ResultFigures
            lines={[]}
            unit={form.to}
            total={{
              label: c.resultLine.replace('{0}', formatDecimalText(serializeDecimal(outcome.amount))).replace('{1}', form.from),
              figure: { text: formatResult(outcome.result), value: serializeDecimal(outcome.result) },
              unit: form.to,
            }}
            totalRef={totalRef}
          />
          <RatesUsed rates={outcome.rates} rateLine={rateLine} dictionary={d} />
          {outcome.rates.some((rate) => rate.isMock) ? <ResultMessage message={d.calculator.mockNote} /> : null}
        </>
      );
  }
}

/** The converter: an amount from one currency to another at the site's rates. */
export function Converter({ form, onChange, currencies, rates, dictionary: d }: ConverterProps) {
  const c = d.converter;
  const id = useId();
  const answer = useAnswerInView();
  const outcome = convertAmount(form, rates);
  return (
    <div className="calc">
      <form className="panel calc__form" aria-label={c.formLabel} noValidate onSubmit={(event) => event.preventDefault()}>
        <NumberField id={`${id}-amount`} label={c.amountLabel} value={form.amount} onChange={(amount) => onChange({ ...form, amount })} error={outcome.kind === 'invalid' ? outcome.error : null} big dictionary={d}>
          <CurrencySelect id={`${id}-from`} label={c.fromLabel} value={form.from} currencies={currencies} onChange={(from) => onChange({ ...form, from })} big />
        </NumberField>
        <button type="button" className="button" onClick={() => onChange(swapped(form))}>
          {c.swap}
        </button>
        <div className="field calc__to">
          <label className="field__label" htmlFor={`${id}-to`}>
            {c.toLabel}
          </label>
          <CurrencySelect id={`${id}-to`} value={form.to} currencies={currencies} onChange={(to) => onChange({ ...form, to })} big />
        </div>
      </form>
      <ResultPanel label={c.resultTitle}>
        <ConversionResult outcome={outcome} form={form} totalRef={answer.ref} dictionary={d} />
      </ResultPanel>
      {outcome.kind === 'ok' ? <AnswerBar label={c.resultShort} figure={{ text: formatResult(outcome.result), value: serializeDecimal(outcome.result) }} unit={form.to} visible={answer.below} onShow={answer.show} /> : null}
    </div>
  );
}
