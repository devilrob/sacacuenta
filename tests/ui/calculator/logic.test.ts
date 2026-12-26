/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import {
  calculate,
  calculatorReducer,
  formatCup,
  initialForm,
  neededCodes,
  normalizeDecimalText,
  toValuationInput,
  type CalculatorForm,
  type CalculatorOutcome,
  type CalculatorRate,
} from '../../../src/app/calculator/logic';
import { parseDecimal, serializeDecimal, toNumberForDisplay, valuate } from '../../../src/domain/calc';

/**
 * Calculator logic (ARC-CALC-6, ARC-CALC-9, ARC-NUM-3/10, ARC-UX-2): decimal separators, input
 * validation, defaults, rate trust states and live recalculation. Expected numbers always come from `valuate()` itself.
 */

const rate = (code: string, cupPerUnit: string | null, status: CalculatorRate['status'], extra: Partial<CalculatorRate> = {}): CalculatorRate => ({
  code,
  cupPerUnit,
  status,
  ageSeconds: cupPerUnit === null ? null : 120,
  source: cupPerUnit === null ? null : 'provider-x',
  isMock: false,
  isFallback: false,
  ...extra,
});
const RATES: CalculatorRate[] = [
  rate('USD', '710.00', 'FRESH'),
  rate('EUR', '810.00', 'STALE', { isFallback: true }),
  rate('MLC', '448.09', 'EXPIRED', { isFallback: true }),
  rate('CAD', null, 'UNAVAILABLE'),
  rate('MXN', '49.94', 'FRESH', { source: 'manual' }),
  rate('ZELLE', '696.83', 'FRESH', { source: 'mock', isMock: true }),
  rate('CLA', '621.90', 'FRESH'),
];
const form = (patch: Partial<CalculatorForm> = {}): CalculatorForm => ({ ...initialForm('USD'), amount: '100', marginPercent: '30', ...patch });
const ok = (outcome: CalculatorOutcome) => {
  expect(outcome.kind).toBe('ok');
  return outcome as Extract<CalculatorOutcome, { kind: 'ok' }>;
};
/** The engine's own answer for the same input (the oracle for every expected number here). */
const engine = (f: CalculatorForm) => valuate(toValuationInput(f, RATES));
const figures = (outcome: CalculatorOutcome) => {
  const { valuation } = ok(outcome);
  return { cost: serializeDecimal(valuation.current.unitCostCup), price: serializeDecimal(valuation.price.price) };
};

describe('Decimal separators (s, ARC-NUM-3)', () => {
  it('a single comma becomes a dot; a dot is kept; nothing else is rewritten', () => {
    expect(normalizeDecimalText('123,45')).toBe('123.45');
    expect(normalizeDecimalText('123.45')).toBe('123.45');
    expect(normalizeDecimalText('1.234,5')).toBe('1.234,5');
    expect(normalizeDecimalText('1,2,3')).toBe('1.2,3');
    expect(normalizeDecimalText(' 12')).toBe(' 12');
  });

  it('123.45 and 123,45 give identical engine input and identical results', () => {
    const dot = form({ amount: '123.45', marginPercent: '12.5', roundingStep: '0.5' });
    const comma = form({ amount: '123,45', marginPercent: '12,5', roundingStep: '0,5' });
    const plain = (f: CalculatorForm) => JSON.stringify(toValuationInput(f, RATES), (_key, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value));
    expect(plain(comma)).toBe(plain(dot));
    expect(figures(calculate(comma, RATES))).toEqual(figures(calculate(dot, RATES)));
    expect(figures(calculate(dot, RATES))).toEqual({ cost: serializeDecimal(engine(dot).current.unitCostCup), price: serializeDecimal(engine(dot).price.price) });
  });

  it.each(['abc', '1.234,5', '1,2,3', '12.', '.5', ',5', '5,', '+5', '-5', '1e3', ' 5', '5 ', '0x10', '01', 'NaN', '1.1234567', '1234567890123'])(
    'invalid amount %j → inline error, no result',
    (amount) => {
      const outcome = calculate(form({ amount }), RATES);
      expect(outcome).toEqual({ kind: 'invalid', errors: { amount: 'number' } });
    },
  );

  it('ARC-NUM-3 kind caps: percent ≤ 5 integer / 4 fractional digits, step ≤ 9 / 6, amount ≤ 12 / 6', () => {
    expect(calculate(form({ marginPercent: '123456' }), RATES)).toEqual({ kind: 'invalid', errors: { marginPercent: 'number' } });
    expect(calculate(form({ marginPercent: '30,12345' }), RATES)).toEqual({ kind: 'invalid', errors: { marginPercent: 'number' } });
    expect(calculate(form({ roundingStep: '1234567890' }), RATES)).toEqual({ kind: 'invalid', errors: { roundingStep: 'number' } });
    expect(calculate(form({ amount: '999999999999,999999' }), RATES).kind).toBe('ok');
  });

  it('amount must be greater than zero; every invalid field is reported at once; no engine call with fabricated values', () => {
    expect(calculate(form({ amount: '0' }), RATES)).toEqual({ kind: 'invalid', errors: { amount: 'amountPositive' } });
    expect(calculate(form({ amount: '0,00' }), RATES)).toEqual({ kind: 'invalid', errors: { amount: 'amountPositive' } });
    const extras = [{ label: 'x', amount: 'uno', currency: 'CUP', basis: 'PER_UNIT' as const }];
    expect(calculate(form({ amount: 'x', marginPercent: 'y', roundingStep: 'z', extras }), RATES)).toEqual({
      kind: 'invalid',
      errors: { amount: 'number', marginPercent: 'number', roundingStep: 'number', extras: ['number'] },
    });
  });

  it('empty required fields are incomplete (a prompt, not an error, and no result)', () => {
    expect(calculate(initialForm('USD'), RATES)).toEqual({ kind: 'incomplete' });
    expect(calculate(form({ roundingStep: '' }), RATES)).toEqual({ kind: 'incomplete' });
  });

  it('engine range refusals become field errors (ARC-CALC-9/10), never exception text', () => {
    expect(calculate(form({ marginMode: 'MARGIN_ON_PRICE', marginPercent: '100' }), RATES)).toEqual({ kind: 'invalid', errors: { marginPercent: 'marginRange' } });
    expect(calculate(form({ marginPercent: '10000,0001' }), RATES)).toEqual({ kind: 'invalid', errors: { marginPercent: 'marginRange' } });
    expect(calculate(form({ roundingStep: '0' }), RATES)).toEqual({ kind: 'invalid', errors: { roundingStep: 'step' } });
  });
});

