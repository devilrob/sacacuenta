/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import type { AdminAuditRepository } from '../../domain/admin/repository';
import { availabilityOf, isUsableInstrument, type Availability, type InstrumentRepository, type StoredInstrument } from '../../domain/rates/catalog';
import { isManualRateActive, type ManualRateRepository, type QuotableCurrencyCode } from '../../domain/rates/manual';
import type { ProviderHealthLog } from '../../domain/rates/provider-health';
import type { ResolvedRate } from '../../domain/rates/resolver';
import { readRuntimeConfig, readTrustProxy } from '../config';
import { openDatabase } from '../db';
import { createAdminAuditRepository } from '../db/admin-audit-repository';
import { createInstrumentRepository } from '../db/instrument-repository';
import { createManualRateRepository } from '../db/manual-rate-repository';
import { createProviderHealthRepository } from '../db/provider-health-repository';
import { defaultProviderSync, defaultRateComposition } from '../rates/http';
import type { ObservableRateService } from '../rates/service';
import type { ProviderSync, SyncResult } from '../rates/sync';
import { adminAuditRecord } from './audit';
import { adminApiError, adminCheckCsrf, adminCredentialsOf, adminCsrfFailureResponse, adminFailure, adminJson, newAdminRequestId, readAdminBody, type AdminAuthOptions } from './auth';

/**
 * What the owner's dashboard needs to know and do about elTOQUE. Every route runs `requireAdmin` first; the changes also pass the CSRF check.
 *
 * - `GET /api/admin/eltoque`: read-only and local. It never contacts elTOQUE and never contains the key or any part of it.
 * - `POST …/test`: asks elTOQUE once and stores nothing.
 * - `POST …/sync`: synchronizes now; the new rates and the audit row are one transaction. If a synchronization was already running, the click joins it
 *   and leaves a `rates_sync_join` row with its own request id.
 * - `POST …/instruments/{code}` with `{"visible": boolean}`: shows or hides a published currency, with its audit row.
 */

export interface AdminEltoqueDeps {
  /** `null` when `RATE_PROVIDER` is another source. */
  readonly sync: ProviderSync | null;
  readonly rates: Pick<ObservableRateService, 'snapshotRates'>;
  readonly instruments: InstrumentRepository;
  readonly manualRates: Pick<ManualRateRepository, 'history'>;
  readonly health: Pick<ProviderHealthLog, 'recentFailures'>;
  readonly audit: AdminAuditRepository;
  readonly clock: { now(): Date };
  readonly newId: () => string;
}

export interface AdminEltoqueOptions extends AdminAuthOptions {
  readonly deps?: AdminEltoqueDeps;
}

const PROVIDER_ID = 'eltoque-v2';
const RECENT_ERRORS = 5;
/** A permanent manual rate this old gets a reminder. It keeps working. */
const OLD_MANUAL_RATE_MS = 30 * 86_400_000;

function defaultDeps(): AdminEltoqueDeps {
  const db = openDatabase({ dataDir: readRuntimeConfig().dataDir });
  return {
    sync: defaultProviderSync(),
    rates: defaultRateComposition().service,
    instruments: createInstrumentRepository(db),
    manualRates: createManualRateRepository(db),
    health: createProviderHealthRepository(db),
    audit: createAdminAuditRepository(db),
    clock: { now: () => new Date() },
    newId: () => randomUUID(),
  };
}

/**
 * `NEW` waits for the administrator; `NOT_USABLE` is a cryptocurrency or an unknown type, listed only. Without an automatic value: `NOT_PUBLISHED`, `REJECTED`
 * (it came, and its entry was discarded) or `UNKNOWN` (no answer has settled whether it is published).
 */
export type InstrumentSiteState = 'SHOWN' | 'HIDDEN' | 'NEW' | 'NOT_PUBLISHED' | 'REJECTED' | 'UNKNOWN' | 'NOT_USABLE';

const withoutValue = ({ state }: Availability): 'NOT_PUBLISHED' | 'REJECTED' | 'UNKNOWN' => (state === 'PUBLISHED' ? 'UNKNOWN' : state);

