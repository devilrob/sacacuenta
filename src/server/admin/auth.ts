/** Author: Roberto Martin — www.getconnection.us */
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { AdminSession, AdminSessionRepository } from '../../domain/admin/repository';
import { isWellFormedSessionToken } from '../../domain/identity';
import { readAdminCredentials, readRuntimeConfig, readTrustProxy, type AdminCredentials, type ScryptHash } from '../config';
import { DatabaseError, isDatabaseReachable, openDatabase } from '../db';
import { createAdminSessionRepository } from '../db/admin-session-repository';
import { areMigrationsCurrent } from '../db/migrate';
import { checkCsrf, csrfFailureResponse, isSecureRequest, newRequestId } from '../identity/http';
import { logLegacyLine } from '../log';
import { adminAuditRecord, recordAudit, withAudit } from './audit';
import { matchTotp, totpStep } from './totp';

/**
 * Admin authentication (ARC-ADM-1/2, ARC-ID-16, ARC-SEC-4/5/8/10/11/12, ARC-API-2/5/6/8/10, ARC-ENT-13).
 * The one admin module that uses the identity HTTP helpers (CSRF, secure request, request id); admin routes reach them only
 * through this file.
 *
 * - Disabled (ARC-ADM-1, ARC-API-10): unless both `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH` are configured, every admin
 *   route answers `404 NOT_FOUND` before reading the request. No default credentials exist.
 * - Login `POST /api/admin/session` `{ "username", "password" }`: CSRF (ARC-SEC-8) → body → brute-force limits (below) →
 *   verification → a new server-side session. Wrong username and wrong password give the SAME `401 INVALID_CREDENTIALS`
 *   and run the SAME work: the password is always verified against the configured scrypt hash and the username is
 *   compared as fixed-length digests with `timingSafeEqual`, so both failures are in one timing class.
 * - Second step: with a TOTP secret, the same request carries `code`. The password is verified first and always, a wrong code gives the same answer as a
 *   wrong password and counts in the same limits, and a code works once. When it is required and not configured, login is `503` and no session is valid.
 * - Every process start, and every change of the credentials, closes the sessions opened before (`settleAdminSessions`).
 * - Logout `DELETE /api/admin/session`: CSRF → revoke the presented session → clear the cookie. Idempotent.
 * - Sessions (ARC-ID-16, ARC-ENT-13): the cookie carries a 256-bit CSPRNG token (base64url, 43 characters, ARC-ID-2); only
 *   its SHA-256 digest is stored (ARC-ID-3). Idle lifetime `ADMIN_IDLE_TIMEOUT_SECONDS` (15 minutes) and absolute lifetime
 *   `ADMIN_ABSOLUTE_LIFETIME_SECONDS` (4 hours), constants within the ARC-ID-16 bounds (≤ 30 minutes, ≤ 8 hours). Cookie
 *   `__Host-sc_admin` when secure (ARC-SEC-11) else `sc_admin`; `HttpOnly; SameSite=Strict; Path=/`; `Secure` iff secure;
 *   no `Domain`, no `Expires`. The admin cookie is a different name from the anonymous cookie, so neither is ever read by
 *   the other's routes.
 * - Brute-force limits (ARC-SEC-10 and ARC-SEC-11):
 *   - identity: with `TRUST_PROXY=true` the trusted client IP is the LAST `X-Forwarded-For` value, only when it is a valid
 *     IP (`node:net` `isIP`). Otherwise — always with `TRUST_PROXY=false` — there is no trusted client IP: no other header,
 *     no socket and no framework internal is consulted, ever.
 *   - global-only mode (no trusted client IP): ONE singleton bucket, 10 failures / 15 minutes;
 *   - trusted-client mode: a per-client bucket keyed by the IP (10 / 15 minutes) AND the singleton global breaker
 *     (50 / 15 minutes), in parallel: every verified failure is counted in both, and either can block;
 *   - lockout on every bucket: reaching the threshold locks it for 1 minute; each further attempt during the lockout
 *     doubles the lockout (restarting from that attempt), up to 60 minutes. While ANY applicable bucket is locked, or full,
 *     the attempt is rejected with `429 RATE_LIMITED` + `Retry-After` BEFORE the password is looked at: a correct password
 *     never bypasses a lockout, and a locked attempt never reaches the verifier;
 *   - anti-eviction: only the per-client buckets live in the bounded map (10 000 keys, least-recently-used
 *     eviction). The global-only bucket and the global breaker are separate singleton fields of the state object, never
 *     members of that map, so no amount of client churn can evict, reset or reduce them.
 *   - concurrency: attempts in flight are reserved against every applicable bucket before the (slow) verification, so
 *     parallel requests can never verify more passwords than a bucket allows; verifications run one at a time.
 * - Logging (ARC-SEC-4/12, E-LOG-2): one redacted JSON line per lockout start or failed request; never a password, hash,
 *   username, token, digest, cookie, IP address or header value.
 */

