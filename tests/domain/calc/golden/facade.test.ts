/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import * as calc from '../../../../src/domain/calc';
import type { AdditionalCostInput, Decimal, ValuationInput } from '../../../../src/domain/calc';

/**
 * Facade behaviour (ARC-CALC-1/6/8/9, ARC-COST-2/5/7/9, ARC-ENT-9): composition order, purchase-only
 * comparison versus full replacement economics, historical UNAVAILABLE, error propagation, purity and the public
 * surface of `src/domain/calc/index.ts`. Rates are DEVELOPMENT TEST DATA, not market data.
 */
const d = calc.parseDecimal;
const s = calc.serializeDecimal;
const RATES: readonly calc.RateInput[] = Object.freeze([
  { code: 'USD', cupPerUnit: '730.00' },
  { code: 'EUR', cupPerUnit: '810.00' },
  { code: 'MLC', cupPerUnit: '448.09' },
]);

function input(overrides: Partial<ValuationInput> = {}): ValuationInput {
  return {
    purchase: { amount: d('100'), currency: 'USD', basis: 'PER_LOT' },
    quantity: 4n,
    additionalCosts: [],
    acquisitionRateSnapshot: d('710.00'),
    rates: RATES,
    margin: { mode: 'MARKUP_ON_COST', percent: d('30') },
    rounding: { mode: 'HALF_UP', step: d('1') },
    ...overrides,
  };
}
const EXTRAS: readonly AdditionalCostInput[] = [
  { label: 'shipping', amount: d('500'), currency: 'EUR', basis: 'PER_LOT' },
  { label: 'customs', amount: d('20'), currency: 'MLC', basis: 'PER_UNIT' },
  { label: 'transport', amount: d('1000'), currency: 'CUP', basis: 'PER_LOT' },
];
const view = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the action to throw');
}

describe('Valuate composes (ARC-CALC-8/9, ARC-COST-9)', () => {
  it('returns exactly {historical, current, comparison, price}, frozen', () => {
    const result = calc.valuate(input());
    expect(Object.keys(result)).toEqual(['historical', 'current', 'comparison', 'price']);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.historical)).toBe(true);
    expect(view(result.historical)).toEqual({ status: 'AVAILABLE', basisCup: '71000' });
    expect(s(result.current.totalCostCup)).toBe('73000');
    expect(view(result.comparison)).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' });
    expect(view(result.price)).toEqual({ rawPrice: '23725', price: '23725', marginCup: '5475', effectiveMarginPercent: '30' });
  });

  it('extras raise the full current cost and the price, but never the historical basis or the purchase-only comparison', () => {
    const without = calc.valuate(input());
    const withExtras = calc.valuate(input({ additionalCosts: EXTRAS }));
    // full replacement economics include the extras …
    expect(s(without.current.totalCostCup)).toBe('73000');
    expect(s(withExtras.current.totalCostCup)).toBe('514847.2');
    expect(s(withExtras.current.unitCostCup)).toBe('128711.8');
    expect(s(withExtras.price.rawPrice)).toBe('167325.34');
    expect(s(withExtras.price.rawPrice)).not.toBe(s(without.price.rawPrice));
    // … while the historical basis and the comparison are purchase-only (ARC-COST-9).
    expect(view(withExtras.historical)).toEqual(view(without.historical));
    expect(view(withExtras.comparison)).toEqual(view(without.comparison));
    expect(view(withExtras.comparison)).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' });
  });

  it('prices from the current unit replacement cost (extras included), not from the purchase alone', () => {
    const result = calc.valuate(input({ additionalCosts: EXTRAS }));
    const direct = calc.valuate(input({ purchase: { amount: d('514847.2'), currency: 'CUP', basis: 'PER_LOT' }, acquisitionRateSnapshot: null }));
    expect(view(result.price)).toEqual(view(direct.price));
  });

  it('the historical basis uses the acquisition snapshot, never the current rate', () => {
    const result = calc.valuate(input({ acquisitionRateSnapshot: d('600.00') }));
    expect(view(result.historical)).toEqual({ status: 'AVAILABLE', basisCup: '60000' });
    expect(view(result.comparison)).toEqual({ status: 'OK', deltaCup: '13000', deltaPercent: '21.6667' });
  });

  it('PER_UNIT and PER_LOT lots with the same totals give the same historical basis and comparison', () => {
    const lot = calc.valuate(input({ purchase: { amount: d('100'), currency: 'USD', basis: 'PER_LOT' } }));
    const unit = calc.valuate(input({ purchase: { amount: d('25'), currency: 'USD', basis: 'PER_UNIT' } }));
    expect(view(unit.historical)).toEqual(view(lot.historical));
    expect(view(unit.comparison)).toEqual(view(lot.comparison));
    expect(view(unit.price)).toEqual(view(lot.price));
  });
});

