/** Author: Roberto Martin — www.getconnection.us */
import { CalcError, RATE_MAX_SCALE, compareDecimal, div, isDecimal, mul, ZERO, type Decimal } from './decimal';

/**
 * Rounding primitives (ARC-CALC-3, ARC-NUM-6/7). Rounding is always an explicit parameter; nothing here has
 * a default mode or step (ARC-CALC-9).
 */

/**
 * ARC-NUM-6 rounding modes. `HALF_UP`: nearest, ties away from zero. `HALF_EVEN`: nearest, ties to the even
 * candidate. `UP`: away from zero (any non-zero remainder increases the magnitude). `DOWN`: toward zero
 * (truncation). Negative values mirror positive ones.
 */
export type RoundingMode = 'HALF_UP' | 'HALF_EVEN' | 'UP' | 'DOWN';

export const ROUNDING_MODES: readonly RoundingMode[] = Object.freeze(['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN']);

export function isRoundingMode(value: unknown): value is RoundingMode {
  return typeof value === 'string' && (ROUNDING_MODES as readonly string[]).includes(value);
}

/** ARC-CALC-10 `InvalidRoundingStep`: the step is not a decimal `> 0` with at most `RATE_MAX_SCALE` fractional digits. */
export class InvalidRoundingStep extends CalcError {
  constructor() {
    super('InvalidRoundingStep', 'INVALID_ROUNDING_STEP', `Rounding step must be a decimal > 0 with at most ${RATE_MAX_SCALE} fractional digits`);
  }
}

/**
 * ARC-NUM-7 step rounding: `round_mode(value ÷ step, to integer) × step`. The quotient is the exact rational (it is
 * never pre-rounded): `div` at scale 0 rounds it exactly once. Because the step has at most `RATE_MAX_SCALE`
 * fractional digits, so does the result.
 * @throws InvalidRoundingStep when `step ≤ 0`, is not a Decimal, or has more than `RATE_MAX_SCALE` fractional digits.
 */
export function roundToStep(value: Decimal, step: Decimal, mode: RoundingMode): Decimal {
  if (!isDecimal(step) || compareDecimal(step, ZERO) !== 'GT' || step.scale > RATE_MAX_SCALE) throw new InvalidRoundingStep();
  return mul(div(value, step, 0n, mode), step);
}
