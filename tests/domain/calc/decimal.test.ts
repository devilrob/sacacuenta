/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import {
  add,
  CalcError,
  compareDecimal,
  Decimal,
  decimalEquals,
  decimalFromBigInt,
  div,
  DivisionByZero,
  InvalidDecimal,
  isDecimal,
  isInteger,
  MAX_SIGNIFICANT_DIGITS,
  mul,
  negate,
  NumericRange,
  ONE,
  parseDecimal,
  PERCENT_SCALE,
  RATE_MAX_SCALE,
  serializeDecimal,
  sub,
  toNumberForDisplay,
  WORK_SCALE,
  ZERO,
} from '../../../src/domain/calc/decimal';

const d = parseDecimal;
const s = serializeDecimal;
const notDecimal = { unscaled: 1n, scale: 0n } as unknown as Decimal;

describe('Constants (ARC-NUM-4, ARC-NUM-2)', () => {
  it('exports WORK_SCALE 12, PERCENT_SCALE 4, RATE_MAX_SCALE 6 and a 48-significant-digit capacity', () => {
    expect(WORK_SCALE).toBe(12n);
    expect(PERCENT_SCALE).toBe(4n);
    expect(RATE_MAX_SCALE).toBe(6n);
    expect(MAX_SIGNIFICANT_DIGITS).toBe(48n);
    expect(s(ZERO)).toBe('0');
    expect(s(ONE)).toBe('1');
  });
});

