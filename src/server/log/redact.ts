/** Author: Roberto Martin — www.getconnection.us */

/**
 * The ONE redaction policy (ARC-OBS-2, ARC-SEC-12 E-LOG-2). Applied by the shared emitter to every
 * class F field, nested value, array, `Error` and cause, circular reference and mixed-case key. Three complementary protections, tested separately:
 *   A. CONFIGURED-SECRET protection: every non-empty value of the two protected configuration secrets and of the per-process ephemeral cookie secret,
 *      whatever its length. The configuration-owned primitive `src/server/config/secret-redaction.ts` (the ONE import this module may take from
 *      `src/server/config/**`, by its direct path) LOCATES them and returns OFFSETS; this module never reads the environment, names or enumerates a
 *      credential, or holds one. If the primitive fails, the string is NOT emitted: the marker is emitted instead (fail closed);
 *   B. STRUCTURAL omission of free-form error text: the `message` of an `Error`, a non-`Error` cause and every other string an
 *      exception carries is NEVER emitted, redacted or not. A record keeps the safe error metadata only: a validated `name`, a validated `code`, and
 *      the stack FRAMES. Omission is additional protection and never replaces A;
 *   C. REQUEST-SPECIFIC secrets: every non-empty cookie value and `Authorization` value or credential of the request being served (given by the
 *      caller from that request's own headers), whatever its length (no minimum length).
 * UNIFIED SPAN MECHANISM (one pass, original text): for each class F string the spans of A and C are located on the ORIGINAL text, spans that
 * overlap or TOUCH are merged, and each merged span becomes exactly one `[REDACTED]` in a single output construction. An emitted marker is never
 * scanned and the output is never submitted to the replacement again. Bounds, deterministic and fail closed: a string longer than 65,536 UTF-16 code
 * units is `[Truncated]` before any scan; more than 512 distinct needles turn every class F string into `[REDACTED]`; more than 1,024 located spans
 * (counted during collection, before merging, with early exit) turn that string into `[REDACTED]`. No bound, failure or collision leaves a fragment of a
 * secret and none suppresses a record. The 4,000-character limit applies after replacement.
 * CLASS P (`ts`, `level`, `scope`, `requestId`, `method`, `outcome`, `idSource`) is decided by the logger (`logger.ts`), which validates each value against
 * its closed grammar or enumeration; a class P value never reaches this module. Everything else, `route` and `path` included, is class F.
 * The guarantee is NO SECRET-DERIVED DISCLOSURE for known secrets and allowlisted fields; it does not claim to recognize an arbitrary unknown secret.
 */
import { configuredSecretSpans } from '../config/secret-redaction';

export const REDACTED = '[REDACTED]';
/** A class F string longer than the input bound is replaced whole by this marker before any scan. */
export const TRUNCATED = '[Truncated]';

const MAX_DEPTH = 6;
const MAX_ARRAY = 50;
const MAX_KEYS = 50;
const MAX_STRING = 4000;
/** ARC-OBS-2 bounds: UTF-16 code units per class F string, distinct request-specific needles per request, located spans per string. */
const MAX_INPUT = 65_536;
const MAX_NEEDLES = 512;
const MAX_SPANS = 1_024;

/** Marker for free-form error text that is deliberately not emitted (as opposed to `REDACTED`, which replaces a value that was matched). */
export const OMITTED = '[OMITTED]';

const MAX_FRAMES = 40;
const SAFE_ERROR_NAME = /^[A-Za-z_$][\w$.]{0,63}$/;
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
/**
 * One V8 stack frame, strictly: `    at [async ][new ]<function> (<location>)` or `    at <location>`, where the function part is made of word
 * characters, `.`, `<`, `>`, `[`, `]` and spaces only (no `=`, `;`, `,`, `&`, `%` or quote that cookie and header text contains) and the location
 * ends in `:line:col`. A line of any other shape (the message header, a message line, free text) is not a frame and is dropped.
 */
