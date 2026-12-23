/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MissingRate, UnknownCurrency, type RateInput } from '../../../src/domain/calc/conversion';
import { InvalidQuantity, NegativeAmount, replacementCost, type ReplacementCost, type ReplacementCostInput } from '../../../src/domain/calc/cost';
import { CalcError, DivisionByZero, InvalidDecimal, mul, parseDecimal, serializeDecimal, type Decimal } from '../../../src/domain/calc/decimal';
import {
  compareBasis,
  purchaseCupTotal,
  rateVariation,
  ZeroBase,
  type BasisComparison,
  type BasisComparisonInput,
  type PurchaseComponentInput,
  type PurchaseCupTotal,
} from '../../../src/domain/calc/variation';

const d = parseDecimal;
const s = serializeDecimal;
const variation = (oldRate: string, newRate: string) => {
  const result = rateVariation(d(oldRate), d(newRate));
  return { abs: s(result.abs), percent: s(result.percent) };
};
const view = (result: BasisComparison) => (result.status === 'OK' ? { status: result.status, deltaCup: s(result.deltaCup), deltaPercent: s(result.deltaPercent) } : { ...result });

/** DEVELOPMENT FIXTURE-STYLE rates — test data, NOT market data: the current rate and a moved USD rate. */
const RATES_710: readonly RateInput[] = Object.freeze([
  { code: 'USD', cupPerUnit: '710.00' },
  { code: 'EUR', cupPerUnit: '810.00' },
]);
const RATES_730: readonly RateInput[] = Object.freeze([
  { code: 'USD', cupPerUnit: '730.00' },
  { code: 'EUR', cupPerUnit: '810.00' },
]);

/** Purchase-only primary data: a lot of 4 units bought for 100 USD in total (PER_LOT). */
const PURCHASE_100_USD: PurchaseComponentInput = Object.freeze({ purchase: Object.freeze({ amount: d('100'), currency: 'USD', basis: 'PER_LOT' as const }), quantity: 4n });

/** The replacement cost of the same lot, optionally with extras. */
function costOf(rates: readonly RateInput[], withExtras: boolean): ReplacementCost {
  return replacementCost(
    {
      purchase: { amount: d('100'), currency: 'USD', basis: 'PER_LOT' },
      quantity: 4n,
      additionalCosts: withExtras
        ? [
            { label: 'shipping', amount: d('50'), currency: 'EUR', basis: 'PER_LOT' },
            { label: 'packaging', amount: d('25'), currency: 'CUP', basis: 'PER_UNIT' },
          ]
        : [],
    },
    rates,
  );
}

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the action to throw');
}

describe('rateVariation (ARC-CALC-8; ARC-NUM-9 variation vectors)', () => {
  it('710 → 730: abs 20, percent 2.8169', () => {
    expect(variation('710', '730')).toEqual({ abs: '20', percent: '2.8169' });
    expect(variation('710.00', '730.00')).toEqual({ abs: '20', percent: '2.8169' });
  });

  it('730 → 710: abs -20, percent -2.7397 (negative when the new rate is lower)', () => {
    expect(variation('730', '710')).toEqual({ abs: '-20', percent: '-2.7397' });
  });

  it('equal rates: exact zero', () => {
    expect(variation('710', '710')).toEqual({ abs: '0', percent: '0' });
    expect(variation('448.09', '448.090000')).toEqual({ abs: '0', percent: '0' });
  });

  it('abs is exact (never rounded); percent is rounded once at PERCENT_SCALE HALF_UP (ties away from zero)', () => {
    expect(variation('696.83', '696.830001')).toEqual({ abs: '0.000001', percent: '0' });
    expect(variation('8', '8.000004')).toEqual({ abs: '0.000004', percent: '0.0001' });
    expect(variation('8', '7.999996')).toEqual({ abs: '-0.000004', percent: '-0.0001' });
  });

  it('old = 0 → ZeroBase (ARC-CALC-10), never NaN, Infinity or zero', () => {
    for (const oldRate of ['0', '0.000000']) {
      const error = thrown(() => rateVariation(d(oldRate), d('730')));
      expect(error).toBeInstanceOf(ZeroBase);
      expect(error).toBeInstanceOf(CalcError);
      expect(error).not.toBeInstanceOf(DivisionByZero);
      expect((error as ZeroBase).code).toBe('ZERO_BASE');
      expect((error as ZeroBase).name).toBe('ZeroBase');
    }
  });

  it('non-Decimal rates (JS numbers or strings) are rejected, never coerced (ARC-NUM-1)', () => {
    expect(() => rateVariation(710 as unknown as Decimal, d('730'))).toThrow(InvalidDecimal);
    expect(() => rateVariation(d('710'), '730' as unknown as Decimal)).toThrow(InvalidDecimal);
  });
});

