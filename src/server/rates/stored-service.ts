/** Author: Roberto Martin — www.getconnection.us */
import type { InstrumentRepository } from '../../domain/rates/catalog';
import type { ManualRateMode, ManualRateService, QuotableCurrencyCode } from '../../domain/rates/manual';
import type { ProviderHealthLog } from '../../domain/rates/provider-health';
import type { RateSnapshotRepository } from '../../domain/rates/repository';
import { resolveRate, unavailableRate, type ResolvedRate } from '../../domain/rates/resolver';
import type { RatesConfig } from '../config/rates';
import { catalogProvenance, catalogRules, isCatalogSource, quotableCodes } from './currencies';
import type { ObservableRateService, RateServiceClock, RefreshRecord } from './service';

/**
 * The rate service of a source that is synchronized in the background (`sync.ts`). It only reads the database: a visitor never waits for the
 * provider, and every page, process and route sees the same rates.
 *
 * The order between sources is the one of `resolveRate`, unchanged since 1.0.2. This service only decides what the automatic rate IS:
 * - CURRENT, the provider's primary value: it carries the identity of the synchronization the stored state calls current. Times are never compared for
 *   this: they can repeat or go back. While the next answer is awaited in this process, the current values stay;
 * - LAST KNOWN, a fallback value that yields to a newer manual backup: the same stored value after a failed attempt, after one that was interrupted or
 *   whose result could not be stored, when its entry came malformed in the last answer, or when synchronizations stopped (no key, for example);
 * - none, at once: not in the last valid answer, or no longer of a type that can have a price. A manual rate applies;
 * - before the first valid answer: the last value an earlier version stored, as last known.
 */

export interface StoredRateServiceDependencies {
  readonly providerId: string;
  readonly instruments: Pick<InstrumentRepository, 'list' | 'syncState'>;
  readonly snapshots: Pick<RateSnapshotRepository, 'latest'>;
  readonly manualRates: Pick<ManualRateService, 'activeFor'>;
  readonly health: Pick<ProviderHealthLog, 'latest'>;
  readonly config: Pick<RatesConfig, 'freshMaxAgeSeconds' | 'staleMaxAgeSeconds'>;
  readonly clock: RateServiceClock;
  /** Time between two synchronizations. After twice that time without any attempt, the stored values are last known. Default: no limit. */
  readonly syncIntervalSeconds?: number;
  /** Is the answer of that synchronization still awaited in this process? Default: no, so an unfinished one counts as interrupted. */
  readonly isRunning?: (attemptId: string) => boolean;
}

export function createStoredRateService(deps: StoredRateServiceDependencies): ObservableRateService {
  const { providerId, instruments, snapshots, manualRates, health, config, clock, syncIntervalSeconds = Number.POSITIVE_INFINITY, isRunning = () => false } = deps;

  /** The synchronization whose values are the provider's current ones; `null` when none is. */
  function currentSync(now: Date): string | null {
    const state = instruments.syncState();
    if (state === null || state.current === null) return null;
    if (state.attempt?.outcome === 'PENDING' && !isRunning(state.attempt.id)) return null;
    return now.getTime() - Date.parse(state.current.at) > 2 * syncIntervalSeconds * 1000 ? null : state.current.id;
  }

  function resolveAll(without?: ManualRateMode): readonly ResolvedRate[] {
    const now = clock.now();
    const rules = catalogRules(instruments);
    const current = currentSync(now);

    return quotableCodes(instruments).map((code): ResolvedRate => {
      // Another source's history (`mock` in development) says nothing about this provider.
      const rule = rules?.(code, () => null);
      const instrument = rule?.instrument;
      const provenance = { ...(rule === undefined ? { notPublished: false, hidden: false, simulated: false, unverified: false } : catalogProvenance(rule)), calculation: null };
      if (rule?.ineligible === true) return { ...unavailableRate(code), ...provenance, ineligible: true };
      const lastKnown = rule === undefined ? snapshots.latest(code) : rule.lastKnown;
      const active = manualRates.activeFor(code, now);
      const rate = resolveRate({
        code,
        now,
        thresholds: config,
        override: without === 'OVERRIDE' ? null : active.OVERRIDE,
        providerQuote: current !== null && instrument?.syncId === current ? lastKnown : null,
        lastKnown,
        fallback: without === 'FALLBACK' ? null : active.FALLBACK,
      });
      return { ...rate, ...provenance, calculation: isCatalogSource(rate.source) ? (instrument?.calculation ?? null) : null };
    });
  }

  return {
    async getRates() {
      return resolveAll();
    },
    async getRate(code: QuotableCurrencyCode) {
      const rate = resolveAll().find((candidate) => candidate.code === code);
      if (rate === undefined) throw new TypeError('Rate code must be a quotable registry code');
      return rate;
    },
    snapshotRates: resolveAll,
    /** From the database, so it is the same for every route and survives a restart. */
    lastRefresh(): RefreshRecord | null {
      const attempt = instruments.syncState()?.attempt ?? null;
      if (attempt !== null && !(attempt.outcome === 'PENDING' && isRunning(attempt.id))) {
        return { attemptedAt: attempt.at, outcome: attempt.outcome === 'SUCCESS' ? 'SUCCESS' : 'FAILURE', errorCategory: attempt.errorCategory };
      }
      const last = health.latest(providerId);
      return last === null ? null : { attemptedAt: last.at, outcome: last.outcome, errorCategory: last.errorCategory };
    },
  };
}
