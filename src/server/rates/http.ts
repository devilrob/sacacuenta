/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createManualRateService } from '../../domain/rates/manual';
import type { ExchangeRateProvider, RateProviderKind } from '../../domain/rates/provider';
import type { ResolvedRate } from '../../domain/rates/resolver';
import { readEltoqueConfig, readEltoqueCredential, readRatesConfig, readRuntimeConfig, type RatesConfig } from '../config';
import { DatabaseError, isDatabaseReachable, openDatabase, type Database } from '../db';
import { createInstrumentRepository } from '../db/instrument-repository';
import { createManualRateRepository } from '../db/manual-rate-repository';
import { areMigrationsCurrent } from '../db/migrate';
import { createProviderHealthRepository } from '../db/provider-health-repository';
import { createRateSnapshotRepository } from '../db/rate-repository';
import { metricsCounterFor, withRefreshCounters } from '../metrics/counters';
import { EltoqueClient } from '../providers/eltoque';
import { MockRateProvider } from '../providers/mock';
import { currentRequestId, logger, logLegacyLine } from '../log';
import { quotableCodes } from './currencies';
import { referenceOf } from './reference';
import { createRateService, type ObservableRateService, type RateService, type RateServiceClock, type RateServiceIdGenerator, type RefreshRecord } from './service';
import { createStoredRateService } from './stored-service';
import { isSimulatedServer } from './simulation';
import { createProviderSync, type ProviderSync } from './sync';

/**
 * `GET /api/rates` (ARC-RATE-4/5/10, ARC-API-2/4/5/6/9, ARC-ID-7). HTTP/runtime composition of the accepted rate
 * service only: configuration comes from `readRatesConfig()` / `readRuntimeConfig()`, persistence from the
 * accepted DB adapters, and the provider is composed directly — `mock` → the accepted `MockRateProvider`, `manual` → `null` (manual
 * entries reach the resolver through the manual-rate service), and `eltoque` → the stored rates that `sync.ts` keeps up to date in the
 * background, so no request ever waits for elTOQUE. The provider registry is deliberately not used. This is the single composition point of the runtime.
 *
 * The route is public: nothing here reads cookies or touches identity, so it never creates a user (ARC-ID-7). Provider state
 * is data (ARC-RATE-10): every service outcome is `200`, and provider failure categories never reach the body. Only a failing
 * store maps to `503 SERVICE_UNAVAILABLE` (unreachable or not migrated) or `500 INTERNAL_ERROR`, sanitized.
 */

const systemClock: RateServiceClock = { now: () => new Date() };
const uuidIds: RateServiceIdGenerator = { newId: () => randomUUID() };

export interface RateCompositionInput {
  readonly dataDir: string;
  readonly rateProvider: RateProviderKind;
  readonly config: RatesConfig;
  readonly clock?: RateServiceClock;
  readonly ids?: RateServiceIdGenerator;
  /** Replaces the provider selected by `rateProvider` (tests drive failures through it). */
  readonly provider?: ExchangeRateProvider | null;
}

/**
 * The existing development/test fixture, read at runtime ONLY in mock mode. It is not part of the image
 * (`.dockerignore`), and the ignore hint keeps the build from tracing it (or the project root) into the server output.
 */
