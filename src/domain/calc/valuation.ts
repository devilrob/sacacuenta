/** Author: Roberto Martin — www.getconnection.us */
import { CUP, NonPositiveRate, type RateInput } from './conversion';
import { replacementCost, type AdditionalCostInput, type PurchaseInput, type ReplacementCost } from './cost';
import { compareDecimal, isDecimal, mul, ZERO, type Decimal } from './decimal';
import { suggestedPrice, type SuggestedPrice, type SuggestedPriceInput } from './pricing';
import { compareBasis, purchaseCupTotal, type BasisComparison } from './variation';

/**
 * Calculation facade (ARC-CALC-1/4/6/8/9, ARC-COST-2/5/7/9). Orchestration only: every number comes from
 * the accepted primitives, composed in this fixed order:
 *
 * 1. `current` — `replacementCost({purchase, quantity, additionalCosts}, rates)`: the full current
 *    replacement cost, additional costs included; it also validates the purchase, quantity, extras and rates.
 * 2. `historical` — the historical purchase basis (ARC-COST-9): the purchase lot total (ARC-COST-7, taken from the
 *    Purchase line) × the acquisition rate snapshot; for a CUP purchase the lot total itself (the rate is 1);
 *    `UNAVAILABLE` when the purchase is not in CUP and the snapshot is `null` (ARC-COST-5) — never zero. It never
 *    uses a current rate and never includes additional costs.
 * 3. `comparison` — `compareBasis` of that basis against the current PURCHASE-ONLY total, which only
 *    `purchaseCupTotal({purchase, quantity}, rates)` computes: additional costs cannot enter it.
 * 4. `price` — `suggestedPrice` from the current unit replacement cost (`current.unitCostCup`, extras
 *    included), with the explicit margin and rounding; no defaults.
 *
 * Typed errors of the primitives propagate unchanged (no wrapping). Pure: rates and the snapshot are plain inputs;
 * no provider, rates domain, persistence, clock, randomness or environment.
 */

export interface ValuationInput {
  readonly purchase: PurchaseInput;
  readonly quantity: bigint;
  readonly additionalCosts: readonly AdditionalCostInput[];
  /**
   * CUP per unit of the purchase currency at acquisition (ARC-ENT-9 `rate_snapshot_cup_per_unit`), or `null` when
   * unavailable. MUST be `null` for a CUP purchase (the rate is 1 by definition).
   */
  readonly acquisitionRateSnapshot: Decimal | null;
  /** The current rates, as plain `{code, cupPerUnit}` values. */
  readonly rates: readonly RateInput[];
  readonly margin: SuggestedPriceInput['margin'];
  readonly rounding: SuggestedPriceInput['rounding'];
}

/** The historical purchase basis in CUP, or explicitly unavailable (ARC-COST-5: never zero). */
export type HistoricalBasis = { readonly status: 'AVAILABLE'; readonly basisCup: Decimal } | { readonly status: 'UNAVAILABLE' };

export interface Valuation {
  readonly historical: HistoricalBasis;
  readonly current: ReplacementCost;
  readonly comparison: BasisComparison;
  readonly price: SuggestedPrice;
}

/**
 * `valuate(input)` → `{historical, current, comparison, price}`.
 * @throws the typed errors of the calculation primitives unchanged (e.g. InvalidQuantity, NegativeAmount, UnknownCurrency,
 *   MissingRate, NonPositiveRate — also for a non-positive snapshot —, InvalidDecimal, NonPositiveCost, InvalidMargin,
 *   InvalidRoundingStep, RoundedPriceNotPositive, ZeroBase, NumericRange); TypeError for a malformed input, a missing
 *   snapshot field, or a non-null snapshot on a CUP purchase.
 */
export function valuate(input: ValuationInput): Valuation {
  if (typeof input !== 'object' || input === null) throw new TypeError('Valuation input must be an object');
  const { purchase, quantity, additionalCosts, acquisitionRateSnapshot: snapshot, rates, margin, rounding } = input;
  if (snapshot === undefined) throw new TypeError('acquisitionRateSnapshot is required: a Decimal, or null when unavailable');

  const current = replacementCost({ purchase, quantity, additionalCosts }, rates);
  const purchaseLine = current.breakdown[0];
  const historical = historicalBasis(purchaseLine.nativeTotal.amount, purchaseLine.nativeTotal.currency, snapshot);
  const comparison = compareBasis({
    historicalBasisCup: historical.status === 'AVAILABLE' ? historical.basisCup : null,
    currentPurchaseCupTotal: purchaseCupTotal({ purchase, quantity }, rates),
  });
  const price = suggestedPrice({ unitCostCup: current.unitCostCup, margin, rounding });
  return Object.freeze({ historical, current, comparison, price });
}

/** ARC-COST-9 historical basis from the purchase lot total (native) and the acquisition snapshot. */
function historicalBasis(lotTotal: Decimal, currency: string, snapshot: Decimal | null): HistoricalBasis {
  if (currency === CUP) {
    if (snapshot !== null) throw new TypeError('A CUP purchase has no acquisition rate snapshot (ARC-ENT-9: it must be null)');
    return Object.freeze({ status: 'AVAILABLE', basisCup: lotTotal });
  }
  if (snapshot === null) return Object.freeze({ status: 'UNAVAILABLE' });
  if (isDecimal(snapshot) && compareDecimal(snapshot, ZERO) !== 'GT') throw new NonPositiveRate(currency);
  return Object.freeze({ status: 'AVAILABLE', basisCup: mul(lotTotal, snapshot) });
}
