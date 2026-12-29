/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { ProviderInvalidResponse } from '../../../src/domain/rates/errors';
import { JsonNumber, exactRate, parseCurrentRates, readAnswerText } from '../../../src/server/providers/eltoque';
import { NOW, answer, fixtureJson, rate } from './helpers';

/** As in the client: always from the text of the answer. */
const parse = (body: unknown, receivedAt = NOW) => parseCurrentRates(readAnswerText(JSON.stringify(body), () => false), receivedAt);
const values = (body: unknown) => Object.fromEntries(parse(body).instruments.map((instrument) => [instrument.code, instrument.cupPerUnit]));

/** An answer given at a Havana civil time, received at `receivedAt`. */
const at = (fecha: string, hora: string, receivedAt: string, hasta = `${fecha} ${hora}`) => parse(answer(undefined, { fecha, hora, ventana: { desde: '', hasta } }), new Date(receivedAt)).observedAt;

describe('reading of GET /v2/tasas', () => {
  it('reads every kind of instrument, keeps the published numbers and never gives a cryptocurrency a value', () => {
    const result = parse(fixtureJson('success.synthetic.json'));
    expect(result).toMatchObject({ observedAt: '2026-07-20T20:12:00.000Z', receivedAt: NOW.toISOString(), rejectedCodes: [], unidentified: 0 });
    expect(result.instruments.map(({ code, kind, cupPerUnit, calculation }) => [code, kind, cupPerUnit, calculation])).toEqual([
      ['USD', 'CURRENCY', '111', 'MEDIAN'],
      ['EUR', 'CURRENCY', '122.5', 'MEDIAN'],
      ['CAD', 'CURRENCY', '88.25', 'EMA'],
      ['MXN', 'CURRENCY', '6.5', 'EMA'],
      ['ZELLE', 'PAYMENT_METHOD', '109', 'MEDIAN'],
      ['CLA', 'PAYMENT_METHOD', '105.75', 'MEDIAN'],
      ['BTC', 'CRYPTO', null, 'MEDIAN'],
      ['TRX', 'CRYPTO', null, 'MEDIAN'],
      ['USDT_TRC20', 'CRYPTO', null, 'MEDIAN'],
    ]);
  });

  it('accepts what the API may add: unknown fields, codes, types and calculations', () => {
    const result = parse(answer([rate('USD', 111, { futuro: true }), rate('GBP', 130), rate('XYZ', 5, { tipo: 'bono' }), rate('EUR', 120, { calculo: 'otro' })], { version: '2.1' }));
    expect(result.instruments.map(({ code, kind, cupPerUnit, calculation }) => [code, kind, cupPerUnit, calculation])).toEqual([
      ['USD', 'CURRENCY', '111', 'MEDIAN'],
      ['GBP', 'CURRENCY', '130', 'MEDIAN'],
      ['XYZ', 'OTHER', null, 'MEDIAN'],
      ['EUR', 'CURRENCY', '120', null],
    ]);
  });

  it.each([['null', null], ['text', '122'], ['zero', 0], ['negative', -1], ['too many decimals', 1.1234567], ['too large', 1e10], ['missing', undefined]])(
    'a malformed value is reported and skipped, and the others are kept: %s',
    (_name, valor) => {
      const result = parse(answer([rate('USD', 111), rate('EUR', valor)]));
      expect(result.instruments.map((instrument) => instrument.code)).toEqual(['USD']);
      expect(result).toMatchObject({ rejectedCodes: ['EUR'], unidentified: 0 });
    },
  );

  it('entries without a readable code are counted, and CUP is never quoted against itself', () => {
    expect(parse(answer([rate('USD', 111), null, 'EUR', rate('', 1), rate('usd', 1), rate('CUP', 1), { valor: 3 }]))).toMatchObject({ unidentified: 6, rejectedCodes: [] });
  });

  it('a repeated code is a contradiction: neither value is used', () => {
    const result = parse(answer([rate('USD', 111), rate('EUR', 120), rate('EUR', 90), rate('EUR', 91)]));
    expect(result.instruments.map((instrument) => instrument.code)).toEqual(['USD']);
    expect(result.rejectedCodes).toEqual(['EUR']);
    expect(result).toMatchObject({ received: 4, repeated: 3 });
  });

  it('a usable type with a code the rate tables cannot hold is listed without a value', () => {
    expect(values(answer([rate('USD', 111), rate('LARGO_CODE', 5)]))).toEqual({ USD: '111', LARGO_CODE: null });
  });

  it('a name that is missing, too long or has invisible characters is replaced by the code', () => {
    const names = [undefined, '', 'x'.repeat(81), 'Dólar\u202e', 'Dólar\u0000', 7];
    for (const nombre of names) expect(parse(answer([rate('USD', 111, { nombre })])).instruments[0]?.name).toBe('USD');
    expect(parse(answer([rate('USD', 111, { nombre: ' <b>Dólar</b> ' })])).instruments[0]?.name).toBe('<b>Dólar</b>'); // shown as text, never as HTML
  });

  it.each([
    ['null', null], ['an array', []], ['no rates', answer(undefined, { tasas: undefined })], ['rates that are not a list', fixtureJson('malformed.synthetic.json')],
    ['an empty list', answer([])], ['only cryptocurrencies', answer([rate('BTC', 1, { tipo: 'cripto' })])], ['only malformed rates', answer([rate('USD', 'x')])],
    ['too many entries', answer(Array.from({ length: 501 }, () => rate('USD', 1)))],
    ['no date', answer(undefined, { fecha: undefined })], ['no time', answer(undefined, { hora: undefined })], ['an impossible date', answer(undefined, { fecha: '2026-02-31' })],
    ['an impossible time', answer(undefined, { hora: '24:00:00' })], ['another time zone', answer(undefined, { zona_horaria: 'UTC' })],
    ['a window that is not an object', answer(undefined, { ventana: 'hoy' })], ['a window with another format', answer(undefined, { ventana: { hasta: '2026-07-20T16:12:00Z' } })],
    ['a window that ends after the answer', answer(undefined, { ventana: { hasta: '2026-07-20 18:00:00' } })],
    ['the v1 shape', { date: '2026-07-20', hour: 16, minutes: 12, seconds: 34, tasas: { USD: 111 } }],
  ])('rejects the whole answer: %s', (_name, body) => {
    expect(() => parse(body)).toThrow(ProviderInvalidResponse);
  });

  it('error messages are constant: nothing of the answer is echoed', () => {
    for (const body of [answer([rate('CANARY', 'canary')]), answer(undefined, { fecha: 'canary' }), answer(undefined, { fecha: '2027-01-01' })]) {
      try {
        parse(body);
        expect.unreachable();
      } catch (error) {
        expect(String((error as Error).message)).toMatch(/^Rate provider (returned an invalid response|answer is dated in the future)$/);
      }
    }
  });

  it('converts JSON numbers to decimal text exactly, or not at all', () => {
    const exact = (source: string) => exactRate(new JsonNumber(source));
    expect(['501', '0.1', '350.25', '0.000001', '123456789.123456'].map(exact)).toEqual(['501', '0.1', '350.25', '0.000001', '123456789.123456']);
    expect(['500.0', '500.00000000', '5e2', '5E+2', '50000e-2', '0.5e3', '1e-6', '350.2500'].map(exact)).toEqual(['500', '500', '500', '500', '500', '500', '0.000001', '350.25']); // the same exact value
    for (const source of ['500.00000000000001', '499.99999999999999999', '0.30000000000000004', '1e-7', '1.0000001', '1e21', '1234567890', '123456789.1234567', '0', '0.0', '-0', '-5', '1e999999999', '1e-999999999', '']) expect(exact(source), source).toBeNull();
    for (const value of [501, NaN, '5', null, undefined]) expect(exactRate(value)).toBeNull(); // a number already parsed has lost its digits
  });
});