describe('Historical basis availability (ARC-COST-5, ARC-ENT-9)', () => {
  it('a null snapshot on a non-CUP purchase → historical and comparison UNAVAILABLE (never zero); current and price still computed', () => {
    const result = calc.valuate(input({ acquisitionRateSnapshot: null, additionalCosts: EXTRAS }));
    expect(view(result.historical)).toEqual({ status: 'UNAVAILABLE' });
    expect(Object.keys(result.historical)).toEqual(['status']);
    expect(view(result.comparison)).toEqual({ status: 'UNAVAILABLE' });
    expect(s(result.current.totalCostCup)).toBe('514847.2');
    expect(s(result.price.price)).toBe('167325');
  });

  it('a CUP purchase: the basis is the lot total itself and the snapshot must be null', () => {
    const cup = input({ purchase: { amount: d('1500.50'), currency: 'CUP', basis: 'PER_UNIT' }, quantity: 2n, acquisitionRateSnapshot: null });
    expect(view(calc.valuate(cup).historical)).toEqual({ status: 'AVAILABLE', basisCup: '3001' });
    expect(view(calc.valuate(cup).comparison)).toEqual({ status: 'OK', deltaCup: '0', deltaPercent: '0' });
    expect(() => calc.valuate({ ...cup, acquisitionRateSnapshot: d('1') })).toThrow(TypeError);
  });

  it('a non-positive snapshot → NonPositiveRate (the error); a non-Decimal snapshot → InvalidDecimal', () => {
    for (const snapshot of ['0', '-710']) {
      const error = thrown(() => calc.valuate(input({ acquisitionRateSnapshot: d(snapshot) })));
      expect(error).toBeInstanceOf(calc.NonPositiveRate);
      expect((error as calc.NonPositiveRate).currency).toBe('USD');
    }
    expect(() => calc.valuate(input({ acquisitionRateSnapshot: 710 as unknown as Decimal }))).toThrow(calc.InvalidDecimal);
    expect(() => calc.valuate(input({ acquisitionRateSnapshot: '710.00' as unknown as Decimal }))).toThrow(calc.InvalidDecimal);
  });
});

describe('Errors propagate unchanged; malformed input is rejected', () => {
  it('lower-level typed errors reach the caller as the same classes', () => {
    expect(thrown(() => calc.valuate(input({ quantity: 0n })))).toBeInstanceOf(calc.InvalidQuantity);
    expect(thrown(() => calc.valuate(input({ rates: [{ code: 'USD', cupPerUnit: null }] })))).toBeInstanceOf(calc.MissingRate);
    expect(thrown(() => calc.valuate(input({ purchase: { amount: d('1'), currency: 'GBP', basis: 'PER_LOT' } })))).toBeInstanceOf(calc.UnknownCurrency);
    expect(thrown(() => calc.valuate(input({ margin: { mode: 'MARGIN_ON_PRICE', percent: d('100') } })))).toBeInstanceOf(calc.InvalidMargin);
    expect(thrown(() => calc.valuate(input({ rounding: { mode: 'HALF_UP', step: d('0') } })))).toBeInstanceOf(calc.InvalidRoundingStep);
    expect(thrown(() => calc.valuate(input({ purchase: { amount: d('0'), currency: 'CUP', basis: 'PER_LOT' }, acquisitionRateSnapshot: null })))).toBeInstanceOf(calc.ZeroBase);
    expect(thrown(() => calc.valuate(input({ purchase: { amount: d('0'), currency: 'USD', basis: 'PER_LOT' }, acquisitionRateSnapshot: null })))).toBeInstanceOf(calc.NonPositiveCost);
    expect(thrown(() => calc.valuate(input({ additionalCosts: [{ label: 'x', amount: d('-1'), currency: 'CUP', basis: 'PER_LOT' }] })))).toBeInstanceOf(calc.NegativeAmount);
  });

  it('the composition order fixes error precedence: current cost, then history, then comparison, then price', () => {
    // A missing current rate is reported before an invalid snapshot and an invalid margin.
    expect(thrown(() => calc.valuate(input({ rates: [], acquisitionRateSnapshot: d('0'), margin: { mode: 'MARGIN_ON_PRICE', percent: d('100') } })))).toBeInstanceOf(calc.UnknownCurrency);
    // An invalid snapshot is reported before an invalid margin.
    expect(thrown(() => calc.valuate(input({ acquisitionRateSnapshot: d('0'), margin: { mode: 'MARGIN_ON_PRICE', percent: d('100') } })))).toBeInstanceOf(calc.NonPositiveRate);
  });

  it.each([
    ['input null', null],
    ['input not an object', 'valuate'],
    ['acquisitionRateSnapshot missing (null must be explicit)', { ...input(), acquisitionRateSnapshot: undefined }],
  ])('%s → TypeError', (_label, value) => {
    expect(() => calc.valuate(value as unknown as ValuationInput)).toThrow(TypeError);
  });
});

