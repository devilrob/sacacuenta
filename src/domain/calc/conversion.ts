/** Author: Roberto Martin — www.getconnection.us */
import { CalcError, compareDecimal, div, mul, parseDecimal, WORK_SCALE, ZERO, type Decimal } from './decimal';
import { money, type Money } from './money';

/**
 * Currency conversion (ARC-CALC-4/5/8). Pure and deterministic: rates are plain input values, never fetched
 * or imported (the engine does not depend on rate providers or on `src/domain/rates`). CUP is the base currency with
 * `rate(CUP) = 1`; every other code converts to CUP exactly by multiplication, and a cross pair goes through CUP with
 * the single ARC-CALC-8 division `div(cup, rate(to), WORK_SCALE, HALF_EVEN)`. No other rounding is applied.
 */

/** The base currency; it has no quote (ARC-ENT-4) and its rate is 1 by definition (ARC-CALC-8). */
export const CUP = 'CUP';

/**
 * One supplied rate: CUP for one unit of `code`, as a plain decimal string (ARC-RATE-2), or `null` when the rate is
 * unavailable (ARC-RATE-9 `UNAVAILABLE`). Registry membership is validated at the boundary (ARC-ENT-4); inside the
 * engine the codes present in the supplied rates, plus CUP, are the known codes.
 */
export interface RateInput {
  readonly code: string;
  readonly cupPerUnit: string | null;
}

/** ARC-CALC-10 `UnknownCurrency`: the code is neither CUP nor present in the supplied rates. */
export class UnknownCurrency extends CalcError {
  readonly currency: string;

  constructor(currency: string) {
    super('UnknownCurrency', 'UNKNOWN_CURRENCY', `Unknown currency ${currency}: no rate entry is supplied for it`);
    this.currency = currency;
  }
}

/** ARC-CALC-10 `MissingRate`: the code is supplied but its rate is unavailable (`cupPerUnit: null`). */
export class MissingRate extends CalcError {
  readonly currency: string;

  constructor(currency: string) {
    super('MissingRate', 'MISSING_RATE', `No rate is available for ${currency}`);
    this.currency = currency;
  }
}

/** ARC-CALC-10 `NonPositiveRate`: the supplied rate is zero or negative (ARC-CALC-5). */
export class NonPositiveRate extends CalcError {
  readonly currency: string;

  constructor(currency: string) {
    super('NonPositiveRate', 'NON_POSITIVE_RATE', `The rate for ${currency} is not positive`);
    this.currency = currency;
  }
}

/**
 * Validates the shape of the supplied rates. A malformed table (not an array, an entry without a string code, a
 * non-string non-null rate such as a JS float, a duplicate code, or an entry for CUP, whose rate is fixed at 1) is a
 * programming error at the caller (`TypeError`), not a calculation result.
 */
function rateTable(rates: readonly RateInput[]): ReadonlyMap<string, string | null> {
  if (!Array.isArray(rates)) throw new TypeError('Rates must be an array of {code, cupPerUnit}');
  const table = new Map<string, string | null>();
  for (const entry of rates as readonly unknown[]) {
    const candidate = entry as Partial<RateInput> | null;
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      typeof candidate.code !== 'string' ||
      !(typeof candidate.cupPerUnit === 'string' || candidate.cupPerUnit === null)
    ) {
      throw new TypeError('Each rate must be {code: string, cupPerUnit: decimal string | null}');
    }
    if (candidate.code === CUP) throw new TypeError('CUP is the base currency and takes no supplied rate');
    if (table.has(candidate.code)) throw new TypeError(`Duplicate rate entry for ${candidate.code}`);
    table.set(candidate.code, candidate.cupPerUnit);
  }
  return table;
}

/** The positive rate of a non-CUP code, or the typed error that explains why there is none. */
function rateOf(table: ReadonlyMap<string, string | null>, code: string): Decimal {
  const text = table.get(code);
  if (text === undefined) throw new UnknownCurrency(code);
  if (text === null) throw new MissingRate(code);
  const rate = parseDecimal(text);
  if (compareDecimal(rate, ZERO) !== 'GT') throw new NonPositiveRate(code);
  return rate;
}

/** Exact CUP amount of a validated Money (CUP is the identity and needs no rate). */
function cupAmount(value: Money, table: ReadonlyMap<string, string | null>): Decimal {
  return value.currency === CUP ? value.amount : mul(value.amount, rateOf(table, value.currency));
}

/**
 * `toCup(money, rates)`: `amount × rate(currency)`, exact; CUP → CUP is the identity.
 * @throws UnknownCurrency, MissingRate, NonPositiveRate (ARC-CALC-5); InvalidDecimal for a malformed rate string.
 */
export function toCup(value: Money, rates: readonly RateInput[]): Money {
  const source = money(value.amount, value.currency);
  return money(cupAmount(source, rateTable(rates)), CUP);
}

/**
 * `convert(money, to, rates)` (ARC-CALC-8): `toCup(money)` exactly, then — unless `to` is CUP —
 * `div(cup, rate(to), WORK_SCALE, HALF_EVEN)`, the only rounding. The source currency is resolved before the target.
 * @throws UnknownCurrency, MissingRate, NonPositiveRate (ARC-CALC-5); InvalidDecimal for a malformed rate string.
 */
export function convert(value: Money, to: string, rates: readonly RateInput[]): Money {
  const source = money(value.amount, value.currency);
  const table = rateTable(rates);
  if (typeof to !== 'string') throw new UnknownCurrency(String(to));
  const cup = cupAmount(source, table);
  if (to === CUP) return money(cup, CUP);
  return money(div(cup, rateOf(table, to), WORK_SCALE, 'HALF_EVEN'), to);
}