describe('Defaults (ARC-CALC-9: defaults belong to the UI, not the engine)', () => {
  it('MARKUP_ON_COST, HALF_UP, step 1; one unit priced per unit; no extras; the given currency', () => {
    expect(initialForm('USD')).toEqual({
      amount: '',
      currency: 'USD',
      basis: 'PER_UNIT',
      quantity: '1',
      extras: [],
      marginMode: 'MARKUP_ON_COST',
      marginPercent: '',
      roundingMode: 'HALF_UP',
      roundingStep: '1',
    });
  });

  it('ARC-CALC-9 check vector through the calculator: 100 USD at 710 → cost 71000; 30 % markup → 92300', () => {
    expect(figures(calculate(form(), RATES))).toEqual({ cost: '71000', price: '92300' });
    expect(figures(calculate(form({ marginMode: 'MARGIN_ON_PRICE' }), RATES))).toEqual({ cost: '71000', price: '101429' });
  });
});

describe('Extras (ARC-COST-2/7): structural mapping only, the engine sums', () => {
  it('extras in any currency reach the engine unchanged and change the result', () => {
    const extras = [
      { label: 'Gasto adicional', amount: '5,5', currency: 'USD', basis: 'PER_UNIT' as const },
      { label: 'Gasto adicional', amount: '200', currency: 'CUP', basis: 'PER_UNIT' as const },
    ];
    const withExtras = form({ extras });
    expect(toValuationInput(withExtras, RATES).additionalCosts.map((e) => [e.label, serializeDecimal(e.amount), e.currency, e.basis])).toEqual([
      ['Gasto adicional', '5.5', 'USD', 'PER_UNIT'],
      ['Gasto adicional', '200', 'CUP', 'PER_UNIT'],
    ]);
    const result = figures(calculate(withExtras, RATES));
    expect(result).toEqual({ cost: serializeDecimal(engine(withExtras).current.unitCostCup), price: serializeDecimal(engine(withExtras).price.price) });
    expect(result).not.toEqual(figures(calculate(form(), RATES)));
  });

  it('the needed rates are the distinct non-CUP currencies, purchase first', () => {
    expect(neededCodes(form({ extras: [{ label: 'x', amount: '1', currency: 'EUR', basis: 'PER_UNIT' }, { label: 'x', amount: '1', currency: 'USD', basis: 'PER_UNIT' }] }))).toEqual(['USD', 'EUR']);
    expect(neededCodes(form({ currency: 'CUP' }))).toEqual([]);
  });
});

