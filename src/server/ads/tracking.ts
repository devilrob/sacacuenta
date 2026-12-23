/** Author: Roberto Martin — www.getconnection.us */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AdClock, AdRepository } from '../../domain/ads/repository';
import { getCookieSecret, readRuntimeConfig } from '../config';
import { DatabaseError, isDatabaseReachable, openDatabase } from '../db';
import { createAdRepository } from '../db/ad-repository';
import { areMigrationsCurrent } from '../db/migrate';
import { checkCsrf, csrfFailureResponse, findExistingSessionUser, newRequestId } from '../identity/http';
import { logLegacyLine } from '../log';
import { adsEnabled, runtimeAdsConfig, type AdsFlagConfig } from './flag';

/**
 * First-party impression/click integrity (ARC-ADS-2/5, ARC-ID-9, ARC-SEC-8/10, ARC-API-2/6;
 * a fixed token contract).
 *
 * - Tokens: every rendered ad gets two HMAC-SHA256 tokens, one per purpose (`ad-impression`, `ad-click`), each signed with
 *   its own key `HMAC-SHA256(COOKIE_SECRET, "sacacuenta/v1/" + purpose)` (ARC-ID-9). A token is
 *   `base64url(claims JSON) "." base64url(signature)`; the claims are ONLY purpose, creative id, slot id, expiry (issue time
 *   + exactly 600 s, fixed, not configurable) and a random single-use id. No user, session, cookie, IP, User-Agent, target
 *   URL or other data rides in it. Signatures are compared with `timingSafeEqual`.
 * - Single use (ARC-SEC-10): durable, never in memory. The first successful use of a token is the
 *   `ad_tracking_uses` row (purpose, `use_id` = lowercase hex HMAC-SHA256 of the token nonce under the ARC-ID-9 key
 *   `"sacacuenta/v1/" + purpose + "-use"`, token expiry) inserted in the same SQLite transaction as its event
 *   (`recordEventOnce`); its primary key rejects every later use, across restarts and processes, until the token expires.
 *   `use_id` is never logged or returned. A reuse is `429 RATE_LIMITED` with `Retry-After` ≥ 1 and writes nothing.
 * - Limits (ARC-SEC-10): in-process buckets only, bounded to 10 000 keys (least-recently-used eviction) and reset on restart.
 *   With an existing valid session the per-`user_id` bucket (60 / minute, shared by both endpoints) applies and is charged
 *   only after a committed use; without one no identity is created and only that bucket is skipped (ARC-ID-7, project D3).
 * - Issuance-time validity (project rulings on creative deactivation and later eligibility changes): current eligibility decides
 *   only selection and issuance (`src/server/ads/service.ts`); an issued token is judged by its signature, purpose, expiry,
 *   single use and the limits, never by the creative's current eligibility.
 * - Click: the destination is the stored `target_url` of the creative named by a validated token, read here from the
 *   database and re-checked (https, parseable, no credentials, ASCII host, no control character or U+0000); never a
 *   caller value (ARC-API-2 open-redirect safety, ARC-ADS-5).
 * - Ads off: every tracking method answers `404` before any token, session or database work (ARC-ADS-2).
 * Tokens are never logged or echoed in a response.
 */

export const IMPRESSION_PURPOSE = 'ad-impression';
export const CLICK_PURPOSE = 'ad-click';
export type TrackingPurpose = typeof IMPRESSION_PURPOSE | typeof CLICK_PURPOSE;

/** Every tracking token expires exactly 600 s after issue; fixed, not configurable. */
export const TRACKING_TOKEN_TTL_SECONDS = 600;
const TTL_MS = TRACKING_TOKEN_TTL_SECONDS * 1000;

/** ARC-SEC-10 "Ad impression/click endpoints": 60 / minute per `user_id` (in-memory buckets, at most 10 000 keys). */
export const USER_LIMIT_PER_MINUTE = 60;
export const MAX_TRACKED_KEYS = 10_000;
const MINUTE_MS = 60_000;