describe('Strict parsing (ARC-NUM-3)', () => {
  it.each([
    ['0', '0'],
    ['0.5', '0.5'],
    ['1', '1'],
    ['-1', '-1'],
    ['710.00', '710'],
    ['4480.90', '4480.9'],
    ['71000.000', '71000'],
    ['0.000001', '0.000001'],
    ['-0.25', '-0.25'],
    ['0.0', '0'],
    ['0.00', '0'],
    ['999999999.999999', '999999999.999999'],
    ['123456789012345678901234567890.123456789012345678', '123456789012345678901234567890.123456789012345678'],
  ])('accepts %s and serializes it canonically as %s', (input, canonical) => {
    expect(s(d(input))).toBe(canonical);
  });

  it.each([
    '1e3',
    '1E3',
    'NaN',
    'Infinity',
    '-Infinity',
    '0x10',
    '1,5',
    '1_000',
    ' 1',
    '1 ',
    ' 1 ',
    '\t1',
    '1\n',
    '+1',
    '.5',
    '1.',
    '-.5',
    '01',
    '00',
    '-01',
    '00.5',
    '',
    '-',
    '--1',
    '1..2',
    '1.2.3',
    '١',
    '１',
  ])('rejects %j with InvalidDecimal', (input) => {
    expect(() => d(input)).toThrow(InvalidDecimal);
  });

  it.each(['-0', '-0.0', '-0.000'])('rejects negative zero %s (ARC-NUM-3: -0 is never accepted)', (input) => {
    expect(() => d(input)).toThrow(InvalidDecimal);
  });

  it('rejects non-string input with InvalidDecimal, never coercing a number (ARC-NUM-1)', () => {
    for (const value of [1, 0.5, 1n, null, undefined, {}, ['1']]) {
      expect(() => d(value as unknown as string)).toThrow(InvalidDecimal);
    }
  });

  it('typed errors carry a stable machine code and never produce NaN/Infinity (ARC-CALC-5/10)', () => {
    const error = (() => {
      try {
        d('NaN');
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(InvalidDecimal);
    expect(error).toBeInstanceOf(CalcError);
    expect(error).toBeInstanceOf(Error);
    expect((error as InvalidDecimal).code).toBe('INVALID_DECIMAL');
    expect((error as InvalidDecimal).name).toBe('InvalidDecimal');
    expect(new NumericRange().code).toBe('NUMERIC_RANGE');
    expect(new NumericRange().message).toContain('48');
    expect(new DivisionByZero().code).toBe('DIVISION_BY_ZERO');
    expect(new DivisionByZero().name).toBe('DivisionByZero');
  });
});

describe('Canonical serialization and round trip (ARC-NUM-8)', () => {
  it.each([
    ['4480.90', '4480.9'],
    ['71000.000', '71000'],
    ['0.10', '0.1'],
    ['-12.3400', '-12.34'],
    ['100', '100'],
    ['0.000000000001', '0.000000000001'],
    ['-0.000000000001', '-0.000000000001'],
  ])('%s → %s with no trailing zeros, no .0, no -0 and no exponent', (input, canonical) => {
    const value = d(input);
    expect(s(value)).toBe(canonical);
    expect(value.toString()).toBe(canonical);
    expect(`${value}`).toBe(canonical);
    expect(s(value)).not.toMatch(/e|E|\.$|\.0*$|^-0$/);
  });

  it('parse(serialize(x)) equals x and serialize is idempotent', () => {
    for (const input of ['0', '-1', '1.5', '710.00', '0.3333333333', '-99999999999999.999999999999']) {
      const value = d(input);
      const again = d(s(value));
      expect(decimalEquals(again, value)).toBe(true);
      expect(again.unscaled).toBe(value.unscaled);
      expect(again.scale).toBe(value.scale);
      expect(s(again)).toBe(s(value));
    }
  });

  it('a negative result that becomes zero serializes as 0, never -0', () => {
    expect(s(add(d('-1.5'), d('1.5')))).toBe('0');
    expect(s(mul(d('-3'), ZERO))).toBe('0');
    expect(s(negate(ZERO))).toBe('0');
    expect(s(div(d('-0.4'), d('1'), 0n, 'HALF_UP'))).toBe('0');
  });

  it('JSON carries decimals as strings, never JSON numbers (ARC-NUM-8, ARC-API-9)', () => {
    expect(JSON.stringify({ amount: d('4480.90') })).toBe('{"amount":"4480.9"}');
  });

  it('refuses implicit numeric coercion so no float arithmetic can happen by accident (ARC-NUM-1)', () => {
    const value = d('1.5') as unknown as number;
    expect(() => value + 1).toThrow(TypeError);
    expect(() => value * 2).toThrow(TypeError);
    expect(() => +value).toThrow(TypeError);
    expect(() => value < 2).toThrow(TypeError);
  });
});

describe('Exact add/sub/mul (ARC-NUM-5, ARC-NUM-9)', () => {
  it('0.1 + 0.2 = 0.3 exactly (ARC-NUM-9 seed vector)', () => {
    expect(s(add(d('0.1'), d('0.2')))).toBe('0.3');
  });

  it.each([
    ['1.5', '2.25', '3.75', '-0.75', '3.375'],
    ['-1.5', '2.25', '0.75', '-3.75', '-3.375'],
    ['710.00', '100', '810', '610', '71000'],
    ['448.09', '10', '458.09', '438.09', '4480.9'],
    ['696.83', '20', '716.83', '676.83', '13936.6'],
    ['0.000001', '0.000001', '0.000002', '0', '0.000000000001'],
    ['0', '-7.5', '-7.5', '7.5', '0'],
  ])('a=%s b=%s → add %s, sub %s, mul %s', (a, b, sum, difference, product) => {
    expect(s(add(d(a), d(b)))).toBe(sum);
    expect(s(sub(d(a), d(b)))).toBe(difference);
    expect(s(mul(d(a), d(b)))).toBe(product);
  });

  it('negate, isInteger and decimalFromBigInt', () => {
    expect(s(negate(d('2.5')))).toBe('-2.5');
    expect(s(negate(d('-2.5')))).toBe('2.5');
    expect(isInteger(d('71000.000'))).toBe(true);
    expect(isInteger(d('0.5'))).toBe(false);
    expect(s(decimalFromBigInt(1_000_000n))).toBe('1000000');
    expect(s(decimalFromBigInt(-3n))).toBe('-3');
    expect(() => decimalFromBigInt(3 as unknown as bigint)).toThrow(InvalidDecimal);
  });
});

describe('Bounded division (ARC-NUM-5, ARC-NUM-9)', () => {
  it('1/3 at scale 10 HALF_EVEN = 0.3333333333; 2/3 = 0.6666666667 (ARC-NUM-9 seed vectors)', () => {
    expect(s(div(d('1'), d('3'), 10n, 'HALF_EVEN'))).toBe('0.3333333333');
    expect(s(div(d('2'), d('3'), 10n, 'HALF_EVEN'))).toBe('0.6666666667');
  });

  it('71000 ÷ 810.00 at WORK_SCALE HALF_EVEN = 87.654320987654 (ARC-NUM-9 cross-conversion vector)', () => {
    expect(s(div(d('71000'), d('810.00'), WORK_SCALE, 'HALF_EVEN'))).toBe('87.654320987654');
  });

  it('rounds exactly once, at the requested scale, with each mode (1/3 and -2/3 at scale 10)', () => {
    expect(['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN'].map((mode) => s(div(d('1'), d('3'), 10n, mode as 'UP')))).toEqual([
      '0.3333333333',
      '0.3333333333',
      '0.3333333334',
      '0.3333333333',
    ]);
    expect(['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN'].map((mode) => s(div(d('-2'), d('3'), 10n, mode as 'UP')))).toEqual([
      '-0.6666666667',
      '-0.6666666667',
      '-0.6666666667',
      '-0.6666666666',
    ]);
  });

  it('handles negative divisors and exact quotients without rounding artefacts', () => {
    expect(s(div(d('10'), d('-4'), 1n, 'HALF_UP'))).toBe('-2.5');
    expect(s(div(d('-10'), d('-4'), 0n, 'HALF_EVEN'))).toBe('2');
    expect(s(div(d('-10'), d('-4'), 0n, 'HALF_UP'))).toBe('3');
    expect(s(div(d('7.5'), d('2.5'), WORK_SCALE, 'UP'))).toBe('3');
    expect(s(div(d('0.001'), d('0.1'), 2n, 'DOWN'))).toBe('0.01');
  });

  it('b = 0 raises DivisionByZero', () => {
    expect(() => div(d('1'), d('0'), 2n, 'HALF_UP')).toThrow(DivisionByZero);
    expect(() => div(d('0'), d('0.000'), 0n, 'DOWN')).toThrow(DivisionByZero);
  });

  it('rejects a scale that is not a non-negative bigint and an unknown mode (programming errors)', () => {
    expect(() => div(d('1'), d('3'), -1n, 'HALF_UP')).toThrow(TypeError);
    expect(() => div(d('1'), d('3'), 2 as unknown as bigint, 'HALF_UP')).toThrow(TypeError);
    expect(() => div(d('1'), d('3'), 2n, 'CEILING' as unknown as 'UP')).toThrow(TypeError);
  });
});

describe('Comparison (ARC-NUM-5)', () => {
  it('compares by numeric value: 2.50 = 2.5', () => {
    expect(compareDecimal(d('2.50'), d('2.5'))).toBe('EQ');
    expect(decimalEquals(d('2.50'), d('2.5'))).toBe(true);
    expect(compareDecimal(d('2.4'), d('2.5'))).toBe('LT');
    expect(compareDecimal(d('-1'), d('-1.5'))).toBe('GT');
    expect(compareDecimal(d('0.000001'), ZERO)).toBe('GT');
    expect(decimalEquals(d('1'), d('1.000001'))).toBe(false);
  });
});

describe('Capacity and 1e15 magnitudes (ARC-NUM-2)', () => {
  it('1e15-magnitude operands are exact', () => {
    const big = d('999999999999999.999999');
    expect(s(add(big, d('0.000001')))).toBe('1000000000000000');
    expect(s(sub(d('1000000000000000'), d('0.000001')))).toBe('999999999999999.999999');
    expect(s(mul(big, big))).toBe('999999999999999999998000000000.000000000001');
    expect(s(mul(d('1000000000000000'), d('1000000000000000')))).toBe('1000000000000000000000000000000');
    expect(s(div(mul(big, big), big, WORK_SCALE, 'HALF_EVEN'))).toBe('999999999999999.999999');
    expect(s(div(d('1000000000000000'), d('3'), WORK_SCALE, 'HALF_EVEN'))).toBe('333333333333333.333333333333');
    expect(compareDecimal(big, d('1000000000000000'))).toBe('LT');
  });

  it('represents 48 significant digits and raises NumericRange at 49, including an over-capacity product', () => {
    const fortyEight = '123456789012345678901234567890123456789012345678';
    expect(s(d(fortyEight))).toBe(fortyEight);
    expect(s(d(`-0.${fortyEight}`))).toBe(`-0.${fortyEight}`);
    expect(() => d(`${fortyEight}9`)).toThrow(NumericRange);
    expect(s(d('9'.repeat(48)))).toBe('9'.repeat(48));
    expect(() => d(`1${'0'.repeat(47)}1`)).toThrow(NumericRange);
    expect(() => add(d('9'.repeat(48)), d('0.1'))).toThrow(NumericRange);
    expect(s(add(d('9'.repeat(48)), ONE))).toBe(`1${'0'.repeat(48)}`);
    expect(() => d(`0.${fortyEight}9`)).toThrow(NumericRange);
    const twentyFiveNines = d('9999999999999999999999999');
    expect(() => mul(twentyFiveNines, twentyFiveNines)).toThrow(NumericRange);
    expect(() => add(d(fortyEight), d('0.1'))).toThrow(NumericRange);
    expect(() => div(d('1'), d('3'), 60n, 'HALF_EVEN')).toThrow(NumericRange);
  });

  it('counts significant digits, not trailing integer zeros: 1 followed by 60 zeros is representable', () => {
    const huge = `1${'0'.repeat(60)}`;
    expect(s(d(huge))).toBe(huge);
    expect(s(mul(d(huge), d('0.5')))).toBe(`5${'0'.repeat(59)}`);
  });
});

describe('Decimal object integrity (ARC-NUM-1)', () => {
  it('instances are frozen and only created by this module', () => {
    const value = d('1.5');
    expect(Object.isFrozen(value)).toBe(true);
    expect(isDecimal(value)).toBe(true);
    expect(isDecimal(notDecimal)).toBe(false);
    expect(isDecimal('1.5')).toBe(false);
    const Forged = Decimal as unknown as new (guard: symbol, unscaled: bigint, scale: bigint) => Decimal;
    expect(() => new Forged(Symbol('Decimal'), 1n, 0n)).toThrow(TypeError);
  });

  it('every operation rejects a non-Decimal operand with InvalidDecimal', () => {
    const one = d('1');
    const operations: [string, () => unknown][] = [
      ['serialize', () => s(notDecimal)],
      ['add left', () => add(notDecimal, one)],
      ['add right', () => add(one, notDecimal)],
      ['sub left', () => sub(notDecimal, one)],
      ['sub right', () => sub(one, notDecimal)],
      ['mul left', () => mul(notDecimal, one)],
      ['mul right', () => mul(one, notDecimal)],
      ['negate', () => negate(notDecimal)],
      ['div left', () => div(notDecimal, one, 0n, 'DOWN')],
      ['div right', () => div(one, notDecimal, 0n, 'DOWN')],
      ['compare left', () => compareDecimal(notDecimal, one)],
      ['compare right', () => compareDecimal(one, notDecimal)],
      ['isInteger', () => isInteger(notDecimal)],
      ['toNumberForDisplay', () => toNumberForDisplay(notDecimal)],
      ['number operand', () => add(1 as unknown as Decimal, one)],
    ];
    for (const [name, operation] of operations) expect(operation, name).toThrow(InvalidDecimal);
  });
});

describe('Display edge (ARC-NUM-10, E-NUM-4)', () => {
  it('toNumberForDisplay is the only number-returning function and converts the canonical value', () => {
    expect(toNumberForDisplay(d('4480.90'))).toBe(4480.9);
    expect(toNumberForDisplay(d('-0.25'))).toBe(-0.25);
    expect(toNumberForDisplay(ZERO)).toBe(0);
    expect(Object.is(toNumberForDisplay(ZERO), -0)).toBe(false);
  });
});
