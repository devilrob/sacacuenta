/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import * as calc from '../../../src/domain/calc';
import type { AdditionalCostInput, AmountBasis, Decimal, MarginMode, RoundingMode, ValuationInput } from '../../../src/domain/calc';
import { add, decimalFromBigInt, div, mul, sub, WORK_SCALE } from '../../../src/domain/calc/decimal';
import { rateVariation } from '../../../src/domain/calc/variation';

/**
 * Seeded property tests (ARC-CALC-6, E-TEST-1/6). A test-local 64-bit xorshift over `bigint` with a FIXED seed
 * draws the same contract-valid valuations every run (edge-biased: quantity 1 and 1 000 000, zero margins, empty and
 * zero extras, unavailable history, CUP). Only invariants that hold under the contract are asserted; in particular no
 * property claims that the realized margin equals the requested percent after rounding. Rates are DEVELOPMENT TEST
 * DATA, not market data.
 */
const SEED = 0x5ac4_c0e7_a2026_0604n;
const ITERATIONS = 150;
const MASK = (1n << 64n) - 1n;
const d = calc.parseDecimal;
const s = calc.serializeDecimal;
const FIXTURE: readonly calc.RateInput[] = Object.freeze([
  { code: 'USD', cupPerUnit: '710.00' },
  { code: 'EUR', cupPerUnit: '810.00' },
  { code: 'MLC', cupPerUnit: '448.09' },
  { code: 'CAD', cupPerUnit: '467.11' },
  { code: 'MXN', cupPerUnit: '49.94' },
  { code: 'ZELLE', cupPerUnit: '696.83' },
  { code: 'CLA', cupPerUnit: '621.90' },
]);
const CODES = ['CUP', ...FIXTURE.map((rate) => rate.code)];
const MODES: RoundingMode[] = ['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN'];
const STEPS = ['0.01', '0.5', '1', '5', '10'];

function generator(seed: bigint) {
  let state = seed & MASK || 1n;
  const next = (): bigint => {
    state ^= (state << 13n) & MASK;
    state ^= state >> 7n;
    state ^= (state << 17n) & MASK;
    return state;
  };
  const below = (bound: bigint): bigint => next() % bound;
  const pick = <T>(items: readonly T[]): T => items[Number(below(BigInt(items.length)))]!;
  /** A non-negative decimal string with up to `maxInt` integer digits and `maxFrac` fractional digits. */
  const decimalText = (maxInt: bigint, maxFrac: bigint): string => {
    const integer = below(10n ** (below(maxInt) + 1n)).toString();
    const fractionDigits = below(maxFrac + 1n);
    return fractionDigits === 0n ? integer : `${integer}.${(10n ** fractionDigits + below(10n ** fractionDigits)).toString().slice(1)}`;
  };
  return { below, pick, decimalText };
}

/** One contract-valid valuation input. Amounts keep the unit cost ≥ 49.94 CUP so every step ≤ 10 rounds to a positive price. */
function draw(g: ReturnType<typeof generator>): ValuationInput {
  const quantity = g.pick([1n, 1n, 2n, 7n, 1_000_000n, g.below(1000n) + 1n]);
  const currency = g.pick(CODES);
  const basis = g.pick<AmountBasis>(['PER_UNIT', 'PER_LOT']);
  const unitAmount = d(`${g.below(99_999n) + 1n}.${(100n + g.below(100n)).toString().slice(1)}`);
  const amount = basis === 'PER_UNIT' ? unitAmount : mul(unitAmount, decimalFromBigInt(quantity));
  const minimum = currency === 'CUP' ? d('50') : ZERO_DECIMAL;
  const extras: AdditionalCostInput[] = Array.from({ length: Number(g.below(4n)) }, (_unused, index) => ({
    label: `extra-${index}`,
    amount: d(g.pick(['0', g.decimalText(4n, 2n)])),
    currency: g.pick(CODES),
    basis: g.pick<AmountBasis>(['PER_UNIT', 'PER_LOT']),
  }));
  const mode = g.pick<MarginMode>(['MARKUP_ON_COST', 'MARGIN_ON_PRICE']);
  const percent = g.pick(['0', mode === 'MARKUP_ON_COST' ? g.decimalText(3n, 2n) : `${g.below(95n)}.${(100n + g.below(100n)).toString().slice(1)}`]);
  return {
    purchase: { amount: add(amount, minimum), currency, basis },
    quantity,
    additionalCosts: extras,
    acquisitionRateSnapshot: currency === 'CUP' || g.below(5n) === 0n ? null : d(`${g.below(999n) + 1n}.${(100n + g.below(100n)).toString().slice(1)}`),
    rates: FIXTURE,
    margin: { mode, percent: d(percent) },
    rounding: { mode: g.pick(MODES), step: d(g.pick(STEPS)) },
  };
}
const ZERO_DECIMAL = d('0');