/** ARC-API-8 `PAYLOAD_TOO_LARGE`: JSON body over 65 536 bytes. */
const MAX_BODY_BYTES = 65_536;
const MAX_TOKEN_LENGTH = 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;

export interface TrackingClaims {
  readonly purpose: TrackingPurpose;
  readonly creativeId: string;
  readonly slotId: string;
  /** Epoch milliseconds; the token is valid while `now < expiresAt`. */
  readonly expiresAt: number;
  readonly nonce: string;
}

export interface TokenOptions {
  readonly clock?: AdClock;
  /** Defaults to `COOKIE_SECRET` (read per call, so a rotation invalidates outstanding tokens, ARC-ID-9). */
  readonly secret?: string;
}

const systemClock: AdClock = { now: () => new Date() };

/* ------------------------------------------------------------------------------------------------------------------ */
/* Tokens (ARC-ID-9)                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

function purposeKey(purpose: TrackingPurpose, secret: string): Buffer {
  return createHmac('sha256', secret).update(`sacacuenta/v1/${purpose}`).digest();
}

function sign(purpose: TrackingPurpose, payload: string, secret: string): Buffer {
  return createHmac('sha256', purposeKey(purpose, secret)).update(payload).digest();
}

function issueToken(purpose: TrackingPurpose, creativeId: string, slotId: string, expiresAt: number, secret: string): string {
  const claims: TrackingClaims = { purpose, creativeId, slotId, expiresAt, nonce: randomBytes(16).toString('base64url') };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${payload}.${sign(purpose, payload, secret).toString('base64url')}`;
}

export interface TrackingTokens {
  readonly impressionToken: string;
  /** The first-party click navigation `GET /api/ads/click?token=…` (project D2). */
  readonly clickHref: string;
}

/** Issues the two independent tokens for one rendered ad (project D5); called only for a selected creative while ads are on. */
export function issueTrackingTokens(ad: { readonly creativeId: string; readonly slotId: string }, options: TokenOptions = {}): TrackingTokens {
  if (!ID_PATTERN.test(ad.creativeId) || !ID_PATTERN.test(ad.slotId)) throw new TypeError('invalid ad identifiers');
  const secret = options.secret ?? getCookieSecret();
  const expiresAt = (options.clock ?? systemClock).now().getTime() + TTL_MS;
  const clickToken = issueToken(CLICK_PURPOSE, ad.creativeId, ad.slotId, expiresAt, secret);
  return {
    impressionToken: issueToken(IMPRESSION_PURPOSE, ad.creativeId, ad.slotId, expiresAt, secret),
    clickHref: `/api/ads/click?token=${encodeURIComponent(clickToken)}`,
  };
}

/**
 * The claims of a genuine, unexpired token of exactly `purpose`, or `null` (malformed, forged, tampered, wrong purpose,
 * expired). Pure: consumes nothing. The signature is checked in constant time before the claims are parsed.
 */
export function verifyTrackingToken(token: unknown, purpose: TrackingPurpose, options: TokenOptions = {}): TrackingClaims | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || !TOKEN_SHAPE.test(token)) return null;
  const [payload, signature] = token.split('.') as [string, string];
  const given = Buffer.from(signature, 'base64url');
  const expected = sign(purpose, payload, options.secret ?? getCookieSecret());
  if (given.length !== expected.length || given.toString('base64url') !== signature || !timingSafeEqual(given, expected)) return null;

  const bytes = Buffer.from(payload, 'base64url');
  if (bytes.toString('base64url') !== payload) return null; // one canonical encoding only
  let claims: unknown;
  try {
    claims = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return null;
  }
  if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) return null;
  const c = claims as Record<string, unknown>;
  if (Object.keys(c).sort().join(',') !== 'creativeId,expiresAt,nonce,purpose,slotId') return null;
  if (c['purpose'] !== purpose) return null;
  if (typeof c['creativeId'] !== 'string' || !ID_PATTERN.test(c['creativeId'])) return null;
  if (typeof c['slotId'] !== 'string' || !ID_PATTERN.test(c['slotId'])) return null;
  if (typeof c['nonce'] !== 'string' || !NONCE_PATTERN.test(c['nonce'])) return null;
  const expiresAt = c['expiresAt'];
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return null;
  const now = (options.clock ?? systemClock).now().getTime();
  if (now >= expiresAt || expiresAt - now > TTL_MS) return null;
  return { purpose, creativeId: c['creativeId'], slotId: c['slotId'], expiresAt, nonce: c['nonce'] };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Durable single-use id and in-memory per-user buckets (ARC-SEC-10)                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

