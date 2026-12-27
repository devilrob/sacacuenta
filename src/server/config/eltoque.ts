/** Author: Roberto Martin — www.getconnection.us */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { ConfigIssue, EnvSource } from './load-config';
import { RESERVED_LITERALS } from './secret-redaction';

/**
 * elTOQUE provider configuration (`ELTOQUE_API_TOKEN` or `ELTOQUE_API_TOKEN_FILE`, `ELTOQUE_BASE_URL`, `ELTOQUE_SYNC_INTERVAL_SECONDS`,
 * `ELTOQUE_SIMULATED`; cross rules CFG-X4, CFG-X8 and CFG-X9).
 * Same design as `rates.ts` and `admin.ts`: `loadConfig` validates both variables at startup through `parseEltoqueConfig`
 * (format only; issues name a variable and a rule, never a value), and server code reads the already-validated values
 * through `readEltoqueConfig`. The general `Config` and `RuntimeConfig` shapes are unchanged. Pure: the env object is passed in.
 * The token is a runtime secret (ARC-SEC-12): it exists only in the environment and in the object `readEltoqueConfig`
 * returns for the server-side provider; nothing here logs, serializes or echoes it.
 */

/** `ELTOQUE_BASE_URL` default: the documented host of the provider. */
export const ELTOQUE_DEFAULT_BASE_URL = 'https://tasas.eltoque.com';
/** Registry row `ELTOQUE_API_TOKEN`: at most 4096 bytes of UTF-8. */
export const ELTOQUE_API_TOKEN_MAX_BYTES = 4096;
/** ARC-CFG-9: an unreplaced placeholder is never a valid secret (same prefix as `COOKIE_SECRET`). */
const PLACEHOLDER_PREFIX = 'REPLACE_';
const TOKEN_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/u;
const URL_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/u;

export interface EltoqueConfig {
  /** Bearer credential, or `undefined` when unset (E≡U). Server-side only. */
  readonly apiToken: string | undefined;
  /** Absolute `https://` base URL without userinfo, query or fragment; the contract default when unset. */
  readonly baseUrl: string;
  /** Absolute path of a protected server file holding the key, or `undefined`. The file is read when the key is needed, not at startup. */
  readonly apiTokenFile: string | undefined;
  /** Time between two automatic synchronizations. */
  readonly syncIntervalSeconds: number;
  /** The base URL is a simulated API with invented values: everything it gives is labelled as test data. */
  readonly simulated: boolean;
}

/** `ELTOQUE_SYNC_INTERVAL_SECONDS`: default and range. elTOQUE recalculates at most once a minute. */
export const ELTOQUE_SYNC_INTERVAL = Object.freeze({ defaultValue: 600, min: 60, max: 21_600 });

export interface ParsedEltoqueConfig {
  readonly value: EltoqueConfig;
  /** Per-variable issues (E≡U: unset and empty both mean "not supplied"). */
  readonly issues: readonly ConfigIssue[];
  /**
   * CFG-X9 (a simulation has its own `ELTOQUE_BASE_URL`: the real service is never labelled as simulated), CFG-X8 (the key comes from the variable or from the file, never both) and CFG-X4 (`RATE_PROVIDER=eltoque` requires one of them),
   * evaluated only when every per-variable rule passed; `null` when they hold. A configured file that does not exist yet is not an error: the
   * owner can add it later without a restart.
   */
  readonly crossIssue: ConfigIssue | null;
}

function supplied(raw: string | undefined): raw is string {
  return raw !== undefined && raw !== '';
}