const FRAME = /^ {4}at (?:async )?(?:new )?(?:[\w$.<>[\] ]{1,200} \([\w$@.\-/\\ :[\]+]{1,300}:\d+:\d+\)|[\w$@.\-/\\ :[\]+]{1,300}:\d+:\d+)$/;

const SENSITIVE_FRAGMENTS = ['cookie', 'authorization', 'password', 'passwd', 'secret', 'token', 'digest', 'apikey', 'credential', 'privatekey', 'bearer'];
const SENSITIVE_EXACT = new Set(['pass', 'pwd', 'hash', 'auth', 'sid', 'sessionid']);

/** `Set-Cookie`, `set_cookie`, `SET-COOKIE` and `setCookie` are the same key. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return SENSITIVE_EXACT.has(normalized) || SENSITIVE_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

/**
 * The request-specific needles: ONLY the ones the caller passes (the cookie values and `Authorization` value and credential of the request being
 * served), each with its JSON-escaped form, distinct, longest first. Every non-empty value counts whatever its length; an empty or whitespace-only value
 * is not a secret. It does not read the environment.
 */
export function secretValues(extra: readonly string[] = []): string[] {
  const values = new Set<string>();
  for (const value of extra) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    values.add(value);
    const escaped = JSON.stringify(value).slice(1, -1); // the form a secret takes inside a serialized JSON string
    if (escaped !== value) values.add(escaped);
  }
  return [...values].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

/** More than `MAX_NEEDLES` DISTINCT needles, counted with early exit before any scan. */
function exceedsNeedleBound(secrets: readonly string[]): boolean {
  if (secrets.length <= MAX_NEEDLES) return false;
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.trim() === '') continue;
    seen.add(secret);
    if (seen.size > MAX_NEEDLES) return true;
  }
  return false;
}

/**
 * The unified single pass (ARC-OBS-2 Mechanism). All spans, configured (A) and request-specific (C), are located on the ORIGINAL `text`; spans that
 * overlap or touch are merged; each merged span becomes one marker; nothing the pass emits is ever scanned. Overlapping occurrences of one needle are
 * located too (`at + 1`), so a value overlapping itself never leaves a fragment. A failure of the configuration primitive fails closed.
 */
function replaceSecrets(text: string, secrets: readonly string[]): string {
  if (text === '') return text;
  if (text.length > MAX_INPUT) return TRUNCATED;
  if (exceedsNeedleBound(secrets)) return REDACTED;
  let configured: ReturnType<typeof configuredSecretSpans>;
  try {
    configured = configuredSecretSpans(text, MAX_SPANS);
  } catch {
    return REDACTED;
  }
  if (configured.overflow) return REDACTED;
  const spans: Array<readonly [number, number]> = [...configured.spans];
  for (const secret of new Set(secrets)) {
    if (typeof secret !== 'string' || secret.trim() === '') continue;
    for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
      if (spans.length >= MAX_SPANS) return REDACTED;
      spans.push([at, at + secret.length]);
    }
  }
  if (spans.length === 0) return text;
  spans.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  let out = '';
  let cursor = 0;
  let [start, end] = spans[0] as readonly [number, number];
  for (const [from, to] of spans.slice(1)) {
    if (from <= end) {
      if (to > end) end = to;
      continue;
    }
    out += text.slice(cursor, start) + REDACTED;
    cursor = end;
    start = from;
    end = to;
  }
  return out + text.slice(cursor, start) + REDACTED + text.slice(end);
}

export function redactString(text: string, secrets: readonly string[]): string {
  const result = replaceSecrets(text, secrets);
  return result.length > MAX_STRING ? `${result.slice(0, MAX_STRING)}…[truncated]` : result;
}

/** The `name` of an error if it is an ordinary identifier; anything else (a name an attacker or a library set to free text) is `Error`. */
export function safeErrorName(name: unknown): string {
  return typeof name === 'string' && SAFE_ERROR_NAME.test(name) ? name : 'Error';
}

