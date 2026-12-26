/** Author: Roberto Martin — www.getconnection.us */
import { posix } from 'node:path';
import type { RateProviderKind } from '../../domain/rates/provider';
import { validateAdminEnv } from './admin';
import { parseEltoqueConfig } from './eltoque';
import { parseRatesConfig } from './rates';

/**
 * Fail-fast, secret-safe environment parsing for the runtime variables, the build
 * metadata, the session variables `COOKIE_SECRET` and `TRUST_PROXY`, the rate age/interval variables
 * (validated here, read by `readRatesConfig`) and the advertising gate reference `ADS_GATE_APPROVAL_REF` (validated
 * only, CFG-X3) and the admin credentials `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` (validated only, CFG-X5; read by
 * `readAdminCredentials`) (ARC-CFG-1/2/3/6/7/9). `loadConfig` is a pure function of the
 * env object it is given: it never reads the process environment, the file
 * system or the clock, and its errors name a variable and a rule ID but never
 * an input value (ARC-CFG-2).
 */

export const NODE_ENVS = ['development', 'test', 'production'] as const;
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
/** Configuration registry values; the future network provider remains server configuration, not domain behavior. */
export const RATE_PROVIDER_VALUES = ['mock', 'manual', 'eltoque'] as const;

export type NodeEnv = (typeof NODE_ENVS)[number];
export type LogLevel = (typeof LOG_LEVELS)[number];
export type EnvSource = Readonly<Record<string, string | undefined>>;

export interface Config {
  readonly nodeEnv: NodeEnv;
  readonly port: number;
  readonly dataDir: string;
  readonly logLevel: LogLevel;
  readonly appVersion: string;
  readonly buildSha: string;
  readonly buildTime: string;
  readonly adsEnabled: boolean;
  readonly rateProvider: RateProviderKind;
}

export interface ConfigIssue {
  readonly variable: string;
  readonly rule: string;
  readonly detail?: string;
}

export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(`Invalid configuration: ${issues.map((i) => `${i.variable} (${i.rule})${i.detail === undefined ? '' : `: ${i.detail}`}`).join('; ')}`);
    this.name = 'ConfigError';
    this.issues = Object.freeze(issues.map((i) => Object.freeze({ ...i })));
  }
}

const DEFAULT_PORT = 3000;
const DEFAULT_LOG_LEVEL: LogLevel = 'info';
const DEFAULT_NODE_ENV: NodeEnv = 'development';
/** Registry row `COOKIE_SECRET`: at least 32 bytes of UTF-8 (a byte count, not a character count and not a decoded key length). */
export const COOKIE_SECRET_MIN_BYTES = 32;
/** ARC-CFG-9: an unreplaced `.env.example` placeholder is never a valid secret. */
export const SECRET_PLACEHOLDER_PREFIX = 'REPLACE_';
const IMAGE_DATA_DIR = '/data';
const DEV_DATA_DIR = './data';

/** Registry default for the build-metadata rows (APP_VERSION, BUILD_SHA, BUILD_TIME). */
export const BUILD_UNKNOWN = 'unknown';
const APP_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const BUILD_SHA_PATTERN = /^[0-9a-f]{7,40}$/;
/** BUILD_TIME: extended ISO-8601 UTC date-time, seconds required, optional fraction, `Z` (project rule for the prose registry row). */
const BUILD_TIME_PATTERN = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})?Z$/;
/**
 * `ADS_GATE_APPROVAL_REF` (CFG-X3, ARC-ADS-4/7 refined): a label naming the `D-nnn` decision that
 * records the project's activation approval (release checklist). The check is FORMAT-ONLY; the process never claims that the
 * named decision exists or is ACCEPTED. No file outside config validation knows this format.
 */
const ADS_GATE_APPROVAL_REF_PATTERN = /^D-[0-9]{3,}$/;
/** Every gate issue names the gate it enforces, never the supplied value (ARC-CFG-2). */
const ADS_GATE_DETAIL = 'advertising activation gate G-CPG (Master Plan §G-CPG)';

/**
 * ARC-CFG-6 "E≡U" for the build-metadata rows: unset and the empty string both mean the default `unknown`.
 * Shared by `loadConfig` (validation at startup) and `readRuntimeConfig` (reading already-validated values).
 */
export function buildValueOrUnknown(raw: string | undefined): string {
  return raw === undefined || raw === '' ? BUILD_UNKNOWN : raw;
}

/**
 * Whether the advertising-gate reference is present — set and not empty, the same predicate the
 * validation above uses. The value, any fragment, hash, prefix, suffix or length of it, is never returned: the admin ads page
 * shows only this boolean. The environment is passed in, like `loadConfig`. Read-only: it validates nothing, sets nothing and changes no default.
 */
