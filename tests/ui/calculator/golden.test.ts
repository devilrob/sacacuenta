/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { calculate, toValuationInput, type CalculatorForm, type CalculatorOutcome, type CalculatorRate } from '../../../src/app/calculator/logic';
import { CalcError, parseDecimal, valuate } from '../../../src/domain/calc';

/**
 * The tests feed the golden vectors through the UI logic and assert identical results. The
 * accepted corpus `tests/domain/calc/golden/cases.json` is read, never copied or edited. Each vector becomes the
 * calculator's text form — once with `.` and once with `,` as decimal separator — and goes through the calculator's
 * normalization and mapping to the engine; the outputs must equal the oracle's exactly (ARC-CALC-6, ARC-NUM-8).
 */

type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
interface GoldenInput {
  purchase: { amount: string; currency: string; basis: 'PER_UNIT' | 'PER_LOT' };
  quantity: string;
  additionalCosts: { label: string; amount: string; currency: string; basis: 'PER_UNIT' | 'PER_LOT' }[];
  acquisitionRateSnapshot: string | null;
  rates: 'DEV_FIXTURE' | { code: string; cupPerUnit: string | null }[];
  margin: { mode: 'MARKUP_ON_COST' | 'MARGIN_ON_PRICE'; percent: string };
  rounding: { mode: 'HALF_UP' | 'HALF_EVEN' | 'UP' | 'DOWN'; step: string };
}
interface GoldenCase {
  id: string;
  input: GoldenInput;
  expected?: { current: Json; price: Json } & Record<string, Json>;
  expectedError?: { name: string; code?: string };
}

const golden = JSON.parse(readFileSync(join(__dirname, '../../domain/calc/golden/cases.json'), 'utf8')) as {
  _meta: { devFixtureRates: { code: string; cupPerUnit: string }[] };
  cases: GoldenCase[];
};

/** What the user would type: the vector's decimals, with `,` as separator when asked. */
function toForm(input: GoldenInput, separator: '.' | ','): CalculatorForm {
  const typed = (text: string) => (separator === ',' ? text.replace('.', ',') : text);
  return {
    amount: typed(input.purchase.amount),
    currency: input.purchase.currency,
    basis: input.purchase.basis,
    quantity: input.quantity,
    extras: input.additionalCosts.map((extra) => ({ label: extra.label, amount: typed(extra.amount), currency: extra.currency, basis: extra.basis })),
    marginMode: input.margin.mode,
    marginPercent: typed(input.margin.percent),
    roundingMode: input.rounding.mode,
    roundingStep: typed(input.rounding.step),
  };
}

const ratesOf = (input: GoldenInput) => (input.rates === 'DEV_FIXTURE' ? golden._meta.devFixtureRates : input.rates);
const asRows = (input: GoldenInput): CalculatorRate[] =>
  ratesOf(input).map((rate) => ({ ...rate, status: rate.cupPerUnit === null ? 'UNAVAILABLE' : 'FRESH', ageSeconds: rate.cupPerUnit === null ? null : 0, source: 'mock', isMock: true, isFallback: false }));
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Json;

/** The calculator's normalization + mapping, then the engine; errors as the golden harness records them. */
function throughMapping(goldenCase: GoldenCase, separator: '.' | ','): Json {
  const snapshot = goldenCase.input.acquisitionRateSnapshot;
  try {
    return json(valuate(toValuationInput(toForm(goldenCase.input, separator), ratesOf(goldenCase.input), snapshot === null ? null : parseDecimal(snapshot))));
  } catch (error) {
    if (error instanceof CalcError) return { error: { name: error.name, code: error.code } };
    if (error instanceof TypeError) return { error: { name: 'TypeError' } };
    throw error;
  }
}

describe('Golden vectors through the calculator mapping (identical to the oracle)', () => {
  it('reads the accepted corpus (≥ 40 cases, both outcomes)', () => {
    expect(golden.cases.length).toBeGreaterThanOrEqual(40);
    expect(golden.cases.some((c) => c.expectedError)).toBe(true);
  });

  for (const separator of ['.', ','] as const) {
    it.each(golden.cases.map((c) => [c.id, c] as const))(`[${separator}] %s: identical output or identical error`, (_id, goldenCase) => {
      const output = throughMapping(goldenCase, separator);
      expect(output).toEqual(goldenCase.expectedError ? { error: goldenCase.expectedError } : goldenCase.expected);
    });
  }
});

describe('Golden vectors through the complete calculator (validation, rate checks, engine; no history)', () => {
  const successes = golden.cases.filter((c) => c.expected);
  const failures = golden.cases.filter((c) => c.expectedError);

  it.each(successes.map((c) => [c.id, c] as const))('%s: the calculator shows exactly the oracle current cost and price', (_id, goldenCase) => {
    for (const separator of ['.', ','] as const) {
      const outcome = calculate(toForm(goldenCase.input, separator), asRows(goldenCase.input));
      expect(outcome.kind, separator).toBe('ok');
      if (outcome.kind !== 'ok') return;
      expect(json(outcome.valuation.current)).toEqual(goldenCase.expected!.current);
      expect(json(outcome.valuation.price)).toEqual(goldenCase.expected!.price);
    }
  });

  it.each(failures.map((c) => [c.id, c] as const))('%s: an oracle error never yields a price in the calculator', (_id, goldenCase) => {
    const outcome = calculate(toForm(goldenCase.input, '.'), asRows(goldenCase.input));
    // History-only refusals (acquisition snapshot / historical basis): the calculator has no history, so its CURRENT
    // figures are computed; the zero CUP purchase is refused earlier as an input error (ARC-NUM-3: amount > 0).
    const historyOnly: Record<string, CalculatorOutcome['kind']> = { 'error-non-positive-snapshot': 'ok', 'error-cup-with-snapshot': 'ok', 'error-zero-basis-cup': 'invalid' };
    if (goldenCase.id in historyOnly) {
      expect(outcome.kind).toBe(historyOnly[goldenCase.id]);
      if (outcome.kind === 'invalid') expect(outcome.errors).toEqual({ amount: 'amountPositive' });
      return;
    }
    expect(outcome.kind).not.toBe('ok');
  });
});
