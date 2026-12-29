/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { InvalidDecimal, parseDecimal, serializeDecimal, type Decimal } from '../../../src/domain/calc/decimal';
import { money } from '../../../src/domain/calc/money';

describe('Money {amount: Decimal, currency}', () => {
  it('pairs an exact Decimal amount with a currency code and is immutable', () => {
    const value = money(parseDecimal('100.50'), 'USD');
    expect(serializeDecimal(value.amount)).toBe('100.5');
    expect(value.currency).toBe('USD');
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.keys(value).sort()).toEqual(['amount', 'currency']);
    expect(JSON.stringify(value)).toBe('{"amount":"100.5","currency":"USD"}');
  });

  it.each(['CUP', 'USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA'])('accepts the registry code %s', (code) => {
    expect(money(parseDecimal('1'), code).currency).toBe(code);
  });

  it('allows zero and negative amounts (deltas); it performs no conversion or validation of rates', () => {
    expect(serializeDecimal(money(parseDecimal('0'), 'CUP').amount)).toBe('0');
    expect(serializeDecimal(money(parseDecimal('-2000'), 'CUP').amount)).toBe('-2000');
  });

  it('rejects a non-Decimal amount with InvalidDecimal, including a JS number or decimal string (ARC-NUM-1)', () => {
    for (const amount of [100, '100', 100n, null, { unscaled: 100n, scale: 0n }]) {
      expect(() => money(amount as unknown as Decimal, 'USD')).toThrow(InvalidDecimal);
    }
  });

  it.each(['USD2', 'A1B2C3D4'])('accepts %j, a code that the catalog lets an administrator activate', (code) => {
    expect(money(parseDecimal('1'), code).currency).toBe(code);
  });

  it.each(['A1B2C3D45', '2USD'])('rejects %j, which the catalog never accepts', (code) => {
    expect(() => money(parseDecimal('1'), code)).toThrow(TypeError);
  });

  it.each(['', 'usd', ' USD', 'US D', 'US$', 'U1', 1, null])('rejects the malformed currency %j with TypeError', (currency) => {
    expect(() => money(parseDecimal('1'), currency as unknown as string)).toThrow(TypeError);
  });
});
