/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useRouter } from 'next/navigation';
import { useReducer, useState } from 'react';
import type { Dictionary } from '../../i18n';
import { RateNotices } from '../../ui/rates/RateParts';
import { carry } from '../products/new/handoff';
import { initialConversion } from './conversion';
import { Converter } from './Converter';
import { calculatorReducer, type CalculatorForm, type CalculatorRate } from './logic';
import { PriceCalculator } from './PriceCalculator';

export type CalculatorScreenProps = {
  /** Registry codes offered in the currency selects (CUP first, then the quotable codes). */
  currencies: readonly string[];
  /** Current rates from the public rates layer (ARC-RATE-10). */
  rates: readonly CalculatorRate[];
  /** When the site gave `rates`. */
  retrievedAt?: string | null;
  serviceUnavailable?: boolean;
  initialForm: CalculatorForm;
  initialMode?: 'price' | 'convert';
  dictionary: Dictionary;
};

/** The first screen: the selling price or the converter. What was typed in one is still there after looking at the other. */
export function CalculatorScreen({ currencies, rates, retrievedAt = null, serviceUnavailable = false, initialForm, initialMode = 'price', dictionary: d }: CalculatorScreenProps) {
  const router = useRouter();
  const [mode, setMode] = useState(initialMode);
  const [form, dispatch] = useReducer(calculatorReducer, initialForm);
  const [conversion, setConversion] = useState(() => initialConversion(initialForm.currency));
  const copy = mode === 'price' ? d.calculator : d.converter;
  const modes = [
    ['price', d.calculator.modePrice],
    ['convert', d.calculator.modeConvert],
  ] as const;
  return (
    <section>
      <h1 className="page-title">{copy.title}</h1>
      <p className="page-lead">{copy.intro}</p>
      <div className="calc-modes" role="group" aria-label={d.calculator.modesLabel}>
        {modes.map(([value, label]) => (
          <button key={value} type="button" className="calc-modes__button" aria-pressed={mode === value} onClick={() => setMode(value)}>
            {label}
          </button>
        ))}
      </div>
      <RateNotices rates={rates} serviceUnavailable={serviceUnavailable} dictionary={d} />
      {mode === 'price' ? (
        <PriceCalculator
          form={form}
          dispatch={dispatch}
          currencies={currencies}
          rates={rates}
          retrievedAt={retrievedAt}
          dictionary={d}
          onSave={(calculation) => {
            carry(calculation);
            router.push('/products/new');
          }}
        />
      ) : (
        <Converter form={conversion} onChange={setConversion} currencies={currencies} rates={rates} dictionary={d} />
      )}
    </section>
  );
}
