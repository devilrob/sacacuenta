/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CUP, convert, MissingRate, NonPositiveRate, toCup, UnknownCurrency, type RateInput } from '../../../src/domain/calc/conversion';
import { CalcError, InvalidDecimal, parseDecimal, serializeDecimal, type Decimal } from '../../../src/domain/calc/decimal';
import { money, type Money } from '../../../src/domain/calc/money';

/**
 * DEVELOPMENT FIXTURE VALUES — test data, NOT market data. Test-local copy of the development fixture
 * (`fixtures/rates/mock-rates.dev.json`), used as plain `{code, cupPerUnit}` input exactly as the test
 * requires; the engine never reads the fixture file or any provider.
 */
const DEV_FIXTURE_RATES: readonly RateInput[] = Object.freeze([
  { code: 'USD', cupPerUnit: '710.00' },
  { code: 'EUR', cupPerUnit: '810.00' },
  { code: 'MLC', cupPerUnit: '448.09' },
  { code: 'CAD', cupPerUnit: '467.11' },
  { code: 'MXN', cupPerUnit: '49.94' },
  { code: 'ZELLE', cupPerUnit: '696.83' },
  { code: 'CLA', cupPerUnit: '621.90' },
]);

const m = (amount: string, currency: string): Money => money(parseDecimal(amount), currency);
const s = (value: Money): [string, string] => [serializeDecimal(value.amount), value.currency];
const withRate = (code: string, cupPerUnit: string | null): RateInput[] => [...DEV_FIXTURE_RATES.filter((rate) => rate.code !== code), { code, cupPerUnit }];

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the action to throw');
}

describe('Dev-fixture constants', () => {
  it('match the development fixture exactly (test data, not market data)', () => {
    const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/rates/mock-rates.dev.json', import.meta.url), 'utf8')) as { rates: Record<string, string> };
    expect(Object.fromEntries(DEV_FIXTURE_RATES.map((rate) => [rate.code, rate.cupPerUnit]))).toEqual(fixture.rates);
  });
});

describe('toCup (ARC-CALC-4, ARC-CALC-8)', () => {
  it.each([
    ['100', 'USD', '71000'],
    ['50', 'EUR', '40500'],
    ['10', 'MLC', '4480.9'],
    ['1', 'CAD', '467.11'],
    ['1000', 'MXN', '49940'],
    ['20', 'ZELLE', '13936.6'],
    ['100', 'CLA', '62190'],
  ])('%s %s → %s CUP (vector, ARC-NUM-9)', (amount, currency, cup) => {
    expect(s(toCup(m(amount, currency), DEV_FIXTURE_RATES))).toEqual([cup, CUP]);
    expect(s(convert(m(amount, currency), CUP, DEV_FIXTURE_RATES))).toEqual([cup, CUP]);
  });

  it('CUP → CUP is the identity and needs no rate (rate(CUP) = 1)', () => {
    expect(CUP).toBe('CUP');
    expect(s(toCup(m('123.456', 'CUP'), []))).toEqual(['123.456', 'CUP']);
    expect(s(convert(m('123.456', 'CUP'), 'CUP', []))).toEqual(['123.456', 'CUP']);
    expect(s(toCup(m('0.000000000001', 'CUP'), DEV_FIXTURE_RATES))).toEqual(['0.000000000001', 'CUP']);
  });

  it('is exact: no rounding of the product (ARC-NUM-5; out of scope: rounding of results)', () => {
    expect(s(toCup(m('0.333333', 'USD'), [{ code: 'USD', cupPerUnit: '3.333333' }]))).toEqual(['1.111109888889', CUP]);
    expect(s(toCup(m('3', 'USD'), [{ code: 'USD', cupPerUnit: '0.000001' }]))).toEqual(['0.000003', CUP]);
    expect(s(toCup(m('999999999999.999999', 'USD'), [{ code: 'USD', cupPerUnit: '999999999.999999' }]))).toEqual(['999999999999998999000.000000000001', CUP]);
  });

  it('keeps the sign of negative and zero amounts', () => {
    expect(s(toCup(m('-100', 'USD'), DEV_FIXTURE_RATES))).toEqual(['-71000', CUP]);
    expect(s(toCup(m('0', 'EUR'), DEV_FIXTURE_RATES))).toEqual(['0', CUP]);
  });
});

