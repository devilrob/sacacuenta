/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { convertAmount, formatResult, initialConversion, swapped } from '../../../src/app/calculator/conversion';
import { EXTRA_NUMBERS, initialForm, MAX_EXTRAS, needsOwnRate, OWN_RATE_SOURCE, quickCalculate, withOwnRate, type CalculatorRate } from '../../../src/app/calculator/logic';
import { serializeDecimal } from '../../../src/domain/calc';
import { getDictionary } from '../../../src/i18n';
import { formatAmount, formatConverted, formatDecimalText, formatSignedAmount, formatWhole } from '../../../src/i18n/number';
import { rateAttribution, rateNotices, rateOrigin, rateTag, sourceText } from '../../../src/ui/rates/model';

/** What 1.1.0 adds around the engine for the public screens: the reader's own rate, the converter, how numbers are written and how a rate is told. */

const d = getDictionary();
const rate = (code: string, cupPerUnit: string | null, status: CalculatorRate['status'], patch: Partial<CalculatorRate> = {}): CalculatorRate => ({ code, cupPerUnit, status, ageSeconds: cupPerUnit === null ? null : 120, source: cupPerUnit === null ? null : 'eltoque', isMock: false, isFallback: false, ...patch });
const RATES = [rate('USD', '665', 'FRESH'), rate('EUR', '770', 'STALE'), rate('MLC', '400', 'EXPIRED'), rate('CAD', null, 'UNAVAILABLE')];

describe('the rate that the reader writes', () => {
  it('is only for a currency without a usable rate', () => {
    expect(['USD', 'EUR', 'CUP', 'MLC', 'CAD', 'GBP'].map((code) => needsOwnRate(code, RATES))).toEqual([false, false, false, true, true, true]);
    for (const code of ['USD', 'EUR', 'CUP']) expect(withOwnRate(code, '1', RATES)).toEqual({ rates: RATES, error: null });
  });

  it.each(['MLC', 'CAD', 'GBP'])('replaces what there was for %s, is told as theirs and attributed to nobody', (code) => {
    const { rates, error } = withOwnRate(code, ' 430,5 ', RATES);
    expect(error).toBeNull();
    const own = rates.filter((item) => item.code === code);
    expect(own).toEqual([{ code, cupPerUnit: '430.5', status: 'FRESH', ageSeconds: null, source: OWN_RATE_SOURCE, isMock: false, isFallback: false }]);
    expect(rates.filter((item) => item.code !== code)).toEqual(RATES.filter((item) => item.code !== code));
    expect(rateAttribution(OWN_RATE_SOURCE, false, d)).toBeNull();
    expect(sourceText(own[0]!, d.rateSource)).toBe(d.rateSource.user);
  });

  it.each([['', null], ['  ', null], ['0', 'ratePositive'], ['0,000', 'ratePositive'], ['-5', 'number'], ['1.234,5', 'number'], ['4e2', 'number'], ['abc', 'number'], ['1234567890', 'number'], ['1,1234567', 'number']])('%j is not a rate (%s)', (text, error) => {
    expect(withOwnRate('CAD', text, RATES)).toEqual({ rates: RATES, error });
  });

  it('gives the price through the engine; without it, the missing rate is told even before an amount', () => {
    const form = { ...initialForm('CAD'), marginPercent: '30' };
    expect(quickCalculate(form, '', RATES).outcome).toMatchObject({ kind: 'unavailable', codes: ['CAD'] });
    expect(quickCalculate({ ...form, currency: 'MLC' }, '', RATES).outcome).toMatchObject({ kind: 'expired', codes: ['MLC'] });
    expect(quickCalculate(form, '430', RATES).outcome.kind).toBe('incomplete');
    const { outcome } = quickCalculate({ ...form, amount: '2' }, '430', RATES);
    expect(outcome.kind === 'ok' && serializeDecimal(outcome.valuation.price.price)).toBe('1118');
  });

  it('never lets an expired value into the calculation', () => {
    const { outcome } = quickCalculate({ ...initialForm('MLC'), marginPercent: '30', amount: '1' }, '0', RATES);
    expect(outcome.kind).toBe('expired');
  });

  it('extras are numbered up to the limit', () => {
    expect(EXTRA_NUMBERS.length).toBe(MAX_EXTRAS);
    expect(EXTRA_NUMBERS).toEqual(Array.from({ length: MAX_EXTRAS }, (_, index) => `${index + 1}`));
  });
});

