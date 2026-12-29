/** Author: Roberto Martin — www.getconnection.us */
import type { Availability, RateCalculation } from './catalog';
import type { QuotableCurrencyCode, ManualRate } from './manual';
import type { RateQuote } from './model';

/**
 * Pure rate resolution (ARC-RATE-4, ARC-RATE-9, ARC-RATE-11, ARC-ENT-6). Given, for ONE code, every
 * candidate the server gathered and an injected `now`, it returns the resolved rate. No I/O, no clock, no environment:
 * the same inputs always give the same output (ARC-LAYER-1).
 *
 * Order per code (s):
 *   1. an active manual OVERRIDE;
 *   2. the primary provider result, if FRESH;
 *   3. otherwise the more recent (by `observedAt`) of {last-known snapshot, active manual FALLBACK}; a FALLBACK is used
 *      only if it is strictly newer than the last-known snapshot (ARC-RATE-11), so a tie keeps the snapshot, or if that
 *      snapshot is EXPIRED or missing. A snapshot that is still usable is never replaced by an older manual rate;
 *   4. `UNAVAILABLE`.
 * Status by age (ARC-RATE-9): age ≤ fresh → FRESH; ≤ stale → STALE; older → EXPIRED; boundary values belong to the fresher
 * status. Step-3 values are fallback data (`isFallback: true`), which is never presented as fresh (ARC-RATE-4): an age
 * that would be FRESH is reported as STALE.
 * `freshness` is the age alone, apart from everything else: whether the value may still be used (`status`), where it comes from (`source`) and whether
 * it is a backup (`isFallback`). A backup entered a minute ago is therefore FRESH and a backup, while `status` keeps its 1.0.2 meaning.
 * Manual rates never expire by age: they are active until revoked or until their own end date (`activeFor`). An old one
 * is STALE, so its age stays visible, and it still gives a price.
 */

export const RESOLVED_RATE_STATUSES = ['FRESH', 'STALE', 'EXPIRED', 'UNAVAILABLE'] as const;
export type ResolvedRateStatus = (typeof RESOLVED_RATE_STATUSES)[number];

/** By age alone: within the fresh limit or not. */
export type RateFreshness = 'FRESH' | 'STALE';

/** What a source that announces its own instruments adds to a resolved rate; absent for the others. */
export interface RateProvenance {
  /** How the provider computed the value; `null` for a manual rate or when unknown. */
  readonly calculation?: RateCalculation | null;
  /** A complete answer of the provider did not include this currency. Never true because its entry was discarded, nor when it is not known. */
  readonly notPublished?: boolean;
  /** What is known about its publication and who said it; absent before the first valid answer. */
  readonly availability?: Availability;
  /** What was last said about this currency, its value or its withdrawal, comes from a simulation. `isMock` is only about the value. */
  readonly simulated?: boolean;
  /** The same, when it is not known whether it came from the real service or from a simulation. */
  readonly unverified?: boolean;
  /** Not offered on the public site; it still values the products that already use it. */
  readonly hidden?: boolean;
  /** The provider now classifies this instrument as something that is never priced, so no source gives it a rate. */
  readonly ineligible?: boolean;
}

export interface AvailableResolvedRate extends RateProvenance {
  readonly code: QuotableCurrencyCode;
  readonly status: Exclude<ResolvedRateStatus, 'UNAVAILABLE'>;
  /** Decimal string, verbatim from its source (ARC-NUM-8). */
  readonly cupPerUnit: string;
  readonly observedAt: string;
  /** Integer ≥ 0: `now − observedAt`, truncated to whole seconds. */
  readonly ageSeconds: number;
  readonly freshness: RateFreshness;
  readonly source: string;
  readonly isMock: boolean;
  readonly isFallback: boolean;
}

export interface UnavailableResolvedRate extends RateProvenance {
  readonly code: QuotableCurrencyCode;
  readonly status: 'UNAVAILABLE';
  readonly cupPerUnit: null;
  readonly observedAt: null;
  readonly ageSeconds: null;
  readonly freshness: null;
  readonly source: null;
  readonly isMock: false;
  readonly isFallback: false;
}

/** ARC-ENT-6 / ARC-RATE-9 resolved rate: derived, never stored. */
export type ResolvedRate = AvailableResolvedRate | UnavailableResolvedRate;

export interface RateAgeThresholds {
  readonly freshMaxAgeSeconds: number;
  readonly staleMaxAgeSeconds: number;
}