describe('compareBasis — purchase component only (ARC-COST-9, ARC-CALC-8)', () => {
  const current730 = purchaseCupTotal(PURCHASE_100_USD, RATES_730);

  it('basis 71000 vs current purchase total 73000 → OK, deltaCup 2000, deltaPercent 2.8169 (ARC-NUM-9)', () => {
    expect(s(current730.amount)).toBe('73000');
    expect(view(compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: current730 }))).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' });
  });

  it('the historical basis is the purchase total × the acquisition snapshot (computed by the caller)', () => {
    const historical = mul(d('100'), d('710.00'));
    expect(view(compareBasis({ historicalBasisCup: historical, currentPurchaseCupTotal: current730 }))).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' });
  });

  it('negative delta when the current purchase cost is lower', () => {
    const historical = mul(d('100'), d('730.00'));
    const current710 = purchaseCupTotal(PURCHASE_100_USD, RATES_710);
    expect(view(compareBasis({ historicalBasisCup: historical, currentPurchaseCupTotal: current710 }))).toEqual({ status: 'OK', deltaCup: '-2000', deltaPercent: '-2.7397' });
  });

  it('CUP purchase: the basis is the purchase total itself (no snapshot) → OK with zero delta', () => {
    const current = purchaseCupTotal({ purchase: { amount: d('1500.50'), currency: 'CUP', basis: 'PER_LOT' }, quantity: 2n }, []);
    expect(view(compareBasis({ historicalBasisCup: d('1500.50'), currentPurchaseCupTotal: current }))).toEqual({ status: 'OK', deltaCup: '0', deltaPercent: '0' });
  });

  it('null historical basis → UNAVAILABLE with NO numeric fields (ARC-COST-5: never zero)', () => {
    const result = compareBasis({ historicalBasisCup: null, currentPurchaseCupTotal: current730 });
    expect(result).toEqual({ status: 'UNAVAILABLE' });
    expect(Object.keys(result)).toEqual(['status']);
    expect(JSON.stringify(result)).toBe('{"status":"UNAVAILABLE"}');
    expect('deltaCup' in result).toBe(false);
    expect('deltaPercent' in result).toBe(false);
  });

  it('a zero historical basis → ZeroBase, never a silent zero or Infinity', () => {
    expect(thrown(() => compareBasis({ historicalBasisCup: d('0'), currentPurchaseCupTotal: current730 }))).toBeInstanceOf(ZeroBase);
  });

  it('OK results serialize their decimals as strings (ARC-NUM-8)', () => {
    expect(JSON.stringify(compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: current730 }))).toBe('{"status":"OK","deltaCup":"2000","deltaPercent":"2.8169"}');
  });
});

describe('purchaseCupTotal computes the purchase contribution itself (ARC-COST-7, ARC-CALC-8)', () => {
  it('equals the purchase line at the same rates, per unit and per lot, in any currency', () => {
    expect(s(purchaseCupTotal(PURCHASE_100_USD, RATES_730).amount)).toBe(s(costOf(RATES_730, true).breakdown[0].totalCup));
    expect(s(purchaseCupTotal({ purchase: { amount: d('25'), currency: 'USD', basis: 'PER_UNIT' }, quantity: 4n }, RATES_730).amount)).toBe('73000');
    expect(s(purchaseCupTotal({ purchase: { amount: d('10'), currency: 'EUR', basis: 'PER_LOT' }, quantity: 3n }, RATES_730).amount)).toBe('8100');
  });

  it('reads each purchase field exactly once (a changing getter cannot yield two different values)', () => {
    const reads = { amount: 0, currency: 0, basis: 0 };
    const purchase = {
      get amount() {
        reads.amount += 1;
        return d(reads.amount === 1 ? '100' : '999999');
      },
      get currency() {
        reads.currency += 1;
        return 'USD';
      },
      get basis() {
        reads.basis += 1;
        return 'PER_LOT' as const;
      },
    };
    expect(s(purchaseCupTotal({ purchase, quantity: 4n }, RATES_730).amount)).toBe('73000');
    expect(reads).toEqual({ amount: 1, currency: 1, basis: 1 });
  });

  it('Errors propagate unchanged', () => {
    expect(thrown(() => purchaseCupTotal({ ...PURCHASE_100_USD, quantity: 0n }, RATES_730))).toBeInstanceOf(InvalidQuantity);
    expect(thrown(() => purchaseCupTotal({ purchase: { amount: d('-1'), currency: 'USD', basis: 'PER_LOT' }, quantity: 1n }, RATES_730))).toBeInstanceOf(NegativeAmount);
    expect(thrown(() => purchaseCupTotal(PURCHASE_100_USD, [{ code: 'USD', cupPerUnit: null }]))).toBeInstanceOf(MissingRate);
    expect(thrown(() => purchaseCupTotal(PURCHASE_100_USD, []))).toBeInstanceOf(UnknownCurrency);
  });
});

