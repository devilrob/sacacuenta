/** Author: Roberto Martin — www.getconnection.us */
import { statfsSync } from 'node:fs';
import { adsEnabled, runtimeAdsConfig } from '../ads/flag';
import { readAdminCredentials, readEltoqueConfig, readRatesConfig, readRuntimeConfig, readTrustProxy } from '../config';
import { openDatabase } from '../db';
import { createAdminAuditLog } from '../db/admin-audit-repository';
import { createManualRateRepository } from '../db/manual-rate-repository';
import { createMetricsRepository } from '../db/metrics-repository';
import { buildUsage, defaultMetricsDeps, historyDays, type Usage } from '../metrics/service';
import { readBackupStatus } from '../ops/backup-status';
import { getReadiness } from '../ops/ready';
import { getVersion } from '../ops/version';
import { adminApiError, adminCheckCsrf, adminCredentialsOf, adminCsrfFailureResponse, adminFailure, adminJson, closeOtherAdminSessions, newAdminRequestId, openAdminSessions, readAdminBody, type AdminAuthOptions } from './auth';
import { currentEltoqueStatus, type EltoqueStatus } from './eltoque-service';

/**
 * The three screens of the panel that only tell how things are: Resumen, Seguridad and Sistema. Every route runs `requireAdmin` first; the one change
 * (closing the other sessions) also passes the CSRF check and leaves its audit row.
 *
 * What they may tell: states, sizes, dates and totals. Never a product, a price, a note or an id of a merchant (nothing here can read them), and never
 * a path, an address, a key or a setting that is secret.
 */

const DAY_MS = 86_400_000;
export const LOG_PAGE = 20;
const RECENT = 5;

/* Sistema */

export type SystemStatus = Awaited<ReturnType<typeof systemStatus>>;

function freeBytes(dataDir: string): number | null {
  try {
    const { bavail, bsize } = statfsSync(dataDir);
    return bavail * bsize;
  } catch {
    return null;
  }
}

/** Always available, also on a small private installation: it is about the server and not about who uses it. */
export async function systemStatus(now = new Date()) {
  const { dataDir } = readRuntimeConfig();
  const { version, commit, buildTime } = getVersion();
  const { checks } = await getReadiness(dataDir);
  const repository = createMetricsRepository(openDatabase({ dataDir }));
  const days = historyDays(now);
  const syncs = (metric: string): number =>
    repository
      .dailyCounters(days[0] as string, days[days.length - 1] as string)
      .filter((counter) => counter.metric === metric)
      .reduce((sum, { value }) => sum + value, 0);
  const { freshMaxAgeSeconds, staleMaxAgeSeconds } = readRatesConfig();
  return {
    application: { version, commit, buildTime, uptimeSeconds: Math.floor(process.uptime()) },
    checks: { dataDir: checks.dataDir, database: checks.database, migrations: checks.migrations },
    storage: { databaseBytes: repository.databaseSizeBytes(), freeBytes: freeBytes(dataDir) },
    backup: readBackupStatus(dataDir, now),
    updates30d: { ok: syncs('rate_refresh_success'), failed: syncs('rate_refresh_failure') },
    settings: {
      freshMaxAgeSeconds,
      staleMaxAgeSeconds,
      syncIntervalSeconds: readRuntimeConfig().rateProvider === 'eltoque' ? readEltoqueConfig().syncIntervalSeconds : null,
      adsEnabled: adsEnabled(runtimeAdsConfig()),
    },
  };
}

/* Seguridad */

export interface LogEntry {
  readonly position: number;
  readonly at: string;
  readonly action: string;
  /** The currency of a rate or of a shown or hidden currency. */
  readonly code: string | null;
  /** Of a manual rate: what it was put at, and how it is used. */
  readonly cupPerUnit: string | null;
  readonly mode: string | null;
}

