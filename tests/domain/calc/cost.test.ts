/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MissingRate, NonPositiveRate, UnknownCurrency, type RateInput } from '../../../src/domain/calc/conversion';
import {
  InvalidQuantity,
  NegativeAmount,
  replacementCost,
  type AdditionalCostInput,
  type AmountBasis,
  type ReplacementCost,
  type ReplacementCostInput,
} from '../../../src/domain/calc/cost';
import { add, CalcError, decimalEquals, InvalidDecimal, parseDecimal, serializeDecimal, ZERO, type Decimal } from '../../../src/domain/calc/decimal';

/**
 * DEVELOPMENT FIXTURE VALUES — test data, NOT market data. Test-local copy of the development fixture
 * rates as plain `{code, cupPerUnit}` input (`RateInput`); the engine never reads a fixture or provider.
 */
const DEV_FIXTURE_RATES: readonly RateInput[] = Object.freeze([
  { code: 'USD', cupPerUnit: '710.00' },
  { code: 'EUR', cupPerUnit: '810.00' },
  { code: 'MLC', cupPerUnit: '448.09' },
  { code: 'CAD', cupPerUnit: '467.11' },
  { code: 'MXN', cupPerUnit: '49.94' },
  { code: 'ZELLE', cupPerUnit: '696.83' },
  { code: 'CLA', cupPerUnit: '621.90' },
]);

const d = parseDecimal;
const s = serializeDecimal;
const purchase = (amount: string, currency: string, basis: AmountBasis) => ({ amount: d(amount), currency, basis });
const extra = (label: string, amount: string, currency: string, basis: AmountBasis): AdditionalCostInput => ({ label, amount: d(amount), currency, basis });
const cost = (input: ReplacementCostInput, rates: readonly RateInput[] = DEV_FIXTURE_RATES): ReplacementCost => replacementCost(input, rates);
const totals = (result: ReplacementCost) => ({ unit: s(result.unitCostCup), total: s(result.totalCostCup), lines: result.breakdown.map((line) => s(line.totalCup)) });
const breakdownSum = (result: ReplacementCost): Decimal => result.breakdown.reduce((sum, line) => add(sum, line.totalCup), ZERO);

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the action to throw');
}

describe('ARC-NUM-9 cost seed vectors and per-unit/per-lot equivalence (ARC-COST-7)', () => {
  it('a lot of 3 units bought for 100 USD in total (PER_LOT) at 710.00 → totalCostCup 71000, unitCostCup 23666.666666666667', () => {
    expect(totals(cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 3n, additionalCosts: [] }))).toEqual({ unit: '23666.666666666667', total: '71000', lines: ['71000'] });
  });

  it('PER_LOT 1000 USD, quantity 10 == PER_UNIT 100 USD, quantity 10 → totalCostCup 710000 (unit 71000)', () => {
    const lot = cost({ purchase: purchase('1000', 'USD', 'PER_LOT'), quantity: 10n, additionalCosts: [] });
    const unit = cost({ purchase: purchase('100', 'USD', 'PER_UNIT'), quantity: 10n, additionalCosts: [] });
    expect(totals(lot)).toEqual({ unit: '71000', total: '710000', lines: ['710000'] });
    expect(totals(unit)).toEqual(totals(lot));
    expect(s(unit.breakdown[0].nativeTotal.amount)).toBe('1000');
    expect(s(lot.breakdown[0].nativeTotal.amount)).toBe('1000');
  });

  it('the equivalence also holds for additional costs and with mixed extras', () => {
    const extrasLot = [extra('shipping', '50', 'EUR', 'PER_LOT'), extra('fee', '20', 'MLC', 'PER_LOT')];
    const extrasUnit = [extra('shipping', '5', 'EUR', 'PER_UNIT'), extra('fee', '2', 'MLC', 'PER_UNIT')];
    const lot = cost({ purchase: purchase('1000', 'USD', 'PER_LOT'), quantity: 10n, additionalCosts: extrasLot });
    const unit = cost({ purchase: purchase('100', 'USD', 'PER_UNIT'), quantity: 10n, additionalCosts: extrasUnit });
    expect(totals(unit)).toEqual(totals(lot));
    expect(totals(lot)).toEqual({ unit: '75946.18', total: '759461.8', lines: ['710000', '40500', '8961.8'] });
  });
});