describe('Additional costs never enter the comparison (ARC-COST-9)', () => {
  it('two lots with the same purchase and different extras give an identical comparison', () => {
    const withoutExtras = costOf(RATES_730, false);
    const withExtras = costOf(RATES_730, true);
    // The extras are real: the full replacement totals differ …
    expect(s(withoutExtras.totalCostCup)).toBe('73000');
    expect(s(withExtras.totalCostCup)).toBe('113600');
    // … but the purchase-only value is the same, is NOT the full total, and the comparisons are identical.
    const current = purchaseCupTotal(PURCHASE_100_USD, RATES_730);
    expect(s(current.amount)).toBe(s(withExtras.breakdown[0].totalCup));
    expect(s(current.amount)).not.toBe(s(withExtras.totalCostCup));
    const a = compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: current });
    const b = compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: purchaseCupTotal(PURCHASE_100_USD, RATES_730) });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(view(b)).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' });
  });

  it('Regression: the reviewed cast-free forged purchase line (totalCup := totalCostCup) is rejected', () => {
    // The reviewer's exact attack: purchase contribution 73000, full replacement total 113500, historical basis 71000.
    const cost = replacementCost(
      {
        purchase: { amount: d('100'), currency: 'USD', basis: 'PER_LOT' },
        quantity: 4n,
        additionalCosts: [{ label: 'shipping', amount: d('50'), currency: 'EUR', basis: 'PER_LOT' }],
      },
      [{ code: 'USD', cupPerUnit: '730.00' }, { code: 'EUR', cupPerUnit: '810.00' }],
    );
    expect(s(cost.breakdown[0].totalCup)).toBe('73000');
    expect(s(cost.totalCostCup)).toBe('113500');
    const forgedPurchaseLine = { ...cost.breakdown[0], totalCup: cost.totalCostCup };
    // @ts-expect-error a (copied) purchase line is not purchase-only primary data.
    const attack = () => compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: purchaseCupTotal(forgedPurchaseLine, RATES_730) });
    expect(attack).toThrow(TypeError);
    // The genuine purchase-only path still gives the purchase-only result, never 42500 / 59.8592.
    const genuine = compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: purchaseCupTotal(PURCHASE_100_USD, RATES_730) });
    expect(view(genuine)).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' });
    expect(JSON.stringify(genuine)).not.toMatch(/42500|59\.8592/);
  });

  it('compile-time and run-time: no route accepts a total or an input that includes additional costs', () => {
    const cost = costOf(RATES_730, true);
    const fullInput: ReplacementCostInput = {
      purchase: PURCHASE_100_USD.purchase,
      quantity: 4n,
      additionalCosts: [{ label: 'shipping', amount: d('50'), currency: 'EUR', basis: 'PER_LOT' }],
    };
    const issued = purchaseCupTotal(PURCHASE_100_USD, RATES_730);
    const tries: [string, () => unknown][] = [
      // @ts-expect-error a full replacement-cost input (with extras) is not purchase-only.
      ['a full replacement-cost input with extras', () => purchaseCupTotal(fullInput, RATES_730)],
      // @ts-expect-error even an explicitly empty additionalCosts list is refused (the key itself is excluded).
      ['an input that carries additionalCosts: []', () => purchaseCupTotal({ ...PURCHASE_100_USD, additionalCosts: [] }, RATES_730)],
      // @ts-expect-error a whole replacement-cost result is not purchase-only primary data.
      ['the whole replacement cost', () => purchaseCupTotal(cost, RATES_730)],
      // @ts-expect-error totalCostCup is not purchase-only primary data.
      ['totalCostCup to the issuer', () => purchaseCupTotal(cost.totalCostCup, RATES_730)],
      // @ts-expect-error a genuine purchase line is not accepted either (no CUP total is trusted).
      ['a genuine purchase line', () => purchaseCupTotal(cost.breakdown[0], RATES_730)],
      // @ts-expect-error an additional-cost line is not purchase-only primary data.
      ['an additional-cost line', () => purchaseCupTotal(cost.breakdown[1], RATES_730)],
      // @ts-expect-error totalCostCup (a Decimal that includes extras) is not a PurchaseCupTotal.
      ['totalCostCup to compareBasis', () => compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: cost.totalCostCup })],
      // @ts-expect-error a forged {amount} literal lacks the module-private purchase-only brand.
      ['a forged {amount} literal', () => compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: { amount: cost.totalCostCup } })],
      ['a spread copy of an issued total with amount := totalCostCup', () => compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: { ...issued, amount: cost.totalCostCup } })],
      ['a cast forgery', () => compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: { amount: cost.totalCostCup } as unknown as PurchaseCupTotal })],
      ['overwriting an issued total', () => ((issued as unknown as { amount: Decimal }).amount = cost.totalCostCup)],
      ['a cast purchase line', () => purchaseCupTotal(cost.breakdown[0] as unknown as PurchaseComponentInput, RATES_730)],
      ['a cast additional-cost line', () => purchaseCupTotal(cost.breakdown[1] as unknown as PurchaseComponentInput, RATES_730)],
      ['null', () => purchaseCupTotal(null as unknown as PurchaseComponentInput, RATES_730)],
      ['a string', () => purchaseCupTotal('PURCHASE' as unknown as PurchaseComponentInput, RATES_730)],
      ['purchase null', () => purchaseCupTotal({ purchase: null, quantity: 4n } as unknown as PurchaseComponentInput, RATES_730)],
      ['additionalCosts: undefined', () => purchaseCupTotal({ ...PURCHASE_100_USD, additionalCosts: undefined }, RATES_730)],
    ];
    for (const [label, attempt] of tries) expect(attempt, label).toThrow(TypeError);
    expect(s(issued.amount)).toBe('73000');
    expect(Object.isFrozen(issued)).toBe(true);
  });
});

