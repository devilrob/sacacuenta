/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ManualRate } from '../../../src/domain/rates/manual';
import type { RateQuote } from '../../../src/domain/rates/model';
import {
  ageInSeconds,
  resolveRate,
  statusForAge,
  type RateResolutionInput,
  type ResolvedRate,
} from '../../../src/domain/rates/resolver';

/**
 * Pure resolver (ARC-RATE-4, ARC-RATE-9, ARC-RATE-11, ARC-ENT-6): resolution order, status thresholds at their
 * exact boundaries, provenance, and "stale or fallback data is never FRESH". Time is injected; there is no clock or I/O.
 */

const NOW = new Date('2026-09-23T12:00:00.000Z');
const THRESHOLDS = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800 };

/** An ISO timestamp `seconds` before NOW. */
function ago(seconds: number): string {
  return new Date(NOW.getTime() - seconds * 1000).toISOString();
}

function quote(observedSecondsAgo: number, overrides: Partial<RateQuote> = {}): RateQuote {
  return { code: 'USD', cupPerUnit: '710.00', observedAt: ago(observedSecondsAgo), fetchedAt: ago(observedSecondsAgo), source: 'mock', isMock: true, ...overrides };
}

function manual(mode: ManualRate['mode'], createdSecondsAgo: number, cupPerUnit: string): ManualRate {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    code: 'USD',
    cupPerUnit,
    mode,
    reason: 'test entry',
    createdBy: 'admin:owner',
    createdAt: ago(createdSecondsAgo),
    expiresAt: null,
    revokedAt: null,
  };
}

function input(overrides: Partial<RateResolutionInput>): RateResolutionInput {
  return { code: 'USD', now: NOW, thresholds: THRESHOLDS, override: null, providerQuote: null, lastKnown: null, fallback: null, ...overrides };
}

type Expectation = Pick<ResolvedRate, 'status' | 'cupPerUnit' | 'source' | 'isMock' | 'isFallback'>;

const H = 3600;

describe('resolveRate order per code (s, ARC-RATE-9/11)', () => {
  const cases: [string, Partial<RateResolutionInput>, Expectation][] = [
    ['nothing at all -> UNAVAILABLE', {}, { status: 'UNAVAILABLE', cupPerUnit: null, source: null, isMock: false, isFallback: false }],
    ['(1) OVERRIDE beats a fresh provider quote, last-known and FALLBACK',
      { override: manual('OVERRIDE', 60, '800.00'), providerQuote: quote(10), lastKnown: quote(10), fallback: manual('FALLBACK', 5, '650.00') },
      { status: 'FRESH', cupPerUnit: '800.00', source: 'manual', isMock: false, isFallback: false }],
    ['(1) OVERRIDE alone', { override: manual('OVERRIDE', 60, '800.00') }, { status: 'FRESH', cupPerUnit: '800.00', source: 'manual', isMock: false, isFallback: false }],
    ['(1) an old OVERRIDE still wins, with its age status (STALE)', { override: manual('OVERRIDE', 10 * H, '800.00'), providerQuote: quote(10) },
      { status: 'STALE', cupPerUnit: '800.00', source: 'manual', isMock: false, isFallback: false }],
    ['(2) fresh provider quote beats last-known and a newer FALLBACK',
      { providerQuote: quote(10, { cupPerUnit: '715.00' }), lastKnown: quote(20, { cupPerUnit: '705.00' }), fallback: manual('FALLBACK', 5, '650.00') },
      { status: 'FRESH', cupPerUnit: '715.00', source: 'mock', isMock: true, isFallback: false }],
    ['(2) a fresh non-mock provider quote keeps its provenance', { providerQuote: quote(10, { source: 'eltoque', isMock: false }) },
      { status: 'FRESH', cupPerUnit: '710.00', source: 'eltoque', isMock: false, isFallback: false }],
    ['(3) provider quote not fresh -> last-known (fallback, never FRESH)', { providerQuote: quote(7 * H), lastKnown: quote(7 * H) },
      { status: 'STALE', cupPerUnit: '710.00', source: 'mock', isMock: true, isFallback: true }],
    ['(3) no provider result, recent last-known -> STALE, not FRESH (ARC-RATE-4)', { lastKnown: quote(60) },
      { status: 'STALE', cupPerUnit: '710.00', source: 'mock', isMock: true, isFallback: true }],
    ['(3) FALLBACK newer than last-known wins', { lastKnown: quote(10 * H), fallback: manual('FALLBACK', 2 * H, '690.00') },
      { status: 'STALE', cupPerUnit: '690.00', source: 'manual', isMock: false, isFallback: true }],
    ['(3) last-known newer than FALLBACK wins', { lastKnown: quote(2 * H, { cupPerUnit: '712.00' }), fallback: manual('FALLBACK', 10 * H, '690.00') },
      { status: 'STALE', cupPerUnit: '712.00', source: 'mock', isMock: true, isFallback: true }],
    ['(3) equal times: the FALLBACK is not strictly newer, last-known wins', { lastKnown: quote(3 * H, { cupPerUnit: '712.00' }), fallback: manual('FALLBACK', 3 * H, '690.00') },
      { status: 'STALE', cupPerUnit: '712.00', source: 'mock', isMock: true, isFallback: true }],
    ['(3) FALLBACK alone (no last-known)', { fallback: manual('FALLBACK', 60, '690.00') },
      { status: 'STALE', cupPerUnit: '690.00', source: 'manual', isMock: false, isFallback: true }],
    ['(3) stale provider quote, newer FALLBACK: FALLBACK wins over last-known', { providerQuote: quote(8 * H), lastKnown: quote(8 * H), fallback: manual('FALLBACK', H, '690.00') },
      { status: 'STALE', cupPerUnit: '690.00', source: 'manual', isMock: false, isFallback: true }],
    ['(3) very old last-known -> EXPIRED', { lastKnown: quote(3 * 24 * H) },
      { status: 'EXPIRED', cupPerUnit: '710.00', source: 'mock', isMock: true, isFallback: true }],
  ];

  it.each(cases)('%s', (_name, overrides, expected) => {
    const result = resolveRate(input(overrides));
    expect({ status: result.status, cupPerUnit: result.cupPerUnit, source: result.source, isMock: result.isMock, isFallback: result.isFallback }).toEqual(expected);
  });

  it('returns the complete ARC-RATE-9 shape for an available rate (code, verbatim decimal, observedAt, truncated age)', () => {
    const providerQuote = quote(0, { cupPerUnit: '710.10', observedAt: new Date(NOW.getTime() - 90_999).toISOString() });
    expect(resolveRate(input({ providerQuote }))).toEqual({
      code: 'USD',
      status: 'FRESH',
      cupPerUnit: '710.10',
      observedAt: '2026-09-23T11:58:29.001Z',
      ageSeconds: 90,
      source: 'mock',
      isMock: true,
      isFallback: false,
    });
  });

  it('UNAVAILABLE carries the four null fields and false flags (ARC-RATE-9)', () => {
    expect(resolveRate(input({ code: 'EUR' }))).toEqual({
      code: 'EUR', status: 'UNAVAILABLE', cupPerUnit: null, observedAt: null, ageSeconds: null, source: null, isMock: false, isFallback: false,
    });
  });
});