const cases = (() => {
  const g = generator(SEED);
  return Array.from({ length: ITERATIONS }, () => draw(g));
})();
const view = (value: unknown) => JSON.stringify(value);
const abs = (value: Decimal) => (calc.compareDecimal(value, ZERO_DECIMAL) === 'LT' ? sub(ZERO_DECIMAL, value) : value);

describe('Seeded properties of valuate (fixed seed, ARC-CALC-1/6)', () => {
  it('the generator is deterministic for the fixed seed and covers both bases, both margin modes, all rounding modes and unavailable history', () => {
    const again = (() => {
      const g = generator(SEED);
      return Array.from({ length: ITERATIONS }, () => draw(g));
    })();
    expect(again.map((item) => view({ ...item, quantity: `${item.quantity}` }))).toEqual(cases.map((item) => view({ ...item, quantity: `${item.quantity}` })));
    expect(new Set(cases.map((item) => item.purchase.basis)).size).toBe(2);
    expect(new Set(cases.map((item) => item.margin.mode)).size).toBe(2);
    expect(new Set(cases.map((item) => item.rounding.mode)).size).toBe(4);
    expect(cases.some((item) => item.acquisitionRateSnapshot === null && item.purchase.currency !== 'CUP')).toBe(true);
    expect(cases.some((item) => item.quantity === 1_000_000n)).toBe(true);
  });

  it('valuate is deterministic: the same input twice gives byte-identical output', () => {
    for (const item of cases) expect(view(calc.valuate(item))).toBe(view(calc.valuate(item)));
  });

  it('the breakdown sums to totalCostCup exactly, and unitCostCup is total ÷ quantity within half a unit at WORK_SCALE', () => {
    for (const item of cases) {
      const { current } = calc.valuate(item);
      const sum = current.breakdown.reduce((total, line) => add(total, line.totalCup), ZERO_DECIMAL);
      expect(s(sum)).toBe(s(current.totalCostCup));
      // |unit × q − total| × 2 × 10^12 ≤ q  ⇔  |unit − total/q| ≤ 5 × 10^-13 (ARC-NUM-11)
      const q = decimalFromBigInt(item.quantity);
      const error = mul(mul(abs(sub(mul(current.unitCostCup, q), current.totalCostCup)), d('2')), d(`1${'0'.repeat(Number(WORK_SCALE))}`));
      expect(calc.compareDecimal(error, q)).not.toBe('GT');
    }
  });

  it('additional costs change the current total by exactly their CUP totals, but never the historical basis or the comparison (ARC-COST-9)', () => {
    for (const item of cases) {
      const withExtras = calc.valuate(item);
      const without = calc.valuate({ ...item, additionalCosts: [] });
      expect(view(withExtras.historical)).toBe(view(without.historical));
      expect(view(withExtras.comparison)).toBe(view(without.comparison));
      const extrasCup = withExtras.current.breakdown.slice(1).reduce((total, line) => add(total, line.totalCup), ZERO_DECIMAL);
      expect(s(sub(withExtras.current.totalCostCup, without.current.totalCostCup))).toBe(s(extrasCup));
    }
  });

  it('a PER_UNIT purchase equals the PER_LOT purchase of amount × quantity (ARC-COST-7)', () => {
    for (const item of cases.filter((entry) => entry.purchase.basis === 'PER_UNIT')) {
      const lot = { ...item, purchase: { ...item.purchase, basis: 'PER_LOT' as const, amount: mul(item.purchase.amount, decimalFromBigInt(item.quantity)) } };
      const a = calc.valuate(item);
      const b = calc.valuate(lot);
      expect(view(b.historical)).toBe(view(a.historical));
      expect(view(b.comparison)).toBe(view(a.comparison));
      expect(view(b.price)).toBe(view(a.price));
      expect(s(b.current.totalCostCup)).toBe(s(a.current.totalCostCup));
    }
  });

  it('the price is an exact multiple of the step, within one step of rawPrice, on the side the mode requires', () => {
    for (const item of cases) {
      const { price } = calc.valuate(item);
      const step = item.rounding.step;
      expect(s(mul(div(price.price, step, 0n, 'DOWN'), step))).toBe(s(price.price));
      expect(calc.compareDecimal(abs(sub(price.price, price.rawPrice)), step)).toBe('LT');
      if (item.rounding.mode === 'DOWN') expect(calc.compareDecimal(price.price, price.rawPrice)).not.toBe('GT');
      if (item.rounding.mode === 'UP') expect(calc.compareDecimal(price.price, price.rawPrice)).not.toBe('LT');
    }
  });

  it('marginCup = price − unit cost and the effective margin is recomputed from the FINAL price (ARC-CALC-9)', () => {
    for (const item of cases) {
      const { current, price } = calc.valuate(item);
      expect(s(price.marginCup)).toBe(s(sub(price.price, current.unitCostCup)));
      const base = item.margin.mode === 'MARKUP_ON_COST' ? current.unitCostCup : price.price;
      expect(s(price.effectiveMarginPercent)).toBe(s(div(mul(price.marginCup, d('100')), base, 4n, 'HALF_UP')));
    }
  });

  it('a zero requested margin gives rawPrice = unit cost in both modes', () => {
    for (const item of cases) {
      for (const mode of ['MARKUP_ON_COST', 'MARGIN_ON_PRICE'] as const) {
        const result = calc.valuate({ ...item, margin: { mode, percent: ZERO_DECIMAL } });
        expect(s(result.price.rawPrice)).toBe(s(result.current.unitCostCup));
      }
    }
  });

  it('MARGIN_ON_PRICE with p ≥ 100 is always InvalidMargin', () => {
    for (const item of cases.slice(0, 40)) {
      for (const percent of ['100', '100.0001', '150']) {
        expect(() => calc.valuate({ ...item, margin: { mode: 'MARGIN_ON_PRICE', percent: d(percent) } })).toThrow(calc.InvalidMargin);
      }
    }
  });

  it('history: a snapshot equal to the current rate gives a zero delta; a null snapshot gives UNAVAILABLE with a price', () => {
    for (const item of cases.filter((entry) => entry.purchase.currency !== 'CUP')) {
      const rate = d(FIXTURE.find((entry) => entry.code === item.purchase.currency)!.cupPerUnit!);
      expect(view(calc.valuate({ ...item, acquisitionRateSnapshot: rate }).comparison)).toBe(view({ status: 'OK', deltaCup: '0', deltaPercent: '0' }));
      const unavailable = calc.valuate({ ...item, acquisitionRateSnapshot: null });
      expect(view(unavailable.historical)).toBe(view({ status: 'UNAVAILABLE' }));
      expect(view(unavailable.comparison)).toBe(view({ status: 'UNAVAILABLE' }));
      expect(calc.compareDecimal(unavailable.price.price, ZERO_DECIMAL)).toBe('GT');
    }
  });

  it('rate variation: equal rates give zero, and swapping the rates negates abs', () => {
    const g = generator(SEED ^ 0xfeedn);
    for (let index = 0; index < ITERATIONS; index += 1) {
      const a = d(`${g.below(999_999n) + 1n}.${(1_000_000n + g.below(1_000_000n)).toString().slice(1)}`);
      const b = d(`${g.below(999_999n) + 1n}.${(1_000_000n + g.below(1_000_000n)).toString().slice(1)}`);
      expect(view(rateVariation(a, a))).toBe(view({ abs: '0', percent: '0' }));
      expect(s(rateVariation(a, b).abs)).toBe(s(sub(ZERO_DECIMAL, rateVariation(b, a).abs)));
    }
  });
});