/** `use_id` = lowercase hex `HMAC-SHA256(HMAC-SHA256(COOKIE_SECRET, "sacacuenta/v1/" + purpose + "-use"), nonce)`. */
function trackingUseId(claims: TrackingClaims, secret: string): string {
  const key = createHmac('sha256', secret).update(`sacacuenta/v1/${claims.purpose}-use`).digest();
  return createHmac('sha256', key).update(claims.nonce).digest('hex');
}

/** In-memory rate-limit state only; single use is never kept here (it is the durable `ad_tracking_uses` row). */
export interface TrackingState {
  /** `user_id` → token bucket. */
  readonly buckets: Map<string, { tokens: number; updatedAt: number }>;
}

export function createTrackingState(): TrackingState {
  return { buckets: new Map() };
}

const PROCESS_TRACKING_STATE = Symbol.for('sacacuenta.adTracking');

/** One state per process, shared by both tracking routes whatever Next bundle they are compiled into (like the flag). */
function processTrackingState(): TrackingState {
  const holder = globalThis as unknown as Record<symbol, TrackingState | undefined>;
  const existing = holder[PROCESS_TRACKING_STATE];
  if (existing !== undefined) return existing;
  const state = createTrackingState();
  Object.defineProperty(globalThis, PROCESS_TRACKING_STATE, { value: state, writable: false, configurable: false, enumerable: false });
  return state;
}

function refill(bucket: { tokens: number; updatedAt: number }, now: number): number {
  const elapsed = Math.max(0, now - bucket.updatedAt);
  return Math.min(USER_LIMIT_PER_MINUTE, bucket.tokens + (elapsed * USER_LIMIT_PER_MINUTE) / MINUTE_MS);
}

/** Seconds (integer ≥ 1) until the user's bucket holds one request again, or `0` when it already does. Changes nothing. */
function userRetryAfter(state: TrackingState, userId: string, now: number): number {
  const bucket = state.buckets.get(userId);
  if (bucket === undefined) return 0;
  const tokens = refill(bucket, now);
  if (tokens >= 1) return 0;
  return Math.max(1, Math.ceil(((1 - tokens) * MINUTE_MS) / USER_LIMIT_PER_MINUTE / 1000));
}

function chargeUser(state: TrackingState, userId: string, now: number): void {
  const bucket = state.buckets.get(userId);
  const tokens = bucket === undefined ? USER_LIMIT_PER_MINUTE : refill(bucket, now);
  state.buckets.delete(userId); // re-insert: most recently used last
  state.buckets.set(userId, { tokens: tokens - 1, updatedAt: now });
  while (state.buckets.size > MAX_TRACKED_KEYS) state.buckets.delete(state.buckets.keys().next().value as string);
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* HTTP (ARC-API-2/5/6/8)                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

type ErrorCode = 'NOT_FOUND' | 'METHOD_NOT_ALLOWED' | 'VALIDATION_FAILED' | 'MALFORMED_JSON' | 'PAYLOAD_TOO_LARGE' | 'RATE_LIMITED' | 'INTERNAL_ERROR' | 'SERVICE_UNAVAILABLE';

const ERRORS: Record<ErrorCode, { status: number; message: string }> = {
  NOT_FOUND: { status: 404, message: 'The requested resource was not found.' },
  METHOD_NOT_ALLOWED: { status: 405, message: 'The method is not allowed for this endpoint.' },
  VALIDATION_FAILED: { status: 400, message: 'The request is invalid.' },
  MALFORMED_JSON: { status: 400, message: 'The request body is not valid JSON.' },
  PAYLOAD_TOO_LARGE: { status: 413, message: 'The request body is too large.' },
  RATE_LIMITED: { status: 429, message: 'Too many requests.' },
  INTERNAL_ERROR: { status: 500, message: 'An unexpected error occurred.' },
  SERVICE_UNAVAILABLE: { status: 503, message: 'The service is temporarily unavailable.' },
};

type FieldIssue = { readonly path: string; readonly code: 'REQUIRED' | 'INVALID_TYPE' | 'INVALID_FORMAT' | 'UNKNOWN_FIELD'; readonly message: string };
const FIELD_MESSAGES: Record<FieldIssue['code'], string> = {
  REQUIRED: 'This field is required.',
  INVALID_TYPE: 'This field has the wrong type.',
  INVALID_FORMAT: 'This field has an invalid format.',
  UNKNOWN_FIELD: 'This field is not allowed.',
};
const issue = (path: string, code: FieldIssue['code']): FieldIssue => ({ path, code, message: FIELD_MESSAGES[code] });

function json(body: unknown, status: number, requestId: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': requestId, ...extra },
  });
}

