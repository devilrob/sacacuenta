/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import {
  add,
  compareDecimal,
  decimalEquals,
  div,
  mul,
  parseDecimal,
  serializeDecimal,
  sub,
  WORK_SCALE,
  ZERO,
} from '../../../src/domain/calc/decimal';
import { roundToStep, type RoundingMode } from '../../../src/domain/calc/rounding';

/**
 * Seeded property tests (ARC-NUM-5, ARC-NUM-8, ARC-NUM-11; E-TEST-1). The generator is a
 * test-local 64-bit xorshift over `bigint` with a fixed seed, so every run draws the same cases. The oracle is an
 * independent exact rational (`bigint` numerator/denominator) that never calls the code under test.
 */
const SEED = 0x5ac4c0e7a2026n;
const CASES = 400;
const MASK = (1n << 64n) - 1n;
const MODES: RoundingMode[] = ['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN'];

function generator(seed: bigint) {
  let state = seed & MASK || 1n;
  const next = (): bigint => {
    state ^= (state << 13n) & MASK;
    state ^= state >> 7n;
    state ^= (state << 17n) & MASK;
    return state;
  };
  const below = (bound: bigint): bigint => next() % bound;
  /** A random plain-decimal string with up to `maxInt` integer and `maxFrac` fractional digits. */
  const decimalText = (maxInt: bigint, maxFrac: bigint, allowNegative = true): string => {
    const integerDigits = below(maxInt) + 1n;
    const integer = below(10n ** integerDigits).toString();
    const fractionDigits = below(maxFrac + 1n);
    const fraction = fractionDigits === 0n ? '' : `.${(10n ** fractionDigits + below(10n ** fractionDigits)).toString().slice(1)}`;
    const text = `${integer}${fraction}`;
    const negative = allowNegative && below(2n) === 1n && /[1-9]/.test(text);
    return negative ? `-${text}` : text;
  };
  const mode = (): RoundingMode => MODES[Number(below(4n))]!;
  return { decimalText, mode, below };
}

