/** Author: Roberto Martin — www.getconnection.us */
import type { RoundingMode } from './rounding';

/**
 * Exact decimal type for the calculation engine (ARC-CALC-2, ARC-NUM-1…8, design decision).
 *
 * A value is `unscaled × 10^−scale` with a `bigint` unscaled integer and a `bigint` scale ≥ 0, always stored in the
 * canonical normalized form (no trailing fractional zeros; zero is `0` with scale 0; `bigint` has no `-0`). Every
 * operation is pure `bigint` arithmetic: no binary floating point, no JS `number` arithmetic, no I/O, clock or
 * randomness (ARC-CALC-1, ARC-LAYER-1). The only `number` in the public API is the display-edge
 * `toNumberForDisplay` (ARC-NUM-10, E-NUM-4).
 */

/** ARC-NUM-4: fractional digits kept when a division is bounded. */
export const WORK_SCALE = 12n;
/** ARC-NUM-4: fractional digits of any computed percent. */
export const PERCENT_SCALE = 4n;
/** ARC-NUM-4: maximum fractional digits of a rate (and of a rounding step, ARC-NUM-3/7). */
export const RATE_MAX_SCALE = 6n;
/** ARC-NUM-2: significant digits every value may carry; more raises `NumericRange` instead of losing digits. */
export const MAX_SIGNIFICANT_DIGITS = 48n;

const SIGNIFICANT_LIMIT = 10n ** MAX_SIGNIFICANT_DIGITS;

/** Base class of the typed calculation errors (ARC-CALC-5/10). Each carries a stable machine `code`. */
export class CalcError extends Error {
  readonly code: string;

  constructor(name: string, code: string, message: string) {
    super(message);
    this.name = name;
    this.code = code;
  }
}

/** ARC-CALC-10 `InvalidDecimal`: the input is not a decimal (ARC-NUM-3 grammar) or not a `Decimal` value. */
export class InvalidDecimal extends CalcError {
  constructor(message = 'Value is not a valid plain decimal') {
    super('InvalidDecimal', 'INVALID_DECIMAL', message);
  }
}

/** ARC-CALC-10 `NumericRange`: the exact value needs more than 48 significant digits (ARC-NUM-2). */
export class NumericRange extends CalcError {
  constructor() {
    super('NumericRange', 'NUMERIC_RANGE', `Value exceeds ${MAX_SIGNIFICANT_DIGITS} significant digits`);
  }
}

/** ARC-CALC-10 `DivisionByZero` (ARC-NUM-5). */
export class DivisionByZero extends CalcError {
  constructor() {
    super('DivisionByZero', 'DIVISION_BY_ZERO', 'Division by zero');
  }
}

const CONSTRUCTION_GUARD: unique symbol = Symbol('Decimal');

/** An exact decimal. Instances are immutable and only created by this module. */
export class Decimal {
  /** The unscaled integer of the canonical form. */
  readonly unscaled: bigint;
  /** Fractional digits of the canonical form (≥ 0). */
  readonly scale: bigint;

  constructor(guard: typeof CONSTRUCTION_GUARD, unscaled: bigint, scale: bigint) {
    if (guard !== CONSTRUCTION_GUARD) throw new TypeError('Decimal values are created only by parseDecimal and the calc operations');
    this.unscaled = unscaled;
    this.scale = scale;
    Object.freeze(this);
  }

  /** Canonical string (ARC-NUM-8); identical to `serializeDecimal(this)`. */
  toString(): string {
    return serializeDecimal(this);
  }

  /** JSON carries decimals as strings, never JSON numbers (ARC-NUM-8, ARC-API-9). */
  toJSON(): string {
    return serializeDecimal(this);
  }

  /** Implicit numeric coercion (`+d`, `d * 2`, `d < e`) is refused so no float arithmetic can happen by accident. */
  valueOf(): never {
    throw new TypeError('Decimal has no primitive numeric value; use the calc operations or toNumberForDisplay');
  }
}

