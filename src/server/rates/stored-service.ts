/** Author: Roberto Martin — www.getconnection.us */
import type { InstrumentRepository } from '../../domain/rates/catalog';
import type { ManualRateService, QuotableCurrencyCode } from '../../domain/rates/manual';
import type { RateQuote } from '../../domain/rates/model';
import type { ProviderHealthRepository } from '../../domain/rates/provider-health';
import type { RateSnapshotRepository } from '../../domain/rates/repository';
import { resolveRate, type ResolvedRate } from '../../domain/rates/resolver';
import type { RatesConfig } from '../config/rates';
import { hiddenCodes, quotableCodes } from './currencies';
import type { ObservableRateService, RateServiceClock, RefreshRecord } from './service';

/**
 * The rate service of a source that is synchronized in the background (`sync.ts`). It only reads the database: a visitor never waits for the
 * provider, and every page, process and route sees the same rates.
 *
 * The order between sources is the one of `resolveRate`, unchanged since 1.0.2. This service only decides what the automatic rate IS:
 * - published in the last valid answer: its current value, as old as the provider dates it;
 * - not in the last valid answer: none, at once. Its last value gives no price; a manual rate does;
 * - before the first valid answer: the last value an earlier version stored, which ages out as usual.
 */

export interface StoredRateServiceDependencies {
  readonly providerId: string;
  readonly instruments: Pick<InstrumentRepository, 'list'>;
  readonly snapshots: Pick<RateSnapshotRepository, 'latest'>;
  readonly manualRates: Pick<ManualRateService, 'activeFor'>;
  readonly health: Pick<ProviderHealthRepository, 'summary'>;
  readonly config: Pick<RatesConfig, 'freshMaxAgeSeconds' | 'staleMaxAgeSeconds'>;
  readonly clock: RateServiceClock;
}

export function createStoredRateService(deps: StoredRateServiceDependencies): ObservableRateService {
  const { providerId, instruments, snapshots, manualRates, health, config, clock } = deps;

  function resolveAll(): readonly ResolvedRate[] {
    const now = clock.now();
    const stored = new Map(instruments.list().map((instrument) => [instrument.code, instrument]));
    const catalog = { list: () => [...stored.values()] };
    const hidden = hiddenCodes(catalog);

    return quotableCodes(catalog).map((code): ResolvedRate => {
      const instrument = stored.get(code);
      const notPublished = stored.size > 0 && instrument?.published !== true;
      const automatic: RateQuote | null =
        instrument === undefined || !instrument.published || instrument.cupPerUnit === null
          ? null
          : { code, cupPerUnit: instrument.cupPerUnit, observedAt: instrument.observedAt, fetchedAt: instrument.fetchedAt, source: 'eltoque', isMock: false };
      const active = manualRates.activeFor(code, now);
      const rate = resolveRate({
        code,
        now,
        thresholds: config,
        override: active.OVERRIDE,
        providerQuote: automatic,
        lastKnown: stored.size === 0 ? snapshots.latest(code) : automatic,
        fallback: active.FALLBACK,
      });
      return { ...rate, notPublished, hidden: hidden.has(code), calculation: rate.source === 'eltoque' ? (instrument?.calculation ?? null) : null };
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
      const { lastSuccess, lastFailure } = health.summary(providerId);
      const last = lastSuccess === null || (lastFailure !== null && lastFailure.at > lastSuccess.at) ? lastFailure : lastSuccess;
      return last === null ? null : { attemptedAt: last.at, outcome: last.outcome, errorCategory: last.errorCategory };
    },
  };
}
