/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { parseDecimal, serializeDecimal, stockTotals } from '../../../src/domain/calc';

const line = (unitCostCup: string, price: string, quantity: bigint) => ({ unitCostCup: parseDecimal(unitCostCup), price: parseDecimal(price), quantity });
const totals = (...lines: ReturnType<typeof line>[]) => Object.fromEntries(Object.entries(stockTotals(lines)).map(([key, value]) => [key, serializeDecimal(value)]));

describe('stockTotals', () => {
  it('adds the exact figures, never the ones rounded to be shown', () => {
    // Shown with two decimals each line would be 0,33 and the sum 0,99.
    expect(totals(line('0.333333333333', '0.335', 1n), line('0.333333333333', '0.335', 1n), line('0.333333333333', '0.335', 1n))).toEqual({ costCup: '0.999999999999', saleCup: '1.005', profitCup: '0.005000000001' });
    expect(totals(line('0.1', '0.2', 3n), line('1250', '1625', 1_000_000n))).toEqual({ costCup: '1250000000.3', saleCup: '1625000000.6', profitCup: '375000000.3' });
  });

  it('nothing is worth zero, no units add nothing, and a loss is negative', () => {
    expect(totals()).toEqual({ costCup: '0', saleCup: '0', profitCup: '0' });
    expect(totals(line('10', '20', 0n))).toEqual({ costCup: '0', saleCup: '0', profitCup: '0' });
    expect(totals(line('10', '9', 2n))).toEqual({ costCup: '20', saleCup: '18', profitCup: '-2' });
  });

  it('refuses a quantity that is not a whole number of units', () => {
    expect(() => stockTotals([line('1', '1', -1n)])).toThrow(TypeError);
    expect(() => stockTotals([{ ...line('1', '1', 1n), quantity: 1 as never }])).toThrow(TypeError);
  });
});