function apiError(code: ErrorCode, requestId: string, extra: Record<string, string> = {}, fields?: readonly FieldIssue[]): Response {
  const { status, message } = ERRORS[code];
  const error = fields === undefined ? { code, message, requestId } : { code, message, requestId, details: { fields } };
  return json({ error }, status, requestId, extra);
}

const invalidToken = (requestId: string) => apiError('VALIDATION_FAILED', requestId, {}, [issue('token', 'INVALID_FORMAT')]);
const rateLimited = (requestId: string, seconds: number) => apiError('RATE_LIMITED', requestId, { 'Retry-After': String(Math.max(1, Math.ceil(seconds))) });

export interface TrackingOptions extends TokenOptions {
  /** Defaults to the startup-fixed runtime flag. */
  readonly config?: AdsFlagConfig;
  /** Defaults to the SQLite ad repository on the managed database. */
  readonly repository?: Pick<AdRepository, 'getCreative' | 'recordEventOnce'>;
  /** The existing session's user id, or `null`; never creates anything. Defaults to the read-only identity lookup. */
  readonly resolveUser?: (request: Request) => Promise<string | null>;
  /** Defaults to the one process-wide in-memory state. */
  readonly state?: TrackingState;
  readonly trustProxy?: boolean;
  readonly databaseHealthy?: () => boolean;
  readonly log?: (line: string) => void;
  readonly requestId?: () => string;
}

function defaultRepository(): Pick<AdRepository, 'getCreative' | 'recordEventOnce'> {
  return createAdRepository(openDatabase({ dataDir: readRuntimeConfig().dataDir }), { ids: { newId: () => randomUUID() }, clock: systemClock });
}

function defaultDatabaseHealthy(): boolean {
  const { dataDir } = readRuntimeConfig();
  return isDatabaseReachable(dataDir) && areMigrationsCurrent(dataDir);
}

const defaultLog = (line: string): void => logLegacyLine(line);

/** A failing store: `503` when the database is unreachable or not migrated, else `500`; one redacted log line. */
function failure(error: unknown, route: string, requestId: string, options: TrackingOptions): Response {
  let unavailable = error instanceof DatabaseError;
  if (!unavailable) {
    try {
      unavailable = !(options.databaseHealthy ?? defaultDatabaseHealthy)();
    } catch {
      unavailable = true;
    }
  }
  const code: ErrorCode = unavailable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
  (options.log ?? defaultLog)(JSON.stringify({ level: 'error', msg: 'ad tracking request failed', route, code, requestId }));
  return apiError(code, requestId);
}

/** Every method the endpoint does not serve (HEAD and OPTIONS included): OFF `404`, ON `405` with `Allow`. Reads no request. */
export function trackingMethodNotAllowed(allow: 'GET' | 'POST', options: Pick<TrackingOptions, 'config' | 'requestId'> = {}): Response {
  const requestId = (options.requestId ?? newRequestId)();
  if (!adsEnabled(options.config ?? runtimeAdsConfig())) return apiError('NOT_FOUND', requestId);
  return apiError('METHOD_NOT_ALLOWED', requestId, { Allow: allow });
}

