/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { SESSION_LIFETIME_SECONDS, isWellFormedSessionToken, type AnonymousUser } from '../../domain/identity';
import { readRuntimeConfig, readTrustProxy } from '../config';
import { DatabaseError, isDatabaseReachable, openDatabase } from '../db';
import { createIdentityRepository } from '../db/identity-repository';
import { areMigrationsCurrent } from '../db/migrate';
import { currentRequestId, logLegacyLine } from '../log';
import { createRenewableIdentityService, hashSessionToken } from './service';

/**
 * Secure cookie/session integration (ARC-ID-1/2/4/5/7/10/11/12, ARC-SEC-5/8/11, ARC-API-2/5/6). The only place that
 * knows about HTTP, cookies and the API envelope for the anonymous session; the identity service and repository stay HTTP-free.
 *
 * - The session cookie carries the raw opaque token (256-bit CSPRNG, base64url, 43 characters) and nothing else:
 *   it is NOT signed or MACed and no user data rides in it (ARC-ID-2). `COOKIE_SECRET` is never used here (ARC-ID-9): it
 *   only signs short-lived derived tokens later. A tampered or unknown value simply fails to resolve and gets a new session.
 * - Name `__Host-sc_session` when the request is secure (ARC-SEC-11), else `sc_session`; attributes `HttpOnly; SameSite=Lax;
 *   Path=/; Max-Age=15552000`, plus `Secure` iff secure; never `Domain`, never `Expires` (ARC-ID-10).
 * - A user is created only by `getOrCreateSession`, which only the session probe calls (ARC-ID-7): `/health`, `/ready`,
 *   `/version` and static assets never reach it. There is deliberately no global middleware.
 * - No rate limiting here (ARC-SEC-10 is out of scope by project ruling).
 */

export const SECURE_COOKIE_NAME = '__Host-sc_session';
export const PLAIN_COOKIE_NAME = 'sc_session';
export const SESSION_COOKIE_MAX_AGE_SECONDS = SESSION_LIFETIME_SECONDS;

/** A `Cookie` header longer than this is ignored (bounded parsing; no legitimate session cookie header approaches it). */
export const MAX_COOKIE_HEADER_LENGTH = 8192;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Secure request, cookie names, Set-Cookie (ARC-SEC-11, ARC-ID-4, ARC-ID-10)                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * ARC-SEC-11 (trust boundary): secure iff the URL scheme is https, OR TRUST_PROXY=true and the FIRST `X-Forwarded-Proto` value is exactly
 * `https` (trimmed, lowercased); later, repeated, conflicting or substring values never elevate trust, and with TRUST_PROXY=false every
 * forwarded value is ignored.
 *
 * "URL scheme" is only meaningful because `src/proxy.ts` replaces the client-supplied `X-Forwarded-Proto` on the forwarded request BEFORE
 * Next.js builds `request.url` from it: Next derives that scheme with a substring test (`includes('https')`, so `http,https` or `nothttps`
 * also read as https), which let a forged header turn an untrusted HTTP request into a "secure" one.
 * The proxy writes exactly `https` only for a trusted first value and `http` otherwise, so `request.url` and the header can no longer disagree.
 * This function never sees a client-controlled scheme for any request that reaches a route handler (the proxy matcher covers every page and
 * API route); that the header really comes from the one trusted nginx hop is a deployment property (docs/operations/PROXY_TLS.md).
 */
export function isSecureRequest(request: Request, trustProxy: boolean): boolean {
  let protocol = '';
  try {
    protocol = new URL(request.url).protocol;
  } catch {
    protocol = '';
  }
  if (protocol === 'https:') return true;
  if (!trustProxy) return false; // forwarded headers are ignored entirely
  const forwarded = request.headers.get('x-forwarded-proto');
  return forwarded !== null && forwarded.split(',')[0]?.trim().toLowerCase() === 'https';
}

export function sessionCookieName(secure: boolean): string {
  return secure ? SECURE_COOKIE_NAME : PLAIN_COOKIE_NAME;
}

/**
 * The well-formed session token in a `Cookie` header, or `null`. Never throws. Bounded (see `MAX_COOKIE_HEADER_LENGTH`).
 * A value that is not exactly the ARC-ID-12 shape is "no cookie" without touching the database; the cookie name appearing
 * more than once is ambiguous (for example a planted duplicate) and is also "no cookie".
 */
