/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as calc from '../../../../src/domain/calc';
import { convert, toCup } from '../../../../src/domain/calc/conversion';
import { replacementCost } from '../../../../src/domain/calc/cost';
import { add, div } from '../../../../src/domain/calc/decimal';
import { suggestedPrice } from '../../../../src/domain/calc/pricing';
import { compareBasis, purchaseCupTotal, rateVariation } from '../../../../src/domain/calc/variation';

/**
 * Golden vectors (ARC-CALC-6/7, ARC-NUM-9/11, E-TEST-6). `cases.json` holds ≥ 40 `valuate` cases whose expected
 * outputs were computed by the independent oracle `oracle.py` (exact rational arithmetic from the contract formulas),
 * so this is a regression oracle, not a self-comparison. `arc-num-9.json` holds the ARC-NUM-9 seed vectors verbatim.
 * Comparison is exact string equality on canonical decimals — no tolerance.
 */

type Json = null | string | Json[] | { [key: string]: Json };
interface GoldenInput {
  purchase: { amount: string; currency: string; basis: calc.AmountBasis };
  quantity: string;
  additionalCosts: { label: string; amount: string; currency: string; basis: calc.AmountBasis }[];
  acquisitionRateSnapshot: string | null;
  rates: 'DEV_FIXTURE' | calc.RateInput[];
  margin: { mode: calc.MarginMode; percent: string };
  rounding: { mode: calc.RoundingMode; step: string };
}
interface GoldenCase {
  id: string;
  tags: string[];
  input: GoldenInput;
  expected?: Json;
  expectedError?: { name: string; code?: string };
}
interface GoldenFile {
  _meta: { description: string; devFixtureRates: calc.RateInput[]; digest: string };
  cases: GoldenCase[];
}

const golden = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8')) as GoldenFile;
const d = calc.parseDecimal;

/** Test-side hydration: JSON strings → the facade's domain types (Decimal, bigint). */
function hydrate(input: GoldenInput): calc.ValuationInput {
  return {
    purchase: { amount: d(input.purchase.amount), currency: input.purchase.currency, basis: input.purchase.basis },
    quantity: BigInt(input.quantity),
    additionalCosts: input.additionalCosts.map((extra) => ({ label: extra.label, amount: d(extra.amount), currency: extra.currency, basis: extra.basis })),
    acquisitionRateSnapshot: input.acquisitionRateSnapshot === null ? null : d(input.acquisitionRateSnapshot),
    rates: input.rates === 'DEV_FIXTURE' ? golden._meta.devFixtureRates : input.rates,
    margin: { mode: input.margin.mode, percent: d(input.margin.percent) },
    rounding: { mode: input.rounding.mode, step: d(input.rounding.step) },
  };
}

/** Stable JSON (sorted keys, no spaces) — byte-compatible with Python `json.dumps(sort_keys=True, separators=(',', ':'))`. */
function stable(value: Json): string {
  if (value === null || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key]!)}`)
    .join(',')}}`;
}

/** Runs one case through the public facade; errors become `{error: {name, code?}}`, never a crash of the suite. */
function run(goldenCase: GoldenCase): Json {
  try {
    return JSON.parse(JSON.stringify(calc.valuate(hydrate(goldenCase.input)))) as Json;
  } catch (error) {
    if (error instanceof calc.CalcError) return { error: { name: error.name, code: error.code } };
    if (error instanceof TypeError) return { error: { name: 'TypeError' } };
    throw error;
  }
}

const runAll = () => golden.cases.map((goldenCase) => ({ id: goldenCase.id, output: run(goldenCase) }));
const digestOf = (outputs: Json) => createHash('sha256').update(stable(outputs)).digest('hex');