/** The per-user bucket check (only with an existing session): a `429` response, or `null`. Changes nothing. */
function limited(userId: string | null, state: TrackingState, now: number, requestId: string): Response | null {
  if (userId === null) return null;
  const wait = userRetryAfter(state, userId, now);
  return wait > 0 ? rateLimited(requestId, wait) : null;
}

/**
 * The one durable claim + event (a single `BEGIN IMMEDIATE` transaction in the repository). `ALREADY_USED` → the
 * existing reuse `429` (`Retry-After` = seconds to the token's expiry, ≥ 1), nothing written; a thrown failure writes
 * nothing and propagates. Only after a committed use is the per-user bucket charged.
 */
function claimOnce(
  repository: Pick<AdRepository, 'recordEventOnce'>,
  kind: 'IMPRESSION' | 'CLICK',
  claims: TrackingClaims,
  userId: string | null,
  state: TrackingState,
  now: Date,
  requestId: string,
  secret: string,
): Response | null {
  const outcome = repository.recordEventOnce({
    kind,
    useId: trackingUseId(claims, secret),
    expiresAt: new Date(claims.expiresAt).toISOString(),
    event: { creativeId: claims.creativeId, slotId: claims.slotId, occurredAt: now.toISOString() },
  });
  if (outcome === 'ALREADY_USED') return rateLimited(requestId, (claims.expiresAt - now.getTime()) / 1000);
  if (userId !== null) chargeUser(state, userId, now.getTime());
  return null;
}

async function readBody(request: Request): Promise<{ ok: true; text: string } | { ok: false; code: 'PAYLOAD_TOO_LARGE' | 'MALFORMED_JSON' }> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > MAX_BODY_BYTES) return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
  if (request.body === null) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
    }
    chunks.push(value);
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) };
  } catch {
    return { ok: false, code: 'MALFORMED_JSON' };
  }
}

/**
 * `POST /api/ads/impression` (project D1): ads off → `404`; the ARC-SEC-8 CSRF check; a JSON body `{"token": "<impression
 * token>"}` (unknown fields rejected, ARC-API-3); an invalid token → `400 VALIDATION_FAILED`; a reused token or an exceeded
 * per-user limit → `429`; otherwise exactly one impression is appended and the answer is `200 {"data":{"recorded":true}}`.
 */
export async function handleImpressionRequest(request: Request, options: TrackingOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newRequestId)();
  if (!adsEnabled(options.config ?? runtimeAdsConfig())) return apiError('NOT_FOUND', requestId);
  const csrf = checkCsrf(request, options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy });
  if (!csrf.ok) return csrfFailureResponse(csrf, { requestId: () => requestId });

  const body = await readBody(request);
  if (!body.ok) return apiError(body.code, requestId);
  let value: unknown;
  try {
    value = JSON.parse(body.text) as unknown;
  } catch {
    return apiError('MALFORMED_JSON', requestId);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return apiError('VALIDATION_FAILED', requestId, {}, [issue('', 'INVALID_TYPE')]);
  const fields = value as Record<string, unknown>;
  const unknown = Object.keys(fields).filter((key) => key !== 'token');
  if (unknown.length > 0) return apiError('VALIDATION_FAILED', requestId, {}, unknown.slice(0, 20).map((key) => issue(key, 'UNKNOWN_FIELD')));
  if (!('token' in fields)) return apiError('VALIDATION_FAILED', requestId, {}, [issue('token', 'REQUIRED')]);
  if (typeof fields['token'] !== 'string') return apiError('VALIDATION_FAILED', requestId, {}, [issue('token', 'INVALID_TYPE')]);
  const claims = verifyTrackingToken(fields['token'], IMPRESSION_PURPOSE, options);
  if (claims === null) return invalidToken(requestId);

  try {
    const userId = await (options.resolveUser ?? ((r: Request) => findExistingSessionUser(r, options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy })))(request);
    const state = options.state ?? processTrackingState();
    const now = (options.clock ?? systemClock).now();
    const tooMany = limited(userId, state, now.getTime(), requestId);
    if (tooMany !== null) return tooMany;
    const reused = claimOnce(options.repository ?? defaultRepository(), 'IMPRESSION', claims, userId, state, now, requestId, options.secret ?? getCookieSecret());
    if (reused !== null) return reused;
    return json({ data: { recorded: true } }, 200, requestId);
  } catch (error) {
    return failure(error, 'impression', requestId, options);
  }
}

