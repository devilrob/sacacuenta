/** Author: Roberto Martin — www.getconnection.us */
import type { MetricsRepository } from '../../domain/metrics/repository';
import { adminApiError, adminCredentialsOf, adminFailure, adminJson, newAdminRequestId, type AdminAuthOptions } from '../admin/auth';
import { readRuntimeConfig } from '../config';
import { areMigrationsCurrent } from '../db/migrate';
import { isDatabaseReachable, openDatabase } from '../db';
import { createMetricsRepository } from '../db/metrics-repository';
import { getVersion } from '../ops/version';
import { utcDay } from './counters';

/**
 * The admin operational-metrics dashboard (ARC-ADM-4). `GET /api/admin/metrics`
 * (behind `requireAdmin` in the route) answers ONE aggregate document and changes nothing: it calls no rate provider, starts no
 * refresh, writes no counter, health row or file, runs no migration and touches no cache.
 *
 * Privacy: aggregates only — no profile, user, session, cookie or device id, no IP, token, secret, raw database
 * error or per-user row. The database size comes from SQLite (page count × page size) and never includes a path; the uptime is
 * the current process's; the version is the existing build metadata; readiness is exactly `isDatabaseReachable` and
 * `areMigrationsCurrent` (read-only; the ops data-directory probe, which writes a transient file, is not used).
 */

const DAY_MS = 86_400_000;
export const HISTORY_DAYS = 30;

export interface AdminMetricsDeps {
  readonly repository: MetricsRepository;
  readonly clock: { now(): Date };
  readonly version: () => string;
  readonly uptimeSeconds: () => number;
  readonly readiness: () => { readonly database: boolean; readonly migrations: boolean };
}

export interface AdminMetricsOptions extends AdminAuthOptions {
  /** Defaults to the process-wide composition over the managed database. */
  readonly deps?: AdminMetricsDeps;
}

function defaultDeps(): AdminMetricsDeps {
  const { dataDir } = readRuntimeConfig();
  return {
    repository: createMetricsRepository(openDatabase({ dataDir })),
    clock: { now: () => new Date() },
    version: () => getVersion().version,
    uptimeSeconds: () => process.uptime(),
    readiness: () => ({ database: isDatabaseReachable(dataDir), migrations: areMigrationsCurrent(dataDir) }),
  };
}

/** The last `HISTORY_DAYS` UTC days ending with `now`'s day, oldest first. */
export function historyDays(now: Date): string[] {
  return Array.from({ length: HISTORY_DAYS }, (_, index) => utcDay(new Date(now.getTime() - (HISTORY_DAYS - 1 - index) * DAY_MS)));
}

/** The aggregate document of one moment; every number is an integer and nothing identifies a person or a record. */
export function buildMetrics(deps: AdminMetricsDeps) {
  const now = deps.clock.now();
  const readiness = deps.readiness();
  const days = historyDays(now);
  const stored = deps.repository.dailyCounters(days[0] as string, days[days.length - 1] as string);
  const valueOf = (day: string, metric: string): number => stored.find((counter) => counter.day === day && counter.metric === metric)?.value ?? 0;
  const totals = deps.repository.counterTotals();
  return {
    users: deps.repository.anonymousUsers({
      since7d: new Date(now.getTime() - 7 * DAY_MS).toISOString(),
      since30d: new Date(now.getTime() - 30 * DAY_MS).toISOString(),
    }),
    products: { active: deps.repository.activeProducts() },
    counters: {
      totals: { valuationsServed: totals.valuations_served, rateRefreshSuccess: totals.rate_refresh_success, rateRefreshFailure: totals.rate_refresh_failure },
      last30Days: days.map((day) => ({
        day,
        valuationsServed: valueOf(day, 'valuations_served'),
        rateRefreshSuccess: valueOf(day, 'rate_refresh_success'),
        rateRefreshFailure: valueOf(day, 'rate_refresh_failure'),
      })),
    },
    database: { sizeBytes: deps.repository.databaseSizeBytes() },
    runtime: { version: deps.version(), uptimeSeconds: Math.floor(deps.uptimeSeconds()) },
    readiness: { database: readiness.database, migrations: readiness.migrations },
  };
}

/** `GET /api/admin/metrics`: `200 {"data":{users,products,counters,database,runtime,readiness}}`, `Cache-Control: no-store`. */
export function handleAdminMetrics(_request: Request, options: AdminMetricsOptions = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  try {
    return adminJson({ data: buildMetrics(options.deps ?? defaultDeps()) }, 200, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return adminFailure(error, requestId, options);
  }
}

/** ARC-API-6: `405` with `Allow: GET`; the route runs it behind `requireAdmin`, so an unauthenticated caller gets `401` first. */
export function adminMetricsMethodNotAllowed(options: Pick<AdminAuthOptions, 'credentials' | 'requestId'> = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  return adminApiError('METHOD_NOT_ALLOWED', requestId, { Allow: 'GET' });
}