describe('Convert via CUP (ARC-CALC-8: div(cup, rate(to), WORK_SCALE, HALF_EVEN))', () => {
  it('100 USD → EUR = 87.654320987654 (ARC-NUM-9 cross vector: 71000 ÷ 810.00 at WORK_SCALE)', () => {
    expect(s(convert(m('100', 'USD'), 'EUR', DEV_FIXTURE_RATES))).toEqual(['87.654320987654', 'EUR']);
  });

  it('1 USD → EUR = 710/810 at WORK_SCALE HALF_EVEN = 0.876543209877', () => {
    expect(s(convert(m('1', 'USD'), 'EUR', DEV_FIXTURE_RATES))).toEqual(['0.876543209877', 'EUR']);
  });

  it('CUP → target divides once at WORK_SCALE; an exact quotient carries no padding', () => {
    expect(s(convert(m('71000', 'CUP'), 'USD', DEV_FIXTURE_RATES))).toEqual(['100', 'USD']);
    expect(s(convert(m('1', 'CUP'), 'USD', DEV_FIXTURE_RATES))).toEqual(['0.001408450704', 'USD']);
    expect(s(convert(m('1', 'CUP'), 'CAD', DEV_FIXTURE_RATES))).toEqual(['0.002140823361', 'CAD']);
  });

  it('cross pairs between two non-CUP codes and the same code both go through CUP', () => {
    expect(s(convert(m('20', 'ZELLE'), 'MLC', DEV_FIXTURE_RATES))).toEqual(['31.10223392622', 'MLC']);
    expect(s(convert(m('100', 'USD'), 'USD', DEV_FIXTURE_RATES))).toEqual(['100', 'USD']);
    expect(s(convert(m('-100', 'USD'), 'EUR', DEV_FIXTURE_RATES))).toEqual(['-87.654320987654', 'EUR']);
  });

  it('only the supplied rates matter: an unavailable or malformed rate for an unrelated code does not block', () => {
    const rates = [...withRate('EUR', null).filter((rate) => rate.code !== 'MXN'), { code: 'MXN', cupPerUnit: '1e3' }];
    expect(s(convert(m('100', 'USD'), CUP, rates))).toEqual(['71000', CUP]);
    expect(s(convert(m('100', 'USD'), 'CLA', rates))).toEqual(['114.166264672777', 'CLA']);
  });
});

describe('Typed errors (ARC-CALC-5, ARC-CALC-10)', () => {
  it('MissingRate: the code is supplied but its rate is unavailable (null, ARC-RATE-9 UNAVAILABLE)', () => {
    const rates = withRate('EUR', null);
    for (const action of [() => toCup(m('1', 'EUR'), rates), () => convert(m('1', 'EUR'), CUP, rates), () => convert(m('1', 'USD'), 'EUR', rates)]) {
      const error = thrown(action);
      expect(error).toBeInstanceOf(MissingRate);
      expect(error).toBeInstanceOf(CalcError);
      expect((error as MissingRate).code).toBe('MISSING_RATE');
      expect((error as MissingRate).name).toBe('MissingRate');
      expect((error as MissingRate).currency).toBe('EUR');
    }
  });

  it.each(['0', '0.00', '0.000000', '-710', '-0.000001'])('NonPositiveRate: a supplied rate %s is rejected, never a silent zero or NaN', (rate) => {
    for (const action of [() => toCup(m('1', 'USD'), withRate('USD', rate)), () => convert(m('71000', 'CUP'), 'USD', withRate('USD', rate))]) {
      const error = thrown(action);
      expect(error).toBeInstanceOf(NonPositiveRate);
      expect((error as NonPositiveRate).code).toBe('NON_POSITIVE_RATE');
      expect((error as NonPositiveRate).name).toBe('NonPositiveRate');
      expect((error as NonPositiveRate).currency).toBe('USD');
    }
  });

  it('UnknownCurrency: a source or target code that is neither CUP nor supplied', () => {
    for (const [action, code] of [
      [() => toCup(m('1', 'GBP'), DEV_FIXTURE_RATES), 'GBP'],
      [() => convert(m('1', 'GBP'), 'USD', DEV_FIXTURE_RATES), 'GBP'],
      [() => convert(m('1', 'USD'), 'GBP', DEV_FIXTURE_RATES), 'GBP'],
      [() => convert(m('1', 'CUP'), 'usd', DEV_FIXTURE_RATES), 'usd'],
      [() => convert(m('1', 'CUP'), '', DEV_FIXTURE_RATES), ''],
      [() => toCup(m('1', 'USD'), []), 'USD'],
    ] as const) {
      const error = thrown(action);
      expect(error).toBeInstanceOf(UnknownCurrency);
      expect((error as UnknownCurrency).code).toBe('UNKNOWN_CURRENCY');
      expect((error as UnknownCurrency).name).toBe('UnknownCurrency');
      expect((error as UnknownCurrency).currency).toBe(code);
    }
    const nonString = thrown(() => convert(m('1', 'USD'), 840 as unknown as string, DEV_FIXTURE_RATES));
    expect(nonString).toBeInstanceOf(UnknownCurrency);
    expect((nonString as UnknownCurrency).currency).toBe('840');
  });

  it('the three errors are distinct, and the source currency is resolved before the target', () => {
    expect(thrown(() => convert(m('1', 'GBP'), 'EUR', withRate('EUR', null)))).toBeInstanceOf(UnknownCurrency);
    expect(thrown(() => convert(m('1', 'EUR'), 'USD', [...withRate('EUR', null).filter((rate) => rate.code !== 'USD'), { code: 'USD', cupPerUnit: '0' }]))).toBeInstanceOf(MissingRate);
    expect(thrown(() => convert(m('1', 'USD'), 'EUR', [...withRate('USD', '0').filter((rate) => rate.code !== 'EUR')]))).toBeInstanceOf(NonPositiveRate);
    expect(new MissingRate('X')).not.toBeInstanceOf(UnknownCurrency);
    expect(new UnknownCurrency('X')).not.toBeInstanceOf(NonPositiveRate);
  });

  it('a malformed rate string for a used code raises InvalidDecimal (ARC-NUM-3), never a float fallback', () => {
    for (const rate of ['1e3', '710,00', ' 710', 'NaN', '0x10', '']) {
      expect(() => toCup(m('1', 'USD'), withRate('USD', rate)), rate).toThrow(InvalidDecimal);
    }
  });
});