/** Builds the canonical form and enforces the ARC-NUM-2 capacity. */
function make(unscaled: bigint, scale: bigint): Decimal {
  let u = unscaled;
  let s = scale;
  while (s > 0n && u % 10n === 0n) {
    u /= 10n;
    s -= 1n;
  }
  let significant = u < 0n ? -u : u;
  while (significant !== 0n && significant % 10n === 0n) significant /= 10n;
  if (significant >= SIGNIFICANT_LIMIT) throw new NumericRange();
  return new Decimal(CONSTRUCTION_GUARD, u, s);
}

function assertDecimal(value: unknown): asserts value is Decimal {
  if (!(value instanceof Decimal)) throw new InvalidDecimal('Operand is not a Decimal');
}

/** True for values produced by this module. */
export function isDecimal(value: unknown): value is Decimal {
  return value instanceof Decimal;
}

export const ZERO: Decimal = make(0n, 0n);
export const ONE: Decimal = make(1n, 0n);

/**
 * ARC-NUM-3 signed plain-decimal grammar: an optional `-`, then `0` or a digit string without leading zeros, then an
 * optional `.` followed by at least one digit. No exponent, `+`, whitespace, separators, `NaN`, `Infinity` or hex.
 */
const DECIMAL_GRAMMAR = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

/**
 * Strict parser (ARC-NUM-3). Accepts any value of the signed decimal grammar, including verbatim inputs with
 * trailing fractional zeros (`710.00` parses to the value `710`); rejects `-0` in every spelling. Kind-specific
 * domains (rate, amount, percent, step caps) are validated by the entry points that own them.
 * @throws InvalidDecimal for anything outside the grammar; NumericRange for more than 48 significant digits.
 */
export function parseDecimal(text: string): Decimal {
  if (typeof text !== 'string') throw new InvalidDecimal();
  const match = DECIMAL_GRAMMAR.exec(text);
  if (match === null) throw new InvalidDecimal();
  const [, sign, integerDigits, fractionDigits = ''] = match;
  const magnitude = BigInt(`${integerDigits}${fractionDigits}`);
  if (sign === '-' && magnitude === 0n) throw new InvalidDecimal('Negative zero is not a valid decimal');
  return make(sign === '-' ? -magnitude : magnitude, BigInt(fractionDigits.length));
}

/**
 * Canonical serialization (ARC-NUM-8): no trailing fractional zeros, no `.0`, zero is `0`, no `-0`, no exponent.
 * `parseDecimal(serializeDecimal(x))` equals `x` for every value.
 */
export function serializeDecimal(value: Decimal): string {
  assertDecimal(value);
  const negative = value.unscaled < 0n;
  const magnitude = negative ? -value.unscaled : value.unscaled;
  const sign = negative ? '-' : '';
  if (value.scale === 0n) return `${sign}${magnitude}`;
  const unit = 10n ** value.scale;
  const fraction = (unit + (magnitude % unit)).toString().slice(1);
  return `${sign}${magnitude / unit}.${fraction}`;
}

/** An integer-valued decimal from a `bigint` (for example a quantity). */
export function decimalFromBigInt(value: bigint): Decimal {
  if (typeof value !== 'bigint') throw new InvalidDecimal('Operand is not a bigint');
  return make(value, 0n);
}

/** Aligns two values to a common scale. */
function aligned(a: Decimal, b: Decimal): [bigint, bigint, bigint] {
  const scale = a.scale > b.scale ? a.scale : b.scale;
  return [a.unscaled * 10n ** (scale - a.scale), b.unscaled * 10n ** (scale - b.scale), scale];
}

/** Exact sum (ARC-NUM-5). */
export function add(a: Decimal, b: Decimal): Decimal {
  assertDecimal(a);
  assertDecimal(b);
  const [x, y, scale] = aligned(a, b);
  return make(x + y, scale);
}