describe('Golden valuate cases (ARC-CALC-6, E-TEST-6)', () => {
  it('has ≥ 40 cases covering all 7 fixture codes, CUP, both bases, both margin modes, all rounding modes, unavailable history, extremes and errors', () => {
    const cases = golden.cases;
    expect(cases.length).toBeGreaterThanOrEqual(40);
    expect(new Set(cases.map((goldenCase) => goldenCase.id)).size).toBe(cases.length);
    const currencies = new Set(cases.flatMap((goldenCase) => [goldenCase.input.purchase.currency, ...goldenCase.input.additionalCosts.map((extra) => extra.currency)]));
    for (const code of ['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA', 'CUP']) expect(currencies, code).toContain(code);
    expect(golden._meta.devFixtureRates.map((rate) => rate.code)).toEqual(['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']);
    expect(new Set(cases.map((goldenCase) => goldenCase.input.purchase.basis))).toEqual(new Set(['PER_UNIT', 'PER_LOT']));
    expect(new Set(cases.map((goldenCase) => goldenCase.input.margin.mode))).toEqual(new Set(['MARKUP_ON_COST', 'MARGIN_ON_PRICE']));
    expect(new Set(cases.map((goldenCase) => goldenCase.input.rounding.mode))).toEqual(new Set(calc.ROUNDING_MODES));
    expect(cases.filter((goldenCase) => goldenCase.tags.includes('extreme')).length).toBeGreaterThanOrEqual(4);
    expect(cases.some((goldenCase) => goldenCase.input.acquisitionRateSnapshot === null && goldenCase.input.purchase.currency !== 'CUP')).toBe(true);
    const errors = new Set(cases.flatMap((goldenCase) => (goldenCase.expectedError ? [goldenCase.expectedError.name] : [])));
    for (const name of ['MissingRate', 'UnknownCurrency', 'NonPositiveRate', 'InvalidQuantity', 'NegativeAmount', 'InvalidMargin', 'InvalidRoundingStep', 'NonPositiveCost', 'RoundedPriceNotPositive', 'ZeroBase', 'InvalidDecimal', 'NumericRange']) {
      expect(errors, name).toContain(name);
    }
    expect(cases.every((goldenCase) => (goldenCase.expected === undefined) !== (goldenCase.expectedError === undefined))).toBe(true);
  });

  it.each(golden.cases.map((goldenCase) => [goldenCase.id, goldenCase] as const))('%s matches the oracle exactly', (_id, goldenCase) => {
    const output = run(goldenCase);
    if (goldenCase.expectedError) {
      expect(output).toEqual({ error: goldenCase.expectedError });
      const errorClass = goldenCase.expectedError.name === 'TypeError' ? TypeError : (calc as unknown as Record<string, new () => Error>)[goldenCase.expectedError.name];
      expect(errorClass, `${goldenCase.expectedError.name} is exported by the facade`).toBeTypeOf('function');
      expect(() => calc.valuate(hydrate(goldenCase.input))).toThrow(errorClass!);
    } else {
      expect(output).toEqual(goldenCase.expected);
    }
  });

  it('two full runs give byte-identical canonical output, equal to the oracle digest', () => {
    const first = runAll();
    const second = runAll();
    expect(stable(second)).toBe(stable(first));
    expect(digestOf(first)).toBe(golden._meta.digest);
    expect(digestOf(second)).toBe(golden._meta.digest);
  });
});

interface SeedPurchase {
  amount: string;
  currency: string;
  basis: calc.AmountBasis;
}
interface SeedArgs {
  a?: string;
  b?: string;
  scale?: string;
  mode?: calc.RoundingMode;
  amount?: string;
  currency?: string;
  to?: string;
  rates?: calc.RateInput[];
  purchase?: SeedPurchase;
  quantity?: string;
  unitCostCup?: string;
  margin?: { mode: calc.MarginMode; percent: string };
  rounding?: { mode: calc.RoundingMode; step: string };
  old?: string;
  new?: string;
  historicalBasisCup?: string;
}
interface SeedVector {
  id: string;
  op: string;
  args: SeedArgs;
  expected: string | Record<string, string>;
}
const seeds = JSON.parse(readFileSync(new URL('./arc-num-9.json', import.meta.url), 'utf8')) as { vectors: SeedVector[] };