export function readSessionCookie(header: string | null, name: string): string | null {
  if (header === null || header.length === 0 || header.length > MAX_COOKIE_HEADER_LENGTH) return null;
  const values: string[] = [];
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=');
    if (equals === -1 || pair.slice(0, equals).trim() !== name) continue;
    values.push(pair.slice(equals + 1).trim());
  }
  if (values.length !== 1) return null;
  const value = values[0] as string;
  return isWellFormedSessionToken(value) ? value : null;
}

/** ARC-ID-10: exactly these attributes; `Secure` iff the request is secure; no `Domain`, no `Expires`. */
export function serializeSessionCookie(token: string, secure: boolean): string {
  const attributes = [`${sessionCookieName(secure)}=${token}`, `Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* getOrCreateSession (ARC-ID-1/5/7/11/12)                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

/** What `getOrCreateSession` needs from the identity service (satisfied by `createRenewableIdentityService`). */
export interface SessionIdentity {
  createAnonymousUser(): Promise<AnonymousUser>;
  resolveAndRenewSession(token: string): Promise<{ readonly userId: string; readonly renewed: boolean } | null>;
}

export interface SessionHttpOptions {
  /** Defaults to the real service on the managed database (`DATA_DIR`). Tests inject a service with a fake clock. */
  readonly identity?: SessionIdentity;
  /** Defaults to the `TRUST_PROXY` setting. */
  readonly trustProxy?: boolean;
  /** Does the database answer and is it migrated? Decides 503 versus 500 for an unexpected failure. */
  readonly databaseHealthy?: () => boolean;
  /** One redacted JSON line per failed request (never a message, token or secret). Defaults to stderr. */
  readonly log?: (line: string) => void;
  readonly requestId?: () => string;
}

export interface SessionResult {
  readonly userId: string;
  /** The single `Set-Cookie` value for this response, or `null` when the session was neither created nor renewed (ARC-ID-10). */
  readonly setCookie: string | null;
  readonly outcome: 'existing' | 'renewed' | 'created';
}

function defaultIdentity(): SessionIdentity {
  return createRenewableIdentityService({ repository: createIdentityRepository(openDatabase({ dataDir: readRuntimeConfig().dataDir })) });
}

/**
 * Resolves the anonymous user of a request from its session cookie, creating one lazily (ARC-ID-1, ARC-ID-7).
 * A valid, live session resolves to the SAME user (its `last_seen_at` throttled and its expiry slid, ARC-ID-11); anything
 * else — no cookie, malformed, unknown or altered, expired, revoked, disabled user — creates a NEW user with a NEW token
 * (ARC-ID-5); the client-supplied value is never adopted (no session fixation, ARC-ID-12). Infrastructure failures reject:
 * they are never turned into "new user".
 */
export async function getOrCreateSession(request: Request, options: SessionHttpOptions = {}): Promise<SessionResult> {
  const trustProxy = options.trustProxy ?? readTrustProxy();
  const secure = isSecureRequest(request, trustProxy);
  const token = readSessionCookie(request.headers.get('cookie'), sessionCookieName(secure));
  const identity = options.identity ?? defaultIdentity();

  if (token !== null) {
    const resolved = await identity.resolveAndRenewSession(token);
    if (resolved !== null) {
      // Renewal re-issues the SAME token value with a fresh Max-Age (no rotation).
      return resolved.renewed
        ? { userId: resolved.userId, setCookie: serializeSessionCookie(token, secure), outcome: 'renewed' }
        : { userId: resolved.userId, setCookie: null, outcome: 'existing' };
    }
  }
  const created = await identity.createAnonymousUser();
  return { userId: created.userId, setCookie: serializeSessionCookie(created.token, secure), outcome: 'created' };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* findExistingSessionUser (read-only; per-user ad limit)                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

/** What `findExistingSessionUser` reads: the repository's live-session lookup (satisfied by `createIdentityRepository`). */
export interface ExistingSessionLookup {
  findLiveSession(tokenHash: string, now: string): { readonly userId: string } | null;
}

export interface ExistingSessionOptions {
  /** Defaults to the identity repository on the managed database (`DATA_DIR`). */
  readonly sessions?: ExistingSessionLookup;
  /** Defaults to the `TRUST_PROXY` setting. */
  readonly trustProxy?: boolean;
  readonly now?: () => Date;
}

/**
 * The user id of the request's already-existing live session, or `null` (no cookie, malformed, unknown, expired, revoked,
 * disabled user). Strictly read-only (ARC-ID-7): it never creates a user or session, never renews, never touches
 * `last_seen_at` and never produces a `Set-Cookie`; the same cookie name and shape rules as `getOrCreateSession` apply.
 */
export async function findExistingSessionUser(request: Request, options: ExistingSessionOptions = {}): Promise<string | null> {
  const trustProxy = options.trustProxy ?? readTrustProxy();
  const token = readSessionCookie(request.headers.get('cookie'), sessionCookieName(isSecureRequest(request, trustProxy)));
  if (token === null) return null;
  const sessions = options.sessions ?? createIdentityRepository(openDatabase({ dataDir: readRuntimeConfig().dataDir }));
  const live = sessions.findLiveSession(hashSessionToken(token), (options.now ?? (() => new Date()))().toISOString());
  return live === null ? null : live.userId;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* API envelope, request id, errors (ARC-API-2/5/6/8)                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

export type ApiErrorCode =
  | 'FORBIDDEN_ORIGIN'
  | 'METHOD_NOT_ALLOWED'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE';

const ERROR_MESSAGES: Record<ApiErrorCode, string> = {
  FORBIDDEN_ORIGIN: 'The request origin is not allowed.',
  METHOD_NOT_ALLOWED: 'The method is not allowed for this endpoint.',
  UNSUPPORTED_MEDIA_TYPE: 'The request content type is not supported.',
  INTERNAL_ERROR: 'An unexpected error occurred.',
  SERVICE_UNAVAILABLE: 'The service is temporarily unavailable.',
};

/** ARC-API-5: `req_` + 32 lowercase hex characters from a CSPRNG; inbound `X-Request-Id` values are ignored. */
export function newRequestId(): string {
  return currentRequestId() ?? `req_${randomBytes(16).toString('hex')}`;
}

function jsonResponse(body: unknown, status: number, requestId: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': requestId, ...extra },
  });
}

/** ARC-API-2 error envelope: generic message, never a cause, stack, SQL, path, token or secret. */
export function apiError(status: number, code: ApiErrorCode, requestId: string, extra: Record<string, string> = {}): Response {
  return jsonResponse({ error: { code, message: ERROR_MESSAGES[code], requestId } }, status, requestId, extra);
}

/** Every method other than GET answers `405 METHOD_NOT_ALLOWED` with `Allow: GET` (ARC-API-6). */
export function sessionMethodNotAllowed(options: Pick<SessionHttpOptions, 'requestId'> = {}): Response {
  return apiError(405, 'METHOD_NOT_ALLOWED', (options.requestId ?? newRequestId)(), { Allow: 'GET' });
}

/** Default failure classification: a database that is unreachable or not migrated is 503, anything else 500. */
function defaultDatabaseHealthy(): boolean {
  const { dataDir } = readRuntimeConfig();
  return isDatabaseReachable(dataDir) && areMigrationsCurrent(dataDir);
}

function defaultLog(line: string): void {
  logLegacyLine(line);
}

/**
 * `GET /api/session` (the UI bootstrap, ARC-ID-7): resolves or creates the anonymous session and answers
 * `200 {"data":{"anonymous":true}}` — no user id, token, digest or timestamp in the body. `Set-Cookie` appears only when the
 * session was created or renewed (exactly one), and every response is `Cache-Control: no-store` with an `X-Request-Id`.
 * A failing store is `503 SERVICE_UNAVAILABLE` (database unreachable or not migrated) or `500 INTERNAL_ERROR`, sanitized.
 */
export async function handleSessionRequest(request: Request, options: SessionHttpOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newRequestId)();
  try {
    const session = await getOrCreateSession(request, options);
    const response = jsonResponse({ data: { anonymous: true } }, 200, requestId);
    if (session.setCookie !== null) response.headers.append('Set-Cookie', session.setCookie);
    return response;
  } catch (error) {
    let unavailable = error instanceof DatabaseError;
    if (!unavailable) {
      try {
        unavailable = !(options.databaseHealthy ?? defaultDatabaseHealthy)();
      } catch {
        unavailable = true;
      }
    }
    const code: ApiErrorCode = unavailable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
    (options.log ?? defaultLog)(JSON.stringify({ level: 'error', msg: 'session request failed', code, requestId }));
    return apiError(unavailable ? 503 : 500, code, requestId);
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* CSRF check (ARC-SEC-5, ARC-SEC-8)                                                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

export type CsrfResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 403; readonly code: 'FORBIDDEN_ORIGIN' }
  | { readonly ok: false; readonly status: 415; readonly code: 'UNSUPPORTED_MEDIA_TYPE' };

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const FORBIDDEN: CsrfResult = { ok: false, status: 403, code: 'FORBIDDEN_ORIGIN' };
const UNSUPPORTED: CsrfResult = { ok: false, status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' };

/** `scheme://host[:port]` of an origin serialization with default ports normalized, or `null` when it is not exactly that. */
function normalizeOrigin(raw: string): string | null {
  if (!/^https?:\/\/[^/?#\s@]+$/i.test(raw)) return null; // no path, query, fragment, userinfo
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return null;
  }
}

/** ARC-SEC-8: `<scheme>://<host>`; https iff secure per ARC-SEC-11; host = first `X-Forwarded-Host` value when TRUST_PROXY, else `Host`. */
export function effectiveOrigin(request: Request, trustProxy: boolean): string | null {
  const scheme = isSecureRequest(request, trustProxy) ? 'https' : 'http';
  let host: string | null = null;
  if (trustProxy) {
    const forwarded = request.headers.get('x-forwarded-host');
    if (forwarded !== null && forwarded.trim() !== '') host = forwarded.split(',')[0]?.trim() ?? null;
  }
  if (host === null) {
    host = request.headers.get('host');
    if (host === null || host.trim() === '') {
      try {
        host = new URL(request.url).host;
      } catch {
        return null;
      }
    }
  }
  return normalizeOrigin(`${scheme}://${host.trim()}`);
}

function hasBody(request: Request): boolean {
  const length = request.headers.get('content-length');
  if (length !== null) return length.trim() !== '0';
  if (request.headers.get('transfer-encoding') !== null) return true;
  return request.body !== null;
}

/**
 * The CSRF defense for state-changing requests (ARC-SEC-8; no token-based CSRF in the MVP). Only POST, PUT, PATCH and DELETE
 * are checked; other methods pass and MUST NOT change state. In order: (1) `Sec-Fetch-Site`, if present, must be `same-origin`;
 * (2) `Origin`, if present, must not be `null` and must equal the effective origin (structured comparison of scheme and host,
 * default ports normalized, no substring matching); (3) with neither header the request fails — each `403 FORBIDDEN_ORIGIN`;
 * (4) a request with a body must be `application/json` (optionally `; charset=utf-8`), else `415 UNSUPPORTED_MEDIA_TYPE`.
 * This is the helper only; no route other than the probe exists yet, and the probe is GET.
 */
export function checkCsrf(request: Request, options: { readonly trustProxy?: boolean } = {}): CsrfResult {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) return { ok: true };
  const trustProxy = options.trustProxy ?? readTrustProxy();

  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if (site !== null && site.trim().toLowerCase() !== 'same-origin') return FORBIDDEN;
  if (origin !== null) {
    const claimed = normalizeOrigin(origin.trim());
    const expected = effectiveOrigin(request, trustProxy);
    if (claimed === null || expected === null || claimed !== expected) return FORBIDDEN;
  }
  if (site === null && origin === null) return FORBIDDEN;

  if (hasBody(request) && !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test((request.headers.get('content-type') ?? '').trim())) return UNSUPPORTED;
  return { ok: true };
}

/** The API error response for a failed CSRF check (`403` or `415`). */
export function csrfFailureResponse(result: Exclude<CsrfResult, { ok: true }>, options: Pick<SessionHttpOptions, 'requestId'> = {}): Response {
  return apiError(result.status, result.code, (options.requestId ?? newRequestId)());
}