describe('Additional costs (ARC-CALC-8)', () => {
  it('mixed-currency extras are each converted at the supplied current rate and summed exactly', () => {
    const result = cost({
      purchase: purchase('100', 'USD', 'PER_LOT'),
      quantity: 4n,
      additionalCosts: [extra('shipping', '50', 'EUR', 'PER_LOT'), extra('customs', '2', 'MLC', 'PER_UNIT'), extra('packaging', '25', 'CUP', 'PER_UNIT')],
    });
    expect(totals(result)).toEqual({ unit: '28796.18', total: '115184.72', lines: ['71000', '40500', '3584.72', '100'] });
    expect(result.breakdown.map((line) => [line.kind, line.kind === 'ADDITIONAL' ? line.label : null, line.basis, s(line.nativeTotal.amount), line.nativeTotal.currency])).toEqual([
      ['PURCHASE', null, 'PER_LOT', '100', 'USD'],
      ['ADDITIONAL', 'shipping', 'PER_LOT', '50', 'EUR'],
      ['ADDITIONAL', 'customs', 'PER_UNIT', '8', 'MLC'],
      ['ADDITIONAL', 'packaging', 'PER_UNIT', '100', 'CUP'],
    ]);
  });

  it('zero extras: an empty list gives the purchase cost only; a zero-amount extra contributes exactly 0', () => {
    expect(totals(cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 2n, additionalCosts: [] }))).toEqual({ unit: '35500', total: '71000', lines: ['71000'] });
    expect(totals(cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 2n, additionalCosts: [extra('free shipping', '0', 'EUR', 'PER_UNIT')] }))).toEqual({
      unit: '35500',
      total: '71000',
      lines: ['71000', '0'],
    });
  });

  it('a CUP purchase and CUP extras need no quote (rate(CUP) = 1)', () => {
    expect(totals(cost({ purchase: purchase('1500.50', 'CUP', 'PER_LOT'), quantity: 2n, additionalCosts: [extra('transport', '10', 'CUP', 'PER_UNIT')] }, []))).toEqual({
      unit: '760.25',
      total: '1520.5',
      lines: ['1500.5', '20'],
    });
  });
});

describe('Quantity (positive integer)', () => {
  it('quantity 1 with both bases', () => {
    expect(totals(cost({ purchase: purchase('100', 'USD', 'PER_UNIT'), quantity: 1n, additionalCosts: [extra('bag', '1', 'CUP', 'PER_UNIT')] }))).toEqual({ unit: '71001', total: '71001', lines: ['71000', '1'] });
    expect(totals(cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 1n, additionalCosts: [extra('bag', '1', 'CUP', 'PER_LOT')] }))).toEqual({ unit: '71001', total: '71001', lines: ['71000', '1'] });
  });

  it('large quantities stay exact and deterministic', () => {
    expect(totals(cost({ purchase: purchase('0.01', 'USD', 'PER_UNIT'), quantity: 1_000_000n, additionalCosts: [] }))).toEqual({ unit: '7.1', total: '7100000', lines: ['7100000'] });
    expect(totals(cost({ purchase: purchase('1000', 'USD', 'PER_LOT'), quantity: 1_000_000n, additionalCosts: [] }))).toEqual({ unit: '0.71', total: '710000', lines: ['710000'] });
    expect(totals(cost({ purchase: purchase('1', 'USD', 'PER_LOT'), quantity: 123_456_789_012_345n, additionalCosts: [] }))).toEqual({ unit: '0.000000000006', total: '710', lines: ['710'] });
  });

  it.each([
    ['0', 0n],
    ['-1', -1n],
    ['a JS number 1 (ARC-NUM-1)', 1],
    ['a fractional JS number 2.5', 2.5],
    ['a Decimal 2 (quantity is a bigint)', parseDecimal('2')],
    ['a decimal string', '2'],
    ['null', null],
    ['missing', undefined],
  ])('InvalidQuantity for %s', (_label, quantity) => {
    const error = thrown(() => cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: quantity as unknown as bigint, additionalCosts: [] }));
    expect(error).toBeInstanceOf(InvalidQuantity);
    expect(error).toBeInstanceOf(CalcError);
    expect((error as InvalidQuantity).code).toBe('INVALID_QUANTITY');
    expect((error as InvalidQuantity).name).toBe('InvalidQuantity');
  });
});

