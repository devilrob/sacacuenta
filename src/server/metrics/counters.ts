/** Author: Roberto Martin — www.getconnection.us */
import type { MetricName, MetricsRepository } from '../../domain/metrics/repository';
import type { ProviderHealthRepository } from '../../domain/rates/provider-health';
import { readRuntimeConfig } from '../config';
import { openDatabase, type Database } from '../db';
import { createMetricsRepository } from '../db/metrics-repository';

/**
 * Best-effort operational counters (ARC-ENT-13). A counter is bumped AFTER the functional
 * outcome it counts, and a failure to bump it is swallowed here: it never fails a valuation, never changes a response or an
 * error, never turns a refresh success into a failure, exposes no database error and creates no category or wrapper.
 * The day of a counter is the UTC calendar day of the observation: `YYYY-MM-DD` of the UTC instant.
 */

export interface MetricsCounter {
  /** Adds `delta` (a positive integer) to `metric` for the UTC day of `at` (default: now). NEVER throws. */
  record(metric: MetricName, delta: number, at?: Date): void;
}

/** The UTC calendar day (`YYYY-MM-DD`) of an instant. */
export const utcDay = (at: Date): string => at.toISOString().slice(0, 10);

export function createMetricsCounter(repository: Pick<MetricsRepository, 'increment'>, now: () => Date = () => new Date()): MetricsCounter {
  return {
    record(metric, delta, at) {
      try {
        repository.increment(utcDay(at ?? now()), metric, delta);
      } catch {
        // Best-effort: the functional flow never observes a metrics failure.
      }
    },
  };
}

/** The counter over an open managed database. */
export function metricsCounterFor(db: Database, now?: () => Date): MetricsCounter {
  return createMetricsCounter(createMetricsRepository(db), now);
}

/**
 * The process-wide counter over the managed database of `DATA_DIR`, resolved on every call so nothing is opened at import time.
 * Resolving it may fail (no database, a different one open): that failure is swallowed like any other counter failure.
 */
export function defaultMetricsCounter(): MetricsCounter {
  return {
    record(metric, delta, at) {
      try {
        metricsCounterFor(openDatabase({ dataDir: readRuntimeConfig().dataDir })).record(metric, delta, at);
      } catch {
        // Best-effort.
      }
    },
  };
}

/**
 * Wraps the accepted provider-health port. The resolver appends exactly one observation per
 * real refresh; each observation increments exactly one counter — `SUCCESS` → `rate_refresh_success`, `FAILURE` →
 * `rate_refresh_failure` — for the UTC day of the observation, before the health write is delegated unchanged. The provider
 * classification is not recomputed, a snapshot failure after a provider success is still a success observation, and the health
 * port's own behaviour and errors are exactly those of the wrapped port.
 */
export function withRefreshCounters(health: ProviderHealthRepository, counter: MetricsCounter): ProviderHealthRepository {
  return {
    append(record) {
      counter.record(record.outcome === 'SUCCESS' ? 'rate_refresh_success' : 'rate_refresh_failure', 1, new Date(record.at));
      health.append(record);
    },
    summary: (providerId) => health.summary(providerId),
  };
}
