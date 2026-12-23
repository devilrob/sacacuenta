/** Author: Roberto Martin — www.getconnection.us */
import type { ConfigIssue, EnvSource } from './load-config';
import { RESERVED_LITERALS } from './secret-redaction';

/**
 * elTOQUE provider configuration (`ELTOQUE_API_TOKEN`, `ELTOQUE_BASE_URL`; cross rule CFG-X4).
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
}

export interface ParsedEltoqueConfig {
  readonly value: EltoqueConfig;
  /** Per-variable issues (E≡U: unset and empty both mean "not supplied"). */
  readonly issues: readonly ConfigIssue[];
  /** CFG-X4 (`RATE_PROVIDER=eltoque` requires the token), evaluated only when every per-variable rule passed; `null` when it holds. */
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

export function parseEltoqueConfig(env: EnvSource): ParsedEltoqueConfig {
  const issues: ConfigIssue[] = [];

  const rawToken = env['ELTOQUE_API_TOKEN'];
  let apiToken: string | undefined;
  if (supplied(rawToken)) {
    if (rawToken.startsWith(PLACEHOLDER_PREFIX)) issues.push({ variable: 'ELTOQUE_API_TOKEN', rule: 'ELTOQUE_API_TOKEN_PLACEHOLDER' });
    else if (Buffer.byteLength(rawToken, 'utf8') > ELTOQUE_API_TOKEN_MAX_BYTES) issues.push({ variable: 'ELTOQUE_API_TOKEN', rule: 'ELTOQUE_API_TOKEN_MAX_BYTES' });
    else if (TOKEN_FORBIDDEN_CHARS.test(rawToken)) issues.push({ variable: 'ELTOQUE_API_TOKEN', rule: 'ELTOQUE_API_TOKEN_CHARS' });
    else if (RESERVED_LITERALS.markers.some((marker) => rawToken.includes(marker))) issues.push({ variable: 'ELTOQUE_API_TOKEN', rule: 'ELTOQUE_API_TOKEN_RESERVED_MARKER' });
    else if (isReservedLiteral(rawToken)) issues.push({ variable: 'ELTOQUE_API_TOKEN', rule: 'ELTOQUE_API_TOKEN_RESERVED_LITERAL' });
    else apiToken = rawToken;
  }

  const rawBaseUrl = env['ELTOQUE_BASE_URL'];
  let baseUrl = ELTOQUE_DEFAULT_BASE_URL;
  if (supplied(rawBaseUrl)) {
    if (isBaseUrl(rawBaseUrl)) baseUrl = rawBaseUrl;
    else issues.push({ variable: 'ELTOQUE_BASE_URL', rule: 'ELTOQUE_BASE_URL_FORMAT' });
  }

  const crossIssue = issues.length === 0 && env['RATE_PROVIDER'] === 'eltoque' && apiToken === undefined
    ? { variable: 'ELTOQUE_API_TOKEN', rule: 'CFG-X4' }
    : null;
  return { value: Object.freeze({ apiToken, baseUrl }), issues, crossIssue };
}

/**
 * The already-validated elTOQUE configuration that server code consumes after startup (ARC-CFG-1). It reads, it does not
 * validate: the start commands run the preflight (`loadConfig`) first. Parsing comes from `parseEltoqueConfig`, so no rule or
 * default is duplicated.
 */
export function readEltoqueConfig(env: EnvSource = process.env): EltoqueConfig {
  return parseEltoqueConfig(env).value;
}