/** Whether a URL string holds any C0/C1 control character, space, DEL or U+0000 (the parser would silently strip some). */
const hasControlOrSpace = (value: string): boolean => /[\u0000- \u007f-\u009f]/.test(value);

/**
 * The stored target re-checked before a redirect: a parseable https URL with no credentials, an ASCII host
 * and no control character, space or U+0000 anywhere in the stored text. Returns the URL's serialization (percent-encoding
 * any non-ASCII path/query characters for the header), or `null`.
 */
export function safeRedirectTarget(stored: string): string | null {
  if (typeof stored !== 'string' || stored.length === 0 || stored.length > 2048 || hasControlOrSpace(stored)) return null;
  const authority = /^https:\/\/([^/?#]*)/i.exec(stored)?.[1];
  if (authority === undefined || authority === '' || authority.includes('@') || !/^[\x21-\x7e]+$/.test(authority)) return null;
  let url: URL;
  try {
    url = new URL(stored);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hostname === '') return null;
  return url.href;
}

/**
 * `GET /api/ads/click?token=<click token>` (an exception to ARC-SEC-8 and ARC-API-2): ads off → `404`;
 * exactly one `token` query value, otherwise `400`; an invalid token → `400 VALIDATION_FAILED`; reuse or an exceeded limit →
 * `429`; the creative named by the token is read from the database and its stored target re-checked (missing or unsafe →
 * `404`, nothing recorded); then exactly one click is appended and the answer is `302` with `Location` = that target, no
 * body, `X-Request-Id` and `Cache-Control: no-store`. Any other query parameter is ignored and never a destination.
 */
export async function handleClickRequest(request: Request, options: TrackingOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newRequestId)();
  if (!adsEnabled(options.config ?? runtimeAdsConfig())) return apiError('NOT_FOUND', requestId);
  let tokens: string[];
  try {
    tokens = new URL(request.url).searchParams.getAll('token');
  } catch {
    tokens = [];
  }
  if (tokens.length !== 1) return apiError('VALIDATION_FAILED', requestId, {}, [issue('token', tokens.length === 0 ? 'REQUIRED' : 'INVALID_FORMAT')]);
  const claims = verifyTrackingToken(tokens[0], CLICK_PURPOSE, options);
  if (claims === null) return invalidToken(requestId);

  try {
    const userId = await (options.resolveUser ?? ((r: Request) => findExistingSessionUser(r, options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy })))(request);
    const state = options.state ?? processTrackingState();
    const now = (options.clock ?? systemClock).now();
    const tooMany = limited(userId, state, now.getTime(), requestId);
    if (tooMany !== null) return tooMany;
    const repository = options.repository ?? defaultRepository();
    const creative = repository.getCreative(claims.creativeId);
    const target = creative === null ? null : safeRedirectTarget(creative.targetUrl);
    if (target === null) {
      (options.log ?? defaultLog)(JSON.stringify({ level: 'warn', msg: 'ad click target unavailable', requestId }));
      return apiError('NOT_FOUND', requestId);
    }
    const reused = claimOnce(repository, 'CLICK', claims, userId, state, now, requestId, options.secret ?? getCookieSecret());
    if (reused !== null) return reused;
    return new Response(null, { status: 302, headers: { Location: target, 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
  } catch (error) {
    return failure(error, 'click', requestId, options);
  }
}