/** The `code` of an error (`ECONNRESET`, `ERR_...`) if it has the shape of a code constant; otherwise `undefined`. */
export function safeErrorCode(code: unknown): string | undefined {
  return typeof code === 'string' && SAFE_ERROR_CODE.test(code) ? code : undefined;
}

/**
 * The stack FRAMES of `stack` and nothing else. The text of `message` (which the stack header repeats) is cut out first, then only lines of the
 * strict frame shape are kept (at most `MAX_FRAMES`), then the secrets of the request are replaced inside what is left. Never throws.
 */
export function safeStack(stack: string, message: string, secrets: readonly string[]): string {
  let body = stack;
  if (message !== '') {
    const at = body.indexOf(message);
    if (at >= 0) body = body.slice(at + message.length);
  }
  const frames: string[] = [];
  for (const line of body.split(/\r\n|\n|\r/)) {
    if (FRAME.test(line)) frames.push(redactString(line, secrets));
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames.join('\n');
}

/** Reads one property of an untrusted error; a throwing getter yields `undefined` instead of losing the whole record. */
function read(error: Error, key: 'name' | 'message' | 'stack' | 'cause' | 'code'): unknown {
  try {
    return (error as unknown as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function describeError(error: Error, secrets: readonly string[], seen: WeakSet<object>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = { name: redactString(safeErrorName(read(error, 'name')), secrets), message: OMITTED };
  const code = safeErrorCode(read(error, 'code'));
  if (code !== undefined) out['code'] = redactString(code, secrets);
  const stack = read(error, 'stack');
  if (typeof stack === 'string') {
    const message = read(error, 'message');
    out['stack'] = safeStack(stack, typeof message === 'string' ? message : '', secrets);
  }
  const cause = read(error, 'cause');
  if (cause !== undefined) out['cause'] = describeCause(cause, secrets, seen, depth + 1);
  return out;
}

/** A cause that is an `Error` is described structurally; any other cause (a string, an object, a number) is free-form and is not emitted. */
export function describeCause(cause: unknown, secrets: readonly string[], seen: WeakSet<object> = new WeakSet(), depth = 0): unknown {
  if (!(cause instanceof Error)) return OMITTED;
  if (depth >= MAX_DEPTH) return '[Truncated]';
  if (seen.has(cause)) return '[Circular]';
  seen.add(cause);
  try {
    return describeError(cause, secrets, seen, depth);
  } finally {
    seen.delete(cause);
  }
}

/** A JSON-safe, secret-free copy of `value`. Never throws on cycles, getters that throw, exotic objects or depth. */
export function redactValue(value: unknown, secrets: readonly string[], seen: WeakSet<object> = new WeakSet(), depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return redactString(value, secrets);
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth >= MAX_DEPTH) return '[Truncated]';
  const object = value as object;
  if (seen.has(object)) return '[Circular]';
  seen.add(object);
  try {
    if (object instanceof Error) return describeError(object, secrets, seen, depth);
    if (Array.isArray(object)) return object.slice(0, MAX_ARRAY).map((item) => redactValue(item, secrets, seen, depth + 1) ?? null);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(object).slice(0, MAX_KEYS)) {
      if (isSensitiveKey(key)) {
        out[redactString(key, secrets)] = REDACTED;
        continue;
      }
      let child: unknown;
      try {
        child = (object as Record<string, unknown>)[key];
      } catch {
        child = '[Unreadable]';
      }
      const clean = redactValue(child, secrets, seen, depth + 1);
      if (clean !== undefined) out[redactString(key, secrets)] = clean;
    }
    return out;
  } finally {
    seen.delete(object); // only an ancestor counts as a cycle; a shared (non-circular) child is serialized again
  }
}

/**
 * JSON for ONE log line: `JSON.stringify` (which escapes quotes, backslashes and the C0 controls, so a newline in untrusted text cannot end the
 * line or start a record) plus escapes for DEL, the C1 controls and U+2028/U+2029, which some line splitters treat as line ends.
 */
export function stringifyLine(record: Record<string, unknown>): string {
  return JSON.stringify(record).replace(/[\u007f-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
