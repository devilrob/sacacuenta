/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CalcError, div, InvalidDecimal, mul, parseDecimal, PERCENT_SCALE, serializeDecimal, sub, type Decimal } from '../../../src/domain/calc/decimal';
import {
  InvalidMargin,
  NonPositiveCost,
  RoundedPriceNotPositive,
  suggestedPrice,
  type MarginMode,
  type SuggestedPrice,
  type SuggestedPriceInput,
} from '../../../src/domain/calc/pricing';
import { InvalidRoundingStep, type RoundingMode } from '../../../src/domain/calc/rounding';

const d = parseDecimal;
const s = serializeDecimal;
const input = (cost: string, mode: MarginMode, percent: string, rounding: RoundingMode, step: string): SuggestedPriceInput => ({
  unitCostCup: d(cost),
  margin: { mode, percent: d(percent) },
  rounding: { mode: rounding, step: d(step) },
});
const price = (cost: string, mode: MarginMode, percent: string, rounding: RoundingMode, step: string) => view(suggestedPrice(input(cost, mode, percent, rounding, step)));
const view = (result: SuggestedPrice) => ({ raw: s(result.rawPrice), price: s(result.price), margin: s(result.marginCup), effective: s(result.effectiveMarginPercent) });

/**
 * TEST HELPER, not engine API: the same mode's margin formula applied to the PRE-ROUNDING
 * `rawPrice` (`MARKUP_ON_COST`: (raw − cost)·100/cost; `MARGIN_ON_PRICE`: (raw − cost)·100/raw) at PERCENT_SCALE.
 */
function preRoundingMarginPercent(cost: Decimal, rawPrice: Decimal, mode: MarginMode): string {
  return s(div(mul(sub(rawPrice, cost), d('100')), mode === 'MARKUP_ON_COST' ? cost : rawPrice, PERCENT_SCALE, 'HALF_UP'));
}

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the action to throw');
}

describe('ARC-CALC-9 vectors, cost 71000, p = 30', () => {
  it('MARKUP_ON_COST: raw 92300, price 92300, effective 30 (HALF_UP step 1)', () => {
    expect(price('71000', 'MARKUP_ON_COST', '30', 'HALF_UP', '1')).toEqual({ raw: '92300', price: '92300', margin: '21300', effective: '30' });
  });

  it('MARGIN_ON_PRICE: raw 101428.571428571429 (div at WORK_SCALE HALF_EVEN; ARC-NUM-9)', () => {
    expect(price('71000', 'MARGIN_ON_PRICE', '30', 'HALF_UP', '1').raw).toBe('101428.571428571429');
  });

  it.each([
    ['HALF_UP', '1', '101429', '30429', '30.0003'],
    ['UP', '50', '101450', '30450', '30.0148'],
    ['DOWN', '50', '101400', '30400', '29.9803'],
  ] as const)('MARGIN_ON_PRICE %s step %s → price %s, marginCup %s, effective %s', (mode, step, finalPrice, margin, effective) => {
    expect(price('71000', 'MARGIN_ON_PRICE', '30', mode, step)).toEqual({ raw: '101428.571428571429', price: finalPrice, margin, effective });
  });

  it('MARKUP_ON_COST cost 71001: raw 92301.3, UP step 50 → price 92350, effective 30.0686', () => {
    expect(price('71001', 'MARKUP_ON_COST', '30', 'UP', '50')).toEqual({ raw: '92301.3', price: '92350', margin: '21349', effective: '30.0686' });
  });

  it('Evidence (i): pre-rounding, the mode formula on rawPrice returns the requested p = 30 at PERCENT_SCALE for both modes', () => {
    for (const mode of ['MARKUP_ON_COST', 'MARGIN_ON_PRICE'] as const) {
      const result = suggestedPrice(input('71000', mode, '30', 'HALF_UP', '1'));
      expect(preRoundingMarginPercent(d('71000'), result.rawPrice, mode), mode).toBe('30');
    }
  });
});

