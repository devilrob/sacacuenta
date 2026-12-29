/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode, Ref } from 'react';
import { additionalCostsCup, compareDecimal, CUP, parseDecimal, serializeDecimal, type Decimal } from '../../domain/calc';
import type { Dictionary } from '../../i18n';
import { formatDecimalText } from '../../i18n/number';
import { RatesUsed, ResultFigures, ResultMessage, type Figure, type SumLine } from '../../ui/calculator';
import { formatCup, OWN_RATE_SOURCE, type CalculatorForm, type CalculatorOutcome } from './logic';

const ZERO = parseDecimal('0');
const figure = (value: Decimal): Figure => ({ text: formatCup(value), value: serializeDecimal(value) });

/** The suggested price of an outcome, or `null` when there is none. */
export const priceFigure = (outcome: CalculatorOutcome): Figure | null => (outcome.kind === 'ok' ? figure(outcome.valuation.price.price) : null);

/** The sum line by line. Every figure is one the engine gave. */
function sumLines({ valuation, rates }: Extract<CalculatorOutcome, { kind: 'ok' }>, form: CalculatorForm, d: Dictionary): SumLine[] {
  const c = d.calculator;
  const { current, price } = valuation;
  const [purchase] = current.breakdown;
  const { amount, currency } = purchase.amount;
  const rate = rates.find(({ code }) => code === currency)?.cupPerUnit;
  const extras = additionalCostsCup(current);
  const percent = formatDecimalText(serializeDecimal(parseDecimal(form.marginPercent.replace(',', '.'))));
  return [
    {
      label: currency === CUP || !rate ? c.purchaseLine : c.purchaseRateLine.replace('{0}', formatDecimalText(serializeDecimal(amount))).replace('{1}', currency).replace('{2}', formatDecimalText(rate)),
      figure: figure(purchase.totalCup),
    },
    ...(compareDecimal(extras, ZERO) === 'EQ' ? [] : [{ label: c.extrasLine, sign: PLUS, figure: figure(extras) }]),
    { label: c.costLabel, figure: figure(current.unitCostCup) },
    { label: d.calculatorMarginLine[form.marginMode].replace('{0}', percent), sign: compareDecimal(price.marginCup, ZERO) === 'LT' ? undefined : PLUS, figure: figure(price.marginCup) },
  ];
}

const PLUS = '+ ';

export type PriceResultProps = { outcome: CalculatorOutcome; form: CalculatorForm; dictionary: Dictionary; totalRef?: Ref<HTMLElement>; onSave: () => void; /** What goes right under the price. */ children?: ReactNode };

/** What the calculator answers: the sum and the price, or why there is none. An expired or missing rate never gives a figure (ARC-RATE-4). */
export function PriceResult({ outcome, form, dictionary: d, totalRef, onSave, children }: PriceResultProps) {
  const c = d.calculator;
  switch (outcome.kind) {
    case 'incomplete':
      return <ResultMessage message={form.amount === '' ? c.incomplete : form.marginPercent === '' ? c.marginMissing : c.roundingMissing} />;
    case 'invalid':
      return <ResultMessage tone="error" message={c.invalid} />;
    case 'error':
      return <ResultMessage tone="error" message={c.calcError} />;
    case 'unavailable':
    case 'expired': {
      const ofPurchase = outcome.codes.includes(form.currency);
      const text = outcome.kind === 'expired' ? c.ratesExpired : ofPurchase ? c.ratesUnavailable : c.extraRateMissing;
      return (
        <>
          <ResultMessage tone="warning" message={text.replace('{0}', outcome.codes.join(', '))} help={ofPurchase ? c.ownRateHelp : c.extraRateHelp} />
          <RatesUsed rates={outcome.rates} rateLine={c.rateLine} dictionary={d} />
        </>
      );
    }
    case 'priceNotPositive':
      return (
        <>
          <ResultMessage tone="warning" message={c.priceNotPositive} />
          <RatesUsed rates={outcome.rates} rateLine={c.rateLine} dictionary={d} />
        </>
      );
    case 'ok':
      return (
        <>
          <ResultFigures lines={sumLines(outcome, form, d)} unit={d.rates.unit} total={{ label: c.priceLabel, figure: figure(outcome.valuation.price.price), unit: d.rates.unit }} totalRef={totalRef} />
          {children}
          {outcome.rates.length === 0 ? <ResultMessage message={c.noRateNeeded} /> : <RatesUsed rates={outcome.rates} rateLine={c.rateLine} dictionary={d} />}
          {outcome.rates.some((rate) => rate.isMock && rate.source !== OWN_RATE_SOURCE) ? <ResultMessage message={c.mockNote} /> : null}
          <button type="button" className="button button--main button--wide" onClick={onSave}>
            {c.save}
          </button>
        </>
      );
  }
}