export function isAdsGateReferencePresent(env: EnvSource): boolean {
  const raw = env['ADS_GATE_APPROVAL_REF'];
  return raw !== undefined && raw !== '';
}

/** Registry default for DATA_DIR: `/data` in the image (NODE_ENV=production), `./data` otherwise. */
export function defaultDataDir(nodeEnv: string | undefined): string {
  return nodeEnv === 'production' ? IMAGE_DATA_DIR : DEV_DATA_DIR;
}

function isUtcTimestamp(value: string): boolean {
  const match = BUILD_TIME_PATTERN.exec(value);
  if (match === null) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysInMonth !== undefined && day >= 1 && day <= daysInMonth && hour <= 23 && minute <= 59 && second <= 59;
}

function isOneOf<T extends string>(allowed: readonly T[], value: string): value is T {
  return (allowed as readonly string[]).includes(value);
}

export function loadConfig(env: EnvSource): Config {
  const issues: ConfigIssue[] = [];
  const bad = (variable: string, rule: string): void => {
    issues.push({ variable, rule });
  };

  // ARC-CFG-6: unset takes the default; an EMPTY string is invalid for every variable.
  let nodeEnv: NodeEnv = DEFAULT_NODE_ENV;
  const rawNodeEnv = env['NODE_ENV'];
  if (rawNodeEnv !== undefined) {
    if (isOneOf(NODE_ENVS, rawNodeEnv)) nodeEnv = rawNodeEnv;
    else bad('NODE_ENV', 'NODE_ENV_ENUM');
  }

  let port = DEFAULT_PORT;
  const rawPort = env['PORT'];
  if (rawPort !== undefined) {
    if (!/^[0-9]+$/.test(rawPort)) bad('PORT', 'PORT_DIGITS');
    else {
      const parsed = Number(rawPort);
      if (parsed >= 1 && parsed <= 65535) port = parsed;
      else bad('PORT', 'PORT_RANGE');
    }
  }

  let dataDir = defaultDataDir(nodeEnv);
  const rawDataDir = env['DATA_DIR'];
  if (rawDataDir !== undefined) {
    if (rawDataDir.length === 0) bad('DATA_DIR', 'DATA_DIR_NON_EMPTY');
    else if (rawDataDir.includes('\0')) bad('DATA_DIR', 'DATA_DIR_NO_NUL');
    else dataDir = rawDataDir;
  }

  let logLevel: LogLevel = DEFAULT_LOG_LEVEL;
  const rawLogLevel = env['LOG_LEVEL'];
  if (rawLogLevel !== undefined) {
    if (isOneOf(LOG_LEVELS, rawLogLevel)) logLevel = rawLogLevel;
    else bad('LOG_LEVEL', 'LOG_LEVEL_ENUM');
  }

  // Build metadata: E≡U (empty is unset), otherwise the exact registry rule; an invalid non-empty value is an error.
  const appVersion = buildValueOrUnknown(env['APP_VERSION']);
  if (appVersion !== BUILD_UNKNOWN && !APP_VERSION_PATTERN.test(appVersion)) bad('APP_VERSION', 'APP_VERSION_FORMAT');
  const buildSha = buildValueOrUnknown(env['BUILD_SHA']);
  if (buildSha !== BUILD_UNKNOWN && !BUILD_SHA_PATTERN.test(buildSha)) bad('BUILD_SHA', 'BUILD_SHA_FORMAT');
  const buildTime = buildValueOrUnknown(env['BUILD_TIME']);
  if (buildTime !== BUILD_UNKNOWN && !isUtcTimestamp(buildTime)) bad('BUILD_TIME', 'BUILD_TIME_FORMAT');

  // ARC-CFG-3 / ARC-ADS-1: advertising is OFF unless the value is exactly `true`.
  let adsEnabled = false;
  const rawAds = env['ADS_ENABLED'];
  if (rawAds !== undefined) {
    if (rawAds === 'true') adsEnabled = true;
    else if (rawAds !== 'false') bad('ADS_ENABLED', 'ADS_ENABLED_BOOLEAN');
  }

  // `ADS_GATE_APPROVAL_REF` (E≡U): validated whenever it is non-empty, in every mode; it never enables ads by itself
  // (ARC-ADS-7). Validated here only, like TRUST_PROXY: the shape of `Config` stays as accepted in P01.
  const rawGateRef = env['ADS_GATE_APPROVAL_REF'];
  const gateRefSet = rawGateRef !== undefined && rawGateRef !== '';
  if (gateRefSet && !ADS_GATE_APPROVAL_REF_PATTERN.test(rawGateRef)) {
    issues.push({ variable: 'ADS_GATE_APPROVAL_REF', rule: 'ADS_GATE_APPROVAL_REF_FORMAT', detail: ADS_GATE_DETAIL });
  }

  // / ARC-CFG-3: mock is the safe non-production default; values are exact and never normalized.
  let rateProvider: RateProviderKind = 'mock';
  const rawRateProvider = env['RATE_PROVIDER'];
  if (rawRateProvider !== undefined) {
    if (isOneOf(RATE_PROVIDER_VALUES, rawRateProvider)) rateProvider = rawRateProvider;
    else bad('RATE_PROVIDER', 'RATE_PROVIDER_ENUM');
  }

  // `COOKIE_SECRET` (secret, E≡U): validated whenever it is supplied and non-empty; the rule ids never carry the value.
  const cookieSecret = env['COOKIE_SECRET'];
  const cookieSecretSet = cookieSecret !== undefined && cookieSecret !== '';
  if (cookieSecretSet) {
    if (cookieSecret.startsWith(SECRET_PLACEHOLDER_PREFIX)) bad('COOKIE_SECRET', 'COOKIE_SECRET_PLACEHOLDER');
    else if (Buffer.byteLength(cookieSecret, 'utf8') < COOKIE_SECRET_MIN_BYTES) bad('COOKIE_SECRET', 'COOKIE_SECRET_MIN_BYTES');
  }

  // `TRUST_PROXY`: exactly `true` or `false` (unset is `false`; an empty string is invalid, ARC-CFG-6). Validated here;
  // the value is read by `readTrustProxy` (runtime.ts), so the shape of `Config` stays as accepted in P01.
  const rawTrustProxy = env['TRUST_PROXY'];
  if (rawTrustProxy !== undefined && rawTrustProxy !== 'true' && rawTrustProxy !== 'false') bad('TRUST_PROXY', 'TRUST_PROXY_BOOLEAN');

  // `RATES_*` age/interval variables: validated here; the values are read by `readRatesConfig`
  // (rates.ts), so the shape of `Config` stays as accepted in P01.
  const rates = parseRatesConfig(env);
  issues.push(...rates.issues);

  // `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` (E≡U): validated here (format PHC scrypt minimums, plaintext and
  // placeholders refused); the values are read by `readAdminCredentials` (admin.ts), so the shape of `Config` stays as accepted.
  const admin = validateAdminEnv(env);
  issues.push(...admin.issues);

  // `ELTOQUE_API_TOKEN` (secret, E≡U) / `ELTOQUE_BASE_URL` (E≡U): validated here whenever supplied and non-empty (format
  // only; rule ids never carry a value); the values are read by `readEltoqueConfig` (eltoque.ts), so the shape of `Config` stays.
  const eltoque = parseEltoqueConfig(env);
  issues.push(...eltoque.issues);

  if (issues.length > 0) throw new ConfigError(issues);

  // ARC-CFG-7 cross-variable rules are evaluated only after per-variable parsing succeeded;
  // the first failing rule aborts. CFG-X1: production requires `COOKIE_SECRET` (set, and already known to be
  // >= 32 bytes and not a placeholder). CFG-X3: production with ADS_ENABLED=true requires ADS_GATE_APPROVAL_REF.
  // CFG-X6: fresh < stale. CFG-X7: production requires an absolute DATA_DIR.
  if (nodeEnv === 'production' && !cookieSecretSet) {
    throw new ConfigError([{ variable: 'COOKIE_SECRET', rule: 'CFG-X1' }]);
  }
  if (nodeEnv === 'production' && (rawRateProvider === undefined || rateProvider === 'mock')) {
    throw new ConfigError([{ variable: 'RATE_PROVIDER', rule: 'CFG-X2' }]);
  }
  // CFG-X4: `RATE_PROVIDER=eltoque` requires `ELTOQUE_API_TOKEN` or `ELTOQUE_API_TOKEN_FILE` (CFG-X8: not both); the base URL has a contract default, so it is never required.
  if (eltoque.crossIssue !== null) throw new ConfigError([eltoque.crossIssue]);
  // CFG-X3: production advertising requires a well-formed gate reference (a malformed one already failed above).
  if (nodeEnv === 'production' && adsEnabled && !gateRefSet) {
    throw new ConfigError([{ variable: 'ADS_GATE_APPROVAL_REF', rule: 'CFG-X3', detail: ADS_GATE_DETAIL }]);
  }
  // CFG-X5: exactly one of ADMIN_USERNAME / ADMIN_PASSWORD_HASH set is an error; the issue names the missing one.
  if (admin.crossIssue !== null) throw new ConfigError([admin.crossIssue]);
  if (rates.crossIssue !== null) throw new ConfigError([rates.crossIssue]);
  if (nodeEnv === 'production' && !posix.isAbsolute(dataDir)) {
    throw new ConfigError([{ variable: 'DATA_DIR', rule: 'CFG-X7' }]);
  }

  return Object.freeze({ nodeEnv, port, dataDir, logLevel, appVersion, buildSha, buildTime, adsEnabled, rateProvider });
}
