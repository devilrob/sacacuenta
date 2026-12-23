/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { readAdsEnabled, type Config } from '../config';
import { currentRequestId } from '../log';

/**
 * The single server-authoritative advertising switch (ARC-ADS-1/2). Every ad code path asks
 * `adsEnabled(config)`; the value is the `ADS_ENABLED` setting that the launcher has already validated (ARC-CFG-1/6), read
 * through `readAdsEnabled` in `src/server/config` — this module never reads the environment and never validates. There is
 * no setter, no mutable state and no request input: a query string, header, cookie or body cannot change the answer, and
 * the environment is the only control (ARC-ADS-1).
 *
 * Nothing here selects, queries, records or tracks anything (selection and tracking have their own modules): the module imports
 * no database, repository or ad domain code, and the HTTP stub below returns before any such work could exist.
 */

export type AdsFlagConfig = Pick<Config, 'adsEnabled'>;

export function adsEnabled(config: AdsFlagConfig): boolean {
  return config.adsEnabled === true;
}

const PROCESS_ADS_CONFIG = Symbol.for('sacacuenta.adsFlag');
const OFF_WITHOUT_STARTUP_CAPTURE: AdsFlagConfig = Object.freeze({ adsEnabled: false });
const holder = () => globalThis as unknown as Record<symbol, AdsFlagConfig | undefined>;

/**
 * Startup-only: called once from the Node-runtime `register()` in `src/instrumentation.ts`,
 * which Next awaits at server start before any request (and never runs during `next build`). It reads the
 * already-validated `ADS_ENABLED` through the unchanged `readAdsEnabled()` and stores the frozen value on `globalThis` as a
 * non-writable, non-configurable, non-enumerable property, shared by every Next bundle in the process (like the ephemeral
 * cookie secret). A second call is a no-op: the captured value can never change until the process restarts. It takes no
 * argument, so no caller can choose the value.
 */
export function captureAdsFlagAtStartup(): void {
  if (holder()[PROCESS_ADS_CONFIG] !== undefined) return;
  const config: AdsFlagConfig = Object.freeze({ adsEnabled: readAdsEnabled() });
  Object.defineProperty(globalThis, PROCESS_ADS_CONFIG, { value: config, writable: false, configurable: false, enumerable: false });
}

/**
 * The flag as the running server sees it: the process-start snapshot, read-only. It never reads the environment and never
 * captures on first use. Fail-closed: if the startup capture did not run, ads are OFF (an immutable OFF value, nothing is
 * stored, so no later request can capture a value).
 */
export function runtimeAdsConfig(): AdsFlagConfig {
  return holder()[PROCESS_ADS_CONFIG] ?? OFF_WITHOUT_STARTUP_CAPTURE;
}

export interface AdsStubOptions {
  /** Defaults to the runtime configuration; tests inject it instead of mutating the process environment. */
  readonly config?: AdsFlagConfig;
  readonly requestId?: () => string;
}

/** ARC-API-5: `req_` + 32 lowercase hex characters from a CSPRNG; inbound `X-Request-Id` values are ignored. */
function newRequestId(): string {
  return currentRequestId() ?? `req_${randomBytes(16).toString('hex')}`;
}

function jsonError(status: 404 | 405, code: 'NOT_FOUND' | 'METHOD_NOT_ALLOWED', message: string, requestId: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code, message, requestId } }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': requestId, ...extra },
  });
}

/** OFF: a disabled feature is `404 NOT_FOUND` (ARC-ADS-2, ARC-API-6), the same generic envelope as any unknown resource. */
function disabled(requestId: string): Response {
  return jsonError(404, 'NOT_FOUND', 'The requested resource was not found.', requestId);
}

/**
 * `GET /api/ads` stub. OFF → `404 NOT_FOUND`. ON → `204 No Content` with an empty body (project ON-state ruling in the
 * Commit, which ranks above ARC-API-2's "204 is not used"): it only makes the
 * enabled state observable and serves no ad, selects nothing, queries nothing, sets no cookie and records nothing.
 */
export function handleAdsStubRequest(options: AdsStubOptions = {}): Response {
  const requestId = (options.requestId ?? newRequestId)();
  if (!adsEnabled(options.config ?? runtimeAdsConfig())) return disabled(requestId);
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
}

/** Every other method: OFF → the same `404` (the route does not exist while disabled); ON → `405` with `Allow: GET` (ARC-API-6). */
export function adsStubMethodNotAllowed(options: AdsStubOptions = {}): Response {
  const requestId = (options.requestId ?? newRequestId)();
  if (!adsEnabled(options.config ?? runtimeAdsConfig())) return disabled(requestId);
  return jsonError(405, 'METHOD_NOT_ALLOWED', 'The method is not allowed for this endpoint.', requestId, { Allow: 'GET' });
}