/* ------------------------------------------------------------------------------------------------------------------ */
/* Constants                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

export const ADMIN_SECURE_COOKIE_NAME = '__Host-sc_admin';
export const ADMIN_PLAIN_COOKIE_NAME = 'sc_admin';
/** ARC-ID-16: idle lifetime ≤ 30 minutes; SacaCuenta uses 15 minutes. */
export const ADMIN_IDLE_TIMEOUT_SECONDS = 15 * 60;
/** ARC-ID-16: absolute lifetime ≤ 8 hours; SacaCuenta uses 4 hours. */
export const ADMIN_ABSOLUTE_LIFETIME_SECONDS = 4 * 60 * 60;

/** ARC-SEC-10 admin-login limits. */
export const LOGIN_WINDOW_MS = 15 * 60_000;
export const CLIENT_FAILURE_LIMIT = 10;
export const GLOBAL_ONLY_FAILURE_LIMIT = 10;
export const GLOBAL_BREAKER_FAILURE_LIMIT = 50;
export const LOCKOUT_BASE_MS = 60_000;
export const LOCKOUT_MAX_MS = 60 * 60_000;
/** ARC-SEC-10: buckets keyed by a variable identity are bounded to 10 000 keys with least-recently-used eviction. */
export const MAX_CLIENT_BUCKETS = 10_000;

/** ARC-API-8 `PAYLOAD_TOO_LARGE`: JSON body over 65 536 bytes. */
const MAX_BODY_BYTES = 65_536;
const MAX_USERNAME_LENGTH = 256;
const MAX_PASSWORD_LENGTH = 1024;
/** Six digits and some spaces. */
const MAX_CODE_LENGTH = 32;
const MAX_COOKIE_HEADER_LENGTH = 8192;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Brute-force limiter state (ARC-SEC-10)                                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

/** One failure bucket. `failures` holds at most `limit` timestamps inside the window (epoch ms). */
export interface FailureBucket {
  readonly limit: number;
  failures: number[];
  /** Epoch ms until which the bucket is locked (≤ now when not locked). */
  lockedUntil: number;
  /** The current lockout length (0 = no backoff level yet). */
  lockoutMs: number;
  /** Attempts reserved against this bucket whose verification has not finished. */
  inflight: number;
}

export interface AdminLoginState {
  /** Singleton: the global-only bucket, 10 / 15 minutes. Never part of `clients`. */
  readonly globalOnly: FailureBucket;
  /** Singleton: the trusted-client global breaker, 50 / 15 minutes. Never part of `clients`. */
  readonly breaker: FailureBucket;
  /** Per-client buckets keyed by trusted IP; insertion order = least recently used first; at most `MAX_CLIENT_BUCKETS`. */
  readonly clients: Map<string, FailureBucket>;
}

const newBucket = (limit: number): FailureBucket => ({ limit, failures: [], lockedUntil: 0, lockoutMs: 0, inflight: 0 });

export function createAdminLoginState(): AdminLoginState {
  return { globalOnly: newBucket(GLOBAL_ONLY_FAILURE_LIMIT), breaker: newBucket(GLOBAL_BREAKER_FAILURE_LIMIT), clients: new Map() };
}

const PROCESS_LOGIN_STATE = Symbol.for('sacacuenta.adminLoginLimits');

/** One state per process, shared by every Next bundle; the holder property can never be replaced. */
function processLoginState(): AdminLoginState {
  const holder = globalThis as unknown as Record<symbol, AdminLoginState | undefined>;
  const existing = holder[PROCESS_LOGIN_STATE];
  if (existing !== undefined) return existing;
  const state = createAdminLoginState();
  Object.defineProperty(globalThis, PROCESS_LOGIN_STATE, { value: state, writable: false, configurable: false, enumerable: false });
  return state;
}

export type LoginIdentity = { readonly mode: 'global-only' } | { readonly mode: 'client'; readonly ip: string };

/**
 * ARC-SEC-11: the trusted client IP is the LAST `X-Forwarded-For` value, only with `TRUST_PROXY=true` and only when
 * it is a valid IP. Anything else is global-only mode, with no fallback of any kind.
 */
export function resolveLoginIdentity(request: Request, trustProxy: boolean): LoginIdentity {
  if (!trustProxy) return { mode: 'global-only' };
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded === null) return { mode: 'global-only' };
  const last = forwarded.split(',').pop()?.trim() ?? '';
  return isIP(last) === 0 ? { mode: 'global-only' } : { mode: 'client', ip: last.toLowerCase() };
}