function siteState(instrument: StoredInstrument, builtIn: boolean, availability: Availability): InstrumentSiteState {
  if (!isUsableInstrument(instrument.kind, instrument.code)) return 'NOT_USABLE';
  if (!instrument.published) return withoutValue(availability);
  if (instrument.visible) return 'SHOWN';
  return builtIn || instrument.activatedAt !== null ? 'HIDDEN' : 'NEW';
}

export function eltoqueStatus(deps: AdminEltoqueDeps) {
  const now = deps.clock.now();
  const rates = deps.rates.snapshotRates();
  const stored = deps.instruments.list();
  const known = new Set<string>(rates.map((rate) => rate.code));
  const simulated = deps.sync?.simulated === true;
  const state = deps.instruments.syncState();
  const rejectedAt = (code: string): string | null => state?.rejections.find((rejection) => rejection.code === code)?.at ?? null;
  const neverPublished = stored.length === 0 ? [] : rates.filter((rate) => !stored.some((instrument) => instrument.code === rate.code));
  const usable = rates.filter((rate) => rate.hidden !== true);
  const priced = usable.filter((rate) => rate.status === 'FRESH' || rate.status === 'STALE');
  return {
    active: deps.sync !== null,
    /** The server is configured with a simulated elTOQUE: everything it says is invented, also before the first answer. */
    simulated,
    connection: deps.sync?.status() ?? null,
    recentErrors: deps.health.recentFailures(PROVIDER_ID, RECENT_ERRORS).map(({ at, errorCategory, origin }) => ({ at, category: errorCategory, origin: origin ?? ('UNKNOWN' as const) })),
    instruments: [
      ...stored.map((instrument) => ({ instrument, availability: availabilityOf(instrument.code, instrument, state) })).map(({ instrument, availability }) => ({
        code: instrument.code,
        name: instrument.name,
        kind: instrument.kind,
        calculation: instrument.calculation,
        cupPerUnit: instrument.cupPerUnit,
        observedAt: instrument.observedAt,
        unpublishedAt: instrument.unpublishedAt,
        /** The stored value is invented; it can outlive the simulation it came from. */
        isMock: instrument.isMock,
        /** Who gave the stored value; `null` without one. */
        valueOrigin: instrument.cupPerUnit === null ? null : instrument.origin,
        /** Who gave its value while it is published; otherwise, who said that it is not, or sent the entry that was discarded. */
        origin: instrument.published ? instrument.origin : availability.origin,
        /** Its last entry arrived and was discarded: when, and who sent it. The stored value, if any, is an earlier one. */
        rejection: availability.state === 'REJECTED' ? { at: rejectedAt(instrument.code), origin: availability.origin } : null,
        site: siteState(instrument, known.has(instrument.code), availability),
        /** Hidden by the administrator; also said of one that is no longer published, so that it can be shown again with a manual rate. */
        hidden: instrument.ownerVisible === false,
      })),
      ...neverPublished.map(({ code }) => ({ code, availability: availabilityOf(code, undefined, state) })).map(({ code, availability }) => ({
        code, name: code, kind: null, calculation: null, cupPerUnit: null, observedAt: null, unpublishedAt: null, isMock: false, valueOrigin: null, origin: availability.origin,
        rejection: availability.state === 'REJECTED' ? { at: rejectedAt(code), origin: availability.origin } : null, site: withoutValue(availability), hidden: false,
      })),
    ],
    summary: {
      offered: usable.length,
      priced: priced.length,
      /** Rates a visitor sees now with a valid value of elTOQUE, whichever synchronization brought it. Not a count of any one answer. */
      publishedFromProvider: publishedFromProvider(rates, simulated),
      withoutRate: usable.filter((rate) => !priced.includes(rate)).map((rate) => rate.code),
      stale: usable.filter((rate) => rate.status === 'STALE' && rate.source === 'eltoque' && rate.isMock === simulated).map((rate) => rate.code),
      manualInUse: usable.filter((rate) => rate.source === 'manual' && !rate.isFallback).map((rate) => rate.code),
      fallbackInUse: usable.filter((rate) => rate.source === 'manual' && rate.isFallback).map((rate) => rate.code),
      oldManualRates: rates
        .filter((rate) => deps.manualRates.history(rate.code as QuotableCurrencyCode).some((entry) => isManualRateActive(entry, now) && entry.expiresAt === null && now.getTime() - Date.parse(entry.createdAt) >= OLD_MANUAL_RATE_MS))
        .map((rate) => rate.code),
    },
  };
}