describe('Rounding is a parameter, applied only to the final price (ARC-CALC-3)', () => {
  it.each([
    ['5', '101430', '30.001'],
    ['10', '101430', '30.001'],
    ['50', '101450', '30.0148'],
  ])('MARGIN_ON_PRICE UP step %s → %s (effective %s)', (step, finalPrice, effective) => {
    expect(price('71000', 'MARGIN_ON_PRICE', '30', 'UP', step)).toMatchObject({ raw: '101428.571428571429', price: finalPrice, effective });
  });

  it.each(['5', '10', '50'])('MARKUP_ON_COST UP step %s keeps 92300 (already a multiple)', (step) => {
    expect(price('71000', 'MARKUP_ON_COST', '30', 'UP', step)).toMatchObject({ raw: '92300', price: '92300', margin: '21300' });
  });

  it('HALF_EVEN exact half-way cases (vs HALF_UP), both margin modes', () => {
    expect(price('100', 'MARKUP_ON_COST', '25', 'HALF_EVEN', '10')).toEqual({ raw: '125', price: '120', margin: '20', effective: '20' });
    expect(price('100', 'MARKUP_ON_COST', '25', 'HALF_UP', '10')).toEqual({ raw: '125', price: '130', margin: '30', effective: '30' });
    expect(price('100', 'MARKUP_ON_COST', '35', 'HALF_EVEN', '10')).toEqual({ raw: '135', price: '140', margin: '40', effective: '40' });
    expect(price('94.5', 'MARGIN_ON_PRICE', '10', 'HALF_EVEN', '10')).toEqual({ raw: '105', price: '100', margin: '5.5', effective: '5.5' });
    expect(price('94.5', 'MARGIN_ON_PRICE', '10', 'HALF_UP', '10')).toEqual({ raw: '105', price: '110', margin: '15.5', effective: '14.0909' });
  });

  it('a fractional step rounds the final price only; rawPrice stays at its full precision', () => {
    expect(price('71000', 'MARGIN_ON_PRICE', '30', 'HALF_UP', '0.000001')).toMatchObject({ raw: '101428.571428571429', price: '101428.571429', margin: '30428.571429' });
  });

  it('the rounding mode and step change only price, marginCup and effectiveMarginPercent, never rawPrice', () => {
    const raws = (['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN'] as const).flatMap((mode) => ['1', '5', '50'].map((step) => price('71000', 'MARGIN_ON_PRICE', '30', mode, step).raw));
    expect(new Set(raws)).toEqual(new Set(['101428.571428571429']));
  });
});

describe('Exact ties at the two fixed rounding points (ARC-CALC-9)', () => {
  it('MARGIN_ON_PRICE rawPrice divides at WORK_SCALE with HALF_EVEN: an exact tie goes to the even candidate', () => {
    // 0.90000000000045 / 0.9 = 1.0000000000005 exactly: HALF_EVEN → 1 (HALF_UP would give 1.000000000001).
    expect(price('0.90000000000045', 'MARGIN_ON_PRICE', '10', 'HALF_UP', '1').raw).toBe('1');
    // 0.90000000000135 / 0.9 = 1.0000000000015 exactly: HALF_EVEN → 1.000000000002.
    expect(price('0.90000000000135', 'MARGIN_ON_PRICE', '10', 'HALF_UP', '1').raw).toBe('1.000000000002');
  });

  it('effectiveMarginPercent rounds at PERCENT_SCALE with HALF_UP (ties away from zero)', () => {
    // marginCup 0.05 over price 100000 = 0.00005 exactly → HALF_UP 0.0001 (HALF_EVEN would give 0).
    expect(price('99999.95', 'MARGIN_ON_PRICE', '0', 'UP', '0.1')).toEqual({ raw: '99999.95', price: '100000', margin: '0.05', effective: '0.0001' });
    // −0.05 over 100000 = −0.00005 exactly → HALF_UP −0.0001.
    expect(price('100000.05', 'MARGIN_ON_PRICE', '0', 'DOWN', '0.1')).toEqual({ raw: '100000.05', price: '100000', margin: '-0.05', effective: '-0.0001' });
  });
});