function logEntries(limit: number, before?: number): readonly LogEntry[] {
  const db = openDatabase({ dataDir: readRuntimeConfig().dataDir });
  const manualRates = createManualRateRepository(db);
  return createAdminAuditLog(db)
    .recent(limit, before)
    .map(({ position, at, action, target }) => {
      const rate = target !== null && action.startsWith('manual_rate_') ? manualRates.findById(target) : null;
      return { position, at, action, code: rate?.code ?? (action.startsWith('instrument_') ? target : null), cupPerUnit: rate?.cupPerUnit ?? null, mode: rate?.mode ?? null };
    });
}

const failedToday = (now: Date): number =>
  createAdminAuditLog(openDatabase({ dataDir: readRuntimeConfig().dataDir })).countSince('login_failed', new Date(now.getTime() - DAY_MS).toISOString());

export type SecurityStatus = ReturnType<typeof securityStatus>;

export function securityStatus(request: Request, before?: number, now = new Date()) {
  const credentials = readAdminCredentials();
  const page = logEntries(LOG_PAGE + 1, before);
  const entries = page.slice(0, LOG_PAGE);
  return {
    secondStep: credentials?.secondStep.state === 'ON',
    access: credentials?.access ?? 'public',
    sessions: openAdminSessions(request),
    failedLogins24h: failedToday(now),
    log: { entries, before: page.length > LOG_PAGE ? (entries[entries.length - 1] as LogEntry).position : null },
  };
}

/* Resumen */

export interface Overview {
  readonly eltoque: EltoqueStatus;
  readonly system: SystemStatus;
  readonly usage: Usage;
  readonly failedLogins24h: number;
  readonly recent: readonly LogEntry[];
}

export async function overview(now = new Date()): Promise<Overview> {
  return { eltoque: currentEltoqueStatus(), system: await systemStatus(now), usage: buildUsage(defaultMetricsDeps()), failedLogins24h: failedToday(now), recent: logEntries(RECENT) };
}

/* HTTP */

async function answer(options: AdminAuthOptions, read: (requestId: string) => unknown): Promise<Response> {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  try {
    return adminJson({ data: await read(requestId) }, 200, requestId);
  } catch (error) {
    return adminFailure(error, requestId, options);
  }
}

export const handleOverview = (options: AdminAuthOptions = {}): Promise<Response> => answer(options, () => overview());
export const handleSystem = (options: AdminAuthOptions = {}): Promise<Response> => answer(options, () => systemStatus());

/** `GET /api/admin/security`, with `?before=<position>` for the older entries of the log. Any other value of it means the newest ones. */
export function handleSecurity(request: Request, options: AdminAuthOptions = {}): Promise<Response> {
  const before = new URL(request.url).searchParams.get('before') ?? '';
  return answer(options, () => securityStatus(request, /^[1-9][0-9]{0,14}$/.test(before) ? Number(before) : undefined));
}

/** `POST /api/admin/security/sessions` with `{}`: closes every session of the Owner except the one that asks. */
export async function handleCloseOtherSessions(request: Request, options: AdminAuthOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  const csrf = adminCheckCsrf(request, { trustProxy: options.trustProxy ?? readTrustProxy() });
  if (!csrf.ok) return adminCsrfFailureResponse(csrf, { requestId: () => requestId });
  const body = await readAdminBody(request);
  if (!body.ok) return adminApiError(body.code, requestId);
  if (!/^\s*(?:\{\s*\})?\s*$/.test(body.text)) return adminApiError('VALIDATION_FAILED', requestId);
  return answer({ ...options, requestId: () => requestId }, () => ({ closed: closeOtherAdminSessions(request, requestId, options), security: securityStatus(request) }));
}

export function panelMethodNotAllowed(allow: string, options: Pick<AdminAuthOptions, 'credentials' | 'requestId'> = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  return adminCredentialsOf(options) === null ? adminApiError('NOT_FOUND', requestId) : adminApiError('METHOD_NOT_ALLOWED', requestId, { Allow: allow });
}
