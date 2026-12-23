/** Author: Roberto Martin — www.getconnection.us */
import type { RateInput } from './conversion';
import { replacementCost, type PurchaseInput } from './cost';
import { CalcError, compareDecimal, div, mul, parseDecimal, PERCENT_SCALE, sub, ZERO, type Decimal } from './decimal';

/**
 * Rate variation and historical/current basis comparison (ARC-CALC-4/5/8/10, ARC-COST-5/9). Pure and
 * deterministic: no history retrieval, persistence, provider, clock or environment. Every input is supplied.
 *
 * - `rateVariation(old, new)`: `abs = new − old` (exact); `percent = div(abs × 100, old, PERCENT_SCALE, HALF_UP)`;
 *   `old = 0` → `ZeroBase`.
 * - `compareBasis`: like-for-like on the PURCHASE component only (ARC-COST-9). `deltaCup = current − historical`
 *   (exact; positive means the current purchase cost is higher); `deltaPercent = div(deltaCup × 100, historical,
 *   PERCENT_SCALE, HALF_UP)`; a `null` historical basis → `UNAVAILABLE` with no numeric fields (ARC-COST-5).
 *
 * Additional costs cannot enter the comparison: `currentPurchaseCupTotal` is a `PurchaseCupTotal`,
 * which only `purchaseCupTotal` creates, and it never accepts a CUP total, a cost line or anything with additional
 * costs. It takes the purchase-only primary data (`{purchase, quantity}`) and the current rates and COMPUTES the value
 * itself through the accepted `replacementCost` with an empty additional-cost list, so the issued value is by
 * construction the purchase contribution: its provenance is the computation, not the wrapper. A plain Decimal such as
 * `totalCostCup`, a (copied) purchase line, an additional-cost line, a whole replacement-cost result, or an input that
 * carries `additionalCosts` is rejected at compile time (`additionalCosts?: never`; the brand key is a module-private
 * `unique symbol`) and at run time (TypeError; `compareBasis` accepts only issued values).
 */

/** ARC-CALC-10 `ZeroBase`: a percentage change measured from a base of zero. */
export class ZeroBase extends CalcError {
  constructor() {
    super('ZeroBase', 'ZERO_BASE', 'A percentage change cannot be measured from a base of zero');
  }
}

export interface RateVariation {
  /** `new − old`, exact. */
  readonly abs: Decimal;
  /** `abs × 100 / old` at `PERCENT_SCALE`, `HALF_UP`. */
  readonly percent: Decimal;
}

/**
 * `rateVariation(oldRate, newRate)` → `{abs, percent}` (ARC-CALC-8).
 * @throws ZeroBase when `oldRate` is zero; InvalidDecimal for a non-Decimal rate.
 */
export function rateVariation(oldRate: Decimal, newRate: Decimal): RateVariation {
  const abs = sub(newRate, oldRate);
  return Object.freeze({ abs, percent: percentOf(abs, oldRate) });
}

declare const PURCHASE_ONLY: unique symbol;

/**
 * The current CUP value of the PURCHASE component only (ARC-COST-9): the purchase total converted at the current rate
 * (ARC-CALC-8 `purchaseTotalCup`). It never includes additional costs. Created only by `purchaseCupTotal`.
 */
export interface PurchaseCupTotal {
  readonly amount: Decimal;
  readonly [PURCHASE_ONLY]: true;
}

const issuedPurchaseTotals = new WeakSet<object>();

/** Purchase-only primary data: the entered purchase and the lot quantity. Additional costs are not accepted. */
export interface PurchaseComponentInput {
  readonly purchase: PurchaseInput;
  readonly quantity: bigint;
  /** Structurally excluded (ARC-COST-9): an input that carries additional costs is a compile-time and run-time error. */
  readonly additionalCosts?: never;
}

/**
 * Computes the current purchase-only CUP total — `purchaseTotalNative × rate(purchase currency)` (ARC-COST-7,
 * ARC-CALC-8) — through the accepted `replacementCost` with NO additional costs, and issues it as a
 * `PurchaseCupTotal`. No caller-supplied CUP total is ever trusted.
 * @throws TypeError for a malformed input or one that carries `additionalCosts`; the errors
 *   (InvalidQuantity, NegativeAmount, UnknownCurrency, MissingRate, NonPositiveRate, InvalidDecimal) unchanged.
 */
export function purchaseCupTotal(input: PurchaseComponentInput, rates: readonly RateInput[]): PurchaseCupTotal {
  if (typeof input !== 'object' || input === null) throw new TypeError('purchaseCupTotal takes {purchase, quantity}');
  if ('additionalCosts' in input) {
    throw new TypeError('purchaseCupTotal takes the purchase only: additional costs are excluded from the basis comparison (ARC-COST-9)');
  }
  const { purchase, quantity } = input;
  if (typeof purchase !== 'object' || purchase === null) throw new TypeError('purchase must be {amount, currency, basis}');
  // Read each purchase field exactly once into a fresh object, then compute with an empty additional-cost list.
  const purchaseOnly: PurchaseInput = { amount: purchase.amount, currency: purchase.currency, basis: purchase.basis };
  const total = Object.freeze({ amount: replacementCost({ purchase: purchaseOnly, quantity, additionalCosts: [] }, rates).breakdown[0].totalCup }) as PurchaseCupTotal;
  issuedPurchaseTotals.add(total);
  return total;
}

export interface BasisComparisonInput {
  /** Purchase total × acquisition rate snapshot, or the purchase total for a CUP purchase; `null` when unknown. */
  readonly historicalBasisCup: Decimal | null;
  /** The current purchase-only CUP total, computed by `purchaseCupTotal` (never a total that includes additional costs). */
  readonly currentPurchaseCupTotal: PurchaseCupTotal;
}

export type BasisComparison =
  | { readonly status: 'OK'; readonly deltaCup: Decimal; readonly deltaPercent: Decimal }
  | { readonly status: 'UNAVAILABLE' };

/**
 * `compareBasis({historicalBasisCup, currentPurchaseCupTotal})` (ARC-COST-9, ARC-CALC-8).
 * @throws ZeroBase when the historical basis is zero; InvalidDecimal for a non-Decimal basis; TypeError for a
 *   malformed input or a current total that was not produced by `purchaseCupTotal`.
 */
export function compareBasis(input: BasisComparisonInput): BasisComparison {
  if (typeof input !== 'object' || input === null) throw new TypeError('Basis comparison input must be an object');
  const { historicalBasisCup: historical, currentPurchaseCupTotal: current } = input;
  if (typeof current !== 'object' || current === null || !issuedPurchaseTotals.has(current)) {
    throw new TypeError('currentPurchaseCupTotal must come from purchaseCupTotal({purchase, quantity}, rates): additional costs are excluded (ARC-COST-9)');
  }
  if (historical === null) return Object.freeze({ status: 'UNAVAILABLE' });
  const deltaCup = sub(current.amount, historical);
  return Object.freeze({ status: 'OK', deltaCup, deltaPercent: percentOf(deltaCup, historical) });
}

const HUNDRED = parseDecimal('100');

/** `change × 100 / base` at `PERCENT_SCALE`, `HALF_UP`; a zero base is `ZeroBase`, never NaN, Infinity or zero. */
function percentOf(change: Decimal, base: Decimal): Decimal {
  if (compareDecimal(base, ZERO) === 'EQ') throw new ZeroBase();
  return div(mul(change, HUNDRED), base, PERCENT_SCALE, 'HALF_UP');
}
