/** Author: Roberto Martin — www.getconnection.us */
import { toCup, type RateInput } from './conversion';
import { add, CalcError, compareDecimal, decimalFromBigInt, div, mul, WORK_SCALE, ZERO, type Decimal } from './decimal';
import { money, type Money } from './money';

/**
 * Replacement cost and additional costs (ARC-CALC-4/8, ARC-COST-2/7). Pure and deterministic: rates
 * are plain supplied values converted through the accepted `toCup`; nothing is fetched, stored or rounded
 * except the single ARC-CALC-8 unit-cost division.
 *
 * Formulas (ARC-COST-7 / ARC-CALC-8), with `q` the quantity of the lot:
 * - native total of a line: `PER_UNIT` → `amount × q`; `PER_LOT` → `amount` (never normalized or defaulted);
 * - CUP total of a line: `toCup(native total)` — exact (`rate(CUP) = 1`);
 * - `totalCostCup` = purchase CUP total + Σ additional-cost CUP totals (exact);
 * - `unitCostCup = div(totalCostCup, q, WORK_SCALE, HALF_EVEN)` — the only division and the only rounding.
 */

/** ARC-COST-7 amount basis: the price of ONE unit, or the total for the whole lot. Required; there is no default. */
export type AmountBasis = 'PER_UNIT' | 'PER_LOT';

/** The purchase as entered: original amount, purchase currency and basis (ARC-COST-2 "original purchase amount"). */
export interface PurchaseInput {
  readonly amount: Decimal;
  readonly currency: string;
  readonly basis: AmountBasis;
}

/** One additional cost as entered (ARC-COST-2 "additional costs"), in any supported code. */
export interface AdditionalCostInput {
  readonly label: string;
  readonly amount: Decimal;
  readonly currency: string;
  readonly basis: AmountBasis;
}

/** `replacementCost` input. `quantity` is the lot size: a positive integer (`bigint`, never a float). */
export interface ReplacementCostInput {
  readonly purchase: PurchaseInput;
  readonly quantity: bigint;
  readonly additionalCosts: readonly AdditionalCostInput[];
}

/**
 * The purchase component of the replacement cost. `amount` is the ORIGINAL entered amount and `nativeTotal` its lot
 * total, both in the purchase currency; `totalCup` is what that purchase costs today at the supplied current rate.
 */
export interface PurchaseCostLine {
  readonly kind: 'PURCHASE';
  readonly basis: AmountBasis;
  readonly amount: Money;
  readonly nativeTotal: Money;
  readonly totalCup: Decimal;
}

/** One additional-cost component, kept separate from the purchase (ARC-COST-2, ARC-COST-9). */
export interface AdditionalCostLine {
  readonly kind: 'ADDITIONAL';
  readonly label: string;
  readonly basis: AmountBasis;
  readonly amount: Money;
  readonly nativeTotal: Money;
  readonly totalCup: Decimal;
}

export type CostBreakdownLine = PurchaseCostLine | AdditionalCostLine;

/**
 * Current replacement cost in CUP (ARC-COST-2 "current replacement cost"; ARC-COST-4: computed at read time, never
 * stored). `breakdown` lists the purchase line first, then the additional costs in input order; the line `totalCup`
 * values sum to `totalCostCup` exactly. There is no margin or price here.
 */
export interface ReplacementCost {
  readonly unitCostCup: Decimal;
  readonly totalCostCup: Decimal;
  readonly breakdown: readonly [PurchaseCostLine, ...AdditionalCostLine[]];
}

/** ARC-CALC-10 `InvalidQuantity`: the quantity is not a positive integer. */
export class InvalidQuantity extends CalcError {
  constructor() {
    super('InvalidQuantity', 'INVALID_QUANTITY', 'Quantity must be a positive integer');
  }
}

/** ARC-CALC-10 `NegativeAmount`: a purchase or additional-cost amount is below zero. */
export class NegativeAmount extends CalcError {
  /** `purchase`, or the label of the additional cost. */
  readonly subject: string;