describe('Negative amounts (ARC-CALC-10 NegativeAmount)', () => {
  it('rejects a negative purchase amount', () => {
    const error = thrown(() => cost({ purchase: purchase('-100', 'USD', 'PER_LOT'), quantity: 1n, additionalCosts: [] }));
    expect(error).toBeInstanceOf(NegativeAmount);
    expect((error as NegativeAmount).code).toBe('NEGATIVE_AMOUNT');
    expect((error as NegativeAmount).name).toBe('NegativeAmount');
    expect((error as NegativeAmount).subject).toBe('purchase');
  });

  it('rejects a negative additional-cost amount and names it by label', () => {
    const error = thrown(() => cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 1n, additionalCosts: [extra('ok', '1', 'CUP', 'PER_LOT'), extra('discount', '-0.01', 'EUR', 'PER_UNIT')] }));
    expect(error).toBeInstanceOf(NegativeAmount);
    expect((error as NegativeAmount).subject).toBe('discount');
  });

  it('validates every input before any conversion: a negative amount wins over an unknown or missing rate', () => {
    expect(thrown(() => cost({ purchase: purchase('100', 'GBP', 'PER_LOT'), quantity: 1n, additionalCosts: [extra('x', '-1', 'CUP', 'PER_LOT')] }))).toBeInstanceOf(NegativeAmount);
    expect(thrown(() => cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 0n, additionalCosts: [extra('x', '-1', 'CUP', 'PER_LOT')] }))).toBeInstanceOf(InvalidQuantity);
  });
});

describe('Breakdown reconciliation and single rounding (ARC-CALC-8)', () => {
  it('the breakdown lines sum to totalCostCup exactly (Decimal equality, canonical strings)', () => {
    const cases: ReplacementCostInput[] = [
      { purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 3n, additionalCosts: [] },
      { purchase: purchase('12.345678', 'ZELLE', 'PER_UNIT'), quantity: 7n, additionalCosts: [extra('a', '0.333333', 'CLA', 'PER_UNIT'), extra('b', '99.99', 'MXN', 'PER_LOT'), extra('c', '0.000001', 'CAD', 'PER_UNIT')] },
      { purchase: purchase('999999.999999', 'EUR', 'PER_UNIT'), quantity: 1_000_000n, additionalCosts: [extra('d', '123456789012.123456', 'MLC', 'PER_LOT')] },
    ];
    for (const input of cases) {
      const result = cost(input);
      expect(decimalEquals(breakdownSum(result), result.totalCostCup)).toBe(true);
      expect(s(breakdownSum(result))).toBe(s(result.totalCostCup));
    }
  });

  it('keeps full precision: no rounding of line or total results (out of scope: rounding of final results)', () => {
    const result = cost({ purchase: purchase('0.333333', 'USD', 'PER_UNIT'), quantity: 3n, additionalCosts: [extra('a', '0.000001', 'CAD', 'PER_UNIT')] });
    expect(totals(result)).toEqual({ unit: '236.66689711', total: '710.00069133', lines: ['709.99929', '0.00140133'] });
  });

  it('unitCostCup divides the total ONCE at WORK_SCALE HALF_EVEN, not line by line', () => {
    // Line by line would give 0.333333333333 + 0.333333333333 = 0.666666666666; one division of 2/3 gives ...667.
    expect(s(cost({ purchase: purchase('1', 'CUP', 'PER_LOT'), quantity: 3n, additionalCosts: [extra('a', '1', 'CUP', 'PER_LOT')] }, []).unitCostCup)).toBe('0.666666666667');
  });
});