describe('the converter', () => {
  const convert = (amount: string, from: string, to: string) => convertAmount({ amount, from, to }, RATES);
  const result = (amount: string, from: string, to: string) => {
    const outcome = convert(amount, from, to);
    return outcome.kind === 'ok' ? formatResult(outcome.result) : outcome.kind;
  };

  it('to CUP, from CUP, between two currencies and to itself', () => {
    expect(result('100', 'USD', 'CUP')).toBe('66.500');
    expect(result('66500', 'CUP', 'USD')).toBe('100');
    expect(result('100', 'EUR', 'USD')).toBe('115,79');
    expect(result('1', 'CUP', 'USD')).toBe('0,0015');
    expect(result('12,5', 'USD', 'USD')).toBe('12,50');
    expect(result('7', 'CUP', 'CUP')).toBe('7');
  });

  it('shows each rate it used, once', () => {
    const codes = (from: string, to: string) => {
      const outcome = convert('1', from, to);
      return outcome.kind === 'ok' ? outcome.rates.map(({ code }) => code) : outcome.kind;
    };
    expect(codes('EUR', 'USD')).toEqual(['EUR', 'USD']);
    expect(codes('USD', 'USD')).toEqual(['USD']);
    expect(codes('CUP', 'CUP')).toEqual([]);
  });

  it('an expired or missing rate, on either side, gives no result', () => {
    expect(convert('1', 'MLC', 'CUP')).toMatchObject({ kind: 'missing', code: 'MLC', expired: true });
    expect(convert('1', 'CUP', 'CAD')).toMatchObject({ kind: 'missing', code: 'CAD', expired: false });
    expect(convert('', 'CAD', 'CUP').kind).toBe('missing');
    expect(convertAmount({ amount: '1', from: 'USD', to: 'CUP' }, []).kind).toBe('missing');
  });

  it('asks for an amount, or for a valid one', () => {
    expect(convert(' ', 'USD', 'CUP').kind).toBe('incomplete');
    for (const [text, error] of [['0', 'amountPositive'], ['-1', 'number'], ['1.000,5', 'number'], ['x', 'number']]) expect(convert(text!, 'USD', 'CUP'), text).toEqual({ kind: 'invalid', error });
  });

  it('starts with 100 of the first currency; swapping keeps the amount', () => {
    expect(initialConversion('USD')).toEqual({ amount: '100', from: 'USD', to: 'CUP' });
    expect(swapped(initialConversion('USD'))).toEqual({ amount: '100', from: 'CUP', to: 'USD' });
  });
});

describe('how numbers are written', () => {
  it('two decimals or none, always with the thousands point', () => {
    expect([1250, 8312.5, 999.999, 0, 1000000].map(formatAmount)).toEqual(['1.250', '8.312,50', '1.000', '0', '1.000.000']);
    expect([5, -5.25, 0].map(formatSignedAmount)).toEqual(['+5', '-5,25', '0']);
    expect([0.0015037, 0.5, 1, 1.005].map(formatConverted)).toEqual(['0,0015', '0,5', '1', '1,01']);
    expect([22.5, -7.4, 0.4].map(formatWhole)).toEqual(['23', '7', '0']);
  });

  it('a decimal text keeps every digit that says something', () => {
    expect(['665', '665.00', '705.5', '1234567.123456', '0.05', '-1234.5'].map(formatDecimalText)).toEqual(['665', '665', '705,50', '1.234.567,123456', '0,05', '-1.234,50']);
  });
});

describe('how a rate is told', () => {
  it('the state and the age together; a manual rate says when it was put', () => {
    const tag = (patch: Partial<CalculatorRate>) => rateTag(rate('USD', '665', 'FRESH', patch), d);
    expect(tag({})).toEqual({ status: 'FRESH', tone: 'ok', text: 'Al día, hace 2 min' });
    expect(tag({ status: 'STALE' })).toMatchObject({ tone: 'warn', text: 'Desactualizada, hace 2 min' });
    expect(tag({ status: 'EXPIRED' }).tone).toBe('bad');
    expect(tag({ source: 'manual' })).toEqual({ status: 'FRESH', tone: 'neutral', text: 'Puesta hace 2 min' });
    expect(tag({ source: 'manual', status: 'STALE', freshness: 'FRESH', isFallback: true })).toEqual({ status: 'FRESH', tone: 'warn', text: 'Puesta hace 2 min' });
    // The last known value of the provider is never shown as recent, whatever its age.
    expect(tag({ status: 'STALE', freshness: 'FRESH', isFallback: true }).status).toBe('STALE');
    expect(rateTag(rate('CAD', null, 'UNAVAILABLE'), d)).toEqual({ status: 'UNAVAILABLE', tone: 'bad', text: d.rateStatus.UNAVAILABLE });
  });

  it('a manual backup says so and names nobody; a provider keeps its attribution as last known value', () => {
    expect(rateOrigin(rate('USD', '1', 'STALE', { source: 'manual', isFallback: true }), d)).toEqual({ attribution: null, source: d.rateFallback.manual, note: null });
    expect(rateOrigin(rate('USD', '1', 'STALE', { isFallback: true }), d)).toMatchObject({ attribution: { name: 'elTOQUE' }, source: null, note: d.rates.fallback });
    expect(rateOrigin(rate('USD', '1', 'FRESH', { isMock: true }), d)).toEqual({ attribution: null, source: d.rateSource.mock, note: null });
  });

  it('the notices name the currencies of each kind, and nothing when all is well', () => {
    expect(rateNotices([RATES[0]!], d)).toEqual([]);
    expect(rateNotices([], d)).toEqual([d.rates.noticeNone]);
    expect(rateNotices([RATES[3]!], d)).toEqual([d.rates.noticeNone]);
    // The rates of a few products cannot say that the site has none.
    expect(rateNotices([], d, true)).toEqual([]);
    expect(rateNotices([RATES[3]!, RATES[1]!], d, true)).toEqual([d.rates.noticeStale.replace('{0}', 'EUR')]);
    const backup = rate('MXN', '36', 'STALE', { source: 'manual', isFallback: true });
    expect(rateNotices([...RATES, backup], d)).toEqual([d.rates.noticeStale.replace('{0}', 'EUR'), d.rates.noticeBackup.replace('{0}', 'MXN'), d.rates.noticeExpired.replace('{0}', 'MLC')]);
  });
});