/** The per-client bucket for `ip`, most-recently-used; evicts the least recently used CLIENT buckets beyond the bound. */
function clientBucket(state: AdminLoginState, ip: string): FailureBucket {
  const existing = state.clients.get(ip);
  const bucket = existing ?? newBucket(CLIENT_FAILURE_LIMIT);
  state.clients.delete(ip);
  state.clients.set(ip, bucket);
  while (state.clients.size > MAX_CLIENT_BUCKETS) state.clients.delete(state.clients.keys().next().value as string);
  return bucket;
}

type Scope = 'global-only' | 'breaker' | 'client';
interface Applicable {
  readonly scope: Scope;
  readonly bucket: FailureBucket;
}

function applicableBuckets(state: AdminLoginState, identity: LoginIdentity): Applicable[] {
  if (identity.mode === 'global-only') return [{ scope: 'global-only', bucket: state.globalOnly }];
  return [
    { scope: 'client', bucket: clientBucket(state, identity.ip) },
    { scope: 'breaker', bucket: state.breaker },
  ];
}

/** Drops failures that left the window; the backoff level resets only after a whole quiet window with no lockout. */
function prune(bucket: FailureBucket, now: number): void {
  bucket.failures = bucket.failures.filter((at) => at > now - LOGIN_WINDOW_MS);
  if (bucket.failures.length === 0 && bucket.lockedUntil <= now - LOGIN_WINDOW_MS) bucket.lockoutMs = 0;
}

function lockFor(bucket: FailureBucket, now: number, ms: number): void {
  bucket.lockoutMs = ms;
  bucket.lockedUntil = now + ms;
}

/** Records one failure at `now`; returns `true` when this failure started a lockout. */
function recordFailure(bucket: FailureBucket, now: number): boolean {
  prune(bucket, now);
  bucket.failures.push(now);
  if (bucket.failures.length > bucket.limit) bucket.failures = bucket.failures.slice(-bucket.limit);
  if (bucket.failures.length < bucket.limit) return false;
  lockFor(bucket, now, bucket.lockoutMs === 0 ? LOCKOUT_BASE_MS : Math.min(bucket.lockoutMs * 2, LOCKOUT_MAX_MS));
  return true;
}

type Gate = { readonly allowed: true; readonly release: (failed: boolean) => Scope[] } | { readonly allowed: false; readonly retryAfterSeconds: number };

/**
 * Decides an attempt before any verification. Locked applicable bucket(s) → rejected, and each locked bucket's lockout is
 * doubled from now (max 60 minutes). A full bucket (failures in the window plus attempts in flight at the limit) → rejected
 * until a slot frees, without doubling. Otherwise the attempt is reserved against every applicable bucket; `release`
 * records the outcome at the attempt's clock reading (a failure is counted in every applicable bucket) and returns the
 * scopes whose lockout it started.
 */
export function gateAttempt(state: AdminLoginState, identity: LoginIdentity, now: number): Gate {
  const applicable = applicableBuckets(state, identity);
  for (const { bucket } of applicable) prune(bucket, now);

  const locked = applicable.filter(({ bucket }) => bucket.lockedUntil > now);
  if (locked.length > 0) {
    for (const { bucket } of locked) {
      lockFor(bucket, now, Math.min(bucket.lockoutMs * 2, LOCKOUT_MAX_MS));
      bucket.failures.push(now);
      if (bucket.failures.length > bucket.limit) bucket.failures = bucket.failures.slice(-bucket.limit);
    }
    const wait = Math.max(...locked.map(({ bucket }) => bucket.lockedUntil - now));
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) };
  }

  const full = applicable.filter(({ bucket }) => bucket.failures.length + bucket.inflight >= bucket.limit);
  if (full.length > 0) {
    const waits = full.map(({ bucket }) => {
      const oldest = bucket.failures[0];
      return bucket.failures.length >= bucket.limit && oldest !== undefined ? oldest + LOGIN_WINDOW_MS - now : 1000;
    });
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(Math.max(...waits) / 1000)) };
  }

  for (const { bucket } of applicable) bucket.inflight += 1;
  let released = false;
  return {
    allowed: true,
    release(failed) {
      if (released) return [];
      released = true;
      const started: Scope[] = [];
      for (const { scope, bucket } of applicable) {
        bucket.inflight = Math.max(0, bucket.inflight - 1);
        if (failed && recordFailure(bucket, now)) started.push(scope);
      }
      return started;
    },
  };
}


/* ------------------------------------------------------------------------------------------------------------------ */
/* Password verification (scrypt, node:crypto, timing-safe)                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

/** Derives with the stored parameters and compares in constant time. Never throws for a wrong password. */
export function verifyScryptPassword(password: string, stored: ScryptHash): Promise<boolean> {
  const N = 2 ** stored.log2N;
  const maxmem = 2 * 128 * N * stored.r + 1024 * 1024;
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFC'), stored.salt, stored.hash.length, { N, r: stored.r, p: stored.p, maxmem }, (error, derived) => {
      if (error !== null) reject(error);
      else resolve(derived.length === stored.hash.length && timingSafeEqual(derived, stored.hash));
    });
  });
}