describe('Unit-cost rounding mode (ARC-CALC-8: HALF_EVEN at WORK_SCALE)', () => {
  it.each([
    ['0.000000000001', '0'],
    ['0.000000000003', '0.000000000002'],
    ['0.000000000005', '0.000000000002'],
    ['0.000000000007', '0.000000000004'],
  ])('an exact tie %s CUP ÷ 2 rounds half to even → %s', (total, unit) => {
    expect(s(cost({ purchase: purchase(total, 'CUP', 'PER_LOT'), quantity: 2n, additionalCosts: [] }, []).unitCostCup)).toBe(unit);
  });
});

describe('ARC-COST-2 concept separation in the result type', () => {
  it('purchase ≠ replacement ≠ additional: distinct, discriminated fields; no margin or price', () => {
    const result = cost({ purchase: purchase('50', 'USD', 'PER_UNIT'), quantity: 2n, additionalCosts: [extra('shipping', '10', 'EUR', 'PER_LOT')] });
    expect(Object.keys(result).sort()).toEqual(['breakdown', 'totalCostCup', 'unitCostCup']);
    const [purchaseLine, shipping] = result.breakdown;
    expect(Object.keys(purchaseLine).sort()).toEqual(['amount', 'basis', 'kind', 'nativeTotal', 'totalCup']);
    expect(Object.keys(shipping!).sort()).toEqual(['amount', 'basis', 'kind', 'label', 'nativeTotal', 'totalCup']);
    expect(purchaseLine.kind).toBe('PURCHASE');
    expect(shipping!.kind).toBe('ADDITIONAL');
    // original purchase amount (as entered) → purchase lot total (native) → current replacement value in CUP.
    expect([s(purchaseLine.amount.amount), purchaseLine.amount.currency]).toEqual(['50', 'USD']);
    expect([s(purchaseLine.nativeTotal.amount), purchaseLine.nativeTotal.currency]).toEqual(['100', 'USD']);
    expect(s(purchaseLine.totalCup)).toBe('71000');
    expect([s(shipping!.amount.amount), shipping!.amount.currency, s(shipping!.totalCup)]).toEqual(['10', 'EUR', '8100']);
    expect(s(result.totalCostCup)).toBe('79100');
    expect(JSON.stringify(result)).not.toMatch(/margin|price|rounding/i);
  });

  it('serializes every amount as a JSON string (ARC-NUM-8)', () => {
    const json = JSON.stringify(cost({ purchase: purchase('100', 'USD', 'PER_LOT'), quantity: 3n, additionalCosts: [] }));
    expect(json).toBe(
      '{"unitCostCup":"23666.666666666667","totalCostCup":"71000","breakdown":[{"kind":"PURCHASE","basis":"PER_LOT","amount":{"amount":"100","currency":"USD"},"nativeTotal":{"amount":"100","currency":"USD"},"totalCup":"71000"}]}',
    );
  });
});

describe('Conversion errors propagate unchanged (semantics)', () => {
  it('MissingRate, UnknownCurrency, NonPositiveRate and InvalidDecimal from the supplied rates', () => {
    const noEur: RateInput[] = [...DEV_FIXTURE_RATES.filter((rate) => rate.code !== 'EUR'), { code: 'EUR', cupPerUnit: null }];
    expect(thrown(() => cost({ purchase: purchase('1', 'USD', 'PER_LOT'), quantity: 1n, additionalCosts: [extra('x', '1', 'EUR', 'PER_LOT')] }, noEur))).toBeInstanceOf(MissingRate);
    expect(thrown(() => cost({ purchase: purchase('1', 'GBP', 'PER_LOT'), quantity: 1n, additionalCosts: [] }))).toBeInstanceOf(UnknownCurrency);
    expect(thrown(() => cost({ purchase: purchase('1', 'USD', 'PER_LOT'), quantity: 1n, additionalCosts: [] }, [{ code: 'USD', cupPerUnit: '0' }]))).toBeInstanceOf(NonPositiveRate);
    expect(thrown(() => cost({ purchase: purchase('1', 'USD', 'PER_LOT'), quantity: 1n, additionalCosts: [] }, [{ code: 'USD', cupPerUnit: '7.1e2' }]))).toBeInstanceOf(InvalidDecimal);
  });
});