describe('Input validation', () => {
  const current = purchaseCupTotal(PURCHASE_100_USD, RATES_730);
  it.each([
    ['input null', null],
    ['input not an object', 'basis'],
    ['currentPurchaseCupTotal missing', { historicalBasisCup: d('71000') }],
    ['currentPurchaseCupTotal null', { historicalBasisCup: d('71000'), currentPurchaseCupTotal: null }],
    ['currentPurchaseCupTotal missing with a null basis (still validated)', { historicalBasisCup: null }],
  ])('%s → TypeError', (_label, input) => {
    expect(() => compareBasis(input as unknown as BasisComparisonInput)).toThrow(TypeError);
  });

  it('a non-Decimal historical basis (JS number, string or missing) → InvalidDecimal, not UNAVAILABLE', () => {
    for (const historical of [71000, '71000', undefined]) {
      expect(() => compareBasis({ historicalBasisCup: historical as unknown as Decimal, currentPurchaseCupTotal: current })).toThrow(InvalidDecimal);
    }
  });
});

describe('Determinism, purity and isolation (ARC-CALC-1)', () => {
  it('identical inputs give identical canonical results; results and purchase totals are frozen; inputs unchanged', () => {
    const snapshot = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? `${item}n` : item));
    const before = snapshot([PURCHASE_100_USD, RATES_730]);
    const run = () => JSON.stringify([rateVariation(d('710'), d('730')), compareBasis({ historicalBasisCup: d('71000'), currentPurchaseCupTotal: purchaseCupTotal(PURCHASE_100_USD, RATES_730) })]);
    const first = run();
    for (let index = 0; index < 50; index += 1) expect(run()).toBe(first);
    expect(snapshot([PURCHASE_100_USD, RATES_730])).toBe(before);
    const current = purchaseCupTotal(PURCHASE_100_USD, RATES_730);
    expect(Object.isFrozen(current)).toBe(true);
    expect(Object.isFrozen(rateVariation(d('710'), d('730')))).toBe(true);
    expect(Object.isFrozen(compareBasis({ historicalBasisCup: null, currentPurchaseCupTotal: current }))).toBe(true);
    expect(Object.isFrozen(compareBasis({ historicalBasisCup: d('1'), currentPurchaseCupTotal: current }))).toBe(true);
  });

  it('variation.ts computes the purchase value with an empty additional-cost list and never reads extras, history, providers or I/O', () => {
    const text = readFileSync(new URL('../../../src/domain/calc/variation.ts', import.meta.url), 'utf8');
    const source = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const imports = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1] ?? match[2] ?? match[3]);
    expect(imports.sort()).toEqual(['./conversion', './cost', './decimal']);
    expect(source).toMatch(/import type \{ RateInput \} from '\.\/conversion';/);
    expect(source.match(/replacementCost\(/g)).toHaveLength(1);
    expect(source).toMatch(/replacementCost\(\{ purchase: purchaseOnly, quantity, additionalCosts: \[\] \}, rates\)/);
    expect(source).not.toMatch(/process\.|Date\.now|new Date|Math\.random|fetch\(|domain\/rates|providers|\.totalCostCup|\.additionalCosts|input\.additionalCosts/);
  });
});