/** Independent exact rational from a plain-decimal string. */
function rational(text: string): { n: bigint; d: bigint } {
  const negative = text.startsWith('-');
  const [integer, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const n = BigInt(`${integer}${fraction}`);
  return { n: negative ? -n : n, d: 10n ** BigInt(fraction.length) };
}

/** Independent canonical formatting of n/d where d is a power of ten. */
function canonical(n: bigint, d: bigint): string {
  let num = n;
  let den = d;
  while (den > 1n && num % 10n === 0n) {
    num /= 10n;
    den /= 10n;
  }
  const negative = num < 0n;
  const magnitude = negative ? -num : num;
  const digits = den.toString().length - 1;
  const integer = (magnitude / den).toString();
  const fraction = digits === 0 ? '' : `.${(magnitude % den).toString().padStart(digits, '0')}`;
  return `${negative ? '-' : ''}${integer}${fraction}`;
}

describe('Seeded properties of the exact decimal (ARC-NUM-5, ARC-NUM-8)', () => {
  const g = generator(SEED);
  const pairs = Array.from({ length: CASES }, () => [g.decimalText(12n, 12n), g.decimalText(12n, 12n), g.decimalText(12n, 12n)] as const);

  it('the generator is deterministic for a fixed seed (E-TEST-1)', () => {
    const a = generator(SEED);
    const b = generator(SEED);
    const first = Array.from({ length: 20 }, () => a.decimalText(15n, 12n));
    expect(Array.from({ length: 20 }, () => b.decimalText(15n, 12n))).toEqual(first);
    expect(new Set(first).size).toBeGreaterThan(15);
  });

  it('parse(serialize(x)) = x and serialize matches an independent canonical form', () => {
    for (const [text] of pairs) {
      const value = parseDecimal(text);
      const { n, d } = rational(text);
      expect(serializeDecimal(value), text).toBe(canonical(n, d));
      expect(decimalEquals(parseDecimal(serializeDecimal(value)), value), text).toBe(true);
    }
  });

  it('add, sub and mul equal the exact rational oracle', () => {
    for (const [x, y] of pairs) {
      const a = rational(x);
      const b = rational(y);
      const common = a.d > b.d ? a.d : b.d;
      const an = a.n * (common / a.d);
      const bn = b.n * (common / b.d);
      expect(serializeDecimal(add(parseDecimal(x), parseDecimal(y))), `${x}+${y}`).toBe(canonical(an + bn, common));
      expect(serializeDecimal(sub(parseDecimal(x), parseDecimal(y))), `${x}-${y}`).toBe(canonical(an - bn, common));
      expect(serializeDecimal(mul(parseDecimal(x), parseDecimal(y))), `${x}*${y}`).toBe(canonical(a.n * b.n, a.d * b.d));
    }
  });

  it('add is commutative and associative; sub inverts add', () => {
    for (const [x, y, z] of pairs) {
      const [a, b, c] = [parseDecimal(x), parseDecimal(y), parseDecimal(z)];
      expect(serializeDecimal(add(a, b))).toBe(serializeDecimal(add(b, a)));
      expect(serializeDecimal(add(add(a, b), c))).toBe(serializeDecimal(add(a, add(b, c))));
      expect(serializeDecimal(sub(add(a, b), b))).toBe(serializeDecimal(a));
    }
  });

  it('(a × b) ÷ b = a exactly at WORK_SCALE for a with ≤ 12 fractional digits (ARC-NUM-5)', () => {
    for (const [x, y] of pairs) {
      const a = parseDecimal(x);
      const b = parseDecimal(y);
      if (compareDecimal(b, ZERO) === 'EQ') continue;
      for (const mode of MODES) expect(serializeDecimal(div(mul(a, b), b, WORK_SCALE, mode)), `${x}*${y}/${y} ${mode}`).toBe(serializeDecimal(a));
    }
  });

  it('bounded division is within half a unit at WORK_SCALE of the exact rational for HALF modes, and brackets it for UP/DOWN (ARC-NUM-11)', () => {
    const unit = 10n ** WORK_SCALE;
    for (const [x, y] of pairs) {
      if (compareDecimal(parseDecimal(y), ZERO) === 'EQ') continue;
      const a = rational(x);
      const b = rational(y);
      // Exact a/b = (a.n × b.d) / (a.d × b.n); compare q = result × 10^12 against it by cross-multiplication.
      let num = a.n * b.d;
      let den = a.d * b.n;
      if (den < 0n) {
        num = -num;
        den = -den;
      }
      for (const mode of MODES) {
        const result = rational(serializeDecimal(div(parseDecimal(x), parseDecimal(y), WORK_SCALE, mode)));
        // error × 10^12 × den = q × den − num × 10^12, with q = result scaled to WORK_SCALE.
        const q = (result.n * unit) / result.d;
        const scaledError = q * den - num * unit;
        const absError = scaledError < 0n ? -scaledError : scaledError;
        if (mode === 'HALF_UP' || mode === 'HALF_EVEN') expect(absError * 2n <= den, `${x}/${y} ${mode}`).toBe(true);
        else expect(absError < den, `${x}/${y} ${mode}`).toBe(true);
        const awayFromZero = num < 0n ? scaledError <= 0n : scaledError >= 0n;
        if (mode === 'UP') expect(awayFromZero, `${x}/${y} UP`).toBe(true);
        if (mode === 'DOWN') expect(scaledError === 0n || !awayFromZero, `${x}/${y} DOWN`).toBe(true);
      }
    }
  });

  it('rounding is idempotent: roundToStep(roundToStep(x)) = roundToStep(x) and div(x, 1, k) is stable', () => {
    const h = generator(SEED + 1n);
    for (const [x] of pairs) {
      const value = parseDecimal(x);
      const stepText = h.decimalText(3n, 6n, false);
      const step = compareDecimal(parseDecimal(stepText), ZERO) === 'EQ' ? parseDecimal('0.5') : parseDecimal(stepText);
      const mode = h.mode();
      const once = roundToStep(value, step, mode);
      expect(serializeDecimal(roundToStep(once, step, mode)), `${x} step ${serializeDecimal(step)} ${mode}`).toBe(serializeDecimal(once));
      const scale = h.below(8n);
      const bounded = div(value, parseDecimal('1'), scale, mode);
      expect(serializeDecimal(div(bounded, parseDecimal('1'), scale, mode))).toBe(serializeDecimal(bounded));
    }
  });
});
