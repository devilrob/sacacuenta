/** Author: Roberto Martin — www.getconnection.us */

/**
 * Public entry point of the calculation engine (ARC-CALC-6). `valuate` is the one entry point for complete
 * valuation; the rest is what a consumer needs to build its input and read its output: the input/output types, decimal
 * parsing and canonical serialization, the display-edge conversion (ARC-NUM-10) and the typed errors (ARC-CALC-10).
 * `purchaseCupTotal` is re-exported unchanged only as the historical acquisition CUP-basis primitive of
 * ARC-COST-9, for when `valuate()` gives no result; it is never a source of current values. `convert` is the engine's own currency
 * conversion, for the public converter, and `additionalCostsCup` the engine's sum of the extras of a valuation. Lower
 * level operations stay internal to `src/domain/calc`. Nothing here depends on `src/domain/rates`.
 */

export { valuate, type HistoricalBasis, type Valuation, type ValuationInput } from './valuation';
export { purchaseCupTotal } from './variation';

export {
  CalcError,
  compareDecimal,
  decimalEquals,
  DivisionByZero,
  InvalidDecimal,
  isDecimal,
  NumericRange,
  parseDecimal,
  serializeDecimal,
  toNumberForDisplay,
  type Decimal,
  type DecimalOrdering,
} from './decimal';
export { ROUNDING_MODES, InvalidRoundingStep, type RoundingMode } from './rounding';
export { type Money } from './money';
export { convert, CUP, MissingRate, NonPositiveRate, UnknownCurrency, type RateInput } from './conversion';
export {
  additionalCostsCup,
  InvalidQuantity,
  NegativeAmount,
  type AdditionalCostInput,
  type AdditionalCostLine,
  type AmountBasis,
  type CostBreakdownLine,
  type PurchaseCostLine,
  type PurchaseInput,
  type ReplacementCost,
} from './cost';
export { InvalidMargin, NonPositiveCost, RoundedPriceNotPositive, type MarginMode, type SuggestedPrice } from './pricing';
export { ZeroBase, type BasisComparison } from './variation';
export { stockTotals, type StockLine, type StockTotals } from './stock';
