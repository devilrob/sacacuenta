/** Author: Roberto Martin — www.getconnection.us */
import { add, CalcError, compareDecimal, div, mul, ONE, parseDecimal, PERCENT_SCALE, sub, WORK_SCALE, ZERO, type Decimal } from './decimal';
import { roundToStep, type RoundingMode } from './rounding';

/**
 * Suggested selling price (ARC-CALC-3/4/5/9). Pure and deterministic. The engine has NO default
 * margin mode, percent, rounding mode or step: every value is an explicit input (the defaults —
 * `MARKUP_ON_COST`, `HALF_UP`, step 1 CUP — are applied by the product service/UI, never here).
 *
 * With `cost` = `unitCostCup` and the requested percent `p` (percent units: `30` means 30 %):
 * - `MARKUP_ON_COST`: `rawPrice = cost × (1 + p/100)` (exact);
 * - `MARGIN_ON_PRICE`: `rawPrice = div(cost, 1 − p/100, WORK_SCALE, HALF_EVEN)`;
 *   `p/100` is an exact decimal point shift, not a division;
 * - `price = roundToStep(rawPrice, step, mode)` — the only rounding of the result (ARC-CALC-3);
 * - `marginCup = price − cost` (exact, from the FINAL price);
 * - `effectiveMarginPercent` is the margin the FINAL price realizes: `MARKUP_ON_COST` →
 *   `div(marginCup × 100, cost, PERCENT_SCALE, HALF_UP)`; `MARGIN_ON_PRICE` → `div(marginCup × 100, price,
 *   PERCENT_SCALE, HALF_UP)`. It may differ from `p` because of rounding and may be negative.
 */

/** ARC-CALC-9 margin modes (explicit; no default). */
export type MarginMode = 'MARKUP_ON_COST' | 'MARGIN_ON_PRICE';

export interface SuggestedPriceInput {
  readonly unitCostCup: Decimal;
  readonly margin: { readonly mode: MarginMode; readonly percent: Decimal };
  readonly rounding: { readonly mode: RoundingMode; readonly step: Decimal };
}

export interface SuggestedPrice {
  /** Pre-rounding price for the REQUESTED percent. */
  readonly rawPrice: Decimal;
  /** `roundToStep(rawPrice, step, mode)`: the suggested selling price. */
  readonly price: Decimal;
  /** `price − unitCostCup`, from the final price. */
  readonly marginCup: Decimal;
  /** The margin realized by the final price, at `PERCENT_SCALE` (`HALF_UP`). */
  readonly effectiveMarginPercent: Decimal;
}

/** ARC-CALC-10 `NonPositiveCost`: `unitCostCup ≤ 0`. */
export class NonPositiveCost extends CalcError {
  constructor() {
    super('NonPositiveCost', 'NON_POSITIVE_COST', 'Unit cost must be greater than zero');
  }
}

/**
 * ARC-CALC-10 `InvalidMargin`: the percent is outside the mode's ARC-NUM-3 range — `MARKUP_ON_COST`
 * `0 ≤ p ≤ 10 000`; `MARGIN_ON_PRICE` `0 ≤ p < 100`.
 */
export class InvalidMargin extends CalcError {
  readonly mode: MarginMode;

  constructor(mode: MarginMode) {
    super('InvalidMargin', 'INVALID_MARGIN', `Margin percent is outside the ${mode} range`);
    this.mode = mode;
  }
}

/** ARC-CALC-10 `RoundedPriceNotPositive`: the rounded price is `≤ 0`. */
export class RoundedPriceNotPositive extends CalcError {
  constructor() {
    super('RoundedPriceNotPositive', 'ROUNDED_PRICE_NOT_POSITIVE', 'The rounded price is not greater than zero');
  }
}

const HUNDRED = parseDecimal('100');
const PERCENT_SHIFT = parseDecimal('0.01');
const MARKUP_MAX = parseDecimal('10000');

/** `p/100` as an exact decimal point shift. */
const fraction = (percent: Decimal): Decimal => mul(percent, PERCENT_SHIFT);

function assertPercentInRange(mode: MarginMode, percent: Decimal): void {
  const belowZero = compareDecimal(percent, ZERO) === 'LT';
  const aboveMax = mode === 'MARKUP_ON_COST' ? compareDecimal(percent, MARKUP_MAX) === 'GT' : compareDecimal(percent, HUNDRED) !== 'LT';
  if (belowZero || aboveMax) throw new InvalidMargin(mode);
}

/**
 * `suggestedPrice({unitCostCup, margin:{mode, percent}, rounding:{mode, step}})` → `{rawPrice, price, marginCup,
 * effectiveMarginPercent}` (ARC-CALC-9).
 * @throws NonPositiveCost, InvalidMargin, InvalidRoundingStep (from `roundToStep`), RoundedPriceNotPositive
 *   (ARC-CALC-10); InvalidDecimal for a non-Decimal value; TypeError for a malformed input or unknown mode.
 */
export function suggestedPrice(input: SuggestedPriceInput): SuggestedPrice {
  if (typeof input !== 'object' || input === null) throw new TypeError('Suggested-price input must be an object');
  const { unitCostCup: cost, margin, rounding } = input;
  if (typeof margin !== 'object' || margin === null) throw new TypeError('margin must be {mode, percent}');
  if (typeof rounding !== 'object' || rounding === null) throw new TypeError('rounding must be {mode, step}');
  if (compareDecimal(cost, ZERO) !== 'GT') throw new NonPositiveCost();
  const { mode, percent } = margin;
  if (mode !== 'MARKUP_ON_COST' && mode !== 'MARGIN_ON_PRICE') throw new TypeError('margin.mode must be MARKUP_ON_COST or MARGIN_ON_PRICE (no default)');
  assertPercentInRange(mode, percent);

  const rawPrice = mode === 'MARKUP_ON_COST' ? mul(cost, add(ONE, fraction(percent))) : div(cost, sub(ONE, fraction(percent)), WORK_SCALE, 'HALF_EVEN');
  const price = roundToStep(rawPrice, rounding.step, rounding.mode);
  if (compareDecimal(price, ZERO) !== 'GT') throw new RoundedPriceNotPositive();
  const marginCup = sub(price, cost);
  const effectiveMarginPercent = div(mul(marginCup, HUNDRED), mode === 'MARKUP_ON_COST' ? cost : price, PERCENT_SCALE, 'HALF_UP');
  return Object.freeze({ rawPrice, price, marginCup, effectiveMarginPercent });
}
