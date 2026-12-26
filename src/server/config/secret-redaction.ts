/** Author: Roberto Martin — www.getconnection.us */

/**
 * Configured-secret value replacement (ARC-OBS-2 protection (A)). The ONE configuration-side primitive the logging
 * subsystem may call: text in, REDACTED text or OFFSETS out. It is not a credential getter and exposes no raw value through its return value, an error
 * or a diagnostic.
 *
 *   - It reads the protected configured values by NAME, exactly two variables (`COOKIE_SECRET` and `ELTOQUE_API_TOKEN`), through the `env` object
 *     it is given (default `process.env`, as every other module of `src/server/config/**` does). It never enumerates `env` and never reads another
 *     variable.
 *   - It also protects the per-process ephemeral cookie secret that `getCookieSecret` generates outside production when `COOKIE_SECRET` is unset
 *     That value is read ONLY through `Reflect.getOwnPropertyDescriptor(globalThis, Symbol.for('sacacuenta.ephemeralCookieSecret'))`: the key
 *     is the one `runtime.ts` stores it under (a behavioral test pins it). The read never calls `getCookieSecret` (so it can never generate the value),
 *     never enumerates `globalThis`, its symbols or `process.env`, never caches the value (a call-local variable only), and uses `.value` only of a
 *     data descriptor that holds a non-empty string. An absent property or an empty string adds no needle; an accessor descriptor or any other
 *     representation FAILS CLOSED (the caller receives the fixed error below).
 *   - The elTOQUE key that came from a file is protected the same way, through `Symbol.for('sacacuenta.eltoqueFileToken')`.
 *   - The values are read on EVERY call and held only in locals that are gone when the call returns: no module-level state, no cache, so a changed
 *     (rotated) value is honoured by the next call and nothing credential-shaped is reachable by a caller.
 *   - Every NON-EMPTY protected value is replaced wherever it occurs, whatever its length (no minimum-length exemption); an unset or empty value
 *     triggers no replacement (an empty needle would match everywhere). The JSON-escaped form of a value (the form it takes inside a serialized
 *     JSON string) is replaced as well. Matching is by plain substring search, so regular-expression metacharacters in a value are inert.
 *   - `configuredSecretSpans` returns OFFSETS only, located on the ORIGINAL text, with a span limit and an overflow indication; the logging policy
 *     merges them with the spans of the request-specific secrets and replaces everything in ONE pass (the markers are never searched).
 *   - A failure raises a fixed error that carries no configured value and no cause; the caller decides what to emit (the logger fails closed).
 */
export const CONFIGURED_SECRET_MARKER = '[REDACTED]';

/**
 * The closed reserved set R of ARC-OBS-2 validation V1 of `ELTOQUE_API_TOKEN`: `markers` are the six marker literals the logger can emit; `all` is R
 * (the markers, the levels, scopes, outcomes, id sources and methods, the schema and allowlisted field names, `req_`, `true`, `false`, `null` and the
 * serialization fragments). Read by `eltoque.ts` only; the logging subsystem never imports it.
 */
export const RESERVED_LITERALS: { readonly markers: readonly string[]; readonly all: readonly string[] } = (() => {
  const markers = ['[REDACTED]', '[OMITTED]', '[Circular]', '[Truncated]', '[Unreadable]', '…[truncated]'] as const;
  const all = [
    ...markers,
    'error', 'warn', 'info', 'debug',
    'request', 'system',
    'success', 'redirect', 'client_error', 'server_error',
    'ingress', 'proxy', 'forwarded', 'wrapper',
    'GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS',
    'ts', 'level', 'msg', 'scope', 'requestId',
    'code', 'route', 'lockoutScope', 'method', 'path', 'status', 'durationMs', 'outcome', 'idSource', 'name', 'message', 'stack', 'cause',
    'routerKind', 'routeType', 'renderSource', 'correlated',
    'req_', 'true', 'false', 'null',
    '{"', '":"', '","', '"}', '":', ',"', '\\u',
  ] as const;
  return Object.freeze({ markers: Object.freeze([...markers]), all: Object.freeze([...all]) });
})();

type NamedEnv = Readonly<Record<string, string | undefined>>;

/** One span: `[start, end)` offsets into the original text. */
export type SecretSpan = readonly [number, number];

const EPHEMERAL_SECRET = Symbol.for('sacacuenta.ephemeralCookieSecret');
/** The elTOQUE key read from `ELTOQUE_API_TOKEN_FILE` (set by `readEltoqueCredential`), read under the same rules. */
const FILE_TOKEN = Symbol.for('sacacuenta.eltoqueFileToken');

/** A secret this process holds in memory, or `undefined` when absent or empty; throws on an accessor or any representation other than a string data property. */
function processSecret(key: symbol): string | undefined {
  const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, key);
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor) || typeof descriptor.value !== 'string') throw new Error('unexpected representation');
  return descriptor.value === '' ? undefined : descriptor.value;
}

/** The strings to look for: each non-empty protected value and, when it differs, its JSON-escaped form. Local to one call. */
function needles(env: NamedEnv): string[] {
  const found: string[] = [];
  const add = (value: string): void => {
    if (!found.includes(value)) found.push(value);
  };
  for (const raw of [env['COOKIE_SECRET'], env['ELTOQUE_API_TOKEN'], processSecret(EPHEMERAL_SECRET), processSecret(FILE_TOKEN)]) {
    if (typeof raw !== 'string' || raw === '') continue;
    add(raw);
    const escaped = JSON.stringify(raw).slice(1, -1);
    if (escaped !== '') add(escaped);
  }
  return found;
}

/**
 * The spans of every protected value in `text`, located on the original text (overlapping occurrences included), at most `limit` of them. When more
 * than `limit` occurrences exist the search stops at once and `overflow` is true (the caller fails closed). Throws a fixed error on any failure.
 */
export function configuredSecretSpans(text: string, limit: number, env: NamedEnv = process.env): { readonly spans: SecretSpan[]; readonly overflow: boolean } {
  try {
    const spans: SecretSpan[] = [];
    if (typeof text !== 'string' || text === '') return { spans, overflow: false };
    for (const value of needles(env)) {
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
        if (spans.length >= limit) return { spans: [], overflow: true };
        spans.push([at, at + value.length]);
      }
    }
    return { spans, overflow: false };
  } catch {
    throw new Error('SECRET_REDACTION_FAILED');
  }
}

/** Replaces every occurrence of a protected value inside `text` with `[REDACTED]` (overlapping and touching spans merged, one pass). Returns the text unchanged when nothing matches. */
export function redactConfiguredSecrets(text: string, env?: NamedEnv): string {
  try {
    const { spans, overflow } = configuredSecretSpans(text, Number.MAX_SAFE_INTEGER, env);
    if (overflow || spans.length === 0) return text;
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let out = '';
    let cursor = 0;
    let [start, end] = spans[0] as SecretSpan;
    for (const [from, to] of spans.slice(1)) {
      if (from <= end) {
        if (to > end) end = to;
        continue;
      }
      out += text.slice(cursor, start) + CONFIGURED_SECRET_MARKER;
      cursor = end;
      start = from;
      end = to;
    }
    return out + text.slice(cursor, start) + CONFIGURED_SECRET_MARKER + text.slice(end);
  } catch {
    throw new Error('SECRET_REDACTION_FAILED');
  }
}
