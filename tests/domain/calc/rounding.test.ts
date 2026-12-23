/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { CalcError, div, InvalidDecimal, parseDecimal, serializeDecimal, type Decimal } from '../../../src/domain/calc/decimal';
import { InvalidRoundingStep, isRoundingMode, ROUNDING_MODES, roundToStep, type RoundingMode } from '../../../src/domain/calc/rounding';

const d = parseDecimal;
const s = serializeDecimal;
const MODES: RoundingMode[] = ['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN'];
const atScale0 = (value: string, mode: RoundingMode): string => s(div(d(value), d('1'), 0n, mode));
const step = (value: string, stepValue: string, mode: RoundingMode): string => s(roundToStep(d(value), d(stepValue), mode));

describe('Rounding modes (ARC-NUM-6)', () => {
  it('exports exactly HALF_UP, HALF_EVEN, UP, DOWN', () => {
    expect([...ROUNDING_MODES]).toEqual(MODES);
    expect(Object.isFrozen(ROUNDING_MODES)).toBe(true);
    for (const mode of MODES) expect(isRoundingMode(mode)).toBe(true);
    for (const other of ['CEILING', 'FLOOR', 'half_up', '', 1, null]) expect(isRoundingMode(other)).toBe(false);
  });

  it.each([
    ['2.5', ['3', '2', '3', '2']],
    ['3.5', ['4', '4', '4', '3']],
    ['-2.5', ['-3', '-2', '-3', '-2']],
    ['-3.5', ['-4', '-4', '-4', '-3']],
    ['2.4', ['2', '2', '3', '2']],
    ['2.6', ['3', '3', '3', '2']],
  ])('ARC-NUM-6 contract vector %s at scale 0 → HALF_UP, HALF_EVEN, UP, DOWN = %j', (value, expected) => {
    expect(MODES.map((mode) => atScale0(value, mode))).toEqual(expected);
    expect(MODES.map((mode) => step(value, '1', mode))).toEqual(expected);
  });

  it.each([
    ['2.500000000001', ['3', '3', '3', '2']],
    ['2.499999999999', ['2', '2', '3', '2']],
    ['-2.500000000001', ['-3', '-3', '-3', '-2']],
    ['-2.499999999999', ['-2', '-2', '-3', '-2']],
    ['0.5', ['1', '0', '1', '0']],
    ['-0.5', ['-1', '0', '-1', '0']],
    ['1.5', ['2', '2', '2', '1']],
    ['7', ['7', '7', '7', '7']],
    ['-7', ['-7', '-7', '-7', '-7']],
    ['0', ['0', '0', '0', '0']],
  ])('values just above/below ties, odd/even ties and exact integers: %s → %j', (value, expected) => {
    expect(MODES.map((mode) => atScale0(value, mode))).toEqual(expected);
  });

  it('negative values mirror positive ones for every mode', () => {
    for (const value of ['0.5', '1.5', '2.5', '2.4', '2.6', '71234.5', '0.000001']) {
      for (const mode of MODES) {
        const positive = atScale0(value, mode);
        const negative = atScale0(`-${value}`, mode);
        expect(negative, `${value} ${mode}`).toBe(positive === '0' ? '0' : `-${positive}`);
      }
    }
  });

  it('ties at a fractional scale: 0.125 and -0.125 to 2 digits', () => {
    expect(MODES.map((mode) => s(div(d('0.125'), d('1'), 2n, mode)))).toEqual(['0.13', '0.12', '0.13', '0.12']);
    expect(MODES.map((mode) => s(div(d('-0.125'), d('1'), 2n, mode)))).toEqual(['-0.13', '-0.12', '-0.13', '-0.12']);
  });
});

describe('roundToStep (ARC-NUM-7)', () => {
  it.each([
    ['5', '71235', '71235', '71230'],
    ['10', '71230', '71240', '71230'],
    ['50', '71250', '71250', '71200'],
  ])('71234 with step %s → HALF_UP %s, UP %s, DOWN %s', (stepValue, halfUp, up, down) => {
    expect(step('71234', stepValue, 'HALF_UP')).toBe(halfUp);
    expect(step('71234', stepValue, 'UP')).toBe(up);
    expect(step('71234', stepValue, 'DOWN')).toBe(down);
  });

  it('ARC-NUM-7 tie vectors: 71235/10, 71225/10, -71225/10', () => {
    expect(step('71235', '10', 'HALF_UP')).toBe('71240');
    expect(step('71235', '10', 'HALF_EVEN')).toBe('71240');
    expect(step('71225', '10', 'HALF_UP')).toBe('71230');
    expect(step('71225', '10', 'HALF_EVEN')).toBe('71220');
    expect(step('-71225', '10', 'HALF_UP')).toBe('-71230');
    expect(step('-71225', '10', 'HALF_EVEN')).toBe('-71220');
  });

  it('uses the exact quotient, never a pre-rounded one (ARC-NUM-7)', () => {
    // 101428.571428571429 / 50 = 2028.57142857142858 exactly; UP → 2029 × 50.
    expect(step('101428.571428571429', '50', 'UP')).toBe('101450');
    expect(step('101428.571428571429', '1', 'HALF_UP')).toBe('101429');
    // 0.3 / 0.2 = 1.5 exactly: a tie, resolved by the mode.
    expect(MODES.map((mode) => step('0.3', '0.2', mode))).toEqual(['0.4', '0.4', '0.4', '0.2']);
    // A value just below the tie by 1e-12 is not rounded as a tie.
    expect(step('71224.999999999999', '10', 'HALF_UP')).toBe('71220');
  });

  it('fractional steps give results with at most RATE_MAX_SCALE fractional digits', () => {
    expect(step('10.26', '0.5', 'HALF_UP')).toBe('10.5');
    expect(step('10.26', '0.5', 'DOWN')).toBe('10');
    expect(step('1.2345678', '0.000001', 'HALF_EVEN')).toBe('1.234568');
    expect(step('0.0000004', '0.000001', 'UP')).toBe('0.000001');
    expect(step('0.0000004', '0.000001', 'DOWN')).toBe('0');
  });

  it('large magnitudes stay exact', () => {
    expect(step('999999999999999.999999', '1', 'HALF_UP')).toBe('1000000000000000');
    expect(step('999999999999999.4', '1', 'HALF_EVEN')).toBe('999999999999999');
    expect(step('-999999999999999.5', '1', 'HALF_EVEN')).toBe('-1000000000000000');
    expect(step('123456789012345.678901', '0.01', 'DOWN')).toBe('123456789012345.67');
  });

  it.each(['0', '-1', '-0.5', '0.0000001', '1.1234567'])('step %s → InvalidRoundingStep (step > 0 with ≤ 6 fractional digits)', (bad) => {
    expect(() => roundToStep(d('71234'), d(bad), 'HALF_UP')).toThrow(InvalidRoundingStep);
  });

  it('a non-Decimal step raises InvalidRoundingStep; a non-Decimal value raises InvalidDecimal', () => {
    expect(() => roundToStep(d('1'), 5 as unknown as Decimal, 'UP')).toThrow(InvalidRoundingStep);
    expect(() => roundToStep(1 as unknown as Decimal, d('5'), 'UP')).toThrow(InvalidDecimal);
    const error = new InvalidRoundingStep();
    expect(error).toBeInstanceOf(CalcError);
    expect(error.code).toBe('INVALID_ROUNDING_STEP');
    expect(error.name).toBe('InvalidRoundingStep');
  });
});