describe('Purity and determinism (ARC-CALC-1)', () => {
  it('identical inputs give byte-identical canonical results; inputs are not mutated', () => {
    const value = Object.freeze(input({ additionalCosts: EXTRAS }));
    const snapshot = (item: unknown) => JSON.stringify(item, (_key, entry: unknown) => (typeof entry === 'bigint' ? `${entry}n` : entry));
    const before = snapshot(value);
    const first = JSON.stringify(calc.valuate(value));
    for (let run = 0; run < 25; run += 1) expect(JSON.stringify(calc.valuate(value))).toBe(first);
    expect(snapshot(value)).toBe(before);
  });
});

describe('Public surface (src/domain/calc/index.ts)', () => {
  /** 1.1.0 adds two accepted operations for the public screens: `convert` (the currency converter) and `additionalCostsCup` (the "other expenses" line). */
  it('exposes valuate as the calculation entry point plus the converter, decimal I/O, the display edge and the typed errors — not the lower-level operations', async () => {
    expect(Object.keys(calc).sort()).toEqual(
      [
        'CUP',
        'CalcError',
        'DivisionByZero',
        'InvalidDecimal',
        'InvalidMargin',
        'InvalidQuantity',
        'InvalidRoundingStep',
        'MissingRate',
        'NegativeAmount',
        'NonPositiveCost',
        'NonPositiveRate',
        'NumericRange',
        'ROUNDING_MODES',
        'RoundedPriceNotPositive',
        'UnknownCurrency',
        'ZeroBase',
        'additionalCostsCup',
        'compareDecimal',
        'convert',
        'decimalEquals',
        'isDecimal',
        'parseDecimal',
        'purchaseCupTotal',
        'serializeDecimal',
      'stockTotals', // milestone 3: what a stock is worth
        'toNumberForDisplay',
        'valuate',
      ].sort(),
    );
    for (const internal of ['replacementCost', 'suggestedPrice', 'compareBasis', 'rateVariation', 'toCup', 'add', 'mul', 'div', 'roundToStep']) {
      expect(calc, internal).not.toHaveProperty(internal);
    }
    // The historical purchase-basis primitive is the accepted function itself, re-exported, not a wrapper.
    expect(calc.purchaseCupTotal).toBe((await import('../../../../src/domain/calc/variation')).purchaseCupTotal);
    expect(calc.convert).toBe((await import('../../../../src/domain/calc/conversion')).convert);
    expect(calc.toNumberForDisplay(d('4480.90'))).toBe(4480.9);
  });

  it('additionalCostsCup adds only the additional costs, exactly; without any it is zero', () => {
    const { current } = calc.valuate(input({ additionalCosts: EXTRAS }));
    const [purchase, ...extras] = current.breakdown;
    expect(extras.length).toBeGreaterThan(1);
    const total = calc.additionalCostsCup(current);
    expect(calc.serializeDecimal(total)).toBe(`${extras.reduce((sum, line) => sum + Number(calc.serializeDecimal(line.totalCup)), 0)}`);
    expect(purchase.kind).toBe('PURCHASE');
    expect(calc.serializeDecimal(calc.additionalCostsCup(calc.valuate(input()).current))).toBe('0');
  });
});