export type EltoqueStatus = ReturnType<typeof eltoqueStatus>;

/** The status of the running server. */
export const currentEltoqueStatus = (): EltoqueStatus => eltoqueStatus(defaultDeps());

export function handleEltoqueStatus(options: AdminEltoqueOptions = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  try {
    return adminJson({ data: eltoqueStatus(options.deps ?? defaultDeps()) }, 200, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return adminFailure(error, requestId, options);
  }
}

/** The checks every change shares, and its JSON body (an empty one counts as `{}`). */
async function readChange(request: Request, requestId: string, options: AdminEltoqueOptions): Promise<Response | Readonly<Record<string, unknown>>> {
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  const csrf = adminCheckCsrf(request, { trustProxy: options.trustProxy ?? readTrustProxy() });
  if (!csrf.ok) return adminCsrfFailureResponse(csrf, { requestId: () => requestId });
  const body = await readAdminBody(request);
  if (!body.ok) return adminApiError(body.code, requestId);
  try {
    const value = JSON.parse(body.text.trim() === '' ? '{}' : body.text) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : invalidBody(requestId);
  } catch {
    return adminApiError('MALFORMED_JSON', requestId);
  }
}

const invalidBody = (requestId: string): Response => adminJson({ error: { code: 'VALIDATION_FAILED', message: 'The request is invalid.', requestId } }, 400, requestId);

/** Rates a visitor sees now with a value of the configured elTOQUE, real or simulated, that is still valid: not hidden, not expired and not replaced by a manual one. */
const publishedFromProvider = (rates: readonly ResolvedRate[], simulated: boolean): number =>
  rates.filter((rate) => rate.hidden !== true && rate.source === 'eltoque' && rate.isMock === simulated && (rate.status === 'FRESH' || rate.status === 'STALE')).length;

/** `POST …/test` and `POST …/sync`. The outcome is data (`200`): a provider failure is not a failure of this request. */
export async function handleEltoqueAction(request: Request, action: 'test' | 'sync', options: AdminEltoqueOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newAdminRequestId)();
  const body = await readChange(request, requestId, options);
  if (body instanceof Response) return body;
  if (Object.keys(body).length > 0) return invalidBody(requestId);
  try {
    const deps = options.deps ?? defaultDeps();
    const audit = (joined: boolean): void => deps.audit.append(adminAuditRecord(joined ? 'rates_sync_join' : 'rates_sync', { id: deps.newId(), at: deps.clock.now().toISOString(), requestId }));
    const result: SyncResult | null = deps.sync === null ? null : action === 'test' ? await deps.sync.testConnection() : await deps.sync.syncNow(audit);
    const answer = result ?? { outcome: 'DISABLED', retryInSeconds: null, received: null, rates: null, rejected: null, applied: null, recorded: true };
    return adminJson({ data: { result: answer, status: eltoqueStatus(deps) } }, 200, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return adminFailure(error, requestId, options);
  }
}

export async function handleInstrumentVisibility(request: Request, code: string, options: AdminEltoqueOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newAdminRequestId)();
  const body = await readChange(request, requestId, options);
  if (body instanceof Response) return body;
  const { visible, ...rest } = body;
  if (typeof visible !== 'boolean' || Object.keys(rest).length > 0) return invalidBody(requestId);
  try {
    const deps = options.deps ?? defaultDeps();
    const instrument = deps.instruments.list().find((candidate) => candidate.code === code);
    if (instrument === undefined || !isUsableInstrument(instrument.kind, code)) return adminApiError('NOT_FOUND', requestId);
    const at = deps.clock.now().toISOString();
    deps.instruments.setVisible(code, visible, at, () => deps.audit.append(adminAuditRecord(visible ? 'instrument_show' : 'instrument_hide', { id: deps.newId(), at, requestId, target: code })));
    return adminJson({ data: { status: eltoqueStatus(deps) } }, 200, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return adminFailure(error, requestId, options);
  }
}
