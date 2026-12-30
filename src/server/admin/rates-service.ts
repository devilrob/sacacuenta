/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import type { AdminRatesUnitOfWork } from '../../domain/admin/repository';
import { CURRENCIES } from '../../domain/rates/currencies';
import { createManualRateService, isManualRateActive, MANUAL_RATE_MODES, ManualRateError, type ManualRate, type ManualRateRepository, type QuotableCurrencyCode } from '../../domain/rates/manual';
import type { ProviderHealthRepository } from '../../domain/rates/provider-health';
import type { ResolvedRate } from '../../domain/rates/resolver';
import { readRuntimeConfig, readTrustProxy } from '../config';
import { openDatabase } from '../db';
import { createAdminRatesUnitOfWork, createManualRateRepository } from '../db/manual-rate-repository';
import { createProviderHealthRepository } from '../db/provider-health-repository';
import { defaultRateComposition, type ActiveProviderIdentity } from '../rates/http';
import type { ObservableRateService } from '../rates/service';
import { adminApiError, adminCheckCsrf, adminCredentialsOf, adminCsrfFailureResponse, adminFailure, adminJson, newAdminRequestId, readAdminBody, type AdminAuthOptions } from './auth';
import { adminAuditRecord, withAudit } from './audit';

/**
 * Admin rates service (ARC-ADM-3/4, ARC-RATE-10/11, ARC-ENT-13).
 * No SQL here (ARC-DB-4): everything goes through the domain ports.
 *
 * - Status (`GET /api/admin/rates`) is observational and read-only: it never starts a provider refresh, never writes a health row
 *   and never changes a rate. It reports the active provider (id, kind), every quotable code's resolution (status, age, source),
 *   the newest health success and failure of that provider (the failure CATEGORY only, never an error text), the active
 *   manual entries and `anyMock`. Nothing secret exists in it: no token, credential, header, provider response or session.
 * - Create (`POST /api/admin/rates/manual`) and revoke (`POST /api/admin/rates/manual/{id}/revoke`) run the existing manual-rate
 *   service (ARC-RATE-11: mandatory reason, optional expiry, immutable entries, a new entry supersedes) INSIDE one
 *   `AdminRatesUnitOfWork` transaction together with their audit row (ARC-ADM-3): both commit or neither does.
 * - Every route runs `requireAdmin` first (the route files); the mutations additionally pass the ARC-SEC-8 CSRF check.
 * - Error codes are the existing ARC-API-8 ones only. Revoking an entry that is unknown or already revoked is `404 NOT_FOUND`
 *   (a revoked entry is no longer an admin resource; the same rule as a repeated delete of a soft-deleted product); it
 *   writes nothing, so no audit row exists for it.
 */

export interface AdminRatesDeps {
  /** Read-only: the status view never refreshes the provider (`snapshotRates`). */
  readonly rates: Pick<ObservableRateService, 'snapshotRates'>;
  readonly provider: ActiveProviderIdentity | null;
  readonly health: Pick<ProviderHealthRepository, 'summary'>;
  /** Read side only (`history`); mutations go through `unitOfWork`. */
  readonly manualRates: Pick<ManualRateRepository, 'history'>;
  readonly unitOfWork: AdminRatesUnitOfWork;
  readonly clock: { now(): Date };
  readonly ids: { newId(): string };
}

export interface AdminRatesOptions extends AdminAuthOptions {
  /** Defaults to the process-wide composition over the managed database. */
  readonly deps?: AdminRatesDeps;
}

