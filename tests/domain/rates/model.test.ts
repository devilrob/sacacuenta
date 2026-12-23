/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { CURRENCIES, isCurrencyCode, isQuotableCurrency } from '../../../src/domain/rates/currencies';
import { RateValidationError, validateRateQuote, validateRateSet, type RateQuote } from '../../../src/domain/rates/model';

const typeCheckedRate: RateQuote['cupPerUnit'] = '710.00';
// @ts-expect-error ARC-RATE-2 / ARC-NUM-1: rate fields accept strings, never numbers.
const numericRate: RateQuote['cupPerUnit'] = 710;
void typeCheckedRate;
void numericRate;

const timestamp = '2026-09-21T20:00:00.000Z';
const quote = (cupPerUnit: string, code: RateQuote['code'] = 'USD'): RateQuote => ({ code, cupPerUnit, observedAt: timestamp, fetchedAt: timestamp, source: 'test', isMock: true });

describe('Currency registry (ARC-ENT-4)', () => {
  it('contains the project-resolved codes and makes only CUP non-quotable', () => {
    expect(CURRENCIES.map((currency) => currency.code)).toEqual(['CUP', 'USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']);
    expect(CURRENCIES.filter((currency) => !currency.quotable).map((currency) => currency.code)).toEqual(['CUP']);
    expect(isCurrencyCode('USD')).toBe(true);
    expect(isCurrencyCode('UNKNOWN')).toBe(false);
    expect(isQuotableCurrency('CUP')).toBe(false);
  });
});

describe('Normalized RateQuote and RateSet (ARC-RATE-2, ARC-NUM-3)', () => {
  it.each(['0.000001', '0.1', '1', '1.0', '49.94', '710.00', '999999999.999999'])('preserves a valid positive decimal string %s', (cupPerUnit) => {
    expect(validateRateQuote(quote(cupPerUnit)).cupPerUnit).toBe(cupPerUnit);
  });

  it.each(['0', '0.0', '0.00', '0.00000', '0.000000'])('rejects every syntactically valid zero representation %s', (cupPerUnit) => {
    expect(() => validateRateQuote(quote(cupPerUnit))).toThrow(RateValidationError);
  });

  it.each(['-1', '-0', '+1', '.5', '1.', '01', '00.1', '1e3', 'NaN', 'Infinity', '710,00', '1_000', '', ' 710', '710 ', '1000000000', '1.1234567', '0.0000001', '１２'])('rejects invalid rate text %s', (cupPerUnit) => {
    expect(() => validateRateQuote(quote(cupPerUnit))).toThrow(RateValidationError);
  });

  it.each([
    ['number', 710],
    ['fractional number', 0.5],
    ['zero number', 0],
    ['bigint', 5n],
    ['boxed Number', new Number(710)],
    ['boxed String', new String('710')],
    ['array', [710]],
    ['custom toString object', { toString: () => '710' }],
    ['boolean', true],
    ['null', null],
    ['undefined', undefined],
  ])('rejects non-string runtime cupPerUnit values: %s', (_kind, cupPerUnit) => {
    const runtimeQuote = { ...quote('710'), cupPerUnit } as unknown as RateQuote;
    expect(() => validateRateQuote(runtimeQuote)).toThrow(RateValidationError);
  });

  it('rejects invalid quote fields and nested invalid RateSet quotes (ARC-RATE-2)', () => {
    expect(() => validateRateQuote({ ...quote('710'), code: 'CUP' })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), code: 'ABC' as RateQuote['code'] })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), code: 'usd' as RateQuote['code'] })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), observedAt: '2026-09-21T20:00:00Z' })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), fetchedAt: '2026-09-21T20:00:00Z' })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), source: 710 as unknown as string })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), source: '' })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), isMock: 'true' as unknown as boolean })).toThrow(RateValidationError);
    expect(() => validateRateQuote({ ...quote('710'), sourceRef: 710 as unknown as string })).toThrow(RateValidationError);
    expect(() => validateRateSet({ quotes: [quote('710', 'USD'), quote('810', 'USD')] })).toThrow(RateValidationError);
    expect(() => validateRateSet({ quotes: [quote('0.00', 'USD')] })).toThrow(RateValidationError);
    expect(validateRateSet({ quotes: [quote('710', 'USD'), quote('810', 'EUR')] }).quotes).toHaveLength(2);
    expect(validateRateQuote({ ...quote('710'), sourceRef: 'fixture.json' }).sourceRef).toBe('fixture.json');
  });
});