let verifyChain: Promise<unknown> = Promise.resolve();

/** Runs verifications one at a time (bounds the memory scrypt may take to one derivation). */
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = verifyChain.then(work, work);
  verifyChain = next.catch(() => undefined);
  return next;
}

const digest = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

/**
 * Both checks always run: the username digest comparison (constant time, fixed length) and the full password derivation.
 * The result is their conjunction, so a wrong username and a wrong password are one timing class.
 */
async function credentialsMatch(username: string, password: string, credentials: AdminCredentials, verify: PasswordVerifier): Promise<boolean> {
  const userMatches = timingSafeEqual(digest(username), digest(credentials.username));
  const passwordMatches = await verify(password, credentials.passwordHash);
  return userMatches && passwordMatches;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Cookies and sessions (ARC-ID-16, ARC-ENT-13)                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

export function adminCookieName(secure: boolean): string {
  return secure ? ADMIN_SECURE_COOKIE_NAME : ADMIN_PLAIN_COOKIE_NAME;
}

/** ARC-ID-16: `HttpOnly; SameSite=Strict; Path=/`, `Secure` iff secure, no `Domain`/`Expires`; `Max-Age` = absolute lifetime. */
export function serializeAdminCookie(token: string, secure: boolean): string {
  const attributes = [`${adminCookieName(secure)}=${token}`, `Max-Age=${ADMIN_ABSOLUTE_LIFETIME_SECONDS}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

/** The clearing `Set-Cookie`: same name and attributes, empty value, `Max-Age=0`. */
export function clearAdminCookie(secure: boolean): string {
  const attributes = [`${adminCookieName(secure)}=`, 'Max-Age=0', 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

/** The well-formed admin token in a `Cookie` header, or `null` (absent, malformed, duplicated, oversized). Never throws. */
export function readAdminCookie(header: string | null, name: string): string | null {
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

/** ARC-ID-3 digest: lowercase hex SHA-256 of the 43 ASCII token bytes. */
export function hashAdminToken(token: string): string {
  return createHash('sha256').update(token, 'ascii').digest('hex');
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Options and wiring                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

export type PasswordVerifier = (password: string, stored: ScryptHash) => Promise<boolean>;

export interface AdminAuthOptions {
  /** Defaults to the startup-validated `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH`; `null` = admin disabled. */
  readonly credentials?: AdminCredentials | null;
  /** Defaults to the SQLite repository on the managed database (`DATA_DIR`). */
  readonly sessions?: AdminSessionRepository;
  /** Defaults to the one process-wide limiter state. */
  readonly state?: AdminLoginState;
  /** Defaults to the one of this process; without it, injected `sessions` are left as they are. */
  readonly epoch?: AdminEpoch;
  /** Defaults to the `TRUST_PROXY` setting. */
  readonly trustProxy?: boolean;
  readonly now?: () => number;
  /** Defaults to the scrypt verifier (serialized). */
  readonly verifyPassword?: PasswordVerifier;
  readonly newToken?: () => string;
  readonly newId?: () => string;
  readonly databaseHealthy?: () => boolean;
  /** One redacted JSON line per event. Defaults to stderr. */
  readonly log?: (line: string) => void;
  readonly requestId?: () => string;
}

const credentialsOf = (options: AdminAuthOptions): AdminCredentials | null =>
  options.credentials === undefined ? readAdminCredentials() : options.credentials;

/** ARC-ADM-1: admin exists only when both credentials are configured (used by the login page). */
export function isAdminEnabled(options: Pick<AdminAuthOptions, 'credentials'> = {}): boolean {
  return credentialsOf(options) !== null;
}

function defaultSessions(): AdminSessionRepository {
  return createAdminSessionRepository(openDatabase({ dataDir: readRuntimeConfig().dataDir }));
}

function defaultDatabaseHealthy(): boolean {
  const { dataDir } = readRuntimeConfig();
  return isDatabaseReachable(dataDir) && areMigrationsCurrent(dataDir);
}

const defaultLog = (line: string): void => logLegacyLine(line);
const defaultVerifier: PasswordVerifier = (password, stored) => serialized(() => verifyScryptPassword(password, stored));

/* ------------------------------------------------------------------------------------------------------------------ */
/* Sessions belong to one process and one set of credentials                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

export interface AdminEpoch {
  /** Digest of the credentials and the database whose sessions are valid; `null` until the first check of this process. */
  fingerprint: string | null;
  /** The newest step whose code was used: no code of it or of an earlier one works again. */
  usedStep: number;
}

export const createAdminEpoch = (): AdminEpoch => ({ fingerprint: null, usedStep: -1 });

const PROCESS_EPOCH = Symbol.for('sacacuenta.adminEpoch');

function epochOf(options: AdminAuthOptions): AdminEpoch | null {
  if (options.epoch !== undefined) return options.epoch;
  if (options.sessions !== undefined) return null;
  const holder = globalThis as unknown as Record<symbol, AdminEpoch | undefined>;
  return (holder[PROCESS_EPOCH] ??= createAdminEpoch());
}

function fingerprintOf({ username, passwordHash, access, secondStep }: AdminCredentials, options: AdminAuthOptions): string {
  const { log2N, r, p, salt, hash } = passwordHash;
  const database = options.sessions === undefined ? readRuntimeConfig().dataDir : '';
  const parts = [database, username, log2N, r, p, salt.toString('hex'), hash.toString('hex'), access, secondStep.state, secondStep.state === 'ON' ? secondStep.secret.toString('hex') : ''];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * Closes every earlier session the first time this process looks at them, and again when the credentials are no longer the ones it knew. So a changed
 * password, a changed second step or a restored database never leaves an old session working. If the closing cannot be stored, it throws: nobody passes.
 * After a restart the codes that may have been used just before it do not work either; the newest session tells when that was.
 */
export function settleAdminSessions(options: AdminAuthOptions = {}): void {
  const [credentials, epoch] = [credentialsOf(options), epochOf(options)];
  if (credentials === null || epoch === null) return;
  const fingerprint = fingerprintOf(credentials, options);
  if (epoch.fingerprint === fingerprint) return;
  const sessions = options.sessions ?? defaultSessions();
  const now = (options.now ?? Date.now)();
  const at = new Date(now).toISOString();
  const record = adminAuditRecord('sessions_close_all', { id: (options.newId ?? randomUUID)(), at, requestId: (options.requestId ?? newRequestId)() });
  const newest = Date.parse(sessions.newestCreatedAt() ?? '');
  sessions.transaction((tx) => withAudit(tx, record, () => tx.adminSessions.revokeAll(at), (closed) => closed > 0));
  if (newest <= now) epoch.usedStep = Math.max(epoch.usedStep, totpStep(newest) + 1);
  epoch.fingerprint = fingerprint;
}

/** The session token that a request brings, under the name of its scheme. */
function presentedToken(request: Request, options: AdminAuthOptions): string | null {
  return readAdminCookie(request.headers.get('cookie'), adminCookieName(isSecureRequest(request, options.trustProxy ?? readTrustProxy())));
}

/** Closes the other sessions of the Owner; the one of this request stays. How many were closed. */
export function closeOtherAdminSessions(request: Request, requestId: string, options: AdminAuthOptions = {}): number {
  const token = presentedToken(request, options);
  if (token === null) return 0;
  const at = new Date((options.now ?? Date.now)()).toISOString();
  const record = adminAuditRecord('sessions_close_others', { id: (options.newId ?? randomUUID)(), at, requestId });
  return (options.sessions ?? defaultSessions()).transaction((tx) => withAudit(tx, record, () => tx.adminSessions.revokeAll(at, hashAdminToken(token)), (closed) => closed > 0));
}

/** The open sessions, the last used first, without anything that identifies a device: none is stored. */
export function openAdminSessions(request: Request, options: AdminAuthOptions = {}): readonly { readonly current: boolean; readonly startedAt: string; readonly lastSeenAt: string }[] {
  const token = presentedToken(request, options);
  const own = token === null ? null : hashAdminToken(token);
  const now = (options.now ?? Date.now)();
  return (options.sessions ?? defaultSessions())
    .listLive(new Date(now).toISOString(), new Date(now - ADMIN_IDLE_TIMEOUT_SECONDS * 1000).toISOString())
    .map(({ tokenHash, createdAt, lastSeenAt }) => ({ current: tokenHash === own, startedAt: createdAt, lastSeenAt }));
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Session resolution (for admin routes)                                                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * The live admin session of a request, or `null`: no/malformed cookie, unknown digest, revoked, idle for
 * `ADMIN_IDLE_TIMEOUT_SECONDS` or more, or past its absolute expiry. A live session's last use is recorded (sliding idle
 * window; the absolute expiry never moves). Only the admin cookie name is read: an anonymous-user cookie never
 * authenticates an admin. Always `null` while admin is disabled.
 */
export function resolveAdminSession(request: Request, options: AdminAuthOptions = {}): AdminSession | null {
  return liveAdminSession(request, options, 'touch');
}

/**
 * The same authentication as `resolveAdminSession` — same cookie, same liveness rule — but READ ONLY:
 * the last use is not recorded and nothing is written. For safe methods (GET, HEAD, OPTIONS).
 */
export function findAdminSession(request: Request, options: AdminAuthOptions = {}): AdminSession | null {
  return liveAdminSession(request, options, 'read');
}

function liveAdminSession(request: Request, options: AdminAuthOptions, mode: 'touch' | 'read'): AdminSession | null {
  const credentials = credentialsOf(options);
  if (credentials === null || credentials.secondStep.state === 'MISSING') return null;
  const token = presentedToken(request, options);
  if (token === null) return null;
  settleAdminSessions(options);
  const now = (options.now ?? Date.now)();
  const sessions = options.sessions ?? defaultSessions();
  const [tokenHash, nowIso, idleSince] = [hashAdminToken(token), new Date(now).toISOString(), new Date(now - ADMIN_IDLE_TIMEOUT_SECONDS * 1000).toISOString()];
  return mode === 'touch' ? sessions.touchLive(tokenHash, nowIso, idleSince) : sessions.findLive(tokenHash, nowIso, idleSince);
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* HTTP (ARC-API-2/5/6/7/8/10)                                                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

type ErrorCode = 'VALIDATION_FAILED' | 'MALFORMED_JSON' | 'INVALID_CREDENTIALS' | 'UNAUTHENTICATED' | 'NOT_FOUND' | 'METHOD_NOT_ALLOWED' | 'PAYLOAD_TOO_LARGE' | 'RATE_LIMITED' | 'INTERNAL_ERROR' | 'SERVICE_UNAVAILABLE';

const ERRORS: Record<ErrorCode, { status: number; message: string }> = {
  VALIDATION_FAILED: { status: 400, message: 'The request is invalid.' },
  MALFORMED_JSON: { status: 400, message: 'The request body is not valid JSON.' },
  INVALID_CREDENTIALS: { status: 401, message: 'The username or password is incorrect.' },
  UNAUTHENTICATED: { status: 401, message: 'Authentication is required.' },
  NOT_FOUND: { status: 404, message: 'The requested resource was not found.' },
  METHOD_NOT_ALLOWED: { status: 405, message: 'The method is not allowed for this endpoint.' },
  PAYLOAD_TOO_LARGE: { status: 413, message: 'The request body is too large.' },
  RATE_LIMITED: { status: 429, message: 'Too many requests.' },
  INTERNAL_ERROR: { status: 500, message: 'An unexpected error occurred.' },
  SERVICE_UNAVAILABLE: { status: 503, message: 'The service is temporarily unavailable.' },
};

type FieldIssue = { readonly path: string; readonly code: 'REQUIRED' | 'INVALID_TYPE' | 'TOO_SHORT' | 'TOO_LONG' | 'UNKNOWN_FIELD'; readonly message: string };
const FIELD_MESSAGES: Record<FieldIssue['code'], string> = {
  REQUIRED: 'This field is required.',
  INVALID_TYPE: 'This field has the wrong type.',
  TOO_SHORT: 'This field is too short.',
  TOO_LONG: 'This field is too long.',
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

type BodyResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly code: 'PAYLOAD_TOO_LARGE' | 'MALFORMED_JSON' };

/** Reads at most `MAX_BODY_BYTES` UTF-8 bytes; a larger declared or actual body is refused. */
async function readBody(request: Request): Promise<BodyResult> {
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
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, code: 'MALFORMED_JSON' };
  }
}

type LoginInput = { readonly ok: true; readonly username: string; readonly password: string; readonly code: string } | { readonly ok: false; readonly response: (requestId: string) => Response };

/** ARC-API-3/7: exactly `{ "username": string, "password": string, "code"?: string }`; messages never contain a submitted value. */
function parseLogin(text: string): LoginInput {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, response: (id) => apiError('MALFORMED_JSON', id) };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, response: (id) => apiError('VALIDATION_FAILED', id, {}, [issue('', 'INVALID_TYPE')]) };
  }
  const body = value as Record<string, unknown>;
  const fields: FieldIssue[] = [];
  for (const key of Object.keys(body)) if (key !== 'username' && key !== 'password' && key !== 'code') fields.push(issue(key, 'UNKNOWN_FIELD'));
  const check = (key: 'username' | 'password', max: number): void => {
    const field = body[key];
    if (field === undefined) fields.push(issue(key, 'REQUIRED'));
    else if (typeof field !== 'string') fields.push(issue(key, 'INVALID_TYPE'));
    else if (field.length === 0) fields.push(issue(key, 'TOO_SHORT'));
    else if (field.length > max) fields.push(issue(key, 'TOO_LONG'));
  };
  check('username', MAX_USERNAME_LENGTH);
  check('password', MAX_PASSWORD_LENGTH);
  const code = body['code'] ?? '';
  if (typeof code !== 'string') fields.push(issue('code', 'INVALID_TYPE'));
  else if (code.length > MAX_CODE_LENGTH) fields.push(issue('code', 'TOO_LONG'));
  if (fields.length > 0) return { ok: false, response: (id) => apiError('VALIDATION_FAILED', id, {}, fields.slice(0, 20)) };
  return { ok: true, username: body['username'] as string, password: body['password'] as string, code: code as string };
}

/** A failing store or verifier: `503` when the database is unreachable or not migrated, else `500`; one redacted log line. */
function failure(error: unknown, requestId: string, options: AdminAuthOptions): Response {
  let unavailable = error instanceof DatabaseError;
  if (!unavailable) {
    try {
      unavailable = !(options.databaseHealthy ?? defaultDatabaseHealthy)();
    } catch {
      unavailable = true;
    }
  }
  const code: ErrorCode = unavailable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
  (options.log ?? defaultLog)(JSON.stringify({ level: 'error', msg: 'admin session request failed', code, requestId }));
  return apiError(code, requestId);
}

/* Guard wiring: the primitives `requireAdmin` (src/server/admin/guard.ts) builds on, so the guard reaches the
   ARC-API-5 request id and the ARC-API-2 envelope only through this module. */

/* The existing helpers the admin feature routes reuse (no behaviour change; identity/http is still reached only here). */
export { apiError as adminApiError, json as adminJson, readBody as readAdminBody, failure as adminFailure, credentialsOf as adminCredentialsOf };
export const adminCheckCsrf = checkCsrf;
export const adminCsrfFailureResponse = csrfFailureResponse;
export const adminIsSecureRequest = isSecureRequest;

/** A fresh ARC-API-5 request id. */
export function newAdminRequestId(): string {
  return newRequestId();
}

/** The guard's two rejections: `404 NOT_FOUND` (admin disabled, ARC-ADM-1) and `401 UNAUTHENTICATED` (ARC-API-10). */
export function adminErrorResponse(code: 'NOT_FOUND' | 'UNAUTHENTICATED', requestId: string): Response {
  return apiError(code, requestId);
}

/** A failing session store while authorizing: the same sanitized `503`/`500` and redacted log line as the handlers. */
export function adminFailureResponse(error: unknown, requestId: string, options: AdminAuthOptions = {}): Response {
  return failure(error, requestId, options);
}

/** a mandatory audit row that cannot be written is always `503` (never the event's normal answer). */
function auditUnavailable(requestId: string, options: AdminAuthOptions): Response {
  (options.log ?? defaultLog)(JSON.stringify({ level: 'error', msg: 'admin audit write failed', code: 'SERVICE_UNAVAILABLE', requestId }));
  return apiError('SERVICE_UNAVAILABLE', requestId);
}

/**
 * `POST /api/admin/session` — admin login. Order: disabled `404` → CSRF (`403`/`415`) → body (`400`/`413`) → limits
 * (`429` + `Retry-After`, before any verification) → verification (`401 INVALID_CREDENTIALS`, identical for a wrong
 * username or password) → new session: `201 {"data":{"authenticated":true}}` with exactly one admin `Set-Cookie`.
 *
 * Audit: an evaluated credential attempt that fails appends exactly one `login_failed` row (also when
 * it starts a lockout); a request refused by the limits (`429`) appends none. If that row cannot be written the answer is
 * `503`, never `401`. A successful login creates the session and appends its `login` row in one
 * transaction (ARC-ADM-3). Rows never hold the submitted username, password or any other client input.
 */
export async function handleAdminLogin(request: Request, options: AdminAuthOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newRequestId)();
  const credentials = credentialsOf(options);
  if (credentials === null) return apiError('NOT_FOUND', requestId);
  const trustProxy = options.trustProxy ?? readTrustProxy();

  const csrf = checkCsrf(request, { trustProxy });
  if (!csrf.ok) return csrfFailureResponse(csrf, { requestId: () => requestId });

  const body = await readBody(request);
  if (!body.ok) return apiError(body.code, requestId);
  const input = parseLogin(body.text);
  if (!input.ok) return input.response(requestId);
  const { secondStep } = credentials;
  if (secondStep.state === 'MISSING') return apiError('SERVICE_UNAVAILABLE', requestId);

  const clock = options.now ?? Date.now;
  const log = options.log ?? defaultLog;
  const gate = gateAttempt(options.state ?? processLoginState(), resolveLoginIdentity(request, trustProxy), clock());
  if (!gate.allowed) return apiError('RATE_LIMITED', requestId, { 'Retry-After': String(gate.retryAfterSeconds) });

  let matched = false;
  const epoch = epochOf(options);
  try {
    settleAdminSessions(options);
    matched = await credentialsMatch(input.username, input.password, credentials, options.verifyPassword ?? defaultVerifier);
    if (secondStep.state === 'ON') {
      const step = matchTotp(secondStep.secret, input.code, clock());
      // Nothing waits between this check and the mark, so two requests cannot use one code.
      matched = matched && step !== null && step > (epoch?.usedStep ?? -1);
      if (matched && epoch !== null) epoch.usedStep = step as number;
    }
  } catch (error) {
    gate.release(false);
    return failure(error, requestId, options);
  }
  const started = gate.release(!matched);
  for (const scope of started) log(JSON.stringify({ level: 'warn', msg: 'admin login lockout started', scope, requestId }));
  const newId = options.newId ?? randomUUID;
  if (!matched) {
    try {
      const record = adminAuditRecord('login_failed', { id: newId(), at: new Date(clock()).toISOString(), requestId });
      (options.sessions ?? defaultSessions()).transaction((tx) => recordAudit(tx, record));
    } catch {
      return auditUnavailable(requestId, options);
    }
    return apiError('INVALID_CREDENTIALS', requestId);
  }

  try {
    const token = (options.newToken ?? (() => randomBytes(32).toString('base64url')))();
    const createdMs = clock();
    const session = {
      id: newId(),
      tokenHash: hashAdminToken(token),
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000).toISOString(),
    };
    const record = adminAuditRecord('login', { id: newId(), at: session.createdAt, requestId });
    (options.sessions ?? defaultSessions()).transaction((tx) => withAudit(tx, record, () => tx.adminSessions.create(session)));
    const response = json({ data: { authenticated: true } }, 201, requestId);
    response.headers.append('Set-Cookie', serializeAdminCookie(token, isSecureRequest(request, trustProxy)));
    return response;
  } catch (error) {
    return failure(error, requestId, options);
  }
}

/** A logout body must be absent, empty or `{}` (unknown fields are rejected on writes, ARC-API-3). */
function logoutBodyProblem(text: string): ((requestId: string) => Response) | null {
  if (text.trim() === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return (id) => apiError('MALFORMED_JSON', id);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return (id) => apiError('VALIDATION_FAILED', id, {}, [issue('', 'INVALID_TYPE')]);
  const keys = Object.keys(value);
  return keys.length === 0 ? null : (id) => apiError('VALIDATION_FAILED', id, {}, keys.slice(0, 20).map((key) => issue(key, 'UNKNOWN_FIELD')));
}

/**
 * `DELETE /api/admin/session` — logout. The route runs it behind `requireAdmin` (logout requires a valid admin
 * session). Disabled `404` → CSRF → body → revoke the presented admin session and append its `logout` audit row in one
 * transaction (ARC-ADM-3) → `200 {"data":{"authenticated":false}}` with the clearing `Set-Cookie`. No admin cookie, or a
 * session that is not revocable (unknown or already revoked), is `401 UNAUTHENTICATED` with no audit row and no mutation.
 */
export async function handleAdminLogout(request: Request, options: AdminAuthOptions = {}): Promise<Response> {
  const requestId = (options.requestId ?? newRequestId)();
  if (credentialsOf(options) === null) return apiError('NOT_FOUND', requestId);
  const trustProxy = options.trustProxy ?? readTrustProxy();

  const csrf = checkCsrf(request, { trustProxy });
  if (!csrf.ok && csrf.status !== 415) return csrfFailureResponse(csrf, { requestId: () => requestId });

  const body = await readBody(request);
  // The server presents a DELETE without a body as one with an empty stream; only a body that has content needs a content type.
  if (!csrf.ok && (!body.ok || body.text !== '')) return csrfFailureResponse(csrf, { requestId: () => requestId });
  if (!body.ok) return apiError(body.code, requestId);
  const problem = logoutBodyProblem(body.text);
  if (problem !== null) return problem(requestId);

  const secure = isSecureRequest(request, trustProxy);
  const token = readAdminCookie(request.headers.get('cookie'), adminCookieName(secure));
  if (token === null) return apiError('UNAUTHENTICATED', requestId);
  let revoked = false;
  try {
    const at = new Date((options.now ?? Date.now)()).toISOString();
    const record = adminAuditRecord('logout', { id: (options.newId ?? randomUUID)(), at, requestId });
    revoked = (options.sessions ?? defaultSessions()).transaction((tx) => withAudit(tx, record, () => tx.adminSessions.revoke(hashAdminToken(token), at), (done) => done));
  } catch (error) {
    return failure(error, requestId, options);
  }
  if (!revoked) return apiError('UNAUTHENTICATED', requestId);
  const response = json({ data: { authenticated: false } }, 200, requestId);
  response.headers.append('Set-Cookie', clearAdminCookie(secure));
  return response;
}

/**
 * Every other method (HEAD and OPTIONS included): disabled `404`; enabled `405` with `Allow: POST, DELETE`. Reads no request.
 * The route runs it behind `requireAdmin`, so an unauthenticated caller gets `401` first.
 */
export function adminSessionMethodNotAllowed(options: Pick<AdminAuthOptions, 'credentials' | 'requestId'> = {}): Response {
  const requestId = (options.requestId ?? newRequestId)();
  if (credentialsOf(options) === null) return apiError('NOT_FOUND', requestId);
  return apiError('METHOD_NOT_ALLOWED', requestId, { Allow: 'POST, DELETE' });
}
