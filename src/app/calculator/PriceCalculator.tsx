/** Author: Roberto Martin — www.getconnection.us */
import { useState, type Dispatch } from 'react';
import { serializeDecimal } from '../../domain/calc';
import type { Dictionary } from '../../i18n';
import { ResultPanel } from '../../ui/calculator';
import { EquivalentPrices } from '../equivalents/EquivalentPrices';
import type { CarriedCalculation } from '../products/new/carried';
import { siteQuote } from '../products/new/purchase-rate';
import { AnswerBar } from './AnswerBar';
import { needsOwnRate, OWN_RATE_SOURCE, quickCalculate, type CalculatorAction, type CalculatorForm, type CalculatorOutcome, type CalculatorRate } from './logic';
import { PriceForm } from './PriceForm';
import { priceFigure, PriceResult } from './PriceResult';
import { useAnswerInView } from './useAnswerInView';

/** The reader's own rate for a currency and when they last wrote it, which is the date of that rate. */
export type WrittenRate = { readonly text: string; readonly at: string };

/** What the product form receives: the text the reader typed, without the empty extras, and the rate that was used, with its origin and its date. */
export function calculationToCarry(form: CalculatorForm, outcome: CalculatorOutcome, retrievedAt: string | null, written?: WrittenRate): CarriedCalculation {
  const used = outcome.kind === 'ok' ? outcome.rates : [];
  const personal = used.find(({ code, source }) => code === form.currency && source === OWN_RATE_SOURCE);
  return {
    amount: form.amount.trim(),
    currency: form.currency,
    rate: personal === undefined ? siteQuote(form.currency, { rates: used, retrievedAt }) : siteQuote(form.currency, { rates: [{ ...personal, observedAt: written?.at ?? null }], retrievedAt: null }),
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
  /** When the site gave `rates`. */
  retrievedAt: string | null;
  dictionary: Dictionary;
  onSave: (calculation: CarriedCalculation) => void;
};

/** The selling price. The outcome is derived from the form on every render, with no request, so it follows what the reader types. */
export function PriceCalculator({ form, dispatch, currencies, rates, retrievedAt, dictionary: d, onSave }: PriceCalculatorProps) {
  /** One per currency, so that the rate typed for one is never used for another. */
  const [ownRates, setOwnRates] = useState<Readonly<Record<string, WrittenRate>>>({});
  /** Kept here, so that it is still open after the amount is erased and written again. */
  const [equivalentsOpen, setEquivalentsOpen] = useState(false);
  const answer = useAnswerInView();
  const ownRate = ownRates[form.currency]?.text ?? '';
  const { outcome, ownRateError, rates: ratesInUse } = quickCalculate(form, ownRate, rates);
  const price = priceFigure(outcome);
  return (
    <div className="calc">
      <PriceForm
        form={form}
        dispatch={dispatch}
        errors={outcome.kind === 'invalid' ? outcome.errors : {}}
        currencies={currencies}
        ownRate={needsOwnRate(form.currency, rates) ? { value: ownRate, error: ownRateError, onChange: (value) => setOwnRates({ ...ownRates, [form.currency]: { text: value, at: new Date().toISOString() } }) } : null}
        dictionary={d}
      />
      <ResultPanel label={d.calculator.resultTitle}>
        <PriceResult outcome={outcome} form={form} dictionary={d} totalRef={answer.ref} onSave={() => onSave(calculationToCarry(form, outcome, retrievedAt, ownRates[form.currency]))}>
          {outcome.kind === 'ok' ? <EquivalentPrices price={serializeDecimal(outcome.valuation.price.price)} rates={ratesInUse} open={equivalentsOpen} onToggle={setEquivalentsOpen} dictionary={d} /> : null}
        </PriceResult>
      </ResultPanel>
      {price === null ? null : <AnswerBar label={d.calculator.priceLabel} figure={price} unit={d.rates.unit} visible={answer.below} onShow={answer.show} />}
    </div>
  );
}