describe('the time of the data (America/Havana, real daylight-saving rules)', () => {
  it('uses the end of the 24 h window, or the answer time when there is no window', () => {
    expect(at('2026-07-20', '16:12:34', '2026-07-20T20:12:40Z', '2026-07-20 16:10:00')).toBe('2026-07-20T20:10:00.000Z');
    expect(parse(answer(undefined, { ventana: undefined })).observedAt).toBe('2026-07-20T20:12:34.000Z');
    expect(parse(answer(undefined, { zona_horaria: undefined })).observedAt).toBe('2026-07-20T20:12:00.000Z');
  });

  it('winter is UTC-5, summer UTC-4, and the UTC day can differ', () => {
    expect(at('2026-01-15', '12:00:00', '2026-01-15T17:00:05Z')).toBe('2026-01-15T17:00:00.000Z');
    expect(at('2026-07-20', '22:00:00', '2026-07-21T02:00:05Z')).toBe('2026-07-21T02:00:00.000Z');
  });

  it('accepts up to 2 minutes ahead of this clock, and beyond that says the clock is wrong', () => {
    expect(at('2026-07-20', '16:12:34', '2026-07-20T20:10:34Z')).toBe('2026-07-20T20:12:34.000Z');
    const early = () => at('2026-07-20', '16:12:34', '2026-07-20T20:10:33Z');
    expect(early).toThrow(ProviderInvalidResponse);
    expect(early).toThrow(expect.objectContaining({ reason: 'CLOCK' }));
  });

  it('accepts an answer older than this clock and keeps its own date', () => {
    expect(at('2026-07-20', '16:12:34', '2026-07-22T00:00:00Z')).toBe('2026-07-20T20:12:34.000Z');
  });

  it('the hour that does not exist in spring is rejected', () => {
    expect(() => at('2026-03-08', '00:30:00', '2026-03-08T05:30:05Z')).toThrow(ProviderInvalidResponse);
    expect(at('2026-03-08', '01:00:00', '2026-03-08T05:00:05Z')).toBe('2026-03-08T05:00:00.000Z');
  });

  it('the hour that repeats in autumn is the one next to this clock, and is rejected when neither is', () => {
    expect(at('2026-11-01', '00:30:00', '2026-11-01T04:30:05Z')).toBe('2026-11-01T04:30:00.000Z');
    expect(at('2026-11-01', '00:30:00', '2026-11-01T05:30:05Z')).toBe('2026-11-01T05:30:00.000Z');
    expect(() => at('2026-11-01', '00:30:00', '2026-11-01T09:00:00Z')).toThrow(ProviderInvalidResponse);
  });

  it.each(['UTC', 'Asia/Tokyo', 'America/Los_Angeles'])('does not depend on the time zone of the process (%s)', (TZ) => {
    const previous = process.env['TZ'];
    try {
      process.env['TZ'] = TZ;
      expect(at('2026-07-20', '16:12:34', '2026-07-20T20:12:40Z')).toBe('2026-07-20T20:12:34.000Z');
    } finally {
      if (previous === undefined) delete process.env['TZ'];
      else process.env['TZ'] = previous;
    }
  });
});
