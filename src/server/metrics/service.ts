/** Author: Roberto Martin — www.getconnection.us */
import type { MetricsRepository } from '../../domain/metrics/repository';
import { adminApiError, adminCredentialsOf, adminFailure, adminJson, newAdminRequestId, type AdminAuthOptions } from '../admin/auth';
import { readRuntimeConfig } from '../config';
import { openDatabase } from '../db';
import { createMetricsRepository } from '../db/metrics-repository';
import { utcDay } from './counters';

/**
 * How much the site is used (ARC-ADM-4). `GET /api/admin/metrics` (behind `requireAdmin` in the route) answers ONE aggregate document and changes nothing.
 *
 * Privacy: totals only — no profile, user, session, cookie or device id and no per-user row. With fewer than `MIN_BROWSERS` active browsers in 30 days a
 * total could describe one merchant, so NO figure leaves the server, not even how many there were. The state of the installation is not usage: it is in
 * `/api/admin/system`, always.
 */

const DAY_MS = 86_400_000;
export const HISTORY_DAYS = 30;
/** Decision of the Owner. */
export const MIN_BROWSERS = 5;

export interface AdminMetricsDeps {
  readonly repository: MetricsRepository;
  readonly clock: { now(): Date };
}

export interface AdminMetricsOptions extends AdminAuthOptions {
  /** Defaults to the process-wide composition over the managed database. */
  readonly deps?: AdminMetricsDeps;
}

export type Usage =
  | { readonly enough: false }
  | {
      readonly enough: true;
      readonly browsers: { /** `null`: fewer than `MIN_BROWSERS`. */ readonly active7d: number | null; readonly active30d: number };
      readonly products: number;
      readonly calculations: { readonly total: number; readonly byDay: readonly { readonly day: string; readonly value: number }[] };
    };

export function defaultMetricsDeps(): AdminMetricsDeps {
  return { repository: createMetricsRepository(openDatabase({ dataDir: readRuntimeConfig().dataDir })), clock: { now: () => new Date() } };
}

/** The last `HISTORY_DAYS` UTC days ending with `now`'s day, oldest first. */
export function historyDays(now: Date): string[] {
  return Array.from({ length: HISTORY_DAYS }, (_, index) => utcDay(new Date(now.getTime() - (HISTORY_DAYS - 1 - index) * DAY_MS)));
}

/** The aggregate document of one moment; every number is an integer and nothing identifies a person or a record. */
export function buildUsage({ repository, clock }: AdminMetricsDeps): Usage {
  const now = clock.now();
  const { active7d, active30d } = repository.anonymousUsers({
    since7d: new Date(now.getTime() - 7 * DAY_MS).toISOString(),
    since30d: new Date(now.getTime() - 30 * DAY_MS).toISOString(),
  });
  if (active30d < MIN_BROWSERS) return { enough: false };
  const days = historyDays(now);
  const stored = repository.dailyCounters(days[0] as string, days[days.length - 1] as string).filter(({ metric }) => metric === 'valuations_served');
  const byDay = days.map((day) => ({ day, value: stored.find((counter) => counter.day === day)?.value ?? 0 }));
  return {
    enough: true,
    browsers: { active7d: active7d < MIN_BROWSERS ? null : active7d, active30d },
    products: repository.activeProducts(),
    calculations: { total: byDay.reduce((sum, { value }) => sum + value, 0), byDay },
  };
}

/** `GET /api/admin/metrics`: `200 {"data":Usage}`, `Cache-Control: no-store`. */
export function handleAdminMetrics(_request: Request, options: AdminMetricsOptions = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  try {
    return adminJson({ data: buildUsage(options.deps ?? defaultMetricsDeps()) }, 200, requestId, { 'Cache-Control': 'no-store' });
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