describe('marginCup and effectiveMarginPercent come from the FINAL rounded price', () => {
  it('marginCup = price − cost, and it differs from the requested-percent margin when rounding changes the price', () => {
    const result = suggestedPrice(input('71000', 'MARGIN_ON_PRICE', '30', 'UP', '50'));
    expect(s(result.marginCup)).toBe(s(sub(result.price, d('71000'))));
    expect(s(result.marginCup)).not.toBe(s(sub(result.rawPrice, d('71000'))));
  });

  it('effectiveMarginPercent is recomputed from the final price with the mode formula (not echoed from the input)', () => {
    for (const [mode, rounding, step] of [
      ['MARKUP_ON_COST', 'UP', '50'],
      ['MARGIN_ON_PRICE', 'HALF_UP', '1'],
      ['MARGIN_ON_PRICE', 'DOWN', '50'],
      ['MARGIN_ON_PRICE', 'UP', '5'],
    ] as const) {
      const result = suggestedPrice(input('71001', mode, '30', rounding, step));
      const base = mode === 'MARKUP_ON_COST' ? d('71001') : result.price;
      expect(s(result.effectiveMarginPercent), `${mode} ${rounding} ${step}`).toBe(s(div(mul(result.marginCup, d('100')), base, PERCENT_SCALE, 'HALF_UP')));
    }
  });

  it('the realized margin may be negative when rounding lands below cost', () => {
    expect(price('71500', 'MARKUP_ON_COST', '0', 'DOWN', '1000')).toEqual({ raw: '71500', price: '71000', margin: '-500', effective: '-0.6993' });
    expect(price('71500', 'MARGIN_ON_PRICE', '0', 'DOWN', '1000')).toEqual({ raw: '71500', price: '71000', margin: '-500', effective: '-0.7042' });
  });
});

describe('Zero margin is allowed', () => {
  it.each(['MARKUP_ON_COST', 'MARGIN_ON_PRICE'] as const)('%s with p = 0: rawPrice = cost; effective reflects the rounded price', (mode) => {
    expect(price('71000', mode, '0', 'HALF_UP', '1')).toMatchObject({ raw: '71000', price: '71000', margin: '0' });
    expect(price('71000.5', mode, '0', 'HALF_UP', '1')).toEqual({ raw: '71000.5', price: '71001', margin: '0.5', effective: '0.0007' });
  });
});

describe('Typed errors (ARC-CALC-5, ARC-CALC-10)', () => {
  it.each(['0', '-1', '-0.000001'])('NonPositiveCost for unitCostCup %s', (cost) => {
    const error = thrown(() => suggestedPrice(input(cost, 'MARKUP_ON_COST', '30', 'HALF_UP', '1')));
    expect(error).toBeInstanceOf(NonPositiveCost);
    expect(error).toBeInstanceOf(CalcError);
    expect((error as NonPositiveCost).code).toBe('NON_POSITIVE_COST');
    expect((error as NonPositiveCost).name).toBe('NonPositiveCost');
  });

  it.each([
    ['MARGIN_ON_PRICE', '100'],
    ['MARGIN_ON_PRICE', '150'],
    ['MARGIN_ON_PRICE', '100.0001'],
    ['MARGIN_ON_PRICE', '-1'],
    ['MARKUP_ON_COST', '-0.0001'],
    ['MARKUP_ON_COST', '10000.0001'],
  ] as const)('InvalidMargin for %s p = %s (ARC-NUM-3 range)', (mode, percent) => {
    const error = thrown(() => suggestedPrice(input('71000', mode, percent, 'HALF_UP', '1')));
    expect(error).toBeInstanceOf(InvalidMargin);
    expect((error as InvalidMargin).code).toBe('INVALID_MARGIN');
    expect((error as InvalidMargin).name).toBe('InvalidMargin');
    expect((error as InvalidMargin).mode).toBe(mode);
  });

  it('the range boundaries are accepted: MARKUP p = 100, 150 and 10000; MARGIN p = 99.9999', () => {
    expect(price('71000', 'MARKUP_ON_COST', '100', 'HALF_UP', '1')).toMatchObject({ raw: '142000', price: '142000' });
    expect(price('71000', 'MARKUP_ON_COST', '150', 'HALF_UP', '1')).toMatchObject({ raw: '177500', price: '177500' });
    expect(price('1', 'MARKUP_ON_COST', '10000', 'HALF_UP', '1')).toMatchObject({ raw: '101', price: '101', margin: '100' });
    expect(price('1', 'MARGIN_ON_PRICE', '99.9999', 'HALF_UP', '1')).toMatchObject({ raw: '1000000', price: '1000000', margin: '999999' });
  });

  it.each(['0', '-5', '0.0000001'])('InvalidRoundingStep (the accepted rounding.ts error) for step %s', (step) => {
    expect(thrown(() => suggestedPrice(input('71000', 'MARKUP_ON_COST', '30', 'HALF_UP', step)))).toBeInstanceOf(InvalidRoundingStep);
  });

  it('RoundedPriceNotPositive when the rounded price is 0', () => {
    const error = thrown(() => suggestedPrice(input('100', 'MARKUP_ON_COST', '30', 'DOWN', '1000')));
    expect(error).toBeInstanceOf(RoundedPriceNotPositive);
    expect((error as RoundedPriceNotPositive).code).toBe('ROUNDED_PRICE_NOT_POSITIVE');
    expect((error as RoundedPriceNotPositive).name).toBe('RoundedPriceNotPositive');
    expect(thrown(() => suggestedPrice(input('0.4', 'MARGIN_ON_PRICE', '0', 'HALF_UP', '1')))).toBeInstanceOf(RoundedPriceNotPositive);
  });
});

