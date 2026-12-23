/** Author: Roberto Martin — www.getconnection.us */
import { METRIC_NAMES, type CounterTotals, type DailyCounter, type MetricName, type MetricsRepository } from '../../domain/metrics/repository';
import { migrationExecutor, type Database, type SqlRow } from './connection';

/**
 * SQLite adapter of the `MetricsRepository` port over the schema of `migrations/0010_daily_counters.sql` (ARC-ENT-13,
 * ARC-DB-4). Data manipulation and aggregate reads only, on the ONE managed connection through the DB layer's internal executor:
 * no schema change, no other table written, no environment read and no HTTP concern. The counter is raised by one atomic upsert
 * (`value = value + excluded.value`); application code never reads and rewrites it. Identity and inventory rows are only
 * COUNTED (aggregate statements): no id, token or profile column is selected, so nothing individual can leave this module.
 * Store failures are thrown as they are.
 */
export function createMetricsRepository(db: Database): MetricsRepository {
  const sql = migrationExecutor(db);
  const known: readonly string[] = METRIC_NAMES;

  const number = (row: SqlRow | undefined, column: string): number => {
    const value = row?.[column];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError('metrics aggregate returned an unexpected value');
    return value;
  };

  return {
    increment(day, metric, delta) {
      if (!Number.isSafeInteger(delta) || delta < 1) throw new RangeError('a counter increment must be a positive integer');
      sql.run(
        'INSERT INTO daily_counters (day, metric, value) VALUES (?, ?, ?) ON CONFLICT (day, metric) DO UPDATE SET value = value + excluded.value',
        day,
        metric,
        delta,
      );
    },

    counterTotals(): CounterTotals {
      const totals: Record<MetricName, number> = { valuations_served: 0, rate_refresh_success: 0, rate_refresh_failure: 0 };
      for (const row of sql.all('SELECT metric, SUM(value) AS total FROM daily_counters GROUP BY metric')) {
        const metric = row['metric'];
        if (typeof metric !== 'string' || !known.includes(metric)) throw new TypeError('daily_counters returned an unexpected metric');
        totals[metric as MetricName] = number(row, 'total');
      }
      return totals;
    },

    dailyCounters(fromDay, toDay): readonly DailyCounter[] {
      return sql.all('SELECT day, metric, value FROM daily_counters WHERE day >= ? AND day <= ? ORDER BY day, metric', fromDay, toDay).map((row) => {
        const { day, metric } = row;
        if (typeof day !== 'string' || typeof metric !== 'string' || !known.includes(metric)) throw new TypeError('daily_counters returned an unexpected row');
        return { day, metric: metric as MetricName, value: number(row, 'value') };
      });
    },

    anonymousUsers({ since7d, since30d }) {
      const row = sql.all(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END), 0) AS active7d,
                COALESCE(SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END), 0) AS active30d
           FROM users`,
        since7d,
        since30d,
      )[0];
      return { total: number(row, 'total'), active7d: number(row, 'active7d'), active30d: number(row, 'active30d') };
    },

    activeProducts() {
      return number(sql.all('SELECT COUNT(*) AS n FROM products WHERE deleted_at IS NULL')[0], 'n');
    },

    databaseSizeBytes() {
      return number(sql.all('PRAGMA page_count')[0], 'page_count') * number(sql.all('PRAGMA page_size')[0], 'page_size');
    },
  };
}