const QUOTABLE_CODES: readonly QuotableCurrencyCode[] = CURRENCIES.filter((currency) => currency.quotable).map((currency) => currency.code as QuotableCurrencyCode);
/** Far more than one currency ever has active at once. */
const MAX_REPLACED = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function defaultDeps(): AdminRatesDeps {
  const { service, provider } = defaultRateComposition();
  const db = openDatabase({ dataDir: readRuntimeConfig().dataDir });
  return {
    rates: service,
    provider,
    health: createProviderHealthRepository(db),
    manualRates: createManualRateRepository(db),
    unitOfWork: createAdminRatesUnitOfWork(db),
    clock: { now: () => new Date() },
    ids: { newId: () => randomUUID() },
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Payloads                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

function rateView(rate: ResolvedRate) {
  return {
    code: rate.code,
    status: rate.status,
    ageSeconds: rate.ageSeconds,
    freshness: rate.freshness,
    notPublished: rate.notPublished ?? false,
    hidden: rate.hidden ?? false,
    eligible: rate.ineligible !== true,
    source: rate.source,
    observedAt: rate.observedAt,
    cupPerUnit: rate.cupPerUnit,
    isMock: rate.isMock,
    isFallback: rate.isFallback,
  };
}

/** A manual entry as the admin sees it. `createdBy` is left out on purpose; nothing here is a secret. */
function manualRateView(rate: ManualRate) {
  return {
    id: rate.id,
    code: rate.code,
    mode: rate.mode,
    cupPerUnit: rate.cupPerUnit,
    reason: rate.reason,
    createdAt: rate.createdAt,
    expiresAt: rate.expiresAt,
    revokedAt: rate.revokedAt,
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Responses                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

/** For every currency and mode with an active manual rate: the rate that would apply without the manual ones of that mode. */
function withoutManual(deps: Pick<AdminRatesDeps, 'rates'>, active: readonly ManualRate[]) {
  return MANUAL_RATE_MODES.flatMap((mode) => {
    const codes = new Set<string>(active.filter((rate) => rate.mode === mode).map((rate) => rate.code));
    return codes.size === 0 ? [] : deps.rates.snapshotRates(mode).filter((rate) => codes.has(rate.code)).map(({ code, status, cupPerUnit, source, isMock, isFallback }) => ({ code, mode, status, cupPerUnit, source, isMock, isFallback }));
  });
}

type FieldCode = 'REQUIRED' | 'INVALID_TYPE' | 'INVALID_FORMAT' | 'INVALID_DECIMAL' | 'INVALID_ENUM' | 'TOO_SHORT' | 'TOO_LONG' | 'UNKNOWN_FIELD';
interface FieldIssue {
  readonly path: string;
  readonly code: FieldCode;
  readonly message: string;
}
const FIELD_MESSAGES: Record<FieldCode, string> = {
  REQUIRED: 'This field is required.',
  INVALID_TYPE: 'This field has the wrong type.',
  INVALID_FORMAT: 'This field has an invalid format.',
  INVALID_DECIMAL: 'This field is not a valid decimal.',
  INVALID_ENUM: 'This field has an invalid value.',
  TOO_SHORT: 'This field is too short.',
  TOO_LONG: 'This field is too long.',
  UNKNOWN_FIELD: 'This field is not allowed.',
};
const issue = (path: string, code: FieldCode): FieldIssue => ({ path, code, message: FIELD_MESSAGES[code] });

/** ARC-API-7: `400 VALIDATION_FAILED` with `details.fields`; the messages never contain a submitted value. */
function validationFailed(requestId: string, fields: readonly FieldIssue[]): Response {
  return adminJson({ error: { code: 'VALIDATION_FAILED', message: 'The request is invalid.', requestId, details: { fields: fields.slice(0, 20) } } }, 400, requestId);
}

/** ARC-API-6: `405` with `Allow`; the routes run it behind `requireAdmin`, so an unauthenticated caller gets `401` first. */
export function adminRatesMethodNotAllowed(allow: string, options: Pick<AdminAuthOptions, 'credentials' | 'requestId'> = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  return adminApiError('METHOD_NOT_ALLOWED', requestId, { Allow: allow });
}

/** The ManualRateError → response mapping: unknown or already revoked → 404; a rejected input → `400` on its field. */
function manualRateErrorResponse(error: ManualRateError, requestId: string): Response | null {
  switch (error.code) {
    case 'NOT_FOUND':
    case 'ALREADY_REVOKED':
      return adminApiError('NOT_FOUND', requestId);
    case 'INVALID_CODE':
      return validationFailed(requestId, [issue('code', 'INVALID_ENUM')]);
    case 'INVALID_RATE':
      return validationFailed(requestId, [issue('cupPerUnit', 'INVALID_DECIMAL')]);
    case 'INVALID_MODE':
      return validationFailed(requestId, [issue('mode', 'INVALID_ENUM')]);
    case 'INVALID_REASON':
      return validationFailed(requestId, [issue('reason', 'TOO_LONG')]);
    case 'INVALID_EXPIRES_AT':
      return validationFailed(requestId, [issue('expiresAt', 'INVALID_FORMAT')]);
    default:
      return null;
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Status                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

/** `GET /api/admin/rates` (behind `requireAdmin`): `200 {"data":{provider,rates,health,manualRates,anyMock}}`. */
export function handleAdminRatesStatus(_request: Request, options: AdminRatesOptions = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  try {
    const deps = options.deps ?? defaultDeps();
    const rates = deps.rates.snapshotRates();
    const now = deps.clock.now();
    const summary = deps.provider === null ? { lastSuccess: null, lastFailure: null } : deps.health.summary(deps.provider.id);
    const codes = new Set([...QUOTABLE_CODES, ...rates.map((rate) => rate.code)]);
    const manualRates = [...codes].flatMap((code) => deps.manualRates.history(code).filter((rate) => isManualRateActive(rate, now)));
    return adminJson(
      {
        data: {
          provider: deps.provider === null ? null : { id: deps.provider.id, kind: deps.provider.kind, ...(deps.provider.simulated === true ? { simulated: true } : {}) },
          rates: rates.map(rateView),
          health: {
            lastSuccessAt: summary.lastSuccess?.at ?? null,
            /** Who was asked: `UNKNOWN` when it was recorded before origins were. */
            lastSuccessOrigin: summary.lastSuccess === null ? null : (summary.lastSuccess.origin ?? 'UNKNOWN'),
            lastFailureAt: summary.lastFailure?.at ?? null,
            lastFailureCategory: summary.lastFailure?.errorCategory ?? null,
            lastFailureOrigin: summary.lastFailure === null ? null : (summary.lastFailure.origin ?? 'UNKNOWN'),
          },
          manualRates: manualRates.map(manualRateView),
          /** What each currency with a manual rate would show without it. */
          afterRemoval: withoutManual(deps, manualRates),
          anyMock: rates.some((rate) => rate.isMock),
        },
      },
      200,
      requestId,
      { 'Cache-Control': 'no-store' },
    );
  } catch (error) {
    return adminFailure(error, requestId, options);
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Mutations                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

type CreateInput =
  | { readonly ok: true; readonly code: string; readonly mode: string; readonly cupPerUnit: string; readonly reason: string; readonly expiresAt: string | null; readonly replaces: readonly string[] }
  | { readonly ok: false; readonly response: (requestId: string) => Response };

/** ARC-API-3/7: exactly `{ code, mode, cupPerUnit, reason, expiresAt?, replaces? }`, every value a string (`expiresAt` may be `null`; `replaces` is a list of ids). */
function parseCreate(text: string): CreateInput {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, response: (id) => adminApiError('MALFORMED_JSON', id) };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, response: (id) => validationFailed(id, [issue('', 'INVALID_TYPE')]) };
  }
  const body = value as Record<string, unknown>;
  const fields: FieldIssue[] = [];
  const ALLOWED = ['code', 'mode', 'cupPerUnit', 'reason', 'expiresAt', 'replaces'];
  for (const key of Object.keys(body)) if (!ALLOWED.includes(key)) fields.push(issue(key, 'UNKNOWN_FIELD'));
  for (const key of ['code', 'mode', 'cupPerUnit', 'reason']) {
    if (body[key] === undefined) fields.push(issue(key, 'REQUIRED'));
    else if (typeof body[key] !== 'string') fields.push(issue(key, 'INVALID_TYPE'));
  }
  const expiresAt = body['expiresAt'];
  if (expiresAt !== undefined && expiresAt !== null && typeof expiresAt !== 'string') fields.push(issue('expiresAt', 'INVALID_TYPE'));
  const replaces = body['replaces'] ?? [];
  if (!Array.isArray(replaces) || !replaces.every((id) => typeof id === 'string' && UUID.test(id))) fields.push(issue('replaces', 'INVALID_TYPE'));
  else if (replaces.length > MAX_REPLACED) fields.push(issue('replaces', 'TOO_LONG'));
  if (typeof body['reason'] === 'string' && body['reason'].trim().length === 0) fields.push(issue('reason', 'TOO_SHORT'));
  if (fields.length > 0) return { ok: false, response: (id) => validationFailed(id, fields) };
  return {
    ok: true,
    code: body['code'] as string,
    mode: body['mode'] as string,
    cupPerUnit: body['cupPerUnit'] as string,
    reason: body['reason'] as string,
    expiresAt: typeof expiresAt === 'string' ? expiresAt : null,
    replaces: [...new Set(replaces as string[])],
  };
}

/**
 * `POST /api/admin/rates/manual` (behind `requireAdmin`): disabled `404` → CSRF → body → the manual entry AND its
 * `manual_rate_create` audit row, and the revocation of the entries it `replaces` with theirs, in ONE transaction → `201 {"data":{"manualRate":{…}}}`. Any failure rolls both back.
 */
export async function handleAdminManualRateCreate(request: Request, options: AdminRatesOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newAdminRequestId)();
  const credentials = adminCredentialsOf(options);
  if (credentials === null) return adminApiError('NOT_FOUND', requestId);
  const csrf = adminCheckCsrf(request, { trustProxy: options.trustProxy ?? readTrustProxy() });
  if (!csrf.ok) return adminCsrfFailureResponse(csrf, { requestId: () => requestId });
  const body = await readAdminBody(request);
  if (!body.ok) return adminApiError(body.code, requestId);
  const input = parseCreate(body.text);
  if (!input.ok) return input.response(requestId);
  try {
    const deps = options.deps ?? defaultDeps();
    const now = deps.clock.now();
    // The built-in codes are always accepted; the resolved list adds the instruments an administrator activated, while they may have a price.
    const known = new Set<string>(deps.rates.snapshotRates().filter((rate) => rate.ineligible !== true).map((rate) => rate.code));
    const created = deps.unitOfWork.transaction((tx) => {
      // The rate id is fixed first, so the audit row can name the entity it records (target = the rate id).
      const rateId = deps.ids.newId();
      const service = createManualRateService({ repository: tx.manualRates, clock: { now: () => now }, ids: { newId: () => rateId }, isKnownCode: (code) => known.has(code) });
      // The active entries of the same currency that this one takes the place of. One that is already gone needs nothing.
      const replaced = deps.manualRates.history(input.code as QuotableCurrencyCode).filter((rate) => input.replaces.includes(rate.id) && isManualRateActive(rate, now));
      for (const { id } of replaced) withAudit(tx, adminAuditRecord('manual_rate_revoke', { id: deps.ids.newId(), at: now.toISOString(), requestId, target: id }), () => service.revoke(id));
      const auditId = deps.ids.newId();
      return withAudit(
        tx,
        adminAuditRecord('manual_rate_create', { id: auditId, at: now.toISOString(), requestId, target: rateId }),
        () => service.create({ code: input.code, cupPerUnit: input.cupPerUnit, mode: input.mode, reason: input.reason, createdBy: `admin:${credentials.username}`, expiresAt: input.expiresAt }),
      );
    });
    return adminJson({ data: { manualRate: manualRateView(created) } }, 201, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    if (error instanceof ManualRateError) {
      const mapped = manualRateErrorResponse(error, requestId);
      if (mapped !== null) return mapped;
    }
    return adminFailure(error, requestId, options);
  }
}

/**
 * `POST /api/admin/rates/manual/{id}/revoke` (behind `requireAdmin`): disabled `404` → CSRF → empty or `{}` body → the
 * revocation (SET-ONCE) AND its `manual_rate_revoke` audit row in ONE transaction → `200 {"data":{"manualRate":{…}}}`. An
 * unknown, malformed or already revoked id is `404 NOT_FOUND` with nothing written.
 */
export async function handleAdminManualRateRevoke(request: Request, id: string, options: AdminRatesOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  const csrf = adminCheckCsrf(request, { trustProxy: options.trustProxy ?? readTrustProxy() });
  if (!csrf.ok) return adminCsrfFailureResponse(csrf, { requestId: () => requestId });
  const body = await readAdminBody(request);
  if (!body.ok) return adminApiError(body.code, requestId);
  if (body.text.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text) as unknown;
    } catch {
      return adminApiError('MALFORMED_JSON', requestId);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length > 0) {
      return validationFailed(requestId, [issue('', 'UNKNOWN_FIELD')]);
    }
  }
  if (!UUID.test(id)) return adminApiError('NOT_FOUND', requestId);
  try {
    const deps = options.deps ?? defaultDeps();
    const now = deps.clock.now();
    const revoked = deps.unitOfWork.transaction((tx) => {
      const service = createManualRateService({ repository: tx.manualRates, clock: { now: () => now }, ids: deps.ids });
      const auditId = deps.ids.newId();
      return withAudit(tx, adminAuditRecord('manual_rate_revoke', { id: auditId, at: now.toISOString(), requestId, target: id }), () => service.revoke(id));
    });
    return adminJson({ data: { manualRate: manualRateView(revoked) } }, 200, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    if (error instanceof ManualRateError) {
      const mapped = manualRateErrorResponse(error, requestId);
      if (mapped !== null) return mapped;
    }
    return adminFailure(error, requestId, options);
  }
}