describe('Input validation (programming errors)', () => {
  const valid = { purchase: purchase('1', 'USD', 'PER_LOT'), quantity: 1n, additionalCosts: [] };
  it.each([
    ['input null', null],
    ['input not an object', 'cost'],
    ['purchase null', { ...valid, purchase: null }],
    ['purchase not an object', { ...valid, purchase: 'USD' }],
    ['additionalCosts missing', { purchase: valid.purchase, quantity: 1n }],
    ['additional cost null', { ...valid, additionalCosts: [null] }],
    ['additional cost not an object', { ...valid, additionalCosts: ['fee'] }],
    ['additional cost without a label', { ...valid, additionalCosts: [{ amount: d('1'), currency: 'CUP', basis: 'PER_LOT' }] }],
    ['purchase basis missing (ARC-COST-7: no default)', { ...valid, purchase: { amount: d('1'), currency: 'USD' } }],
    ['purchase basis unknown', { ...valid, purchase: purchase('1', 'USD', 'PER_BOX' as AmountBasis) }],
    ['additional-cost basis lower-case', { ...valid, additionalCosts: [extra('x', '1', 'CUP', 'per_unit' as AmountBasis)] }],
    ['currency malformed', { ...valid, purchase: purchase('1', 'usd', 'PER_LOT') }],
  ])('%s → TypeError', (_label, input) => {
    expect(() => replacementCost(input as unknown as ReplacementCostInput, DEV_FIXTURE_RATES)).toThrow(TypeError);
  });

  it('a non-Decimal amount (JS number or string) → InvalidDecimal (ARC-NUM-1)', () => {
    for (const amount of [100, '100']) {
      expect(() => replacementCost({ ...valid, purchase: { amount: amount as unknown as Decimal, currency: 'USD', basis: 'PER_LOT' } }, DEV_FIXTURE_RATES)).toThrow(InvalidDecimal);
    }
  });
});

describe('Determinism, purity and isolation (ARC-CALC-1)', () => {
  const input: ReplacementCostInput = Object.freeze({
    purchase: Object.freeze(purchase('12.345678', 'ZELLE', 'PER_UNIT')),
    quantity: 7n,
    additionalCosts: Object.freeze([Object.freeze(extra('a', '0.333333', 'CLA', 'PER_UNIT')), Object.freeze(extra('b', '99.99', 'MXN', 'PER_LOT'))]),
  });

  it('identical inputs give byte-identical results across repeated runs and rate order', () => {
    const first = JSON.stringify(cost(input));
    for (let run = 0; run < 50; run += 1) expect(JSON.stringify(cost(input))).toBe(first);
    expect(JSON.stringify(cost(input, [...DEV_FIXTURE_RATES].reverse()))).toBe(first);
  });

  it('does not mutate its inputs and returns frozen results', () => {
    const rates = DEV_FIXTURE_RATES.map((rate) => Object.freeze({ ...rate }));
    const snapshot = () => JSON.stringify([input, rates], (_key, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value));
    const before = snapshot();
    const result = cost(input, rates);
    expect(snapshot()).toBe(before);
    expect(before).toContain('"7n"');
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.breakdown)).toBe(true);
    for (const line of result.breakdown) expect(Object.isFrozen(line)).toBe(true);
  });

  it('cost.ts imports only calc primitives: no provider, rates-domain, I/O, clock, randomness or environment', () => {
    const text = readFileSync(new URL('../../../src/domain/calc/cost.ts', import.meta.url), 'utf8');
    const source = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const imports = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1] ?? match[2] ?? match[3]);
    expect(imports.sort()).toEqual(['./conversion', './decimal', './money']);
    expect(source).not.toMatch(/process\.|Date\.now|new Date|Math\.random|fetch\(|domain\/rates|providers|roundToStep/);
  });
});