function loadMockProvider(): MockRateProvider {
  const path = join(/* turbopackIgnore: true */ process.cwd(), 'fixtures', 'rates', 'mock-rates.dev.json');
  return new MockRateProvider(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

function selectProvider(kind: RateProviderKind): ExchangeRateProvider | null {
  return kind === 'mock' ? loadMockProvider() : null;
}

/** The id under which elTOQUE API v2 writes its health log. */
const ELTOQUE_ID = 'eltoque-v2';

/** The active provider's identity (`ExchangeRateProvider.id` / `.kind`), or `null` when there is no fetched provider. */
export interface ActiveProviderIdentity {
  readonly id: string;
  readonly kind: RateProviderKind;
  /** Present only when the source is configured as a simulation. */
  readonly simulated?: true;
}

/**
 * Composes the accepted rate service over the managed database of `dataDir` together with the active provider identity
 * (the admin status view reads it). Every real refresh appends its outcome to `provider_health` (ARC-ENT-13).
 */
export function composeRates(input: RateCompositionInput): { readonly service: ObservableRateService; readonly provider: ActiveProviderIdentity | null } {
  const db = openDatabase({ dataDir: input.dataDir });
  const clock = input.clock ?? systemClock;
  const ids = input.ids ?? uuidIds;
  const instruments = createInstrumentRepository(db);
  const manualRates = createManualRateService({ repository: createManualRateRepository(db), clock, ids, isKnownCode: (code) => (quotableCodes(instruments) as readonly string[]).includes(code) });
  if (input.provider === undefined && input.rateProvider === 'eltoque') {
    const service = createStoredRateService({
      providerId: ELTOQUE_ID,
      instruments,
      snapshots: createRateSnapshotRepository(db),
      manualRates,
      health: createProviderHealthRepository(db),
      config: input.config,
      clock,
      syncIntervalSeconds: readEltoqueConfig().syncIntervalSeconds,
      isRunning: (attemptId) => syncSlot().current?.sync.isRunning(attemptId) ?? false,
    });
    return { service, provider: { id: ELTOQUE_ID, kind: 'eltoque', ...(readEltoqueConfig().simulated ? { simulated: true as const } : {}) } };
  }
  const provider = input.provider === undefined ? selectProvider(input.rateProvider) : input.provider;
  const service = createRateService({
    provider,
    snapshots: createRateSnapshotRepository(db),
    manualRates,
    config: input.config,
    clock,
    ids,
    // Each provider observation also bumps exactly one refresh counter, best-effort.
    health: withRefreshCounters(createProviderHealthRepository(db), metricsCounterFor(db, () => clock.now())),
    codes: () => quotableCodes(instruments),
    catalog: instruments,
  });
  return { service, provider: provider === null ? null : { id: provider.id, kind: provider.kind } };
}

/** Composes the accepted rate service over the managed database of `dataDir`. */
export function composeRateService(input: RateCompositionInput): RateService {
  return composeRates(input).service;
}

/**
 * One service per process and open database, so the refresh interval and single-flight hold across requests. It is
 * recomposed only when the managed connection was reopened or the provider kind changed.
 */
let composed: { readonly db: Database; readonly rateProvider: RateProviderKind; readonly service: ObservableRateService; readonly provider: ActiveProviderIdentity | null } | null = null;

function defaultComposition(): NonNullable<typeof composed> {
  const { dataDir, rateProvider } = readRuntimeConfig();
  const db = openDatabase({ dataDir });
  if (composed !== null && composed.db === db && composed.rateProvider === rateProvider) return composed;
  const { service, provider } = composeRates({ dataDir, rateProvider, config: readRatesConfig() });
  composed = { db, rateProvider, service, provider };
  return composed;
}

function defaultRateService(): RateService {
  return defaultComposition().service;
}

/** The process-wide composed rate service and its active provider identity, for the admin status service. */
export function defaultRateComposition(): { readonly service: ObservableRateService; readonly provider: ActiveProviderIdentity | null } {
  const { service, provider } = defaultComposition();
  return { service, provider };
}

/** The one synchronization of this process. On `globalThis`: Next bundles the startup hook and each route separately. */
const SYNC_KEY = Symbol.for('sacacuenta.server.rates.sync');
const TICK_MS = 15_000;
interface SyncSlot {
  current: { readonly db: Database; readonly sync: ProviderSync } | null;
  timer: NodeJS.Timeout | null;
}

function syncSlot(): SyncSlot {
  const holder = globalThis as unknown as Record<symbol, SyncSlot | undefined>;
  return (holder[SYNC_KEY] ??= { current: null, timer: null });
}

/** The process-wide synchronization with elTOQUE, or `null` when `RATE_PROVIDER` is another source. Creating it sends nothing. */
export function defaultProviderSync(): ProviderSync | null {
  const { dataDir, rateProvider } = readRuntimeConfig();
  if (rateProvider !== 'eltoque') return null;
  const db = openDatabase({ dataDir });
  const slot = syncSlot();
  if (slot.current?.db === db) return slot.current.sync;
  const { baseUrl, syncIntervalSeconds, simulated } = readEltoqueConfig();
  const sync = createProviderSync({
    provider: new EltoqueClient({ baseUrl, simulated, fetch: (input, init) => globalThis.fetch(input, init) }),
    credential: () => readEltoqueCredential(),
    instruments: createInstrumentRepository(db),
    health: withRefreshCounters(createProviderHealthRepository(db), metricsCounterFor(db)),
    clock: systemClock,
    newId: () => randomUUID(),
    intervalSeconds: syncIntervalSeconds,
    onError: (error) => logger.error('rate synchronization failed', { cause: error }),
  });
  slot.current = { db, sync };
  return sync;
}

/** Starts the automatic synchronization (startup hook). Does nothing for another source, and never twice. */
export function startProviderSync(): void {
  if (readRuntimeConfig().rateProvider !== 'eltoque') return;
  const slot = syncSlot();
  if (slot.timer !== null) return;
  const tick = (): void => {
    try {
      void defaultProviderSync()?.tick();
    } catch {
      // The database is not available yet; `/ready` reports it and the next tick tries again.
    }
  };
  slot.timer = setInterval(tick, TICK_MS);
  slot.timer.unref();
  tick();
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* API representation (ARC-RATE-10, ARC-API-9)                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

export type ProviderStatus = 'OK' | 'DEGRADED' | 'UNAVAILABLE';

export interface ApiRate {
  readonly code: string;
  /** Decimal string, verbatim (ARC-NUM-8); `null` when UNAVAILABLE. Never a JSON number. */
  readonly cupPerUnit: string | null;
  readonly status: ResolvedRate['status'];
  readonly ageSeconds: number | null;
  /** By age alone: `FRESH` or `STALE`; `null` when UNAVAILABLE. `isFallback` and `source` say the rest. */
  readonly freshness: ResolvedRate['freshness'];
  readonly observedAt: string | null;
  readonly source: string | null;
  readonly isMock: boolean;
  readonly isFallback: boolean;
  /** `MEDIAN` or `EMA` for a provider rate, as the provider says; otherwise `null`. */
  readonly calculation: ResolvedRate['calculation'] | null;
  /** A complete answer of the provider did not bring this currency. */
  readonly notPublished: boolean;
  /**
   * Present unless the currency is simply published: `NOT_PUBLISHED`, `REJECTED` (its last entry arrived and was discarded; the value, if any, is an earlier
   * one) or `UNKNOWN`. `origin` says who observed it: `PROVIDER`, `SIMULATION` or `UNKNOWN`.
   */
  readonly availability?: ResolvedRate['availability'];
  /** Present only when what was last said about this currency, `notPublished` included, comes from a simulation. */
  readonly simulated?: true;
  /** Present only when it is not known whether that came from the real service or from a simulation. A value then has `source: "unknown"`. */
  readonly unverified?: true;
}

function toApiRate(rate: ResolvedRate): ApiRate {
  return {
    code: rate.code,
    cupPerUnit: rate.cupPerUnit,
    status: rate.status,
    ageSeconds: rate.ageSeconds,
    freshness: rate.freshness,
    observedAt: rate.observedAt,
    source: rate.source,
    isMock: rate.isMock,
    isFallback: rate.isFallback,
    calculation: rate.calculation ?? null,
    notPublished: rate.notPublished ?? false,
    ...(rate.availability === undefined || rate.availability.state === 'PUBLISHED' ? {} : { availability: rate.availability }),
    ...(rate.simulated === true ? { simulated: true as const } : {}),
    ...(rate.unverified === true ? { unverified: true as const } : {}),
  };
}

/** The rates the public site offers, as every answer gives them: without the ones an administrator hides. */
export const publicRates = (rates: readonly ResolvedRate[]): ApiRate[] => rates.filter((rate) => rate.hidden !== true).map(toApiRate);

/** The rate with what lets the server recognise it later. Only a rate that a price can use, and whose origin is known, has one. */
function referenced(rate: ApiRate, now: Date): ApiRate & { readonly reference?: string } {
  const { code, cupPerUnit, source, isMock, observedAt, status } = rate;
  if (cupPerUnit === null || source === null || observedAt === null || (status !== 'FRESH' && status !== 'STALE')) return rate;
  const reference = referenceOf({ code, cupPerUnit, source, isMock, observedAt }, { now });
  return reference === null ? rate : { ...rate, reference };
}

/** ARC-RATE-10: `UNAVAILABLE` when no code resolves; `OK` when every code is FRESH primary data and the last refresh did not fail; else `DEGRADED`. */
export function providerStatus(rates: readonly ResolvedRate[], lastRefresh: RefreshRecord | null): ProviderStatus {
  if (rates.every((rate) => rate.status === 'UNAVAILABLE')) return 'UNAVAILABLE';
  const allFresh = rates.every((rate) => rate.status === 'FRESH' && !rate.isFallback);
  return allFresh && lastRefresh?.outcome !== 'FAILURE' ? 'OK' : 'DEGRADED';
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Envelope, request id, errors (ARC-API-2/4/5/6/8)                                                                    */
/* ------------------------------------------------------------------------------------------------------------------ */

type RatesErrorCode = 'METHOD_NOT_ALLOWED' | 'INTERNAL_ERROR' | 'SERVICE_UNAVAILABLE';

const ERROR_MESSAGES: Record<RatesErrorCode, string> = {
  METHOD_NOT_ALLOWED: 'The method is not allowed for this endpoint.',
  INTERNAL_ERROR: 'An unexpected error occurred.',
  SERVICE_UNAVAILABLE: 'The service is temporarily unavailable.',
};

/** ARC-API-5: `req_` + 32 lowercase hex characters from a CSPRNG; inbound `X-Request-Id` values are ignored. */
function newRequestId(): string {
  return currentRequestId() ?? `req_${randomBytes(16).toString('hex')}`;
}

function jsonResponse(body: unknown, status: number, requestId: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': requestId, ...extra },
  });
}

function apiError(status: number, code: RatesErrorCode, requestId: string, extra: Record<string, string> = {}): Response {
  return jsonResponse({ error: { code, message: ERROR_MESSAGES[code], requestId } }, status, requestId, extra);
}

export interface RatesHttpOptions {
  /** Defaults to the process-wide service composed from the runtime configuration. */
  readonly service?: RateService;
  /** Source of `meta.generatedAt`; pass the service's clock when injecting a service. */
  readonly clock?: RateServiceClock;
  /** Does the database answer and is it migrated? Decides 503 versus 500 for an unexpected failure. */
  readonly databaseHealthy?: () => boolean;
  /** One redacted JSON line per failed request (never a message, path or cause). Defaults to stderr. */
  readonly log?: (line: string) => void;
  readonly requestId?: () => string;
  /** Adds `reference` to every usable rate, for a page that can save a purchase with it (`./reference`). `GET /api/rates` does not. */
  readonly withReferences?: boolean;
}

/** Every method other than GET answers `405 METHOD_NOT_ALLOWED` with `Allow: GET` (ARC-API-6). */
export function ratesMethodNotAllowed(options: Pick<RatesHttpOptions, 'requestId'> = {}): Response {
  return apiError(405, 'METHOD_NOT_ALLOWED', (options.requestId ?? newRequestId)(), { Allow: 'GET' });
}

function defaultDatabaseHealthy(): boolean {
  const { dataDir } = readRuntimeConfig();
  return isDatabaseReachable(dataDir) && areMigrationsCurrent(dataDir);
}

function defaultLog(line: string): void {
  logLegacyLine(line);
}

/**
 * `GET /api/rates`: `200 {"data":{"rates":[…]},"meta":{"providerStatus","generatedAt","anyMock"}}` with one entry per
 * currency offered on the site, built-in ones first, `Cache-Control: no-store` and an `X-Request-Id`. A demonstration adds `meta.simulated`, also before
 * its first rate.
 */
export async function handleRatesRequest(options: RatesHttpOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newRequestId)();
  try {
    const service = options.service ?? defaultRateService();
    const resolved = await service.getRates();
    const rates = resolved.filter((rate) => rate.hidden !== true);
    const now = (options.clock ?? systemClock).now();
    const generatedAt = now.toISOString();
    return jsonResponse(
      {
        data: { rates: options.withReferences === true ? publicRates(resolved).map((rate) => referenced(rate, now)) : publicRates(resolved) },
        meta: { providerStatus: providerStatus(rates, service.lastRefresh()), generatedAt, anyMock: rates.some((rate) => rate.isMock), ...(options.service === undefined && isSimulatedServer() ? { simulated: true } : {}) },
      },
      200,
      requestId,
    );
  } catch (error) {
    let unavailable = error instanceof DatabaseError;
    if (!unavailable) {
      try {
        unavailable = !(options.databaseHealthy ?? defaultDatabaseHealthy)();
      } catch {
        unavailable = true;
      }
    }
    const code: RatesErrorCode = unavailable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
    (options.log ?? defaultLog)(JSON.stringify({ level: 'error', msg: 'rates request failed', code, requestId }));
    return apiError(unavailable ? 503 : 500, code, requestId);
  }
}
