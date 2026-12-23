/** Author: Roberto Martin — www.getconnection.us */

/**
 * The operational-metrics persistence port (ARC-ENT-13 `daily_counters`, ARC-ADM-4, ARC-LAYER-2, ARC-DB-4). The server
 * layer implements it (`src/server/db/metrics-repository.ts`); nothing here performs I/O, reads a clock or makes randomness:
 * every day and timestamp is supplied by the caller (ARC-LAYER-1).
 *
 * Privacy: the port carries AGGREGATES only. No method returns a profile, user, product, session, token or any
 * identifier, and no type has a field that could hold one.
 */

/** The three persisted metrics; no variants. */
export const METRIC_NAMES = ['valuations_served', 'rate_refresh_success', 'rate_refresh_failure'] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

/** All-time totals per metric (every stored day). */
export type CounterTotals = Readonly<Record<MetricName, number>>;

/** One stored counter value: the UTC day (`YYYY-MM-DD`), the metric and its aggregate value. */
export interface DailyCounter {
  readonly day: string;
  readonly metric: MetricName;
  readonly value: number;
}

/** The anonymous-profile aggregates; the windows are decided by the caller. */
export interface AnonymousUserCounts {
  readonly total: number;
  readonly active7d: number;
  readonly active30d: number;
}

/** UTC ISO-8601 instants (ARC-DB-5): a profile is active in a window when `last_seen_at >= since`. */
export interface ActivityWindows {
  readonly since7d: string;
  readonly since30d: string;
}

export interface MetricsRepository {
  /**
   * Adds `delta` (a positive integer) to the counter of `day` (UTC `YYYY-MM-DD`) and `metric` in ONE atomic statement: two
   * increments never lose an update. The value never becomes negative.
   */
  increment(day: string, metric: MetricName, delta: number): void;
  /** The all-time total of every metric (0 for a metric with no row). */
  counterTotals(): CounterTotals;
  /** The stored counters with `fromDay <= day <= toDay` (UTC days), ordered by day then metric. */
  dailyCounters(fromDay: string, toDay: string): readonly DailyCounter[];
  /** Total persisted anonymous profiles and how many were seen inside each window. */
  anonymousUsers(windows: ActivityWindows): AnonymousUserCounts;
  /** The number of products that are not soft-deleted (ARC-COST-6). */
  activeProducts(): number;
  /** The size in bytes of the active SQLite database (page count × page size). */
  databaseSizeBytes(): number;
}
