/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { buildValueOrUnknown, defaultDataDir, type EnvSource } from './load-config';
import type { RateProviderKind } from '../../domain/rates/provider';

/**
 * The already-validated values that server code consumes after startup (ARC-CFG-1).
 *
 * This READS, it does not validate: the repository start commands run `preflight.mts` (the one
 * authoritative `loadConfig` validation) before Next, so by the time server code runs the same
 * environment has already been accepted. Defaults and E≡U come from the helpers `loadConfig` uses,
 * so no rule, regex or default is duplicated here. Running the server without the preflight
 * (e.g. the direct standalone entrypoint) leaves these values unvalidated.
 */
export interface RuntimeConfig {
  readonly dataDir: string;
  readonly appVersion: string;
  readonly buildSha: string;
  readonly buildTime: string;
  readonly rateProvider: RateProviderKind;
}

export function readRuntimeConfig(env: EnvSource = process.env): RuntimeConfig {
  return Object.freeze({
    dataDir: env['DATA_DIR'] ?? defaultDataDir(env['NODE_ENV']),
    appVersion: buildValueOrUnknown(env['APP_VERSION']),
    buildSha: buildValueOrUnknown(env['BUILD_SHA']),
    buildTime: buildValueOrUnknown(env['BUILD_TIME']),
    rateProvider: (env['RATE_PROVIDER'] ?? 'mock') as RateProviderKind,
  });
}

/** ARC-SEC-11 `TRUST_PROXY`: `true` only for the exact value `true` (the launcher has already rejected every other non-`false` value). */
export function readTrustProxy(env: EnvSource = process.env): boolean {
  return env['TRUST_PROXY'] === 'true';
}

/**
 * ARC-ADS-1 `ADS_ENABLED`: `true` only for the exact value `true`; unset is OFF. Reads,
 * never validates: the launcher has already rejected every value other than `true` / `false` (ARC-CFG-6).
 */
export function readAdsEnabled(env: EnvSource = process.env): boolean {
  return env['ADS_ENABLED'] === 'true';
}

const EPHEMERAL_SECRET = Symbol.for('sacacuenta.ephemeralCookieSecret');

/**
 * The cookie secret for derived, short-lived tokens (ARC-ID-9; consumers arrive). It never takes part in the
 * session cookie or the session digest. Read, never validated here (the launcher validated it: >= 32 bytes, CFG-X1).
 * Non-production with no value: ONE per-process random 32-byte secret (CFG-X1), shared across bundles through `globalThis`,
 * never logged and never persisted. Production with no value is an error, never a silent fallback.
 */
export function getCookieSecret(env: EnvSource = process.env): string {
  const configured = env['COOKIE_SECRET'];
  if (configured !== undefined && configured !== '') return configured;
  if (env['NODE_ENV'] === 'production') throw new Error('COOKIE_SECRET is required in production');
  const holder = globalThis as unknown as Record<symbol, string | undefined>;
  return (holder[EPHEMERAL_SECRET] ??= randomBytes(32).toString('base64url'));
}