function isBaseUrl(raw: string): boolean {
  if (URL_FORBIDDEN_CHARS.test(raw) || raw.includes('?') || raw.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '';
}

/**
 * ARC-OBS-2 validation V1-b: a token whose raw form or JSON-escaped form is a substring of a member of the closed reserved set R could be
 * mistaken, inside an emitted log line, for the reserved output literal that contains it. Exact, case-sensitive `String.prototype.includes`; no
 * regular expression is built from the value; no minimum length is introduced. The issue never carries the value, its length or the matched literal.
 */
function isReservedLiteral(raw: string): boolean {
  const escaped = JSON.stringify(raw).slice(1, -1);
  return RESERVED_LITERALS.all.some((literal) => literal.includes(raw) || literal.includes(escaped));
}

/** The first rule a key breaks, or `null`. The same rules hold for the variable and the file. */
function tokenIssue(raw: string): string | null {
  if (raw.startsWith(PLACEHOLDER_PREFIX)) return 'ELTOQUE_API_TOKEN_PLACEHOLDER';
  if (Buffer.byteLength(raw, 'utf8') > ELTOQUE_API_TOKEN_MAX_BYTES) return 'ELTOQUE_API_TOKEN_MAX_BYTES';
  if (TOKEN_FORBIDDEN_CHARS.test(raw)) return 'ELTOQUE_API_TOKEN_CHARS';
  if (RESERVED_LITERALS.markers.some((marker) => raw.includes(marker))) return 'ELTOQUE_API_TOKEN_RESERVED_MARKER';
  return isReservedLiteral(raw) ? 'ELTOQUE_API_TOKEN_RESERVED_LITERAL' : null;
}

export function parseEltoqueConfig(env: EnvSource): ParsedEltoqueConfig {
  const issues: ConfigIssue[] = [];

  const rawToken = env['ELTOQUE_API_TOKEN'];
  let apiToken: string | undefined;
  if (supplied(rawToken)) {
    const rule = tokenIssue(rawToken);
    if (rule === null) apiToken = rawToken;
    else issues.push({ variable: 'ELTOQUE_API_TOKEN', rule });
  }

  const rawFile = env['ELTOQUE_API_TOKEN_FILE'];
  let apiTokenFile: string | undefined;
  if (supplied(rawFile)) {
    if (rawFile.startsWith('/') && !rawFile.includes('\0')) apiTokenFile = rawFile;
    else issues.push({ variable: 'ELTOQUE_API_TOKEN_FILE', rule: 'ELTOQUE_API_TOKEN_FILE_ABSOLUTE' });
  }

  const rawInterval = env['ELTOQUE_SYNC_INTERVAL_SECONDS'];
  let syncIntervalSeconds: number = ELTOQUE_SYNC_INTERVAL.defaultValue;
  if (supplied(rawInterval)) {
    const parsed = /^[0-9]{1,9}$/.test(rawInterval) ? Number(rawInterval) : Number.NaN;
    if (parsed >= ELTOQUE_SYNC_INTERVAL.min && parsed <= ELTOQUE_SYNC_INTERVAL.max) syncIntervalSeconds = parsed;
    else issues.push({ variable: 'ELTOQUE_SYNC_INTERVAL_SECONDS', rule: 'ELTOQUE_SYNC_INTERVAL_SECONDS_RANGE' });
  }

  const rawBaseUrl = env['ELTOQUE_BASE_URL'];
  let baseUrl = ELTOQUE_DEFAULT_BASE_URL;
  if (supplied(rawBaseUrl)) {
    if (isBaseUrl(rawBaseUrl)) baseUrl = rawBaseUrl;
    else issues.push({ variable: 'ELTOQUE_BASE_URL', rule: 'ELTOQUE_BASE_URL_FORMAT' });
  }

  const rawSimulated = env['ELTOQUE_SIMULATED'];
  if (supplied(rawSimulated) && rawSimulated !== 'true' && rawSimulated !== 'false') issues.push({ variable: 'ELTOQUE_SIMULATED', rule: 'ELTOQUE_SIMULATED_BOOLEAN' });
  const simulated = rawSimulated === 'true';

  let crossIssue: ConfigIssue | null = null;
  if (issues.length === 0) {
    if (simulated && new URL(baseUrl).hostname === new URL(ELTOQUE_DEFAULT_BASE_URL).hostname) crossIssue = { variable: 'ELTOQUE_SIMULATED', rule: 'CFG-X9' };
    else if (apiToken !== undefined && apiTokenFile !== undefined) crossIssue = { variable: 'ELTOQUE_API_TOKEN_FILE', rule: 'CFG-X8' };
    else if (env['RATE_PROVIDER'] === 'eltoque' && apiToken === undefined && apiTokenFile === undefined) crossIssue = { variable: 'ELTOQUE_API_TOKEN', rule: 'CFG-X4' };
  }
  return { value: Object.freeze({ apiToken, baseUrl, apiTokenFile, syncIntervalSeconds, simulated }), issues, crossIssue };
}

/**
 * The already-validated elTOQUE configuration that server code consumes after startup (ARC-CFG-1). It reads, it does not
 * validate: the start commands run the preflight (`loadConfig`) first. Parsing comes from `parseEltoqueConfig`, so no rule or
 * default is duplicated.
 */
export function readEltoqueConfig(env: EnvSource = process.env): EltoqueConfig {
  return parseEltoqueConfig(env).value;
}

/** The key and where it comes from, or why there is none. `INVALID` covers an unreadable file and a key that breaks a rule. */
export type EltoqueCredential =
  | { readonly status: 'CONFIGURED'; readonly token: string; readonly source: 'env' | 'file' }
  | { readonly status: 'MISSING' | 'INVALID'; readonly source: 'env' | 'file' };

/** Where the log redaction (`secret-redaction.ts`) finds the key that came from the file; the variable is protected by its name. */
const FILE_TOKEN = Symbol.for('sacacuenta.eltoqueFileToken');

/**
 * The key as it is NOW: the file is read on every call, so replacing it needs no restart. Only the synchronization calls this, right before a
 * request or a status report. The result never leaves the server.
 */
export function readEltoqueCredential(config: Pick<EltoqueConfig, 'apiToken' | 'apiTokenFile'> = readEltoqueConfig()): EltoqueCredential {
  if (config.apiTokenFile === undefined) return config.apiToken === undefined ? { status: 'MISSING', source: 'env' } : { status: 'CONFIGURED', token: config.apiToken, source: 'env' };
  let text: string;
  try {
    text = readSmallFile(config.apiTokenFile);
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'MISSING' : 'INVALID', source: 'file' };
  }
  const token = text.replace(/\r?\n$/, '');
  if (token === '') return { status: 'MISSING', source: 'file' };
  if (tokenIssue(token) !== null) return { status: 'INVALID', source: 'file' };
  (globalThis as unknown as Record<symbol, string>)[FILE_TOKEN] = token;
  return { status: 'CONFIGURED', token, source: 'file' };
}

/** A regular file no larger than a key: never a device or pipe (which could block the server) and never a big file. */
function readSmallFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const { size } = fstatSync(fd);
    if (!fstatSync(fd).isFile() || size > ELTOQUE_API_TOKEN_MAX_BYTES + 2) throw new Error('not a key file');
    const buffer = Buffer.alloc(size);
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, size, 0));
  } finally {
    closeSync(fd);
  }
}