/** Exact difference (ARC-NUM-5). */
export function sub(a: Decimal, b: Decimal): Decimal {
  assertDecimal(a);
  assertDecimal(b);
  const [x, y, scale] = aligned(a, b);
  return make(x - y, scale);
}

/** Exact product; the scale grows (ARC-NUM-5). */
export function mul(a: Decimal, b: Decimal): Decimal {
  assertDecimal(a);
  assertDecimal(b);
  return make(a.unscaled * b.unscaled, a.scale + b.scale);
}

/** Exact negation. */
export function negate(value: Decimal): Decimal {
  assertDecimal(value);
  return make(-value.unscaled, value.scale);
}

/**
 * Rounds the exact rational `numerator / denominator` (denominator > 0) to an integer with `mode` (ARC-NUM-6):
 * `HALF_UP` nearest with ties away from zero; `HALF_EVEN` nearest with ties to the even candidate; `UP` away from
 * zero on any non-zero remainder; `DOWN` toward zero. Negative values mirror positive ones.
 */
function roundQuotient(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const truncated = magnitude / denominator;
  const twiceRemainder = (magnitude % denominator) * 2n;
  let awayFromZero: boolean;
  switch (mode) {
    case 'DOWN':
      awayFromZero = false;
      break;
    case 'UP':
      awayFromZero = twiceRemainder !== 0n;
      break;
    case 'HALF_UP':
      awayFromZero = twiceRemainder >= denominator;
      break;
    case 'HALF_EVEN':
      awayFromZero = twiceRemainder > denominator || (twiceRemainder === denominator && truncated % 2n === 1n);
      break;
    default:
      throw new TypeError('Unknown rounding mode');
  }
  const rounded = awayFromZero ? truncated + 1n : truncated;
  return negative ? -rounded : rounded;
}

/**
 * `div(a, b, scale, mode)` (ARC-NUM-5): the exact rational `a / b` rounded ONCE to `scale` fractional digits with
 * `mode`. `scale` is a non-negative `bigint` digit count (for example `WORK_SCALE`).
 * @throws DivisionByZero when `b` is zero; NumericRange when the rounded result exceeds 48 significant digits.
 */
export function div(a: Decimal, b: Decimal, scale: bigint, mode: RoundingMode): Decimal {
  assertDecimal(a);
  assertDecimal(b);
  if (typeof scale !== 'bigint' || scale < 0n) throw new TypeError('Division scale must be a non-negative bigint');
  if (b.unscaled === 0n) throw new DivisionByZero();
  // a / b × 10^scale = (a.u × 10^(b.s + scale)) / (b.u × 10^a.s), with the sign moved to the numerator.
  let numerator = a.unscaled * 10n ** (b.scale + scale);
  let denominator = b.unscaled * 10n ** a.scale;
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  return make(roundQuotient(numerator, denominator, mode), scale);
}

/** Result of `compareDecimal`. */
export type DecimalOrdering = 'LT' | 'EQ' | 'GT';

/** Numeric comparison (ARC-NUM-5: `2.50 = 2.5`). */
export function compareDecimal(a: Decimal, b: Decimal): DecimalOrdering {
  assertDecimal(a);
  assertDecimal(b);
  const [x, y] = aligned(a, b);
  if (x < y) return 'LT';
  return x > y ? 'GT' : 'EQ';
}

/** Numeric equality. */
export function decimalEquals(a: Decimal, b: Decimal): boolean {
  return compareDecimal(a, b) === 'EQ';
}

/** True when the value has no fractional part. */
export function isInteger(value: Decimal): boolean {
  assertDecimal(value);
  return value.scale === 0n;
}

/**
 * DISPLAY EDGE ONLY (ARC-NUM-10, E-NUM-4): converts a final result to a JS `number` for presentation formatting.
 * The conversion may lose precision; the returned number must never feed back into any calculation. This is the
 * only function of the engine that returns a `number`.
 */
export function toNumberForDisplay(value: Decimal): number {
  return Number(serializeDecimal(value));
}