  constructor(subject: string) {
    super('NegativeAmount', 'NEGATIVE_AMOUNT', `The amount of ${subject} is negative`);
    this.subject = subject;
  }
}

function assertBasis(basis: unknown): asserts basis is AmountBasis {
  if (basis !== 'PER_UNIT' && basis !== 'PER_LOT') throw new TypeError('Amount basis must be PER_UNIT or PER_LOT (ARC-COST-7: no default)');
}

/** Validates one entered line and returns it as Money (amount and currency checked by `money()`). */
function enteredLine(line: { amount: Decimal; currency: string; basis: AmountBasis }, subject: string): Money {
  const entered = money(line.amount, line.currency);
  assertBasis(line.basis);
  if (compareDecimal(entered.amount, ZERO) === 'LT') throw new NegativeAmount(subject);
  return entered;
}

/** ARC-COST-7 native lot total. */
function nativeTotal(entered: Money, basis: AmountBasis, quantity: Decimal): Money {
  return basis === 'PER_UNIT' ? money(mul(entered.amount, quantity), entered.currency) : entered;
}

/**
 * `replacementCost({purchase, quantity, additionalCosts}, rates)` → `{unitCostCup, totalCostCup, breakdown}`.
 * Every input is validated before any conversion; conversion errors are passed on unchanged.
 * @throws InvalidQuantity, NegativeAmount (ARC-CALC-10); UnknownCurrency, MissingRate, NonPositiveRate, InvalidDecimal
 *   from the supplied rates; TypeError for a malformed input shape or basis.
 */
export function replacementCost(input: ReplacementCostInput, rates: readonly RateInput[]): ReplacementCost {
  if (typeof input !== 'object' || input === null) throw new TypeError('Replacement-cost input must be an object');
  const { purchase, quantity, additionalCosts } = input;
  if (typeof quantity !== 'bigint' || quantity < 1n) throw new InvalidQuantity();
  if (typeof purchase !== 'object' || purchase === null) throw new TypeError('purchase must be {amount, currency, basis}');
  if (!Array.isArray(additionalCosts)) throw new TypeError('additionalCosts must be an array (it may be empty)');
  const q = decimalFromBigInt(quantity);

  const purchaseEntered = enteredLine(purchase, 'purchase');
  const extras = (additionalCosts as readonly unknown[]).map((item) => {
    const cost = item as AdditionalCostInput | null;
    if (typeof cost !== 'object' || cost === null || typeof cost.label !== 'string') {
      throw new TypeError('Each additional cost must be {label: string, amount, currency, basis}');
    }
    return { label: cost.label, basis: cost.basis, entered: enteredLine(cost, cost.label) };
  });

  const purchaseNative = nativeTotal(purchaseEntered, purchase.basis, q);
  const purchaseLine: PurchaseCostLine = Object.freeze({
    kind: 'PURCHASE',
    basis: purchase.basis,
    amount: purchaseEntered,
    nativeTotal: purchaseNative,
    totalCup: toCup(purchaseNative, rates).amount,
  });
  const additionalLines = extras.map(({ label, basis, entered }): AdditionalCostLine => {
    const lineNative = nativeTotal(entered, basis, q);
    return Object.freeze({ kind: 'ADDITIONAL', label, basis, amount: entered, nativeTotal: lineNative, totalCup: toCup(lineNative, rates).amount });
  });

  const totalCostCup = additionalLines.reduce((sum, line) => add(sum, line.totalCup), purchaseLine.totalCup);
  return Object.freeze({
    unitCostCup: div(totalCostCup, q, WORK_SCALE, 'HALF_EVEN'),
    totalCostCup,
    breakdown: Object.freeze([purchaseLine, ...additionalLines]) as readonly [PurchaseCostLine, ...AdditionalCostLine[]],
  });
}

/** What the additional costs of a replacement cost add up to in CUP: the same lines and the same exact addition as `totalCostCup`. */
export function additionalCostsCup({ breakdown }: Pick<ReplacementCost, 'breakdown'>): Decimal {
  return breakdown.reduce((sum, line) => (line.kind === 'ADDITIONAL' ? add(sum, line.totalCup) : sum), ZERO);
}