describe('Rate trust (ARC-UX-2, ARC-RATE-4/5/9, ARC-ENT-11 current-status semantics)', () => {
  it('FRESH: result with the rate used and its status', () => {
    const outcome = ok(calculate(form(), RATES));
    expect(outcome.rates).toEqual([RATES[0]]);
  });

  it('STALE (fallback): result, and the rate stays STALE with its fallback flag', () => {
    const outcome = ok(calculate(form({ currency: 'EUR' }), RATES));
    expect(outcome.rates).toEqual([expect.objectContaining({ code: 'EUR', status: 'STALE', isFallback: true })]);
  });

  it('EXPIRED: explanation and no numbers, even though a stored value exists', () => {
    expect(calculate(form({ currency: 'MLC' }), RATES)).toEqual({ kind: 'expired', codes: ['MLC'], rates: [RATES[2]] });
  });

  it('UNAVAILABLE: explanation and no numbers; a code missing from the rates is UNAVAILABLE too (never a guessed rate)', () => {
    expect(calculate(form({ currency: 'CAD' }), RATES)).toEqual({ kind: 'unavailable', codes: ['CAD'], rates: [RATES[3]] });
    const missing = calculate(form(), []);
    expect(missing).toEqual({ kind: 'unavailable', codes: ['USD'], rates: [{ code: 'USD', cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, source: null, isMock: false, isFallback: false }] });
  });

  it('an extra in an unavailable currency blocks the price too; switching currency recalculates', () => {
    const blocked = form({ extras: [{ label: 'x', amount: '1', currency: 'CAD', basis: 'PER_UNIT' }] });
    expect(calculate(blocked, RATES).kind).toBe('unavailable');
    expect(calculate(calculatorReducer(blocked, { type: 'setExtra', index: 0, field: 'currency', value: 'USD' }), RATES).kind).toBe('ok');
  });

  it('CUP-only calculations need no rate and work even with no rates at all', () => {
    const outcome = ok(calculate(form({ currency: 'CUP' }), []));
    expect(outcome.rates).toEqual([]);
    expect(figures(outcome)).toEqual({ cost: '100', price: '130' });
  });

  it('mock and manual rates are passed through with their source flags', () => {
    expect(ok(calculate(form({ currency: 'ZELLE' }), RATES)).rates[0]).toMatchObject({ source: 'mock', isMock: true });
    expect(ok(calculate(form({ currency: 'MXN' }), RATES)).rates[0]).toMatchObject({ source: 'manual', isMock: false });
  });

  it('a rounded price that is not positive gives its own explanation and no numbers', () => {
    expect(calculate(form({ currency: 'CUP', amount: '0.1', marginPercent: '0', roundingMode: 'DOWN' }), RATES)).toEqual({ kind: 'priceNotPositive', rates: [] });
  });
});

describe('Live recalculation (every input change is a new state; the outcome is derived from it)', () => {
  const base = form();
  const result = (f: CalculatorForm) => figures(calculate(f, RATES));
  const set = (f: CalculatorForm, field: Parameters<typeof calculatorReducer>[1] & { type: 'set' }) => calculatorReducer(f, field);

  it.each([
    ['amount', '200'],
    ['currency', 'CLA'],
    ['marginMode', 'MARGIN_ON_PRICE'],
    ['marginPercent', '45,5'],
    ['roundingStep', '1000'],
  ] as const)('changing %s changes the result', (field, value) => {
    expect(result(set(base, { type: 'set', field, value }))).not.toEqual(result(base));
  });

  it('changing the rounding mode changes the rounded price (same raw price)', () => {
    const step = set(base, { type: 'set', field: 'roundingStep', value: '1000' });
    const down = set(step, { type: 'set', field: 'roundingMode', value: 'DOWN' });
    const up = set(step, { type: 'set', field: 'roundingMode', value: 'UP' });
    expect(result(down).price).toBe('92000');
    expect(result(up).price).toBe('93000');
  });

  it('adding, editing and removing an extra recalculates; unknown modes are ignored; at most 10 extras', () => {
    const added = calculatorReducer(base, { type: 'addExtra', label: 'Gasto adicional' });
    expect(added.extras).toEqual([{ label: 'Gasto adicional', amount: '', currency: 'CUP', basis: 'PER_UNIT' }]);
    expect(calculate(added, RATES)).toEqual({ kind: 'incomplete' });
    const edited = calculatorReducer(added, { type: 'setExtra', index: 0, field: 'amount', value: '1000' });
    expect(result(edited)).not.toEqual(result(base));
    expect(result(calculatorReducer(edited, { type: 'removeExtra', index: 0 }))).toEqual(result(base));
    expect(calculatorReducer(base, { type: 'set', field: 'marginMode', value: 'NOPE' })).toBe(base);
    expect(calculatorReducer(base, { type: 'set', field: 'roundingMode', value: 'CEILING' })).toBe(base);
    let many = base;
    for (let i = 0; i < 12; i += 1) many = calculatorReducer(many, { type: 'addExtra', label: 'x' });
    expect(many.extras).toHaveLength(10);
  });
});

describe('Display (ARC-NUM-10: 2 fractional digits, HALF_UP, through the engine display helper)', () => {
  it('formats engine values for Spanish display without feeding them back', () => {
    expect(formatCup(parseDecimal('92300'))).toBe('92.300,00');
    expect(formatCup(parseDecimal('23666.666666666667'))).toBe('23.666,67');
    expect(formatCup(parseDecimal('0.125'))).toBe('0,13');
    expect(formatCup(parseDecimal('130'))).toBe('130,00');
    expect(toNumberForDisplay(parseDecimal('23666.666666666667'))).toBeCloseTo(23666.6667, 3);
  });
});