describe('status thresholds at exact boundaries (ARC-RATE-9: boundary values belong to the fresher status)', () => {
  it.each([
    [0, 'FRESH'],
    [21600, 'FRESH'],
    [21601, 'STALE'],
    [172800, 'STALE'],
    [172801, 'EXPIRED'],
  ] as const)('age %i s -> %s (statusForAge and a provider quote)', (age, status) => {
    expect(statusForAge(age, THRESHOLDS)).toBe(status);
    const viaProvider = resolveRate(input({ providerQuote: quote(age) }));
    // A provider quote that is not FRESH is not served by step (2); with no other data it is UNAVAILABLE.
    expect(viaProvider.status).toBe(status === 'FRESH' ? 'FRESH' : 'UNAVAILABLE');
    expect(resolveRate(input({ override: manual('OVERRIDE', age, '800.00') })).status).toBe(status);
    expect(resolveRate(input({ override: manual('OVERRIDE', age, '800.00') })).ageSeconds).toBe(age);
  });

  it.each([
    [0, 'STALE'],
    [21600, 'STALE'],
    [21601, 'STALE'],
    [172800, 'STALE'],
    [172801, 'EXPIRED'],
  ] as const)('fallback data at age %i s -> %s: never FRESH (ARC-RATE-4)', (age, status) => {
    expect(resolveRate(input({ lastKnown: quote(age) })).status).toBe(status);
    expect(resolveRate(input({ fallback: manual('FALLBACK', age, '690.00') })).status).toBe(status);
  });

  it('uses the configured thresholds, not constants', () => {
    const custom = { freshMaxAgeSeconds: 60, staleMaxAgeSeconds: 120 };
    expect(resolveRate(input({ thresholds: custom, providerQuote: quote(60) })).status).toBe('FRESH');
    expect(resolveRate(input({ thresholds: custom, providerQuote: quote(61), lastKnown: quote(61) })).status).toBe('STALE');
    expect(resolveRate(input({ thresholds: custom, lastKnown: quote(121) })).status).toBe('EXPIRED');
  });

  it('stale or fallback data is never labelled FRESH across a sweep of ages (ARC-RATE-4)', () => {
    for (let age = 0; age <= 200_000; age += 997) {
      for (const result of [resolveRate(input({ lastKnown: quote(age) })), resolveRate(input({ fallback: manual('FALLBACK', age, '690.00') }))]) {
        expect(result.isFallback).toBe(true);
        expect(result.status).not.toBe('FRESH');
      }
      const served = resolveRate(input({ providerQuote: quote(age), lastKnown: quote(age) }));
      expect(served.status === 'FRESH').toBe(age <= THRESHOLDS.freshMaxAgeSeconds);
      if (served.status === 'FRESH') expect(served.isFallback).toBe(false);
    }
  });
});

describe('ageSeconds and purity (ARC-RATE-9, ARC-LAYER-1)', () => {
  it('truncates to whole seconds and never goes negative', () => {
    expect(ageInSeconds(new Date(NOW.getTime() - 1999).toISOString(), NOW)).toBe(1);
    expect(ageInSeconds(NOW.toISOString(), NOW)).toBe(0);
    expect(ageInSeconds(new Date(NOW.getTime() + 5000).toISOString(), NOW)).toBe(0);
  });

  it('is deterministic: identical inputs give identical outputs, and inputs are not mutated', () => {
    const args = input({ providerQuote: quote(7 * H), lastKnown: quote(7 * H), fallback: manual('FALLBACK', H, '690.00') });
    const snapshot = JSON.stringify(args);
    expect(resolveRate(args)).toEqual(resolveRate(args));
    expect(JSON.stringify(args)).toBe(snapshot);
  });

  it('the domain resolver reads no clock, environment, randomness or I/O', () => {
    const source = readFileSync(new URL('../../../src/domain/rates/resolver.ts', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(source).not.toMatch(/Date\.now|new Date\(\)|Math\.random|process\.|node:|fetch\(|console\./);
    for (const specifier of source.match(/from '([^']+)'/g) ?? []) expect(specifier).toMatch(/^from '\.\/(manual|model)'$/);
  });
});