/** Everything the resolver needs for one code. Every candidate is optional (`null`). */
export interface RateResolutionInput {
  readonly code: QuotableCurrencyCode;
  readonly now: Date;
  readonly thresholds: RateAgeThresholds;
  /** The newest active manual OVERRIDE for `code` (`activeFor`), or `null`. */
  readonly override: ManualRate | null;
  /** The primary provider's quote for `code` from its latest successful refresh, or `null` (none, or the last attempt failed). */
  readonly providerQuote: RateQuote | null;
  /** The last-known persisted snapshot for `code` (`latest`), or `null`. */
  readonly lastKnown: RateQuote | null;
  /** The newest active manual FALLBACK for `code` (`activeFor`), or `null`. */
  readonly fallback: ManualRate | null;
}

/** ARC-RATE-9 `ageSeconds`: whole seconds from `observedAt` to `now`, never negative. */
export function ageInSeconds(observedAt: string, now: Date): number {
  const elapsedMs = now.getTime() - Date.parse(observedAt);
  return elapsedMs <= 0 ? 0 : Math.floor(elapsedMs / 1000);
}

/** ARC-RATE-9 thresholds; boundary values belong to the fresher status. */
export function statusForAge(ageSeconds: number, thresholds: RateAgeThresholds): AvailableResolvedRate['status'] {
  if (ageSeconds <= thresholds.freshMaxAgeSeconds) return 'FRESH';
  if (ageSeconds <= thresholds.staleMaxAgeSeconds) return 'STALE';
  return 'EXPIRED';
}

interface Candidate {
  readonly cupPerUnit: string;
  readonly observedAt: string;
  readonly source: string;
  readonly isMock: boolean;
}

function fromManual(entry: ManualRate): Candidate {
  return { cupPerUnit: entry.cupPerUnit, observedAt: entry.createdAt, source: 'manual', isMock: false };
}

function fromQuote(quote: RateQuote): Candidate {
  return { cupPerUnit: quote.cupPerUnit, observedAt: quote.observedAt, source: quote.source, isMock: quote.isMock };
}

function available(input: RateResolutionInput, candidate: Candidate, isFallback: boolean): AvailableResolvedRate {
  const ageSeconds = ageInSeconds(candidate.observedAt, input.now);
  const aged = statusForAge(ageSeconds, input.thresholds);
  const byAge = aged === 'EXPIRED' && candidate.source === 'manual' ? 'STALE' : aged;
  return {
    code: input.code,
    status: isFallback && byAge === 'FRESH' ? 'STALE' : byAge,
    cupPerUnit: candidate.cupPerUnit,
    observedAt: candidate.observedAt,
    ageSeconds,
    freshness: aged === 'FRESH' ? 'FRESH' : 'STALE',
    source: candidate.source,
    isMock: candidate.isMock,
    isFallback,
  };
}

export function unavailableRate(code: QuotableCurrencyCode): UnavailableResolvedRate {
  return { code, status: 'UNAVAILABLE', cupPerUnit: null, observedAt: null, ageSeconds: null, freshness: null, source: null, isMock: false, isFallback: false };
}

export function resolveRate(input: RateResolutionInput): ResolvedRate {
  // (1) An active manual OVERRIDE wins over every other source while active; it is not fallback data.
  if (input.override !== null) return available(input, fromManual(input.override), false);

  // (2) The primary provider's result, only if FRESH.
  if (input.providerQuote !== null) {
    const primary = fromQuote(input.providerQuote);
    if (statusForAge(ageInSeconds(primary.observedAt, input.now), input.thresholds) === 'FRESH') {
      return available(input, primary, false);
    }
  }

  // (3) Otherwise the more recent of the last-known snapshot and the active manual FALLBACK; an EXPIRED snapshot yields to it.
  const lastKnown = input.lastKnown === null ? null : fromQuote(input.lastKnown);
  const fallback = input.fallback === null ? null : fromManual(input.fallback);
  const snapshot = lastKnown === null ? null : available(input, lastKnown, true);
  if (fallback !== null && (lastKnown === null || snapshot?.status === 'EXPIRED' || Date.parse(fallback.observedAt) > Date.parse(lastKnown.observedAt))) {
    return available(input, fallback, true);
  }
  if (snapshot !== null) return snapshot;

  // (4) Nothing resolvable.
  return unavailableRate(input.code);
}
