/** Author: Roberto Martin — www.getconnection.us */
import type { InstrumentRepository } from '../../domain/rates/catalog';
import type { ManualRateService, QuotableCurrencyCode } from '../../domain/rates/manual';
import type { ProviderHealthLog } from '../../domain/rates/provider-health';
import type { RateSnapshotRepository } from '../../domain/rates/repository';
import { resolveRate, unavailableRate, type ResolvedRate } from '../../domain/rates/resolver';
import type { RatesConfig } from '../config/rates';
import { catalogRules, quotableCodes } from './currencies';
import type { ObservableRateService, RateServiceClock, RefreshRecord } from './service';

/**
 * The rate service of a source that is synchronized in the background (`sync.ts`). It only reads the database: a visitor never waits for the
 * provider, and every page, process and route sees the same rates.
 *
 * The order between sources is the one of `resolveRate`, unchanged since 1.0.2. This service only decides what the automatic rate IS:
 * - CURRENT, the provider's primary value: in the last valid answer, while no later attempt failed and no synchronization is missing;
 * - LAST KNOWN, a fallback value that yields to a newer manual backup: the same stored value after a failed attempt, when its entry came malformed
 *   in the last answer, or when synchronizations stopped (no key, for example). The attempts are read from the stored log, so a restart changes nothing;
 * - none, at once: not in the last valid answer, or no longer of a type that can have a price. A manual rate applies;
 * - before the first valid answer: the last value an earlier version stored, as last known.
 */

export interface StoredRateServiceDependencies {
  readonly providerId: string;
  readonly instruments: Pick<InstrumentRepository, 'list'>;
  readonly snapshots: Pick<RateSnapshotRepository, 'latest'>;
  readonly manualRates: Pick<ManualRateService, 'activeFor'>;
  readonly health: Pick<ProviderHealthLog, 'latest'>;
  readonly config: Pick<RatesConfig, 'freshMaxAgeSeconds' | 'staleMaxAgeSeconds'>;
  readonly clock: RateServiceClock;
  /** Time between two synchronizations. After twice that time without any attempt, the stored values are last known. Default: no limit. */
  readonly syncIntervalSeconds?: number;
}

export function createStoredRateService(deps: StoredRateServiceDependencies): ObservableRateService {
  const { providerId, instruments, snapshots, manualRates, health, config, clock, syncIntervalSeconds = Number.POSITIVE_INFINITY } = deps;

  /** Values received at or after this instant are the provider's current ones; `null` when none is. */
  function currentSince(now: Date): string | null {
    const last = health.latest(providerId);
    if (last === null || last.outcome === 'FAILURE') return null;
    return now.getTime() - Date.parse(last.at) > 2 * syncIntervalSeconds * 1000 ? null : last.at;
  }

  function resolveAll(): readonly ResolvedRate[] {
    const now = clock.now();
    const rules = catalogRules(instruments);
    const since = currentSince(now);

    return quotableCodes(instruments).map((code): ResolvedRate => {
      // Another source's history (`mock` in development) says nothing about this provider.
      const rule = rules?.(code, () => null);
      const instrument = rule?.instrument;
      const provenance = { notPublished: rules !== null && instrument?.published !== true, hidden: rule?.hidden ?? false, calculation: null };
      if (rule?.ineligible === true) return { ...unavailableRate(code), ...provenance, ineligible: true };
      const lastKnown = rule === undefined ? snapshots.latest(code) : rule.lastKnown;
      const active = manualRates.activeFor(code, now);
      const rate = resolveRate({
        code,
        now,
        thresholds: config,
        override: active.OVERRIDE,
        providerQuote: rule !== undefined && lastKnown !== null && since !== null && lastKnown.fetchedAt >= since ? lastKnown : null,
        lastKnown,
        fallback: active.FALLBACK,
      });
      return { ...rate, ...provenance, calculation: rate.source === 'eltoque' ? (instrument?.calculation ?? null) : null };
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
    /** From the stored log, so it is the same for every route and survives a restart. */
    lastRefresh(): RefreshRecord | null {
      const last = health.latest(providerId);
      return last === null ? null : { attemptedAt: last.at, outcome: last.outcome, errorCategory: last.errorCategory };
    },
  };
}