describe('No defaults and input validation', () => {
  const valid = input('71000', 'MARKUP_ON_COST', '30', 'HALF_UP', '1');
  it.each([
    ['input null', null],
    ['input not an object', '71000'],
    ['margin missing', { unitCostCup: valid.unitCostCup, rounding: valid.rounding }],
    ['margin null', { ...valid, margin: null }],
    ['rounding missing', { unitCostCup: valid.unitCostCup, margin: valid.margin }],
    ['rounding null', { ...valid, rounding: null }],
    ['margin mode missing (no default)', { ...valid, margin: { percent: d('30') } }],
    ['margin mode unknown', { ...valid, margin: { mode: 'MARKUP', percent: d('30') } }],
    ['rounding mode missing (no default)', { ...valid, rounding: { step: d('1') } }],
    ['rounding mode unknown', { ...valid, rounding: { mode: 'CEILING', step: d('1') } }],
  ])('%s → TypeError', (_label, value) => {
    expect(() => suggestedPrice(value as unknown as SuggestedPriceInput)).toThrow(TypeError);
  });

  it('non-Decimal values (JS numbers or strings) are rejected, never coerced (ARC-NUM-1)', () => {
    expect(() => suggestedPrice({ ...valid, unitCostCup: 71000 as unknown as Decimal })).toThrow(InvalidDecimal);
    expect(() => suggestedPrice({ ...valid, margin: { mode: 'MARKUP_ON_COST', percent: '30' as unknown as Decimal } })).toThrow(InvalidDecimal);
    expect(() => suggestedPrice({ ...valid, rounding: { mode: 'HALF_UP', step: 1 as unknown as Decimal } })).toThrow(InvalidRoundingStep);
  });
});

describe('Determinism, purity and isolation (ARC-CALC-1)', () => {
  it('identical inputs give identical canonical results across repeated runs; results are frozen; inputs unchanged', () => {
    const value = Object.freeze({
      unitCostCup: d('71000'),
      margin: Object.freeze({ mode: 'MARGIN_ON_PRICE' as const, percent: d('30') }),
      rounding: Object.freeze({ mode: 'HALF_UP' as const, step: d('1') }),
    });
    const before = JSON.stringify(value);
    const first = JSON.stringify(suggestedPrice(value));
    for (let run = 0; run < 50; run += 1) expect(JSON.stringify(suggestedPrice(value))).toBe(first);
    expect(first).toBe('{"rawPrice":"101428.571428571429","price":"101429","marginCup":"30429","effectiveMarginPercent":"30.0003"}');
    expect(JSON.stringify(value)).toBe(before);
    expect(Object.isFrozen(suggestedPrice(value))).toBe(true);
    expect(Object.keys(suggestedPrice(value)).sort()).toEqual(['effectiveMarginPercent', 'marginCup', 'price', 'rawPrice']);
  });

  it('pricing.ts imports only calc primitives: no provider, rates-domain, I/O, clock, randomness or environment', () => {
    const text = readFileSync(new URL('../../../src/domain/calc/pricing.ts', import.meta.url), 'utf8');
    const source = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const imports = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1] ?? match[2] ?? match[3]);
    expect(imports.sort()).toEqual(['./decimal', './rounding']);
    expect(source).not.toMatch(/process\.|Date\.now|new Date|Math\.random|fetch\(|domain\/rates|providers/);
  });
});