/** A required seed argument (the JSON file is the contract; a missing field is a broken vector). */
function arg<K extends keyof SeedArgs>(args: SeedArgs, key: K): NonNullable<SeedArgs[K]> {
  const value = args[key];
  if (value === undefined || value === null) throw new Error(`seed vector argument ${String(key)} is missing`);
  return value as NonNullable<SeedArgs[K]>;
}

const purchaseOf = (purchase: SeedPurchase) => ({ amount: d(purchase.amount), currency: purchase.currency, basis: purchase.basis });

/** Evaluates one ARC-NUM-9 seed vector through the accepted primitive that owns it; returns canonical strings. */
function evaluate(vector: SeedVector): string | Record<string, string> {
  const a = vector.args;
  const s = calc.serializeDecimal;
  switch (vector.op) {
    case 'add':
      return s(add(d(arg(a, 'a')), d(arg(a, 'b'))));
    case 'div':
      return s(div(d(arg(a, 'a')), d(arg(a, 'b')), BigInt(arg(a, 'scale')), arg(a, 'mode')));
    case 'toCup':
      return s(toCup({ amount: d(arg(a, 'amount')), currency: arg(a, 'currency') }, arg(a, 'rates')).amount);
    case 'convert':
      return s(convert({ amount: d(arg(a, 'amount')), currency: arg(a, 'currency') }, arg(a, 'to'), arg(a, 'rates')).amount);
    case 'replacementCost': {
      const result = replacementCost({ purchase: purchaseOf(arg(a, 'purchase')), quantity: BigInt(arg(a, 'quantity')), additionalCosts: [] }, arg(a, 'rates'));
      return { totalCostCup: s(result.totalCostCup), unitCostCup: s(result.unitCostCup) };
    }
    case 'suggestedPrice': {
      const margin = arg(a, 'margin');
      const rounding = arg(a, 'rounding');
      const result = suggestedPrice({ unitCostCup: d(arg(a, 'unitCostCup')), margin: { mode: margin.mode, percent: d(margin.percent) }, rounding: { mode: rounding.mode, step: d(rounding.step) } });
      return { rawPrice: s(result.rawPrice), price: s(result.price), marginCup: s(result.marginCup), effectiveMarginPercent: s(result.effectiveMarginPercent) };
    }
    case 'rateVariation': {
      const result = rateVariation(d(arg(a, 'old')), d(arg(a, 'new')));
      return { abs: s(result.abs), percent: s(result.percent) };
    }
    case 'compareBasis': {
      const current = purchaseCupTotal({ purchase: purchaseOf(arg(a, 'purchase')), quantity: BigInt(arg(a, 'quantity')) }, arg(a, 'rates'));
      const result = compareBasis({ historicalBasisCup: d(arg(a, 'historicalBasisCup')), currentPurchaseCupTotal: current });
      return result.status === 'OK' ? { status: result.status, deltaCup: s(result.deltaCup), deltaPercent: s(result.deltaPercent) } : { status: result.status };
    }
    default:
      throw new Error(`unknown seed op ${vector.op}`);
  }
}

describe('ARC-NUM-9 seed vectors (present verbatim; exact strings, ARC-NUM-11)', () => {
  it('contains every ARC-NUM-9 seed vector', () => {
    expect(seeds.vectors.map((vector) => vector.id)).toEqual([
      'add-0.1-0.2',
      'div-1-3-10-half-even',
      'div-2-3-10-half-even',
      'convert-100-usd',
      'convert-10-mlc',
      'convert-20-zelle',
      'cross-100-usd-to-eur',
      'cost-lot-of-3-for-100-usd',
      'cost-per-lot-1000-usd-q10',
      'cost-per-unit-100-usd-q10',
      'pricing-markup-71000-30',
      'pricing-margin-71000-30-half-up-1',
      'pricing-margin-71000-30-up-50',
      'variation-710-730',
      'variation-730-710',
      'basis-71000-vs-73000',
    ]);
  });

  it.each(seeds.vectors.map((vector) => [vector.id, vector] as const))('%s', (_id, vector) => {
    const actual = evaluate(vector);
    if (typeof vector.expected === 'string') expect(actual).toBe(vector.expected);
    else expect(actual).toMatchObject(vector.expected);
  });
});
