/** Author: Roberto Martin — www.getconnection.us */
import { useState, type Dispatch } from 'react';
import { serializeDecimal } from '../../domain/calc';
import type { Dictionary } from '../../i18n';
import { ResultPanel } from '../../ui/calculator';
import { EquivalentPrices } from '../equivalents/EquivalentPrices';
import type { CarriedCalculation } from '../products/new/carried';
import { AnswerBar } from './AnswerBar';
import { needsOwnRate, quickCalculate, type CalculatorAction, type CalculatorForm, type CalculatorOutcome, type CalculatorRate } from './logic';
import { PriceForm } from './PriceForm';
import { priceFigure, PriceResult } from './PriceResult';
import { useAnswerInView } from './useAnswerInView';

/** What the product form receives: the text the reader typed, without the empty extras, and the rate that was used, with its day. */
export function calculationToCarry(form: CalculatorForm, outcome: CalculatorOutcome, day: string): CarriedCalculation {
  const rates = outcome.kind === 'ok' ? outcome.rates : [];
  return {
    amount: form.amount.trim(),
    currency: form.currency,
    cupPerUnit: rates.find((rate) => rate.code === form.currency)?.cupPerUnit ?? null,
    day,
    marginMode: form.marginMode,
    marginPercent: form.marginPercent,
    roundingMode: form.roundingMode,
    roundingStep: form.roundingStep,
    extras: form.extras.filter((extra) => extra.amount.trim() !== '').map(({ label, amount, currency }) => ({ label, amount, currency })),
  };
}

export type PriceCalculatorProps = {
  form: CalculatorForm;
  dispatch: Dispatch<CalculatorAction>;
  currencies: readonly string[];
  rates: readonly CalculatorRate[];
  /** The day in Cuba of `rates`. */
  day: string;
  dictionary: Dictionary;
  onSave: (calculation: CarriedCalculation) => void;
};

/** The selling price. The outcome is derived from the form on every render, with no request, so it follows what the reader types. */
export function PriceCalculator({ form, dispatch, currencies, rates, day, dictionary: d, onSave }: PriceCalculatorProps) {
  /** One per currency, so that the rate typed for one is never used for another. */
  const [ownRates, setOwnRates] = useState<Readonly<Record<string, string>>>({});
  /** Kept here, so that it is still open after the amount is erased and written again. */
  const [equivalentsOpen, setEquivalentsOpen] = useState(false);
  const answer = useAnswerInView();
  const ownRate = ownRates[form.currency] ?? '';
  const { outcome, ownRateError, rates: ratesInUse } = quickCalculate(form, ownRate, rates);
  const price = priceFigure(outcome);
  return (
    <div className="calc">
      <PriceForm
        form={form}
        dispatch={dispatch}
        errors={outcome.kind === 'invalid' ? outcome.errors : {}}
        currencies={currencies}
        ownRate={needsOwnRate(form.currency, rates) ? { value: ownRate, error: ownRateError, onChange: (value) => setOwnRates({ ...ownRates, [form.currency]: value }) } : null}
        dictionary={d}
      />
      <ResultPanel label={d.calculator.resultTitle}>
        <PriceResult outcome={outcome} form={form} dictionary={d} totalRef={answer.ref} onSave={() => onSave(calculationToCarry(form, outcome, day))}>
          {outcome.kind === 'ok' ? <EquivalentPrices price={serializeDecimal(outcome.valuation.price.price)} rates={ratesInUse} open={equivalentsOpen} onToggle={setEquivalentsOpen} dictionary={d} /> : null}
        </PriceResult>
      </ResultPanel>
      {price === null ? null : <AnswerBar label={d.calculator.priceLabel} figure={price} unit={d.rates.unit} visible={answer.below} onShow={answer.show} />}
    </div>
  );
}
