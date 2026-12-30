/** Author: Roberto Martin — www.getconnection.us */
import { add, decimalFromBigInt, mul, sub, ZERO, type Decimal } from './decimal';

/**
 * What a stock is worth, in CUP. Exact: each line multiplies the engine's own unit cost and final price by the quantity, and nothing is rounded on the
 * way, so a total never adds up figures that were rounded to be shown. The final price is the one of the product, with its own rounding step, because that
 * is what it is sold at.
 */
export interface StockLine {
  /** `ReplacementCost.unitCostCup`. */
  readonly unitCostCup: Decimal;
  /** `SuggestedPrice.price`. */
  readonly price: Decimal;
  readonly quantity: bigint;
}

export interface StockTotals {
  readonly costCup: Decimal;
  readonly saleCup: Decimal;
  /** `saleCup − costCup`; negative when the stock sells for less than it costs to replace. */
  readonly profitCup: Decimal;
}

export function stockTotals(lines: readonly StockLine[]): StockTotals {
  let costCup = ZERO;
  let saleCup = ZERO;
  for (const { unitCostCup, price, quantity } of lines) {
    if (typeof quantity !== 'bigint' || quantity < 0n) throw new TypeError('A stock quantity must be a non-negative bigint');
    const units = decimalFromBigInt(quantity);
    costCup = add(costCup, mul(unitCostCup, units));
    saleCup = add(saleCup, mul(price, units));
  }
  return Object.freeze({ costCup, saleCup, profitCup: sub(saleCup, costCup) });
}
