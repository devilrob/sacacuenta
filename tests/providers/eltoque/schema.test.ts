/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { ProviderInvalidResponse } from '../../../src/domain/rates/errors';
import { RATE_PROVIDER_KINDS } from '../../../src/domain/rates/provider';
import { ELTOQUE_MAPPED_CODES, decimalStringFromNumber, parseEltoqueBody, toQuotes } from '../../../src/server/providers/eltoque';
import { NOW, fixtureJson } from './helpers';

const base = { date: '2026-07-20', hour: 16, minutes: 12, seconds: 34 };
const ok = (tasas: unknown, extra: Record<string, unknown> = {}) => ({ ...base, tasas, ...extra });

describe('elTOQUE body schema (contract sections 4, 5, 12; ARC-RATE-2, ARC-NUM-3)', () => {
  it('pins the admitted provider kind (PIN-1) and keeps mock / manual', () => {
    expect([...RATE_PROVIDER_KINDS]).toEqual(['mock', 'manual', 'eltoque']);
  });

  it('maps only the evidence-supported keys USD and MLC (contract section 5)', () => {
    expect([...ELTOQUE_MAPPED_CODES]).toEqual(['USD', 'MLC']);
    const snapshot = parseEltoqueBody(fixtureJson('success.synthetic.json'), NOW);
    expect([...snapshot.rates]).toEqual([['USD', '111'], ['MLC', '222.22']]);
    const quotes = toQuotes(snapshot, NOW);
    expect(quotes).toEqual([
      { code: 'USD', cupPerUnit: '111', observedAt: '2026-07-20T20:12:34.000Z', fetchedAt: NOW.toISOString(), source: 'eltoque', isMock: false },
      { code: 'MLC', cupPerUnit: '222.22', observedAt: '2026-07-20T20:12:34.000Z', fetchedAt: NOW.toISOString(), source: 'eltoque', isMock: false },
    ]);
  });

  it('never maps ECU, USDT_TRC20, TRX, BTC and never infers ZELLE, CLA, EUR, CAD or MXN', () => {
    const snapshot = parseEltoqueBody(ok({ USD: 111.5, ECU: 333, USDT_TRC20: 555.55, TRX: 44.44, BTC: 666.66, ZELLE: 1, CLA: 2, EUR: 3, CAD: 4, MXN: 5 }), NOW);
    expect([...snapshot.rates.keys()]).toEqual(['USD']);
    for (const only of ['ECU', 'USDT_TRC20', 'TRX', 'BTC', 'ZELLE', 'CLA', 'EUR', 'CAD', 'MXN']) {
      expect(() => parseEltoqueBody(ok({ [only]: 100 }), NOW), only).toThrow(ProviderInvalidResponse);
    }
  });

  it('accepts the synthetic partial fixture (a subset of keys) and rejects the malformed one', () => {
    expect([...parseEltoqueBody(fixtureJson('partial.synthetic.json'), NOW).rates.keys()]).toEqual(['USD', 'MLC']);
    expect(() => parseEltoqueBody(fixtureJson('malformed.synthetic.json'), NOW)).toThrow(ProviderInvalidResponse);
  });

  it('ignores unknown top-level fields and unmapped keys without reading them', () => {
    const snapshot = parseEltoqueBody(ok({ USD: 700, SOMETHING_NEW: 1 }, { extra: { nested: true } }), NOW);
    expect([...snapshot.rates]).toEqual([['USD', '700']]);
  });

  it.each([
    ['not an object', 'x'], ['null', null], ['array', []], ['number', 7],
    ['tasas missing', base], ['tasas null', ok(null)], ['tasas array', ok([111])], ['tasas string', ok('111')],
    ['string value', ok({ USD: '111' })], ['null value', ok({ USD: null })], ['boolean value', ok({ USD: true })], ['object value', ok({ USD: {} })],
    ['unmapped key with a non-number value', ok({ USD: 111, BTC: 'high' })],
    ['zero', ok({ USD: 0 })], ['negative', ok({ USD: -1 })], ['too many fractional digits', ok({ USD: 1.1234567 })],
    ['more than nine integer digits', ok({ USD: 1234567890 })], ['exponent form', ok({ USD: 1e21 })], ['tiny exponent form', ok({ USD: 1e-7 })],
    ['date missing', { hour: 1, minutes: 1, seconds: 1, tasas: { USD: 1 } }], ['date not a string', ok({ USD: 1 }, { date: 20261002 })],
    ['date malformed', ok({ USD: 1 }, { date: '02/10/2026' })], ['impossible calendar day', ok({ USD: 1 }, { date: '2026-02-31' })],
    ['hour 24', ok({ USD: 1 }, { hour: 24 })], ['hour negative', ok({ USD: 1 }, { hour: -1 })], ['minutes 60', ok({ USD: 1 }, { minutes: 60 })],
    ['seconds fractional', ok({ USD: 1 }, { seconds: 1.5 })], ['seconds string', ok({ USD: 1 }, { seconds: '5' })],
    ['hour missing', { date: '2026-07-20', minutes: 1, seconds: 1, tasas: { USD: 1 } }],
    ['no mapped key', ok({})],
  ])('rejects as ProviderInvalidResponse: %s', (_name, body) => {
    expect(() => parseEltoqueBody(body, NOW)).toThrow(ProviderInvalidResponse);
  });

  it('keeps error messages constant: no upstream key, value or date is echoed', () => {
    try {
      parseEltoqueBody(ok({ USD: 'SECRET-LOOKING-UPSTREAM-VALUE', 'WEIRD KEY': 1 }), NOW);
      throw new Error('expected a rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderInvalidResponse);
      expect(JSON.stringify(error) + (error as Error).message).not.toContain('SECRET-LOOKING');
      expect((error as Error).message).toBe('Rate provider returned an invalid response');
    }
  });

  it('converts JSON numbers to ARC-NUM-3 decimal strings without float noise', () => {
    expect(decimalStringFromNumber(222.22)).toBe('222.22');
    expect(decimalStringFromNumber(333.0)).toBe('333');
    expect(decimalStringFromNumber(0.000001)).toBe('0.000001');
    expect(decimalStringFromNumber(999999999.999999)).toBe('999999999.999999');
    expect(() => decimalStringFromNumber(0.1 + 0.2 - 0.2)).toThrow(ProviderInvalidResponse);
  });

  // D1-D7. Every expected instant below is a literal derived from the zone rules (Cuba: UTC-5 in standard time, UTC-4 in DST;
  // 2026 DST runs from 2026-03-08T05:00:00Z to 2026-11-01T05:00:00Z) and was cross-checked with a different mechanism, not computed here.
  const at = (date: string, hour: number, minutes: number, seconds: number, fetchedAt: Date = new Date('2040-01-01T00:00:00.000Z')) =>
    parseEltoqueBody(ok({ USD: 1 }, { date, hour, minutes, seconds }), fetchedAt).observedAt;
  const rejects = (date: string, hour: number, minutes: number, seconds: number, fetchedAt?: Date) =>
    expect(() => at(date, hour, minutes, seconds, fetchedAt)).toThrow(ProviderInvalidResponse);

  describe('Civil time in America/Havana with real DST rules, observedAt is the UTC instant', () => {
    it('standard time (UTC-5)', () => {
      expect(at('2026-01-15', 12, 0, 0)).toBe('2026-01-15T17:00:00.000Z');
    });

    it('DST period (UTC-4)', () => {
      expect(at('2026-07-15', 12, 0, 0)).toBe('2026-07-15T16:00:00.000Z');
    });

    it('a conversion that crosses the UTC day, in both periods', () => {
      expect(at('2026-07-15', 22, 30, 0)).toBe('2026-07-16T02:30:00.000Z');
      expect(at('2026-01-15', 23, 59, 59)).toBe('2026-01-16T04:59:59.000Z');
      expect(at('2026-12-31', 23, 59, 59)).toBe('2027-01-01T04:59:59.000Z');
    });

    it('the synthetic sample (2026-07-20 16:12:34) is 2026-07-20T20:12:34Z, not the 16:12:34Z of the rejected UTC reading', () => {
      expect(at('2026-07-20', 16, 12, 34)).toBe('2026-07-20T20:12:34.000Z');
      expect(at('2026-07-20', 16, 12, 34)).not.toBe('2026-07-20T16:12:34.000Z');
    });

    it('keeps the payload precision: whole seconds, no invented milliseconds', () => {
      expect(at('2026-07-15', 12, 0, 1)).toBe('2026-07-15T16:00:01.000Z');
    });

    it('works for other years, including the ones the zone shifted its rules in (no hard-coded 2026 dates)', () => {
      expect(at('2024-07-01', 0, 0, 0)).toBe('2024-07-01T04:00:00.000Z');
      expect(at('2024-12-01', 0, 0, 0)).toBe('2024-12-01T05:00:00.000Z');
      expect(at('2031-06-30', 6, 0, 0)).toBe('2031-06-30T10:00:00.000Z');
    });

    it('does not depend on the process timezone (TZ) in any direction', () => {
      const original = process.env.TZ;
      try {
        for (const zone of ['UTC', 'America/Havana', 'Asia/Tokyo', 'Pacific/Auckland', 'America/Los_Angeles']) {
          process.env.TZ = zone;
          expect(at('2026-07-15', 12, 0, 0), zone).toBe('2026-07-15T16:00:00.000Z');
          expect(at('2026-01-15', 12, 0, 0), zone).toBe('2026-01-15T17:00:00.000Z');
          expect(at('2026-03-08', 1, 0, 0), zone).toBe('2026-03-08T05:00:00.000Z');
          rejects('2026-03-08', 0, 30, 0);
          rejects('2026-11-01', 0, 30, 0);
        }
      } finally {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
      }
    });
  });

  describe('a civil time that does not exist (DST gap) is rejected, never adjusted', () => {
    it('2026-03-08 00:00:00 to 00:59:59 do not exist (clocks go from 00:00 to 01:00)', () => {
      rejects('2026-03-08', 0, 0, 0);
      rejects('2026-03-08', 0, 30, 0);
      rejects('2026-03-08', 0, 59, 59);
    });

    it('the neighbours of the gap are valid and unambiguous', () => {
      expect(at('2026-03-07', 23, 59, 59)).toBe('2026-03-08T04:59:59.000Z');
      expect(at('2026-03-08', 1, 0, 0)).toBe('2026-03-08T05:00:00.000Z');
    });
  });

  describe('An ambiguous civil time (DST overlap) is rejected, no offset is chosen', () => {
    it('2026-11-01 00:00:00 to 00:59:59 happen twice and are rejected', () => {
      rejects('2026-11-01', 0, 0, 0);
      rejects('2026-11-01', 0, 30, 0);
      rejects('2026-11-01', 0, 59, 59);
    });

    it('the neighbours of the overlap are valid and unambiguous', () => {
      expect(at('2026-10-31', 23, 59, 59)).toBe('2026-11-01T03:59:59.000Z');
      expect(at('2026-11-01', 1, 0, 0)).toBe('2026-11-01T06:00:00.000Z');
    });
  });

  describe('No clamp, no substitution; an instant later than fetchedAt is rejected', () => {
    const sample = (fetchedAt: string) => parseEltoqueBody(fixtureJson('success.synthetic.json'), new Date(fetchedAt));

    it('observedAt equal to fetchedAt is accepted and kept', () => {
      expect(at('2026-07-20', 16, 12, 34, new Date('2026-07-20T20:12:34.000Z'))).toBe('2026-07-20T20:12:34.000Z');
    });

    it('observedAt earlier than fetchedAt is accepted and kept as the provider instant (never replaced by fetchedAt)', () => {
      expect(at('2026-07-20', 16, 12, 34, new Date('2026-07-20T21:00:00.000Z'))).toBe('2026-07-20T20:12:34.000Z');
      expect(sample('2026-07-20T20:12:35.000Z').observedAt).toBe('2026-07-20T20:12:34.000Z');
    });

    it('observedAt later than fetchedAt by one second is rejected, not clamped', () => {
      rejects('2026-07-20', 16, 12, 34, new Date('2026-07-20T20:12:33.000Z'));
    });

    it('the synthetic sample with a fetchedAt before the payload time (2026-07-20T20:08:00Z) is rejected by D6', () => {
      expect(() => sample('2026-07-20T20:08:00.000Z')).toThrow(ProviderInvalidResponse);
    });

    it('the synthetic sample is accepted with a fetchedAt not earlier than 2026-07-20T20:12:34Z', () => {
      expect(sample('2026-07-20T20:12:34.000Z').observedAt).toBe('2026-07-20T20:12:34.000Z');
      expect(sample('2026-07-20T23:00:00.000Z').observedAt).toBe('2026-07-20T20:12:34.000Z');
    });

    it('the original defective case no longer reproduces: with fetchedAt 2026-07-20T14:00:00Z the old code produced observedAt 14:00:00Z (clamp)', () => {
      expect(() => at('2026-07-20', 16, 12, 34, new Date('2026-07-20T14:00:00.000Z'))).toThrow(ProviderInvalidResponse);
    });

    it('a payload one day ahead of fetchedAt is rejected', () => {
      rejects('2026-07-21', 0, 0, 0, NOW);
    });
  });
});