describe('Input validation (programming errors)', () => {
  it.each([
    ['rates not an array', { USD: '710.00' }],
    ['entry null', [null]],
    ['entry not an object', ['USD']],
    ['code not a string', [{ code: 840, cupPerUnit: '710.00' }]],
    ['rate as a JS number (ARC-NUM-1)', [{ code: 'USD', cupPerUnit: 710 }]],
    ['rate missing', [{ code: 'USD' }]],
    ['duplicate code', [{ code: 'USD', cupPerUnit: '710.00' }, { code: 'USD', cupPerUnit: '711.00' }]],
    ['a CUP entry (the base takes no rate)', [{ code: 'CUP', cupPerUnit: '1' }]],
  ])('%s → TypeError', (_label, rates) => {
    expect(() => toCup(m('1', 'CUP'), rates as unknown as RateInput[])).toThrow(TypeError);
    expect(() => convert(m('1', 'CUP'), CUP, rates as unknown as RateInput[])).toThrow(TypeError);
  });

  it('the money argument must be a valid Money (Decimal amount, upper-case code)', () => {
    expect(() => toCup({ amount: 100 as unknown as Decimal, currency: 'USD' }, DEV_FIXTURE_RATES)).toThrow(InvalidDecimal);
    expect(() => convert({ amount: parseDecimal('1'), currency: 'usd' }, CUP, DEV_FIXTURE_RATES)).toThrow(TypeError);
  });
});

describe('Determinism and purity (ARC-CALC-1)', () => {
  it('identical inputs give identical canonical results across repeated runs and any rate order', () => {
    const cases: [Money, string][] = [
      [m('100', 'USD'), 'EUR'],
      [m('20', 'ZELLE'), 'MLC'],
      [m('1', 'CUP'), 'CAD'],
      [m('-3.5', 'CLA'), 'MXN'],
    ];
    const reversed = [...DEV_FIXTURE_RATES].reverse();
    for (const [value, to] of cases) {
      const first = JSON.stringify(convert(value, to, DEV_FIXTURE_RATES));
      const firstCup = JSON.stringify(toCup(value, DEV_FIXTURE_RATES));
      for (let run = 0; run < 50; run += 1) {
        expect(JSON.stringify(convert(value, to, DEV_FIXTURE_RATES))).toBe(first);
        expect(JSON.stringify(toCup(value, DEV_FIXTURE_RATES))).toBe(firstCup);
      }
      expect(JSON.stringify(convert(value, to, reversed))).toBe(first);
    }
    expect(JSON.stringify(convert(m('100', 'USD'), 'EUR', DEV_FIXTURE_RATES))).toBe('{"amount":"87.654320987654","currency":"EUR"}');
  });

  it('conversion.ts imports only the calc primitives: no provider, rates-domain, I/O or config module (rates are plain input)', () => {
    const text = readFileSync(new URL('../../../src/domain/calc/conversion.ts', import.meta.url), 'utf8');
    const source = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const imports = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1] ?? match[2] ?? match[3]);
    expect(imports.sort()).toEqual(['./decimal', './money']);
    expect(source).not.toMatch(/process\.|Date\.now|new Date|Math\.random|fetch\(|domain\/rates|providers/);
  });

  it('returns a new frozen Money and never mutates its inputs', () => {
    const input = m('100', 'USD');
    const rates = DEV_FIXTURE_RATES.map((rate) => Object.freeze({ ...rate }));
    const before = JSON.stringify(rates);
    const result = convert(input, 'EUR', rates);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result).not.toBe(input);
    expect(JSON.stringify(rates)).toBe(before);
    expect(s(input)).toEqual(['100', 'USD']);
  });
});
