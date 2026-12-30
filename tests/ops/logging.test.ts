/** Author: Roberto Martin — www.getconnection.us */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { onRequestError } from '../../src/instrumentation';
import { getCookieSecret } from '../../src/server/config/runtime';
import { redactConfiguredSecrets } from '../../src/server/config/secret-redaction';
import { proxy } from '../../src/proxy';
import { handleSessionRequest, newRequestId } from '../../src/server/identity/http';
import {
  ALLOWED_FIELDS,
  OMITTED,
  REDACTED,
  buildRecord,
  currentRequestId,
  emit,
  isRequestId,
  logLegacyLine,
  logger,
  mintRequestId,
  observed,
  observedOperational,
  redactString,
  redactValue,
  runWithRequestContext,
  safeErrorCode,
  safeStack,
  secretValues,
  secretsFromHeaders,
  stringifyLine,
} from '../../src/server/log';
import {
  INGRESS_ENABLED,
  NGINX_IMAGE,
  ProductionServer,
  Topology,
  arcSec9Problems,
  docker,
  headerValues,
  makeTestCertificate,
  rawRequest,
  testAdminHash,
  type RawResponse,
} from './support/production-server';

// real sockets, a production build and Docker: the default 5 s per test is not enough
vi.setConfig({ testTimeout: 180_000 });

/**
 * Structured, redacted logging, request correlation and monitoring hooks.
 *
 * Verifies ARC-OBS-1, ARC-OBS-2, ARC-API-5 (E-LOG-1…3), ARC-SEC-12 and the unverified conditions U-1…U-5.
 * Three layers, in this order of strength:
 *   PART 1  the logger, redaction, request context, route wrapper, legacy-line reroute, proxy id logic and the framework hook, in process;
 *   PART 2  the REAL production build (`next build` -> standalone `server.js`) over raw sockets, direct run (no ingress);
 *   PART 3  the REAL nginx at the digest pinned in docs/operations/PROXY_TLS.md in front of the real application (opt-in, SACACUENTA_NGINX_IMAGE).
 * Only synthetic canaries are used. No live provider call is made (RATE_PROVIDER=mock).
 */

const ROOT = process.cwd();
const REQUEST_ID = /^req_[0-9a-f]{32}$/;

/* ------------------------------------------------------------------------------------------------------------------ */
/* helpers                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

type Json = Record<string, unknown>;

/** Every JSON object line of a captured text (Next.js' own banner and error lines are not JSON and are skipped). */
function records(text: string): Json[] {
  const out: Json[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      out.push(JSON.parse(line) as Json);
    } catch {
      // not ours
    }
  }
  return out;
}

/** Captures what the process writes to stdout and stderr (the logger's two sinks) while the callback runs. */
function capture(): { stdout: () => string; stderr: () => string; all: () => Json[]; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const o = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => (out.push(String(chunk)), true)) as never);
  const e = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => (err.push(String(chunk)), true)) as never);
  return {
    stdout: () => out.join(''),
    stderr: () => err.join(''),
    all: () => records(out.join('') + err.join('')),
    restore: () => (o.mockRestore(), e.mockRestore()),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHandler = (...args: any[]) => Response | Promise<Response>;
const obs = (method: string, route: string, handler: AnyHandler): AnyHandler => observed(method, route, handler);
const obsOp = (method: string, route: string, handler: AnyHandler): AnyHandler => observedOperational(method, route, handler);

const CTX = (requestId: string, secrets: readonly string[] = []) => ({ requestId, idSource: 'proxy' as const, secrets });

const json = (response: Response): Promise<{ error?: { code: string; message: string; requestId: string } }> => response.json() as never;

/* ------------------------------------------------------------------------------------------------------------------ */
/* PART 1 — in process                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * The import rule of the logging source guard. Originally NO module of `src/server/log/**` could import from config, provider,
 * eltoque, db, admin or identity. It is narrowed ONLY for one specifier: `../config/secret-redaction`, the direct path of the configuration-owned
 * redaction primitive, and ONLY from `redact.ts`. Every other specifier (the config barrel, any other config file, providers, db, admin,
 * identity, the helper imported by any other log module, a sub-path of the helper) is still a violation.
 */
function importViolations(file: string, code: string): string[] {
  const bad: string[] = [];
  for (const match of code.matchAll(/from\s+'([^']+)'/g)) {
    const specifier = match[1] as string;
    if (file === 'redact.ts' && specifier === '../config/secret-redaction') continue;
    if (/config|provider|eltoque|db|admin|identity/.test(specifier)) bad.push(specifier);
  }
  return bad;
}

describe('PART 1 — the one emitter: schema, levels, line safety (ARC-OBS-1, E-LOG-1)', () => {
  let cap: ReturnType<typeof capture>;
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  it('outside a request a record is `system` scope with ts, level, msg, scope and NO requestId; ts is ISO-8601 UTC', () => {
    logger.info('hello', { code: 'X' });
    const [record] = cap.all();
    expect(Object.keys(record as Json)).toEqual(['ts', 'level', 'msg', 'scope', 'code']);
    expect(record).toMatchObject({ level: 'info', msg: 'hello', scope: 'system', code: 'X' });
    expect(record?.['ts']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(record?.['ts'] as string).toISOString()).toBe(record?.['ts']);
    expect('requestId' in (record as Json)).toBe(false);
  });

  it('inside a request context every record is `request` scope and carries that request\'s id', () => {
    const id = mintRequestId();
    runWithRequestContext(CTX(id), () => {
      logger.warn('inside');
      logger.debug('inside too');
    });
    const all = cap.all();
    expect(all).toHaveLength(2);
    for (const record of all) expect(record).toMatchObject({ scope: 'request', requestId: id });
  });

  it('only allowlisted fields are printed: an unknown field (a body, a header object, anything else) is dropped, never emitted', () => {
    logger.info('x', { code: 'A', body: 'RAW BODY', headers: { cookie: 'c' }, request: new Request('http://x/'), userId: 'u1', durationMs: 1.5 });
    const [record] = cap.all();
    expect(Object.keys(record as Json).sort()).toEqual(['code', 'durationMs', 'level', 'msg', 'scope', 'ts']);
    expect(cap.stdout()).not.toMatch(/RAW BODY|u1/);
    for (const name of ['body', 'headers', 'cookie', 'authorization', 'password', 'request', 'response']) expect(ALLOWED_FIELDS.has(name), name).toBe(false);
  });

  it('error and warn go to stderr, info and debug to stdout (E-LOG-1: stdout/stderr only)', () => {
    logger.error('e');
    logger.warn('w');
    logger.info('i');
    logger.debug('d');
    expect(records(cap.stderr()).map((r) => r['level'])).toEqual(['error', 'warn']);
    expect(records(cap.stdout()).map((r) => r['level'])).toEqual(['info', 'debug']);
  });

  it('LOG_LEVEL filtering: error < warn < info < debug; a missing or invalid value behaves as the configuration default `info`', () => {
    const emitted = (value: string | undefined): string[] => {
      cap.restore();
      cap = capture();
      if (value === undefined) vi.stubEnv('LOG_LEVEL', undefined as never);
      else vi.stubEnv('LOG_LEVEL', value);
      for (const level of ['error', 'warn', 'info', 'debug'] as const) emit(level, level);
      return cap.all().map((r) => r['level'] as string).sort((a, b) => ['error', 'warn', 'info', 'debug'].indexOf(a) - ['error', 'warn', 'info', 'debug'].indexOf(b));
    };
    expect(emitted('error')).toEqual(['error']);
    expect(emitted('warn')).toEqual(['error', 'warn']);
    expect(emitted('info')).toEqual(['error', 'warn', 'info']);
    expect(emitted('debug')).toEqual(['error', 'warn', 'info', 'debug']);
    for (const invalid of [undefined, '', 'INFO', 'trace', 'verbose', ' debug', '0']) expect(emitted(invalid), String(invalid)).toEqual(['error', 'warn', 'info']);
  });

  it('every record is exactly ONE line of valid JSON: newlines, CR, NEL, U+2028/9, DEL, quotes and a fake-record injection stay inside the string', () => {
    const hostile = 'a\nb\r\n{"level":"error","msg":"FORGED"}\u0085\u2028\u2029\u007f\u0000"\\';
    logger.info(hostile, { code: hostile, route: hostile });
    const text = cap.stdout();
    expect(text.endsWith('\n')).toBe(true);
    expect(text.slice(0, -1)).not.toMatch(/[\n\r\u0085\u2028\u2029]/);
    expect(text.split('\n').filter(Boolean)).toHaveLength(1);
    const [record] = records(text);
    expect(record?.['msg']).toBe(hostile);
    expect(record?.['code']).toBe(hostile);
    expect(record?.['route']).toBe(hostile);
    expect(record?.['level']).toBe('info');
  });

  it('a logger failure is swallowed: cycles, throwing getters, BigInt, a failing sink', () => {
    const cyclic: Json = {};
    cyclic['self'] = cyclic;
    const getter = Object.defineProperty({}, 'boom', { enumerable: true, get: () => { throw new Error('getter exploded'); } });
    expect(() => logger.info('x', { cause: cyclic })).not.toThrow();
    expect(() => logger.info('x', { cause: getter })).not.toThrow();
    expect(() => logger.info('x', { cause: 10n })).not.toThrow();
    expect(() => redactValue(cyclic, [])).not.toThrow();
    expect(() => redactValue(getter, [])).not.toThrow();
    cap.restore();
    const broken = vi.spyOn(process.stdout, 'write').mockImplementation(() => { throw new Error('EPIPE'); });
    expect(() => logger.info('x')).not.toThrow();
    broken.mockRestore();
    cap = capture();
    expect(cap.all()).toEqual([]);
  });

  it('request ids: the format is req_ + 32 lowercase hex from a CSPRNG; invalid ids are never printed as a request id', () => {
    const ids = new Set(Array.from({ length: 500 }, () => mintRequestId()));
    expect(ids.size).toBe(500);
    for (const id of ids) expect(id).toMatch(REQUEST_ID);
    for (const bad of ['', 'req_', `REQ_${'a'.repeat(32)}`, `req_${'A'.repeat(32)}`, `req_${'a'.repeat(31)}`, `req_${'a'.repeat(33)}`, `req_${'g'.repeat(32)}`, ` req_${'a'.repeat(32)}`, `req_${'a'.repeat(32)}\n`]) {
      expect(isRequestId(bad), JSON.stringify(bad)).toBe(false);
      const record = buildRecord('info', 'x', {}, { requestId: bad });
      expect(record?.['scope']).toBe('system');
      expect('requestId' in (record as Json)).toBe(false);
    }
    expect(isRequestId(undefined)).toBe(false);
    expect(isRequestId(['req_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])).toBe(false);
  });
});

describe('PART 1 — the one redaction policy (ARC-OBS-2, ARC-SEC-12, E-LOG-2): KEY redaction, STRUCTURAL omission of error text and PER-REQUEST value redaction, tested separately', () => {
  // Synthetic environment canaries: the logger must neither read nor print them.
  const COOKIE_SECRET = 'test-only-not-a-secret-cookie-secret-canary-0123456789abcdef';
  const ELTOQUE = 'test-only-not-a-secret-eltoque-token-canary-fedcba9876543210';
  const ID = `req_${'a1b2c3d4'.repeat(4)}`;
  const S_ENV = 'test-only-not-a-secret-session-cookie-env-0123456789';
  const requestWith = (headers: Record<string, string> = {}): Request => new Request('http://localhost/api/x', { headers });
  let cap: ReturnType<typeof capture>;
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    vi.stubEnv('COOKIE_SECRET', COOKIE_SECRET);
    vi.stubEnv('ELTOQUE_API_TOKEN', ELTOQUE);
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  it('KEY redaction: cookie, set-cookie, authorization, password, token, digest, secret keys in ANY case and spelling, nested and in arrays, are replaced by the fixed marker', () => {
    const value = 'value-that-must-not-print-9f8e7d6c';
    const tree = {
      Cookie: value, 'SET-COOKIE': value, 'Set-Cookie': [value, value], Authorization: value, authorization: value, 'Proxy-Authorization': value,
      PassWord: value, admin_password: value, passwd: value, sessionToken: value, 'x-session-token': value, tokenDigest: value, adminTokenHash: value,
      COOKIE_SECRET: value, ELTOQUE_API_TOKEN: value, apiKey: value, clientSecret: value, nested: { deeper: { list: [{ authorization: value }, { fine: 'ok' }] } },
    };
    const clean = redactValue(tree, []) as Json;
    expect(JSON.stringify(clean)).not.toContain(value);
    for (const key of Object.keys(tree).filter((k) => k !== 'nested')) expect(clean[key], key).toBe(REDACTED);
    expect(((clean['nested'] as Json)['deeper'] as Json)['list']).toEqual([{ authorization: REDACTED }, { fine: 'ok' }]);
  });

  it('KEY redaction does not hide ordinary fields (no over-redaction of code, route, status, outcome, method, path)', () => {
    logger.info('ok', { code: 'RATE_LIMITED', route: '/api/rates', method: 'GET', path: '/x', status: 200, outcome: 'success' });
    const [record] = records(cap.stdout());
    expect(record).toMatchObject({ code: 'RATE_LIMITED', route: '/api/rates', method: 'GET', path: '/x', status: 200, outcome: 'success' });
    expect(redactValue({ status: 200, outcome: 'success', note: 'plain' }, [])).toEqual({ status: 200, outcome: 'success', note: 'plain' });
  });

  it('PER-REQUEST value redaction: the cookie values and Authorization credential of the request being served are replaced inside any remaining string (plain and JSON-escaped form)', () => {
    const cookieValue = 'test-only-not-a-secret-request-cookie-value-0123456789';
    const quoted = 'test-only-not-a-secret-with"quote\\back-0123456789';
    const secrets = secretsFromHeaders((name) => ({ cookie: `sc_session=${cookieValue}; q=${encodeURIComponent(quoted)}; theme=dark`, authorization: 'Bearer test-only-not-a-secret-bearer-0123456789' })[name]);
    runWithRequestContext(CTX(ID, secrets), () => {
      logger.info(`failure with ${cookieValue} in msg`, { route: `/x/${cookieValue}`, code: JSON.stringify({ leaked: quoted }), path: `/p/${encodeURIComponent(quoted)}/test-only-not-a-secret-bearer-0123456789` });
    });
    const text = cap.stdout();
    for (const secret of [cookieValue, quoted, JSON.stringify(quoted).slice(1, -1), encodeURIComponent(quoted), 'test-only-not-a-secret-bearer-0123456789']) expect(text, secret).not.toContain(secret);
    expect(text).toContain(REDACTED);
    expect(records(text)[0]).toMatchObject({ scope: 'request', requestId: ID });
    // the same secrets may also be given to a caller that has no request context (the framework hook)
    cap.restore();
    cap = capture();
    emit('error', `again ${cookieValue}`, {}, { secrets });
    expect(cap.stderr()).not.toContain(cookieValue);
  });

  it('secretValues takes only the given values: every non-empty value whatever its length (no minimum), empty and whitespace-only values are not secrets, distinct, longest first, JSON-escaped form added; redactValue is pure', () => {
    expect(secretValues(['tiny', 'long-enough-value', '', '   ', 'a', 'tiny'])).toEqual(['long-enough-value', 'tiny', 'a']);
    expect(secretValues(['ab"cdefgh', 'longer-secret-value-x'])).toEqual(['longer-secret-value-x', 'ab\\"cdefgh', 'ab"cdefgh']);
    const input = { note: 'plain', Cookie: 'x' };
    const before = JSON.stringify(input);
    redactValue(input, ['plain-secret-value']);
    expect(JSON.stringify(input)).toBe(before);
    expect(stringifyLine({ a: 1 })).toBe('{"a":1}');
  });

  it('circular references, deep nesting, long strings, huge arrays and exotic values are bounded and never throw', () => {
    const a: Json = { name: 'a' };
    const b: Json = { a };
    a['b'] = b;
    let deep: Json = { leaf: true };
    for (let i = 0; i < 40; i += 1) deep = { deep };
    const clean = redactValue({ a, deep, big: 'z'.repeat(50_000), list: Array.from({ length: 5000 }, (_, i) => i), f: () => 1, s: Symbol('s'), n: Number.NaN, i: 10n, d: new Date(0), m: new Map([[1, 2]]) }, []);
    const text = JSON.stringify(clean);
    expect(text.length).toBeLessThan(20_000);
    expect(text).toContain('[Circular]');
    expect(text).toContain('[Truncated]');
    logger.info('x', { code: 'bounded' });
    expect(records(cap.stdout())).toHaveLength(1);
  });

  describe('— error text is never emitted: free-form message and cause are omitted, the stack keeps frames only', () => {
    const S = 'test-only-not-a-secret-request-cookie-canary-0123456789ab';
    const frames = (value: unknown): string[] => String(value).split('\n');

    it('an Error whose MESSAGE carries the request cookie value: the message is OMITTED, the stack has no header line, no cookie value is printed', () => {
      const error = new Error(`render failed for sc_session=${S}`);
      runWithRequestContext(CTX(ID, secretsFromHeaders((name) => (name === 'cookie' ? `sc_session=${S}` : undefined))), () => {
        logger.error('failed', { name: error.name, message: error.message, stack: error.stack, cause: error.cause });
      });
      const text = cap.stderr();
      expect(text).not.toContain(S);
      expect(text).not.toContain('render failed');
      const [record] = records(text);
      expect(record).toMatchObject({ scope: 'request', requestId: ID, name: 'Error', message: OMITTED });
      expect(frames(record?.['stack']).length).toBeGreaterThan(0);
      for (const line of frames(record?.['stack'])) expect(line).toMatch(/^ {4}at /);
      expect(record?.['stack']).not.toMatch(/Error:/);
    });

    it('an Error whose STACK carries the cookie value (forged header, free text, a frame-shaped line with `=`): only strictly shaped frame lines survive', () => {
      const error = new Error('x');
      error.stack = [`Error: x ${S}`, '    at realFunction (/srv/app/file.ts:10:5)', `sc_session=${S}`, `    at evil=${S} (/a/b.ts:1:1)`, `    at (${S}`, `Cookie: ${S}`, '    at async handler (file:///srv/app/h.mjs:2:3)', '    at /srv/app/plain.js:4:6'].join('\n');
      logger.error('failed', { name: error.name, message: error.message, stack: error.stack });
      const text = cap.stderr();
      expect(text).not.toContain(S);
      const [record] = records(text);
      expect(frames(record?.['stack'])).toEqual(['    at realFunction (/srv/app/file.ts:10:5)', '    at async handler (file:///srv/app/h.mjs:2:3)', '    at /srv/app/plain.js:4:6']);
    });

    it('a request secret that happens to sit inside a well-formed frame is still replaced by value (defence in depth)', () => {
      const error = new Error('x');
      const inFrame = 'test-only-not-a-secret-frame-canary-abcdef0123456789';
      error.stack = `Error: x\n    at fn (/srv/${inFrame}/file.ts:1:1)`;
      runWithRequestContext(CTX(ID, [inFrame]), () => logger.error('failed', { name: 'Error', message: 'x', stack: error.stack }));
      expect(cap.stderr()).not.toContain(inFrame);
      expect(records(cap.stderr())[0]?.['stack']).toBe(`    at fn (/srv/${REDACTED}/file.ts:1:1)`);
    });

    it('nested causes (Error chains, strings, plain objects, cycles, depth) cannot reintroduce the value: every Error cause is described structurally, anything else is omitted', () => {
      const leaf = new Error(`leaf ${S}`);
      const middle = new Error(`middle ${S}`, { cause: leaf });
      const top = new Error(`top ${S}`, { cause: middle });
      const cyclicA = new Error(`a ${S}`);
      const cyclicB = new Error(`b ${S}`, { cause: cyclicA });
      cyclicA.cause = cyclicB;
      let chain: Error = new Error(`depth ${S}`);
      for (let i = 0; i < 12; i += 1) chain = new Error(`depth ${i} ${S}`, { cause: chain });
      for (const error of [top, cyclicA, chain]) logger.error('failed', { name: error.name, message: error.message, stack: error.stack, cause: error.cause });
      logger.error('failed', { name: 'Error', cause: S });
      logger.error('failed', { name: 'Error', cause: { detail: S, cookie: S, list: [S] } });
      logger.error('failed', { name: 'Error', cause: [S] });
      const text = cap.stderr();
      expect(text).not.toContain(S);
      const all = records(text);
      expect(all).toHaveLength(6);
      const nested = (all[0]?.['cause'] as Json)['cause'] as Json;
      expect(nested).toMatchObject({ name: 'Error', message: OMITTED });
      expect(JSON.stringify(all[1])).toContain('[Circular]');
      expect(JSON.stringify(all[2])).toContain('[Truncated]');
      for (const record of all.slice(3)) expect(record['cause']).toBe(OMITTED);
    });

    it('hidden properties are not serialized: own enumerable properties, toJSON, getters and a throwing stack getter on an Error are never read into the record', () => {
      const error = Object.assign(new Error('x'), { cookie: S, headers: { cookie: S }, detail: S });
      Object.defineProperty(error, 'toJSON', { value: () => ({ leaked: S }), enumerable: false });
      Object.defineProperty(error, 'response', { get: () => { throw new Error(S); }, enumerable: true });
      logger.error('failed', { name: error.name, message: error.message, stack: error.stack, cause: error });
      const thrower = new Error('y');
      Object.defineProperty(thrower, 'stack', { get: () => { throw new Error(S); } });
      expect(() => logger.error('failed', { cause: thrower })).not.toThrow();
      expect(cap.stderr()).not.toContain(S);
    });

    it('the name is an identifier or `Error`, the code a code constant or absent: attacker-set free text in either is not emitted', () => {
      const error = Object.assign(new Error('x'), { code: 'ECONNRESET' });
      error.name = `Evil sc_session=${S}`;
      logger.error('failed', { name: error.name, code: safeErrorCode((error as { code?: unknown }).code), cause: error });
      const odd = Object.assign(new TypeError('y'), { code: `bad code ${S}` });
      logger.error('failed', { name: odd.name, code: safeErrorCode((odd as { code?: unknown }).code), cause: odd });
      const text = cap.stderr();
      expect(text).not.toContain(S);
      const [first, second] = records(text);
      expect(first).toMatchObject({ name: 'Error', code: 'ECONNRESET' });
      expect((first?.['cause'] as Json)).toMatchObject({ name: 'Error', code: 'ECONNRESET', message: OMITTED });
      expect(second).toMatchObject({ name: 'TypeError' });
      expect('code' in (second as Json)).toBe(false);
    });

    it('multiple cookies, special characters and encoded forms: every cookie value, decoded or encoded, is a request secret; none appears in any record', () => {
      const values = ['test-only-not-a-secret-multi-one-0123456789', 'test-only-not-a-secret-multi two/+=&;%-9876543210', 'test-only-not-a-secret-multi"quote\\slash\n-1122334455'];
      const header = `a=${values[0]}; b=${encodeURIComponent(values[1] as string)}; c=${encodeURIComponent(values[2] as string)}`;
      const secrets = secretsFromHeaders((name) => (name === 'cookie' ? header : undefined));
      for (const value of values) {
        expect(secrets).toContain(value);
        const error = new Error(value);
        error.stack = `Error: ${value}\n    at fn (/srv/app/f.ts:1:1)`;
        runWithRequestContext(CTX(ID, secrets), () => logger.error(`msg ${value}`, { route: `/r/${value}`, name: error.name, message: error.message, stack: error.stack }));
      }
      const text = cap.stderr();
      for (const value of values) for (const form of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) expect(text, form).not.toContain(form);
      expect(records(text)).toHaveLength(3);
    });

    it('safeStack never throws and is bounded: huge lines, no stack, hostile frames', () => {
      expect(safeStack('', '', [])).toBe('');
      expect(safeStack(`${'    at x ('.repeat(50_000)}`, '', [])).toBe('');
      expect(safeStack(Array.from({ length: 500 }, (_, i) => `    at f${i} (/a.ts:${i}:1)`).join('\n'), '', []).split('\n')).toHaveLength(40);
      expect(safeStack('Error: m\n    at f (/a.ts:1:1)', 'm', [])).toBe('    at f (/a.ts:1:1)');
    });
  });

  describe('— the logging subsystem does not read, enumerate or hold provider or application credentials', () => {
    it('during every logging path (emit, wrapper failure, legacy line, framework hook, redaction) the only environment variables read are LOG_LEVEL, NEXT_RUNTIME and the two names the configuration-owned primitive reads, and the environment is never enumerated', async () => {
      vi.stubEnv('NEXT_RUNTIME', 'nodejs');
      const real = process.env;
      const reads = new Set<string>();
      let enumerations = 0;
      process.env = new Proxy(real, {
        get: (target, key, receiver) => (typeof key === 'string' && reads.add(key), Reflect.get(target, key, receiver)),
        has: (target, key) => (typeof key === 'string' && reads.add(key), Reflect.has(target, key)),
        ownKeys: (target) => (enumerations += 1, Reflect.ownKeys(target)),
        getOwnPropertyDescriptor: (target, key) => (typeof key === 'string' && reads.add(key), Reflect.getOwnPropertyDescriptor(target, key)),
      });
      try {
        const error = new Error('boom', { cause: new Error('inner') });
        logger.error('direct', { name: error.name, message: error.message, stack: error.stack, cause: error.cause, code: 'X' });
        await obs('GET', '/api/x', () => { throw error; })(requestWith({ 'x-request-id': ID, cookie: `sc_session=${S_ENV}` }));
        logLegacyLine(JSON.stringify({ level: 'error', msg: 'legacy', code: 'X' }));
        await onRequestError(error, { method: 'GET', headers: { 'x-request-id': ID, cookie: `sc_session=${S_ENV}` } }, { routePath: '/x/page' });
        redactValue({ a: 1, cookie: 'x' }, secretValues([S_ENV]));
        void currentRequestId();
      } finally {
        process.env = real;
      }
      // The logging modules themselves still read only LOG_LEVEL (the source guard below). The two protected names are read BY the
      // configuration-owned primitive that `redact.ts` calls, by name, once per redacted string; nothing else is read and nothing is enumerated.
      expect([...reads].sort()).toEqual(['COOKIE_SECRET', 'ELTOQUE_API_TOKEN', 'LOG_LEVEL', 'NEXT_RUNTIME']);
      expect(enumerations).toBe(0);
      expect(cap.stdout() + cap.stderr()).not.toMatch(new RegExp(`${COOKIE_SECRET}|${ELTOQUE}`));
    });

    it('a canary in an error message or cause is omitted structurally (protection B) and the request-specific list `secretValues()` never holds a configured value', () => {
      logger.error('failed', { name: 'Error', message: `x ${COOKIE_SECRET} y ${ELTOQUE}`, cause: new Error(`inner ${ELTOQUE}`) });
      expect(cap.stderr()).not.toMatch(new RegExp(`${COOKIE_SECRET}|${ELTOQUE}`));
      expect(secretValues()).toEqual([]);
    });

    it('source guard: src/server/log/** names no credential variable, enumerates no environment object, and imports neither the configuration nor a provider module', () => {
      const dir = join(ROOT, 'src', 'server', 'log');
      for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
        const code = readFileSync(join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        expect(code, file).not.toMatch(/ELTOQUE|COOKIE_SECRET|ADMIN_PASSWORD|API_TOKEN|API_KEY/);
        expect(code, file).not.toMatch(/Object\.(entries|keys|values|getOwnPropertyNames)\(\s*(process\.env|env)\b/);
        expect(code, file).not.toMatch(/\bfor\s*\(.*\bin\s+(process\.env|env)\b/);
        expect(code, file).not.toMatch(/SECRET_ENV|secret.?env/i);
        expect(importViolations(file, code), file).toEqual([]);
        const envReads = [...code.matchAll(/process\.env(?:\.(\w+)|\[\s*'(\w+)'\s*\])?/g)].map((m) => m[1] ?? m[2] ?? '*');
        expect(envReads.filter((name) => name !== '*'), file).toEqual([]);
      }
      // logger.ts is the one file that touches the environment: `LOG_LEVEL` only, through its two defaulted parameters
      const logger = readFileSync(join(dir, 'logger.ts'), 'utf8');
      expect([...logger.matchAll(/process\.env/g)]).toHaveLength(2);
      expect([...logger.matchAll(/env\['(\w+)'\]/g)].map((m) => m[1])).toEqual(['LOG_LEVEL']);
    });
  });
});

describe('PART 1 — the narrowed logging source guard still forbids every other import (guard before/after)', () => {
  it('only `../config/secret-redaction` from `redact.ts` is admitted; every other specifier, and the same specifier from any other log module, is a violation', () => {
    const imp = (specifier: string): string => `import { x } from '${specifier}';`;
    expect(importViolations('redact.ts', imp('../config/secret-redaction'))).toEqual([]);
    expect(importViolations('redact.ts', imp('./request-id'))).toEqual([]);
    for (const specifier of ['../config', '../config/index', '../config/runtime', '../config/eltoque', '../config/load-config', '../config/secret-redaction/x', '../config/secret-redaction.ts', '../providers/eltoque', '../db', '../admin/auth', '../identity/http', '../../server/config/secret-redaction']) {
      expect(importViolations('redact.ts', imp(specifier)), specifier).toEqual([specifier]);
    }
    for (const file of ['logger.ts', 'framework.ts', 'wrapper.ts', 'index.ts', 'context.ts', 'request-secrets.ts', 'request-id.ts']) {
      expect(importViolations(file, imp('../config/secret-redaction')), file).toEqual(['../config/secret-redaction']);
    }
  });

  it('exactly one `src/server/log/**` module imports from src/server/config, exactly once, by the direct path (no barrel, no cycle: the helper imports nothing)', () => {
    const dir = join(ROOT, 'src', 'server', 'log');
    const importers: string[] = [];
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      const code = readFileSync(join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const match of code.matchAll(/from\s+'([^']*config[^']*)'/g)) importers.push(`${file} -> ${match[1]}`);
    }
    expect(importers).toEqual(['redact.ts -> ../config/secret-redaction']);
    expect(readFileSync(join(ROOT, 'src/server/config/secret-redaction.ts'), 'utf8')).not.toMatch(/^\s*import\s/m);
  });
});

describe('PART 1 — ARC-OBS-2 protections A (configured-secret value replacement), B (structural omission) and C (request-specific Cookie / Authorization) tested separately (synthetic values only)', () => {
  const CV = 'test-only-not-a-secret-r2-cookie-secret-0123456789abcdef';
  const TV = 'test-only-not-a-secret-r2-eltoque-token-fedcba9876543210';
  const PLAIN = 'test-only-not-real-plain-value-7f3a9c1e5b2d'; // contains no key-redaction fragment, so key and value paths are exercised by A alone
  const ID = `req_${'b1c2d3e4'.repeat(4)}`;
  const requestWith = (headers: Record<string, string> = {}): Request => new Request('http://localhost/api/x', { headers });
  let cap: ReturnType<typeof capture>;
  const secrets = (cookie?: string, token?: string): void => {
    vi.stubEnv('COOKIE_SECRET', cookie);
    vi.stubEnv('ELTOQUE_API_TOKEN', token);
  };
  const text = (): string => cap.stdout() + cap.stderr();
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  /** Every string (keys and values, at any depth) of a parsed record. */
  const strings = (value: unknown, out: string[] = []): string[] => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach((item) => strings(item, out));
    else if (typeof value === 'object' && value !== null) {
      for (const [k, v] of Object.entries(value)) {
        out.push(k);
        strings(v, out);
      }
    }
    return out;
  };

  describe('A — configured-secret value replacement alone (no request cookie, no error omission involved)', () => {
    it('both configured values in the message and in allowlisted string fields are replaced by [REDACTED]; every other field of the record is unchanged', () => {
      secrets(CV, TV);
      logger.info(`msg ${CV} and ${TV} end`, { route: `/r/${CV}`, path: `/p/${TV}/x`, code: `X_${TV}`, outcome: 'success', status: 200, durationMs: 1.5 }, { requestId: ID });
      const [record] = records(cap.stdout());
      expect(record).toMatchObject({ level: 'info', msg: `msg ${REDACTED} and ${REDACTED} end`, route: `/r/${REDACTED}`, path: `/p/${REDACTED}/x`, code: `X_${REDACTED}`, outcome: 'success', status: 200, durationMs: 1.5, scope: 'request', requestId: ID });
      expect(text()).not.toContain(CV);
      expect(text()).not.toContain(TV);
    });

    it('nested values, arrays and KEYS carrying a configured value are replaced; sibling data is untouched', () => {
      secrets(PLAIN, undefined);
      const clean = redactValue({ [`k-${PLAIN}`]: `v ${PLAIN}`, list: [PLAIN, { deep: `a${PLAIN}b` }, 7, null, true], ok: 'fine' }, []) as Json;
      expect(JSON.stringify(clean)).not.toContain(PLAIN);
      expect(clean).toEqual({ [`k-${REDACTED}`]: `v ${REDACTED}`, list: [REDACTED, { deep: `a${REDACTED}b` }, 7, null, true], ok: 'fine' });
    });

    it('a configured value is replaced whatever its length: 1, 2 and 3 characters, in the message and in a field', () => {
      for (const short of ['Q', 'Zq', 'x9z']) {
        secrets(short, undefined);
        const before = cap.stdout().length;
        logger.info(`a ${short} b`, { route: `/${short}/${short}` }, { requestId: ID });
        const [record] = records(cap.stdout().slice(before));
        expect(record).toMatchObject({ msg: `a ${REDACTED} b`, route: `/${REDACTED}/${REDACTED}` });
      }
    });

    it('a short configured value is replaced in every class F string of the record; the class P fields are never rewritten', () => {
      secrets('b1c2d3e4', 'a');
      logger.info('hello a b1c2d3e4', {}, { requestId: ID });
      const [record] = records(cap.stdout());
      expect(record).toMatchObject({ msg: `hello ${REDACTED} ${REDACTED}`, scope: 'request', requestId: ID, level: 'info' });
      // the record is still one valid JSON line with the schema keys
      expect(Object.keys(record as Json).sort()).toEqual(['level', 'msg', 'requestId', 'scope', 'ts']);
    });

    it('overlapping and contained configured values leave no fragment in the emitted record', () => {
      secrets('ABCDEFGH-r2-overlap-one', 'EFGH-r2-overlap-one-IJKL');
      logger.error('x ABCDEFGH-r2-overlap-one-IJKL y', { route: 'ABCDEFGH-r2-overlap-one-IJKL' }, { requestId: ID });
      const [record] = records(cap.stderr());
      expect(record).toMatchObject({ msg: `x ${REDACTED} y`, route: REDACTED });
      expect(text()).not.toMatch(/ABCD|EFGH|IJKL|overlap/);
    });

    it('the JSON-escaped form of a configured value (inside a message that is itself serialized JSON) is replaced; the line stays one valid JSON object', () => {
      const tricky = 'sec"ret\\with\nnewline-and\ttab-r2-0123456789';
      secrets(tricky, undefined);
      logger.error(JSON.stringify({ leaked: tricky, again: [tricky] }), {}, { requestId: ID });
      const line = cap.stderr().trimEnd();
      expect(line.split('\n')).toHaveLength(1);
      const parsed = JSON.parse(line) as Json;
      expect(JSON.parse(parsed['msg'] as string)).toEqual({ leaked: REDACTED, again: [REDACTED] });
      expect(line).not.toMatch(/newline-and|tab-r2-0123456789|sec\\"ret/);
    });

    it('quote, backslash and newline as configured values: replaced, and the output still parses as one JSON line per record', () => {
      for (const odd of ['"', '\\', '\n']) {
        secrets(odd, undefined);
        const before = cap.stdout().length;
        logger.info(`say ${odd}hi${odd}`, {}, { requestId: ID });
        const out = cap.stdout().slice(before);
        expect(out.trimEnd().split('\n')).toHaveLength(1);
        expect(JSON.parse(out)).toMatchObject({ msg: `say ${REDACTED}hi${REDACTED}` });
      }
    });

    it('regular-expression metacharacters in a configured value are literal', () => {
      secrets('a.*+?^${}()|[]\\b', '$&$1$`');
      logger.info('x a.*+?^${}()|[]\\b y $&$1$` z', {}, { requestId: ID });
      expect(records(cap.stdout())[0]).toMatchObject({ msg: `x ${REDACTED} y ${REDACTED} z` });
    });

    it('unset and empty configured values cause no replacement (an empty value never matches everywhere)', () => {
      for (const [c, t] of [[undefined, undefined], ['', ''], ['', undefined], [undefined, '']] as Array<[string | undefined, string | undefined]>) {
        secrets(c, t);
        const before = cap.stdout().length;
        logger.info('plain words stay as they are', { route: '/api/rates' }, { requestId: ID });
        expect(records(cap.stdout().slice(before))[0]).toMatchObject({ msg: 'plain words stay as they are', route: '/api/rates' });
      }
    });

    it('rotation: the value in force at the time of each record is the one replaced; a rotated-out value is no longer matched, with no restart and no cache', () => {
      secrets('rotation-value-one-0001', undefined);
      logger.info('a rotation-value-one-0001 b rotation-value-two-0002', {}, { requestId: ID });
      secrets('rotation-value-two-0002', undefined);
      logger.info('a rotation-value-one-0001 b rotation-value-two-0002', {}, { requestId: ID });
      secrets(undefined, undefined);
      logger.info('a rotation-value-one-0001 b rotation-value-two-0002', {}, { requestId: ID });
      expect(records(cap.stdout()).map((r) => r['msg'])).toEqual([
        `a ${REDACTED} b rotation-value-two-0002`,
        `a rotation-value-one-0001 b ${REDACTED}`,
        'a rotation-value-one-0001 b rotation-value-two-0002',
      ]);
    });

    it('error metadata: a validated name and code that equal a configured value, at the top level and inside a cause, are replaced', () => {
      const NAME = 'TestOnlyNotASecretR2Canary0123456789abcdef';
      const CODE = 'TEST_ONLY_NOT_A_SECRET_R2_0123';
      secrets(NAME, CODE);
      const inner = Object.assign(new Error('inner'), { name: NAME, code: CODE });
      logger.error('failed', { name: NAME, code: CODE, message: 'm', cause: inner }, { requestId: ID });
      const [record] = records(cap.stderr());
      expect(record).toMatchObject({ name: REDACTED, code: REDACTED });
      expect((record as Json)['cause']).toMatchObject({ name: REDACTED, code: REDACTED, message: OMITTED });
      expect(text()).not.toMatch(new RegExp(`${NAME}|${CODE}`));
    });

    it('stack frames: a configured value inside a frame (a path segment) is replaced', () => {
      const SEG = 'test-only-frame-canary-0123456789abcdef';
      secrets(SEG, undefined);
      const stack = `Error: m\n    at fn (/srv/${SEG}/file.ts:1:2)\n    at /srv/${SEG}/b.ts:3:4`;
      logger.error('failed', { name: 'Error', message: 'm', stack }, { requestId: ID });
      const [record] = records(cap.stderr());
      expect((record as Json)['stack']).toBe(`    at fn (/srv/${REDACTED}/file.ts:1:2)\n    at /srv/${REDACTED}/b.ts:3:4`);
      expect(text()).not.toContain(SEG);
    });

    it('FAIL CLOSED: if the configuration-owned primitive fails, the string is replaced by the marker, never emitted raw, and the record is still one valid JSON line', () => {
      const real = process.env;
      process.env = new Proxy(real, {
        get: (target, key, receiver) => {
          if (key === 'COOKIE_SECRET') throw new Error(`reading ${CV}`);
          return Reflect.get(target, key, receiver);
        },
      });
      try {
        logger.info('plain message that must not be emitted raw', { route: '/r' }, { requestId: ID });
      } finally {
        process.env = real;
      }
      const [record] = records(cap.stdout());
      expect(record).toMatchObject({ msg: REDACTED, route: REDACTED, scope: 'request', requestId: ID }); // Class F fails closed to the marker; class P (scope, requestId) is untouched and the record is still emitted
      expect(text()).not.toContain('plain message');
      expect(text()).not.toContain(CV);
    });

    it('serialized output sweep: after replacement, no string of any emitted record (keys, values, nested) and no byte of any line contains a configured value in raw or JSON-escaped form', () => {
      const tricky = 'sweep"value\\r2\nline-0123456789abcdef';
      secrets(tricky, TV);
      const err = new Error(`m ${tricky} ${TV}`, { cause: new Error(`c ${tricky}`) });
      err.stack = `Error: m\n    at f (/srv/${TV}/x.ts:1:2)`;
      logger.error(`top ${tricky}`, { name: 'Error', code: 'E_X', route: `/${TV}`, path: tricky, message: err.message, stack: err.stack, cause: err.cause }, { requestId: ID });
      logLegacyLine(JSON.stringify({ level: 'warn', msg: `legacy ${tricky} ${TV}`, code: 'X' }));
      const lines = text().trimEnd().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        expect(line).not.toContain(TV);
        expect(line).not.toContain(JSON.stringify(tricky).slice(1, -1));
        for (const piece of strings(JSON.parse(line))) {
          expect(piece).not.toContain(TV);
          expect(piece).not.toContain(tricky);
        }
      }
    });
  });

  describe('B — structural omission alone (no configured secret is set, so protection A has nothing to match)', () => {
    it('an Error message, a non-Error cause and non-frame stack lines are never emitted, redacted or not; name, code and frames survive', () => {
      secrets(undefined, undefined);
      const err = Object.assign(new Error('unknown-free-form-secret-xyz9876 leaked'), { code: 'E_BOOM' });
      logger.error('failed', { name: err.name, code: 'E_BOOM', message: err.message, stack: err.stack, cause: 'unknown-cause-secret-abc123' }, { requestId: ID });
      const [record] = records(cap.stderr());
      expect(record).toMatchObject({ name: 'Error', code: 'E_BOOM', message: OMITTED, cause: OMITTED });
      expect(String((record as Json)['stack'])).toMatch(/^ {4}at /);
      expect(text()).not.toMatch(/unknown-free-form-secret-xyz9876|unknown-cause-secret-abc123|leaked/);
    });
  });

  describe('C — request-specific Cookie / Authorization protection alone (no configured secret is set)', () => {
    it('the cookie values and the Authorization credential of the request being served are replaced inside any string logged within it', async () => {
      secrets(undefined, undefined);
      const COOKIE_VALUE = 'test-only-not-a-secret-r2-session-cookie-9988776655';
      const BEARER = 'test-only-not-a-secret-r2-bearer-credential-5544332211';
      const handler = obs('GET', '/api/x', () => {
        logger.warn(`seen ${COOKIE_VALUE} and ${BEARER}`);
        return new Response('{}', { status: 200 });
      });
      await handler(requestWith({ 'x-request-id': ID, cookie: `sc_session=${COOKIE_VALUE}`, authorization: `Bearer ${BEARER}` }));
      const warn = records(cap.stderr()).find((r) => String(r['msg']).startsWith('seen'));
      expect(warn).toMatchObject({ msg: `seen ${REDACTED} and ${REDACTED}`, requestId: ID });
      expect(text()).not.toMatch(new RegExp(`${COOKIE_VALUE}|${BEARER}`));
    });
  });

  describe('A + B + C together: a real wrapper failure, the framework hook and concurrent requests', () => {
    it('a wrapped handler that throws an Error whose message, stack frame and cause carry the configured values AND the request cookie: one 500 with the same id, nothing leaks', async () => {
      secrets(CV, TV);
      const COOKIE_VALUE = 'test-only-not-a-secret-r2-session-cookie-1122334455';
      const boom = new Error(`failed ${CV} ${TV} ${COOKIE_VALUE}`, { cause: `cause ${TV}` });
      boom.stack = `Error: failed\n    at f (/srv/${CV}/x.ts:1:2)`;
      const response = await obs('GET', '/api/x', () => { throw boom; })(requestWith({ 'x-request-id': ID, cookie: `sc_session=${COOKIE_VALUE}` }));
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).not.toMatch(/stack|\bat f\b/);
      const failed = records(cap.stderr()).find((r) => r['msg'] === 'request handler failed');
      expect(failed).toMatchObject({ scope: 'request', requestId: ID, message: OMITTED, cause: OMITTED });
      expect((failed as Json)['stack']).toBe(`    at f (/srv/${REDACTED}/x.ts:1:2)`);
      expect(JSON.parse(body).error.requestId).toBe(ID);
      expect(text() + body).not.toMatch(new RegExp(`${CV}|${TV}|${COOKIE_VALUE}`));
    });

    it('the framework request-error hook: configured values and the request cookie in message, stack and cause never print; the record is correlated with the observed id', async () => {
      secrets(CV, TV);
      vi.stubEnv('NEXT_RUNTIME', 'nodejs');
      const COOKIE_VALUE = 'test-only-not-a-secret-r2-hook-cookie-6677889900';
      const boom = new Error(`render failed ${CV} ${COOKIE_VALUE}`, { cause: new Error(`inner ${TV}`) });
      boom.stack = `Error: render failed\n    at render (/srv/${TV}/page.ts:4:5)`;
      await onRequestError(boom, { path: `/page?x=${CV}`, method: 'GET', headers: { 'x-request-id': ID, cookie: `sc_session=${COOKIE_VALUE}` } }, { routerKind: 'App Router', routePath: '/page', routeType: 'render', renderSource: 'react-server-components' } as never);
      const [record] = records(cap.stderr());
      expect(record).toMatchObject({ level: 'error', scope: 'request', requestId: ID, message: OMITTED, route: '/page' });
      expect((record as Json)['stack']).toBe(`    at render (/srv/${REDACTED}/page.ts:4:5)`);
      expect(text()).not.toMatch(new RegExp(`${CV}|${TV}|${COOKIE_VALUE}`));
    });

    it('16 concurrent failing requests with different cookies and ids: every record keeps its own id, none contains a configured value or any request cookie', async () => {
      secrets(CV, TV);
      const ids = Array.from({ length: 16 }, (_, i) => `req_${i.toString(16).padStart(2, '0')}${'ab'.repeat(15)}`);
      const cookies = ids.map((_, i) => `test-only-not-a-secret-r2-concurrent-cookie-${String(i).padStart(2, '0')}-4455667788`);
      const handler = obs('GET', '/api/x', async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error(`failed ${CV} ${TV}`);
      });
      await Promise.all(ids.map((id, i) => handler(requestWith({ 'x-request-id': id, cookie: `sc_session=${cookies[i]}` }))));
      const failed = records(cap.stderr()).filter((r) => r['msg'] === 'request handler failed');
      expect(failed.map((r) => r['requestId']).sort()).toEqual([...ids].sort());
      for (const record of failed) expect(record).toMatchObject({ scope: 'request', message: OMITTED });
      for (const needle of [CV, TV, ...cookies]) expect(text()).not.toContain(needle);
    });
  });
});

describe('PART 1 — configured values inside fixed-format emitted strings, and overlapping request-specific values in one pass', () => {
  const ID = `req_${'0123456789abcdef'.repeat(2)}`;
  let cap: ReturnType<typeof capture>;
  const secrets = (cookie?: string, token?: string): void => {
    vi.stubEnv('COOKIE_SECRET', cookie);
    vi.stubEnv('ELTOQUE_API_TOKEN', token);
  };
  const text = (): string => cap.stdout() + cap.stderr();
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('B-001 — every emitted string is passed through the configured-secret replacement', () => {
    const CV = 'test-only-not-a-secret-r3-cookie-secret-0123456789abcdef';
    it('a configured value inside a valid request id never rewrites the id (class P); the same value in a class F string is replaced and the record is emitted', () => {
      const piece = '89abcdef0123';
      for (const [cookie, token] of [[piece, undefined], [undefined, piece], [ID, undefined], [undefined, ID]] as Array<[string | undefined, string | undefined]>) {
        secrets(cookie, token);
        const before = cap.stdout().length;
        const needle = (cookie ?? token) as string;
        logger.info(`x ${needle}`, {}, { requestId: ID });
        const [record] = records(cap.stdout().slice(before));
        expect(record).toMatchObject({ scope: 'request', requestId: ID, msg: `x ${REDACTED}` });
      }
    });

    it('Through the real wrapper the summary record of a request whose forwarded id contains a configured value carries exactly the id of the response header', async () => {
      secrets(undefined, ID.slice(8, 24));
      const response = await obs('GET', '/api/x', () => new Response('{}', { status: 200, headers: { 'X-Request-Id': ID } }))(new Request('http://localhost/api/x', { headers: { 'x-request-id': ID } }));
      expect(response.headers.get('x-request-id')).toBe(ID);
      const [record] = records(cap.stdout());
      expect(record).toMatchObject({ msg: 'request completed', scope: 'request', requestId: ID, method: 'GET', outcome: 'success' });
    });

    it('Ts, level and scope are class P and are never rewritten by a configured value equal to the date, to "info", to "request" or to "system"', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-10T14:51:12.464Z'));
      secrets('2026-10-10', 'info');
      logger.info('m 2026-10-10 info', {}, { requestId: ID });
      expect(records(cap.stdout())[0]).toMatchObject({ ts: '2026-10-10T14:51:12.464Z', level: 'info', scope: 'request', msg: `m ${REDACTED} ${REDACTED}` });
      secrets('request', 'system');
      const before = cap.stdout().length;
      logger.info('m', {}, { requestId: ID });
      logger.info('m');
      const [a, b] = records(cap.stdout().slice(before));
      expect(a).toMatchObject({ scope: 'request', requestId: ID });
      expect(b).toMatchObject({ scope: 'system' });
    });

    it('With a configured value equal to part of the id, the timestamp or the level, the class F strings never contain it and the class P fields equal their generators', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-10T14:51:12.464Z'));
      for (const v of ['req_0123', '14:51', 'error', '12.4']) {
        secrets(v, undefined);
        const before = text().length;
        logger.error(`boom ${v}`, { route: `/r/${v}`, status: 500 }, { requestId: ID });
        const out = text().slice(before);
        expect(out.trimEnd().split('\n')).toHaveLength(1);
        const record = JSON.parse(out) as Json;
        expect(record).toMatchObject({ ts: '2026-10-10T14:51:12.464Z', level: 'error', scope: 'request', requestId: ID });
        expect(String(record['msg'])).not.toContain(v);
        expect(String(record['route'])).not.toContain(v);
      }
    });

    it('If the configuration primitive fails, every class F string is the marker, the class P fields ts, level, scope and requestId are untouched and the record is emitted', () => {
      const real = process.env;
      process.env = new Proxy(real, { get: (target, key, receiver) => { if (key === 'COOKIE_SECRET') throw new Error(`reading ${CV}`); return Reflect.get(target, key, receiver); } });
      try {
        logger.info('m', {}, { requestId: ID });
      } finally {
        process.env = real;
      }
      const [record] = records(cap.stdout());
      expect(record).toMatchObject({ level: 'info', scope: 'request', requestId: ID, msg: REDACTED });
      expect(String((record as Json)['ts'])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(text()).not.toContain(CV);
    });

    it('unset and empty configured values leave ts, level, scope and requestId exactly as before', () => {
      for (const [c, t] of [[undefined, undefined], ['', '']] as Array<[string | undefined, string | undefined]>) {
        secrets(c, t);
        const before = cap.stdout().length;
        logger.info('m', {}, { requestId: ID });
        expect(records(cap.stdout().slice(before))[0]).toMatchObject({ level: 'info', scope: 'request', requestId: ID });
      }
    });
  });

  describe('B-002 — request-specific values (protection C) are replaced in ONE pass over the original text', () => {
    const run = (text0: string, values: string[]): string => redactString(text0, values);
    const A = 'pqrstuvwxyPONMLKJIHG';
    const B = 'PONMLKJIHGABCDEFGHIJ'; // overlaps A in "PONMLKJIHG"

    it('review reproduction: a Cookie value and an Authorization credential that overlap leave no fragment (both orders)', () => {
      const joined = 'pqrstuvwxyPONMLKJIHGABCDEFGHIJ';
      expect(run(`x ${joined} y`, [A, B])).toBe(`x ${REDACTED} y`);
      expect(run(`x ${joined} y`, [B, A])).toBe(`x ${REDACTED} y`);
      expect(run(`x ${joined} y`, [A, B])).not.toMatch(/pqrs|PONM|ABCD/);
    });

    it('through the real request path: Cookie and Authorization headers that overlap, a message and the whole record contain no fragment', async () => {
      secrets(undefined, undefined);
      const joined = 'pqrstuvwxyPONMLKJIHGABCDEFGHIJ';
      const handler = obs('GET', '/api/x', () => {
        logger.warn(`seen ${joined}`);
        return new Response('{}', { status: 200 });
      });
      await handler(new Request('http://localhost/api/x', { headers: { 'x-request-id': ID, cookie: `sc_session=${A}`, authorization: `Bearer ${B}` } }));
      const warn = records(cap.stderr()).find((r) => String(r['msg']).startsWith('seen'));
      expect(warn).toMatchObject({ msg: `seen ${REDACTED}`, requestId: ID });
      expect(text()).not.toMatch(/pqrs|PONM|ABCD|GHIJ/);
    });

    it('the whole Authorization value overlapping the cookie value (`Bearer <credential>` and the credential), contained and chained overlaps', () => {
      expect(run('t Bearer abcdefgh12345678 t', ['Bearer abcdefgh12345678', 'abcdefgh12345678'])).toBe(`t ${REDACTED} t`);
      expect(run('abcdefghijklmnopqrstuvwxyz', ['abcdefghij', 'ghijklmnop', 'mnopqrstuv'])).toBe(`${REDACTED}wxyz`);
      expect(run('abcdefghijklmnopqrstuvwxyz', ['abcdefghijklmnopqrstuvwxyz', 'ghijklmnop'])).toBe(REDACTED);
    });

    it('repeated and self-overlapping occurrences, adjacent values (touching spans merge into ONE marker, no residue: ARC-OBS-2) and empty values', () => {
      expect(run('QQQQQQQQ-x-QQQQQQQQ', ['QQQQQQQQ'])).toBe(`${REDACTED}-x-${REDACTED}`);
      expect(run('QQQQQQQQQQQQ', ['QQQQQQQQ'])).toBe(REDACTED);
      expect(run('AAAAAAAABBBBBBBB', ['AAAAAAAA', 'BBBBBBBB'])).toBe(REDACTED);
      expect(run('plain text', ['', 'zzzzzzzz'])).toBe('plain text');
      expect(run('', ['abcdefgh'])).toBe('');
    });

    it('a value that does not occur changes nothing and a value inside a longer word is replaced inside it', () => {
      expect(run('nothing here', [A])).toBe('nothing here');
      expect(run(`pre${A}post`, [A])).toBe(`pre${REDACTED}post`);
    });

    it('URL-encoded, decoded and JSON-escaped variants from the real header derivation overlap safely', () => {
      const cookie = 'ab cd&ef=gh;ij+kl-mnop';
      const auth = 'Bearer ef=gh;ij+kl-mnop-QRSTUVWX';
      const list = secretValues(secretsFromHeaders((name) => (name === 'cookie' ? `sc=${cookie}` : name === 'authorization' ? auth : undefined)));
      const out = redactString(`${cookie} ${auth} ${encodeURIComponent(cookie)} ${JSON.stringify(auth).slice(1, -1)}`, list);
      expect(out).not.toMatch(/ab cd|ef=gh|QRSTUVWX|ab%20cd|mnop/);
    });

    it('configured-secret replacement (A) and the structural protections still apply on top: a configured value next to overlapping request values', () => {
      const CFG = 'test-only-not-a-secret-r3-config-value-9876543210';
      secrets(CFG, undefined);
      const out = redactString(`${CFG} ${A}${B.slice(10)}`, [A, B]);
      expect(out).toBe(`${REDACTED} ${REDACTED}`);
    });

    it('a failing wrapped handler with overlapping request values in its error text: the record has none of them (message omitted, stack frames redacted in one pass)', async () => {
      secrets(undefined, undefined);
      const boom = new Error(`failed pqrstuvwxyPONMLKJIHGABCDEFGHIJ`);
      boom.stack = `Error: failed\n    at f (/srv/pqrstuvwxyPONMLKJIHGABCDEFGHIJ/x.ts:1:2)`;
      const response = await obs('GET', '/api/x', () => { throw boom; })(new Request('http://localhost/api/x', { headers: { 'x-request-id': ID, cookie: `sc_session=${A}`, authorization: `Bearer ${B}` } }));
      expect(response.status).toBe(500);
      const failed = records(cap.stderr()).find((r) => r['msg'] === 'request handler failed');
      expect((failed as Json)['stack']).toBe(`    at f (/srv/${REDACTED}/x.ts:1:2)`);
      expect(text()).not.toMatch(/pqrs|PONM|ABCD|GHIJ/);
    });
  });
});

describe('PART 1 — unified original-text span redaction, class P / class F, request-id correlation, ephemeral secret, bounds, fail-closed (synthetic values only)', () => {
  const ID = `req_${'a1b2c3d4'.repeat(4)}`;
  const NOW = '2026-10-11T08:09:10.111Z';
  const PREFIX = 'test-only-not-a-secret-';
  let cap: ReturnType<typeof capture>;
  const text = (): string => cap.stdout() + cap.stderr();
  const setConfigured = (cookie?: string, token?: string): void => {
    vi.stubEnv('COOKIE_SECRET', cookie);
    vi.stubEnv('ELTOQUE_API_TOKEN', token);
  };
  /** Independent reference implementation of the span replacement (ARC-OBS-2 / E4): the maximal runs of characters covered by any occurrence of any needle each become ONE marker. */
  const reference = (input: string, needles: readonly string[]): string => {
    const covered = new Array<boolean>(input.length).fill(false);
    for (const needle of needles) {
      if (needle.trim() === '') continue;
      for (let i = 0; i + needle.length <= input.length; i += 1) {
        if (input.startsWith(needle, i)) for (let k = i; k < i + needle.length; k += 1) covered[k] = true;
      }
    }
    let out = '';
    for (let i = 0; i < input.length; ) {
      if (covered[i]) {
        while (i < input.length && covered[i]) i += 1;
        out += REDACTED;
      } else out += input[i++];
    }
    return out;
  };
  /** The needle forms of one request value: raw, URL-decoded, URL-encoded and JSON-escaped (computed independently of `secretValues`). */
  const forms = (value: string): string[] => {
    const set = new Set<string>([value]);
    try { set.add(decodeURIComponent(value)); } catch { /* not URL-encoded */ }
    set.add(encodeURIComponent(value));
    for (const form of [...set]) set.add(JSON.stringify(form).slice(1, -1));
    return [...set];
  };
  const cut = (value: string): string => (value.length > 4000 ? `${value.slice(0, 4000)}…[truncated]` : value);
  const lastRecord = (): Json => {
    const all = cap.all();
    return all[all.length - 1] as Json;
  };
  const request = (headers: Record<string, string>): Request => new Request('http://localhost/api/x', { headers });
  const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('sacacuenta.ephemeralCookieSecret')];
  });

  describe('unified spans on the ORIGINAL text, one pass, merged when overlapping or touching (E3, E4; B-003)', () => {
    const run = (input: string, needles: string[]): string => redactString(input, needles);
    it('partial, nested, chained, adjacent and repeated overlaps give exactly the reference output and one marker per merged span', () => {
      expect(run('abcdef', ['abc', 'def'])).toBe(REDACTED); // touching
      expect(run('abcdef', ['abcd', 'cdef'])).toBe(REDACTED); // partial overlap
      expect(run('xxabcdefyy', ['abcdef', 'cd'])).toBe(`xx${REDACTED}yy`); // nested
      expect(run('abcdefghij', ['abcd', 'cdef', 'efgh', 'ghij'])).toBe(REDACTED); // chained
      expect(run('ab cd', ['ab', 'cd'])).toBe(`${REDACTED} ${REDACTED}`); // separated stays separate
      expect(run('aaaa', ['aa'])).toBe(REDACTED); // self overlap
      expect(run('abab', ['ab'])).toBe(REDACTED); // repeated and touching
      for (const [input, needles] of [['abcdefghij', ['abcd', 'cdef', 'efgh']], ['zzabzzcdzz', ['ab', 'cd', 'zzab']], ['aXaXa', ['aXa', 'a']], ['RED[REDACTED]ED]', ['RED', 'ED]', '[']]] as Array<[string, string[]]>) {
        expect(run(input, needles)).toBe(reference(input, needles));
      }
    });

    it('a marker already in the INPUT is ordinary text for the match and the emitted markers are never rescanned (needle RED against the output of a replacement)', () => {
      expect(run('RED', ['RED'])).toBe(REDACTED);
      expect(run('xREDx', ['RED'])).toBe(`x${REDACTED}x`);
      expect(run(`${REDACTED}-RED`, ['RED'])).toBe(reference(`${REDACTED}-RED`, ['RED']));
      expect(run('abc', ['a', 'b', 'c'])).toBe(REDACTED);
    });

    it('configured (A) and request-specific (C) spans share ONE pass: complete, partial, nested, chained and adjacent cross-mechanism overlap in both orders leave no fragment', () => {
      const C = `${PREFIX}cfg-AAAA-1111`;
      const cases: Array<[string, string, string]> = [
        [C, `${PREFIX}cfg-AAAA-1111`, `m ${C} m`], // complete
        [C, `AAAA-1111-req-tail`, `m ${PREFIX}cfg-AAAA-1111-req-tail m`], // partial: configured then request
        [`head-req-${PREFIX}cfg-A`, C, `m head-req-${C} m`], // partial: request then configured
        [`${PREFIX}cfg`, `cfg-AAAA-1111`, `m ${C} m`], // chained through a shared middle segment
        [`${PREFIX}cfg-`, `AAAA-1111`, `m ${C} m`], // touching
        [C, `cfg-AAAA`, `m ${C} m`], // nested
      ];
      for (const [configured, req, input] of cases) {
        for (const order of [[configured, req], [req, configured]] as Array<[string, string]>) {
          setConfigured(order[0], undefined);
          const out = redactString(input, secretValues([order[1]]));
          expect(out).toBe(reference(input, [order[0], order[1], ...forms(order[0]), ...forms(order[1])]));
          vi.unstubAllEnvs();
        }
      }
    });

    it('E4 reference oracle through the real logger: every class F leaf of every record equals the reference replacement of its input, class P leaves equal their generators', () => {
      const cookie = `${PREFIX}ck/with space&x`;
      const auth = `Bearer ${PREFIX}tok-"q"\\z`;
      const configured = `${PREFIX}cfg-secret-0123456789`;
      setConfigured(configured, undefined);
      const needles = [...forms(cookie), ...forms(`${PREFIX}tok-"q"\\z`), `${auth}`, ...forms(auth), configured, ...forms(configured)];
      const input = `a ${cookie} b ${auth} c ${encodeURIComponent(cookie)} d ${configured} e ${JSON.stringify(auth).slice(1, -1)} ${configured}${cookie}`;
      runWithRequestContext(CTX(ID, secretsFromHeaders((name) => ({ cookie: `sc=${cookie}`, authorization: auth })[name])), () => {
        logger.warn(input, { route: input, path: `/p/${input}` });
      });
      const record = lastRecord();
      expect(record['msg']).toBe(cut(reference(input, needles)));
      expect(record['route']).toBe(cut(reference(input, needles)));
      expect(record['path']).toBe(cut(reference(`/p/${input}`, needles)));
      expect(record).toMatchObject({ ts: NOW, level: 'warn', scope: 'request', requestId: ID });
      for (const raw of [cookie, `${PREFIX}tok-"q"\\z`, configured]) expect(text()).not.toContain(raw);
    });

    it('the oracle detects a surviving fragment: a sequential (non-unified) replacement of overlapping values would differ from the reference', () => {
      const input = 'prefix-ABCDEFGH-suffix';
      const sequential = input.split('ABCDEFG').join(REDACTED).split('CDEFGH').join(REDACTED); // the defect class
      expect(sequential).not.toBe(reference(input, ['ABCDEFG', 'CDEFGH']));
      expect(redactString(input, ['ABCDEFG', 'CDEFGH'])).toBe(reference(input, ['ABCDEFG', 'CDEFGH']));
      expect(redactString(input, ['ABCDEFG', 'CDEFGH'])).not.toMatch(/H/);
    });
  });

  describe('E15 — request-specific credentials of every non-empty length through the real wrapper', () => {
    it.each([1, 2, 3, 7, 8, 9])('a cookie value and an Authorization credential of %i characters are located on the original text and replaced in every class F string', async (length) => {
      const cookieValue = 'Zq9#kXw%2'.repeat(3).slice(0, length);
      const credential = 'Yp8@mVt!1'.repeat(3).slice(0, length);
      const message = `m ${cookieValue} n ${credential} o ${cookieValue}${credential}`;
      const spec = obs('GET', '/api/x', () => {
        logger.info(message, { route: `/${cookieValue}/${credential}`, path: message });
        return new Response('{}', { status: 200 });
      });
      await spec(request({ 'x-request-id': ID, cookie: `sc_session=${cookieValue}`, authorization: `Bearer ${credential}` }));
      const needles = [...forms(cookieValue), ...forms(credential), ...forms(`Bearer ${credential}`)];
      const [inner, summary] = cap.all();
      expect(inner).toMatchObject({ msg: reference(message, needles), route: reference(`/${cookieValue}/${credential}`, needles), path: reference(message, needles), requestId: ID, scope: 'request' });
      expect(summary).toMatchObject({ msg: 'request completed', requestId: ID, method: 'GET', outcome: 'success', idSource: 'forwarded' });
    });

    it('a one-character value that is a letter of the marker, a value equal to a class P word, and a credential equal to the public scheme word are all replaced as class F text, while class P stays exact', async () => {
      for (const [cookieValue, credential] of [['R', 'D'], ['info', 'client_error'], ['request', 'Bearer'], ['GET', 'success'], ['proxy', 'req_']] as Array<[string, string]>) {
        cap.restore();
        cap = capture();
        const spec = obs('GET', '/api/x', () => {
          logger.warn(`x ${cookieValue} y ${credential} z`);
          return new Response('{}', { status: 404 });
        });
        await spec(request({ 'x-request-id': ID, cookie: `a=${cookieValue}`, authorization: `Bearer ${credential}` }));
        const needles = [...forms(cookieValue), ...forms(credential), ...forms(`Bearer ${credential}`)];
        const [inner, summary] = cap.all();
        expect(inner).toMatchObject({ msg: reference(`x ${cookieValue} y ${credential} z`, needles), level: 'warn', scope: 'request', requestId: ID, ts: NOW });
        expect(summary).toMatchObject({ level: 'warn', scope: 'request', requestId: ID, method: 'GET', outcome: 'client_error', status: 404, ts: NOW });
        expect(Object.keys(summary as Json).sort()).toEqual(['durationMs', 'idSource', 'level', 'method', 'msg', 'outcome', 'requestId', 'route', 'scope', 'status', 'ts']);
      }
    });

    it('an empty value, a whitespace-only value and the public scheme identifier taken alone are not needles; a credential after the scheme is', () => {
      expect(secretsFromHeaders((n) => ({ cookie: 'a=; b=   ; c=  ', authorization: '   ' })[n])).toEqual([]);
      expect(secretsFromHeaders((n) => ({ authorization: 'Bearer' })[n])).toEqual([]);
      expect(secretsFromHeaders((n) => ({ authorization: 'bearer   ' })[n])).toEqual([]);
      expect(secretsFromHeaders((n) => ({ authorization: 'Basic' })[n])).toEqual([]);
      expect(secretsFromHeaders((n) => ({ authorization: 'Bearer x' })[n])).toEqual(['Bearer x', 'x']);
      expect(secretsFromHeaders((n) => ({ authorization: 'Bearer Bearer' })[n])).toEqual(['Bearer Bearer', 'Bearer']);
      expect(secretValues(['', '   ', '\t'])).toEqual([]);
      expect(redactString('a  b', ['  ', ' ', ''])).toBe('a  b');
    });

    it('a bare `Authorization: Bearer` leaves the word `Bearer` alone, a Cookie value `Bearer` stays a confidential needle, and both together keep the distinction', async () => {
      const spec = obs('GET', '/api/x', () => {
        logger.info('scheme Bearer word');
        return new Response('{}', { status: 200 });
      });
      await spec(request({ 'x-request-id': ID, authorization: 'Bearer' }));
      expect(cap.all()[0]).toMatchObject({ msg: 'scheme Bearer word' });
      cap.restore();
      cap = capture();
      await spec(request({ 'x-request-id': ID, cookie: 'session=Bearer' }));
      expect(cap.all()[0]).toMatchObject({ msg: `scheme ${REDACTED} word` });
      cap.restore();
      cap = capture();
      await spec(request({ 'x-request-id': ID, cookie: 'session=Bearer', authorization: 'Bearer' }));
      expect(cap.all()[0]).toMatchObject({ msg: `scheme ${REDACTED} word` });
      expect(secretsFromHeaders((n) => ({ cookie: 'session=Bearer', authorization: 'Bearer' })[n])).toEqual(['Bearer']);
      // a header with a credential: the scheme word stays public, the whole value and the credential (any length) are protected
      cap.restore();
      cap = capture();
      await obs('GET', '/api/x', () => {
        logger.info('x Bearer y q z');
        return new Response('{}', { status: 200 });
      })(request({ 'x-request-id': ID, authorization: 'Bearer q' }));
      expect(cap.all()[0]).toMatchObject({ msg: `x Bearer y ${REDACTED} z` });
      // a single token that is not a registered scheme word could be a bare credential: it stays protected (fail closed)
      expect(secretsFromHeaders((n) => ({ authorization: 'opaque-token' })[n])).toEqual(['opaque-token']);
    });

    it('request secrets are per request: concurrent requests never share a needle', async () => {
      const spec = obs('GET', '/api/x', async (r: Request) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        logger.info(`seen ${r.headers.get('cookie')?.slice(2)} and ${r.headers.get('x-other')}`);
        return new Response('{}', { status: 200 });
      });
      vi.useRealTimers();
      await Promise.all([
        spec(request({ 'x-request-id': ID, cookie: 'c=qq', 'x-other': 'zz' })),
        spec(request({ 'x-request-id': `req_${'b'.repeat(32)}`, cookie: 'c=zz', 'x-other': 'qq' })),
      ]);
      const inner = cap.all().filter((r) => r['msg'] !== 'request completed');
      expect(inner).toHaveLength(2);
      const byId = new Map(inner.map((r) => [r['requestId'], r['msg']]));
      expect(byId.get(ID)).toBe(`seen ${REDACTED} and zz`);
      expect(byId.get(`req_${'b'.repeat(32)}`)).toBe(`seen ${REDACTED} and qq`);
    });
  });

  describe('class P and class F (P1-P3; E5 differential tests; E6 abuse set; E2 request-id correlation)', () => {
    const classP = (record: Json): Json => ({ ts: record['ts'], level: record['level'], scope: record['scope'], requestId: record['requestId'], method: record['method'], outcome: record['outcome'], idSource: record['idSource'] });
    const status = async (code: number, headers: Record<string, string>): Promise<Json> => {
      cap.restore();
      cap = capture();
      await obs('GET', '/api/x', () => new Response('{}', { status: code }))(request(headers));
      return lastRecord();
    };
    it('E5: varying every protected and request-specific value, including values equal to class P words, an id fragment and the timestamp, leaves every class P value unchanged and valid and the record emitted', async () => {
      const baseline = classP(await status(404, { 'x-request-id': ID }));
      expect(baseline).toEqual({ ts: NOW, level: 'warn', scope: 'request', requestId: ID, method: 'GET', outcome: 'client_error', idSource: 'forwarded' });
      for (const value of ['client_error', 'req_', 'req_a1b2', NOW, '2026-10-11', 'warn', 'GET', 'request', 'forwarded', 'a', 'o', 'e', 'q', ID, 'x'.repeat(40)]) {
        for (const configured of [false, true]) {
          vi.unstubAllEnvs();
          vi.stubEnv('LOG_LEVEL', 'debug');
          if (configured) setConfigured(value, `${value}!`);
          const record = await status(404, { 'x-request-id': ID, cookie: `s=${value}`, authorization: `Bearer ${value}` });
          expect(classP(record)).toEqual(baseline);
          expect(String(record['ts'])).toMatch(TS);
        }
      }
    });

    it('E5: with the legitimate public metadata varied (the status and its outcome) class P follows it, stays inside its closed set and carries no credential material', async () => {
      const seen: Array<[number, string, string]> = [[200, 'success', 'info'], [302, 'redirect', 'info'], [404, 'client_error', 'warn'], [500, 'server_error', 'error']];
      for (const [code, outcome, level] of seen) {
        const record = await status(code, { 'x-request-id': ID, cookie: `s=${outcome}`, authorization: `Bearer ${level}` });
        expect(classP(record)).toEqual({ ts: NOW, level, scope: 'request', requestId: ID, method: 'GET', outcome, idSource: 'forwarded' });
      }
    });

    it('a value outside its closed grammar is class F and receives every protection (an unknown method, a lowercase method, a non-member outcome, an id source that is a secret)', () => {
      runWithRequestContext(CTX(ID, ['zzz']), () => {
        logger.info('m', { method: 'GETzzz', outcome: 'exception', idSource: 'zzz' });
        logger.info('m', { method: 'get', outcome: 'success' });
      });
      const [a, b] = cap.all();
      expect(a).toMatchObject({ method: `GET${REDACTED}`, outcome: 'exception', idSource: REDACTED });
      expect(b).toMatchObject({ method: 'get', outcome: 'success' });
      expect(typeof (b as Json)['requestId']).toBe('string');
    });

    it('a request id that is not the authoritative shape never becomes class P: the record is `system` and carries no id', () => {
      logger.info('m', {}, { requestId: 'req_NOT-A-VALID-ID' });
      expect(lastRecord()).toMatchObject({ scope: 'system' });
      expect(lastRecord()['requestId']).toBeUndefined();
    });

    it('E6: every adversarial string of a documented set yields ONE emitted, schema-valid, correctly correlated record, never a dropped one', () => {
      const adversarial = [
        '', ' ', '\n', '"', '\\', '{"requestId":"req_ffffffffffffffffffffffffffffffff"}', '","scope":"system","x":"', '[REDACTED]', '[Truncated]', '\u0000\u0001\u007f\u0080  ',
        '\ud800', 'é€😀', 'x'.repeat(70_000), 'RED', 'req_', ID, 'q'.repeat(5000), '\r\nSet-Cookie: a=b', 'a'.repeat(1025).split('').join(' '),
      ];
      runWithRequestContext(CTX(ID, ['q', 'RED', 'a']), () => {
        for (const value of adversarial) logger.info(value, { route: value, path: value, code: value });
      });
      const lines = cap.stdout().trimEnd().split('\n');
      expect(lines).toHaveLength(adversarial.length);
      for (const line of lines) {
        const record = JSON.parse(line) as Json;
        expect(Object.keys(record).sort()).toEqual(['code', 'level', 'msg', 'path', 'requestId', 'route', 'scope', 'ts']);
        expect(record).toMatchObject({ ts: NOW, level: 'info', scope: 'request', requestId: ID });
      }
    });

    it('E6: adversarial cookie and Authorization values through the real wrapper (quotes, separators, percent text, Latin-1 text, 20,000 characters, a marker, an id) never drop, break or mis-correlate a record', async () => {
      const cookies = ['a="q"', 'a=%', 'a=%zz', 'a=\\', 'a=[REDACTED]', `a=${ID}`, `a=${'z'.repeat(20_000)}`, 'a=é', 'a=;b=;c', '=', ';;;', 'a=b=c=d', ' a = x y '];
      const auths = ['Bearer', 'Bearer ', 'Bearer a b c', 'Basic dXNlcjpwYXNz', `Bearer ${'q'.repeat(20_000)}`, '[REDACTED]', 'x', `Bearer ${ID}`, 'Bearer "\\"'];
      for (const cookie of cookies) {
        for (const authorization of auths) {
          cap.restore();
          cap = capture();
          const response = await obs('GET', '/api/x', () => {
            logger.info(`m ${cookie} ${authorization}`, { route: cookie, path: authorization });
            return new Response('{}', { status: 200 });
          })(request({ 'x-request-id': ID, cookie, authorization }));
          expect(response.status).toBe(200);
          const lines = cap.stdout().trimEnd().split('\n');
          expect(lines).toHaveLength(2);
          for (const line of lines) expect(JSON.parse(line)).toMatchObject({ ts: NOW, level: 'info', scope: 'request', requestId: ID });
        }
      }
    });

    it('E2: the response header and every request-scoped record carry the same id for every id source, including a cookie or Authorization value equal to the id and a configured value equal to it', async () => {
      setConfigured(ID, undefined);
      for (const headers of [
        { 'x-request-id': ID },
        { 'x-request-id': ID, 'x-sc-request-id-source': 'ingress' },
        { 'x-request-id': ID, 'x-sc-request-id-source': 'proxy' },
        { 'x-request-id': ID, cookie: `sc_session=${ID}`, authorization: `Bearer ${ID}` },
        {},
        { 'x-request-id': 'req_BAD', cookie: `sc_session=${ID}` },
      ] as Array<Record<string, string>>) {
        cap.restore();
        cap = capture();
        const response = await obs('GET', '/api/x', () => {
          logger.info(`inner ${ID}`);
          return new Response('{}', { status: 200 });
        })(request(headers));
        const records = cap.all();
        expect(records).toHaveLength(2);
        const ids = new Set(records.map((r) => r['requestId']));
        expect(ids.size).toBe(1);
        const [id] = [...ids] as string[];
        expect(isRequestId(id)).toBe(true);
        if (headers['x-request-id'] === ID) expect(id).toBe(ID);
        expect(records[0]).toMatchObject({ msg: `inner ${REDACTED}` }); // the configured value equals the id: class F text is replaced, the class P id is not
        void response;
      }
      // the error envelope of a failing handler carries the same id as the response header and the records
      cap.restore();
      cap = capture();
      const failed = await obs('GET', '/api/x', () => { throw new Error('boom'); })(request({ 'x-request-id': ID, cookie: `s=${ID}` }));
      expect(failed.headers.get('x-request-id')).toBe(ID);
      expect((await json(failed)).error?.requestId).toBe(ID);
      for (const record of cap.all()) expect(record['requestId']).toBe(ID);
    });
  });

  describe('E8 — deterministic bounds (65,536 code units, 512 needles, 1,024 spans) and fail-closed outcomes', () => {
    const NEEDLE = 'ZQZQ';
    it('a 65,536-unit string with a secret at its end is processed; a 65,537-unit string is exactly [Truncated] even when a secret straddles the boundary', () => {
      const ok = `${'x'.repeat(65_536 - NEEDLE.length)}${NEEDLE}`;
      expect(ok.length).toBe(65_536);
      const processed = redactString(ok, [NEEDLE]);
      expect(processed).toBe(cut(reference(ok, [NEEDLE])));
      expect(processed).not.toBe('[Truncated]');
      const straddle = `${'x'.repeat(65_536 - 2)}${NEEDLE}`;
      expect(straddle.length).toBe(65_538);
      expect(redactString(straddle, [NEEDLE])).toBe('[Truncated]');
      expect(redactString('y'.repeat(65_537), [])).toBe('[Truncated]');
      expect(redactString('y'.repeat(65_536), []).startsWith('yyyy')).toBe(true);
    });

    it('512 distinct needles are processed; 513 turn every class F string of the record into [REDACTED] with the record emitted and class P intact', () => {
      const needles = (n: number): string[] => Array.from({ length: n }, (_, i) => `${PREFIX}n${String(i).padStart(4, '0')}`);
      runWithRequestContext(CTX(ID, needles(512)), () => logger.info(`a ${PREFIX}n0000 b ${PREFIX}n0511`, { route: '/r' }));
      expect(lastRecord()).toMatchObject({ msg: `a ${REDACTED} b ${REDACTED}`, route: '/r', requestId: ID, scope: 'request', level: 'info', ts: NOW });
      runWithRequestContext(CTX(ID, needles(513)), () => logger.info('plain text', { route: '/r', path: '/p', method: 'GET', outcome: 'success', idSource: 'proxy' }));
      expect(lastRecord()).toMatchObject({ msg: REDACTED, route: REDACTED, path: REDACTED, method: 'GET', outcome: 'success', idSource: 'proxy', requestId: ID, scope: 'request', level: 'info', ts: NOW });
      // distinct: 600 copies of 3 needles are 3 needles
      runWithRequestContext(CTX(ID, Array.from({ length: 600 }, (_, i) => `n${i % 3}`)), () => logger.info('keep n0'));
      expect(lastRecord()).toMatchObject({ msg: `keep ${REDACTED}` });
    });

    it('1,024 spans are processed; 1,025 give [REDACTED]; short values reach the span bound deterministically; counting precedes merging', () => {
      const within = 'a '.repeat(1024);
      expect(redactString(within, ['a'])).toBe(cut(reference(within, ['a'])));
      expect(redactString(within, ['a'])).not.toBe(REDACTED);
      expect(redactString('a '.repeat(1025), ['a'])).toBe(REDACTED);
      expect(redactString('a'.repeat(1025), ['a'])).toBe(REDACTED); // would merge into one marker, but 1,025 spans were located first
      expect(redactString('a'.repeat(1024), ['a'])).toBe(REDACTED); // processed: one merged marker
      expect(redactString('plin', ['a'])).toBe('plin');
      setConfigured('b', undefined);
      expect(redactString('b '.repeat(1025), ['a'])).toBe(REDACTED); // spans of both mechanisms are counted together
      expect(redactString(`${'b '.repeat(512)}${'a '.repeat(512)}`, ['a'])).toBe(cut(reference(`${'b '.repeat(512)}${'a '.repeat(512)}`, ['a', 'b'])));
      expect(redactString(`${'b '.repeat(512)}${'a '.repeat(513)}`, ['a'])).toBe(REDACTED);
    });

    it('E15 bounds with short values: 512 distinct one- and two-character request values are processed, 513 fail closed, and a short value in a long string reaches the span bound deterministically', async () => {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
      const shorts = [...alphabet, ...[...alphabet].flatMap((a) => [...alphabet].map((b) => `${a}${b}`))].slice(0, 513);
      expect(new Set(shorts).size).toBe(513);
      for (const count of [512, 513]) {
        cap.restore();
        cap = capture();
        const used = shorts.slice(0, count);
        const cookie = used.map((value, index) => `c${index}=${value}`).join('; ');
        await obs('GET', '/api/x', () => {
          logger.info('[0] ok', { route: '/r' });
          return new Response('{}', { status: 200 });
        })(request({ 'x-request-id': ID, cookie }));
        const [inner, summary] = cap.all();
        expect(inner).toMatchObject({ requestId: ID, scope: 'request', level: 'info', ts: NOW });
        if (count === 513) expect(inner).toMatchObject({ msg: REDACTED, route: REDACTED });
        else expect(inner).toMatchObject({ msg: reference('[0] ok', used), route: reference('/r', used) });
        if (count === 512) expect((inner as Json)['msg']).not.toBe(REDACTED);
        expect(summary).toMatchObject({ requestId: ID, method: 'GET', outcome: 'success', status: 200, ts: NOW });
      }
      expect(redactString('a '.repeat(2000), ['a'])).toBe(REDACTED);
      expect(redactString('a '.repeat(2000), ['a'])).toBe(redactString('a '.repeat(2000), ['a']));
    });

    it('results are deterministic: the same input gives the same output on every call', () => {
      const input = `${'ab '.repeat(300)}${NEEDLE}`;
      const first = redactString(input, [NEEDLE, 'ab']);
      for (let i = 0; i < 5; i += 1) expect(redactString(input, [NEEDLE, 'ab'])).toBe(first);
    });
  });

  describe('E9 / E10 — the ephemeral cookie secret and fail-closed paths', () => {
    const KEY = Symbol.for('sacacuenta.ephemeralCookieSecret');
    const holder = globalThis as unknown as Record<symbol, unknown>;
    it('E9: created by getCookieSecret in a non-production run it is redacted exactly, and its value is never printed by the test', () => {
      vi.stubEnv('COOKIE_SECRET', undefined);
      vi.stubEnv('NODE_ENV', 'test');
      const secret = getCookieSecret();
      expect(secret.length).toBeGreaterThanOrEqual(32);
      logger.info(`a ${secret} b`, { route: `/${secret}` });
      const record = lastRecord();
      expect(record).toMatchObject({ msg: `a ${REDACTED} b`, route: `/${REDACTED}`, scope: 'system', level: 'info' });
      expect(text()).not.toContain(secret);
    });

    it('E9: absent, it is not created by the logger or the helper; with COOKIE_SECRET set nothing is created; an empty string adds no needle', () => {
      vi.stubEnv('COOKIE_SECRET', undefined);
      expect(Reflect.getOwnPropertyDescriptor(globalThis, KEY)).toBeUndefined();
      logger.info('no secret exists');
      redactConfiguredSecrets('x');
      expect(Reflect.getOwnPropertyDescriptor(globalThis, KEY)).toBeUndefined();
      vi.stubEnv('COOKIE_SECRET', `${PREFIX}configured-cookie-secret-0123456789`);
      logger.info('configured only');
      expect(Reflect.getOwnPropertyDescriptor(globalThis, KEY)).toBeUndefined();
      holder[KEY] = '';
      expect(redactString('plain', [])).toBe('plain');
    });

    it('E9: an accessor descriptor (its getter is never called) and a non-string value fail closed: every class F string is [REDACTED], class P and the record survive', () => {
      let calls = 0;
      Object.defineProperty(globalThis, KEY, { configurable: true, get: () => { calls += 1; return 'canary-never-read'; } });
      logger.info('canary-never-read', { route: '/r' }, { requestId: ID });
      expect(calls).toBe(0);
      expect(lastRecord()).toMatchObject({ msg: REDACTED, route: REDACTED, scope: 'request', requestId: ID, level: 'info' });
      delete holder[KEY];
      for (const value of [42, {}, ['x'], undefined, null]) {
        holder[KEY] = value;
        logger.info('plain', {}, { requestId: ID });
        expect(lastRecord()).toMatchObject({ msg: REDACTED, requestId: ID });
        delete holder[KEY];
      }
    });

    it('E9: the registered key is the one runtime.ts stores the secret under (the helper would be blind if the key diverged) and it is a data property of globalThis', () => {
      vi.stubEnv('COOKIE_SECRET', undefined);
      vi.stubEnv('NODE_ENV', 'test');
      const secret = getCookieSecret();
      const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, KEY);
      expect(descriptor && 'value' in descriptor && descriptor.value === secret).toBe(true);
      expect(redactConfiguredSecrets(`<${secret}>`)).toBe(`<${REDACTED}>`);
      expect(readFileSync(join(ROOT, 'src/server/config/runtime.ts'), 'utf8')).toContain("Symbol.for('sacacuenta.ephemeralCookieSecret')");
    });

    it('E10: a forced helper failure and an ephemeral tamper leave no canary in any stream; a forced record-construction error emits nothing and never throws', () => {
      const canary = `${PREFIX}canary-e10-0123456789`;
      setConfigured(canary, undefined);
      const real = process.env;
      process.env = new Proxy(real, { get: (target, key, receiver) => { if (key === 'COOKIE_SECRET') throw new Error(`reading ${canary}`); return Reflect.get(target, key, receiver); } });
      try {
        logger.error(`msg ${canary}`, { route: canary, message: canary, stack: `Error: ${canary}\n    at f (${canary}:1:2)`, cause: new Error(canary) }, { requestId: ID, secrets: [canary] });
      } finally {
        process.env = real;
      }
      const hostile = { toString: (): string => { throw new Error(canary); } };
      expect(() => logger.error(hostile as unknown as string, {}, { requestId: ID })).not.toThrow();
      expect(text()).not.toContain(canary);
      expect(cap.all()).toHaveLength(1);
      expect(lastRecord()).toMatchObject({ msg: REDACTED, route: REDACTED, requestId: ID, scope: 'request', level: 'error' });
    });
  });

  describe('request-secrets provenance and source boundary (CR-1, E-SEC)', () => {
    it('the cookie parser keeps every non-empty value (any length) in its raw, decoded and encoded forms and drops empty and whitespace-only ones', () => {
      expect(secretsFromHeaders((n) => ({ cookie: 'a=1; b=x%20y; c=; d= ; e' })[n])).toEqual(['1', 'x%20y', 'x y', 'x%2520y', 'e']);
      expect(secretsFromHeaders((n) => ({ cookie: ['a=9', 'b=8'] })[n])).toEqual(['9', '8']);
    });

    it('no log module reads a credential, enumerates globalThis or names the ephemeral-secret key (the configuration primitive owns that read)', () => {
      for (const file of ['redact.ts', 'logger.ts', 'request-secrets.ts', 'wrapper.ts', 'framework.ts', 'context.ts', 'request-id.ts', 'index.ts']) {
        const code = readFileSync(join(ROOT, 'src/server/log', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        expect(code, file).not.toMatch(/Object\.(keys|entries|getOwnPropertySymbols)\(globalThis|ELTOQUE_API_TOKEN|COOKIE_SECRET|ephemeralCookieSecret|getCookieSecret/);
      }
    });
  });
});

describe('PART 1 — the shared route wrapper and the request context (ARC-OBS-1, ARC-API-5)', () => {
  let cap: ReturnType<typeof capture>;
  const ID = `req_${'0123456789abcdef'.repeat(2)}`;
  const requestWith = (headers: Record<string, string> = {}, init: RequestInit = {}): Request => new Request('http://localhost/api/x?secret=querysecret', { headers, ...init });
  const okHandler = (status = 200) => (): Response => new Response('{"data":1}', { status, headers: { 'Content-Type': 'application/json' } });
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  it('emits ONE summary after the response exists: requestId, method, route template, status, durationMs, outcome, idSource; the response object is returned untouched', async () => {
    const response = new Response('{"data":1}', { status: 200, headers: { 'Content-Type': 'application/json', 'X-Request-Id': ID } });
    const handler = obs('GET', '/api/x/[id]', () => response);
    const returned = await handler(requestWith({ 'x-request-id': ID, 'x-sc-request-id-source': 'ingress' }));
    expect(returned).toBe(response);
    expect([...returned.headers.keys()].sort()).toEqual(['content-type', 'x-request-id']);
    const all = cap.all();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ level: 'info', msg: 'request completed', scope: 'request', requestId: ID, method: 'GET', route: '/api/x/[id]', status: 200, outcome: 'success', idSource: 'ingress' });
    expect(typeof all[0]?.['durationMs']).toBe('number');
    expect(all[0]?.['durationMs'] as number).toBeGreaterThan(0);
    expect(cap.stdout()).not.toMatch(/querysecret|localhost/);
    expect(Object.keys(all[0] as Json).sort()).toEqual(['durationMs', 'idSource', 'level', 'method', 'msg', 'outcome', 'requestId', 'route', 'scope', 'status', 'ts']);
  });

  it('the summary status is the status actually returned, for 2xx, 3xx, 4xx and 5xx (and maps to level and outcome)', async () => {
    const cases: Array<[number, string, string]> = [[200, 'info', 'success'], [204, 'info', 'success'], [302, 'info', 'redirect'], [308, 'info', 'redirect'], [404, 'warn', 'client_error'], [405, 'warn', 'client_error'], [429, 'warn', 'client_error'], [500, 'error', 'server_error'], [503, 'error', 'server_error']];
    for (const [status, level, outcome] of cases) {
      cap.restore();
      cap = capture();
      const returned = await obs('POST', '/api/x', async () => new Response(null, { status }))(requestWith());
      expect(returned.status).toBe(status);
      expect(cap.all()[0], String(status)).toMatchObject({ status, level, outcome });
    }
  });

  it('a synchronous handler stays synchronous (the response itself is returned, not a promise) and the declared arity is preserved', () => {
    const sync = (request: Request): Response => new Response(request.url, { status: 204 });
    const wrapped = observed('GET', '/api/x', sync);
    const result = wrapped(requestWith());
    expect(result).toBeInstanceOf(Response);
    expect(wrapped.length).toBe(1);
    expect(observed('GET', '/api/x', () => new Response(null)).length).toBe(0);
    expect(observed('GET', '/api/x', (a: Request, b: unknown) => new Response(`${a.url}${String(b)}`)).length).toBe(2);
  });

  it('a wrapped handler can be called with NO arguments (existing tests do): a fresh id is minted and idSource is `wrapper`', async () => {
    const seen: Array<string | undefined> = [];
    const handler = obs('GET', '/api/x', () => (seen.push(currentRequestId()), new Response(null, { status: 204 })));
    await handler();
    expect(seen[0]).toMatch(REQUEST_ID);
    expect(cap.all()[0]).toMatchObject({ requestId: seen[0], idSource: 'wrapper' });
  });

  it('the forwarded id is read only when it has the exact format; otherwise one is minted (never copied from the client)', async () => {
    const cases: Array<[string, string | null]> = [
      [ID, ID], ['', null], ['garbage', null], [ID.toUpperCase(), null], [`${ID}0`, null], [ID.slice(0, -1), null], [`${ID}, ${ID}`, null], [`${ID}\u0001`, null], ['req_' + 'g'.repeat(32), null],
    ];
    for (const [sent, adopted] of cases) {
      cap.restore();
      cap = capture();
      const seen: string[] = [];
      await obs('GET', '/api/x', () => (seen.push(currentRequestId() as string), new Response(null)))(requestWith({ 'x-request-id': sent }));
      expect(seen[0], JSON.stringify(sent)).toMatch(REQUEST_ID);
      if (adopted === null) {
        expect(seen[0], JSON.stringify(sent)).not.toBe(sent);
        expect(cap.all()[0]).toMatchObject({ idSource: 'wrapper' });
      } else {
        expect(seen[0]).toBe(adopted);
        expect(cap.all()[0]).toMatchObject({ idSource: 'forwarded' });
      }
    }
    // the proxy's source marker is only a label: an unknown value never becomes one
    cap.restore();
    cap = capture();
    await obs('GET', '/api/x', okHandler())(requestWith({ 'x-request-id': ID, 'x-sc-request-id-source': 'trusted-by-me' }));
    expect(cap.all()[0]).toMatchObject({ requestId: ID, idSource: 'forwarded' });
  });

  it('ONE id per request across modules: the legacy generators return the context id inside the request and a fresh one outside it', async () => {
    expect(newRequestId()).toMatch(REQUEST_ID);
    expect(newRequestId()).not.toBe(newRequestId());
    let inside: string | undefined;
    await obs('GET', '/api/x', () => {
      inside = newRequestId();
      return new Response(null);
    })(requestWith({ 'x-request-id': ID }));
    expect(inside).toBe(ID);
    expect(currentRequestId()).toBeUndefined(); // no context after the handler returned
    // a real module reached through the wrapper answers with the same id in header, envelope and log
    const response = await obs('GET', '/api/session', (request: Request) => handleSessionRequest(request, { databaseHealthy: () => true, log: undefined }))(requestWith({ 'x-request-id': ID }));
    expect(response.headers.get('x-request-id')).toBe(ID);
  });

  it('the context follows await, promise chains, timers and Promise.all, and 60 concurrent requests never share an id or leak a record', async () => {
    const seen = new Map<string, string[]>();
    const handler = obs('GET', '/api/x', async (request: Request) => {
      const mine = request.headers.get('x-request-id') as string;
      const observe = (): void => void (seen.get(mine) ?? seen.set(mine, []).get(mine))?.push(currentRequestId() as string);
      observe();
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 15));
      observe();
      await Promise.all([Promise.resolve().then(observe), new Promise<void>((resolve) => setTimeout(() => (observe(), resolve()), Math.random() * 10))]);
      await Promise.resolve().then(() => logger.info('inside', { code: mine.slice(-4) }));
      observe();
      return new Response(null, { status: 204 });
    });
    const ids = Array.from({ length: 60 }, () => mintRequestId());
    await Promise.all(ids.map((id) => handler(requestWith({ 'x-request-id': id }))));
    for (const id of ids) expect(new Set(seen.get(id)), id).toEqual(new Set([id]));
    const all = cap.all();
    const inside = all.filter((r) => r['msg'] === 'inside');
    expect(inside).toHaveLength(60);
    for (const record of inside) expect((record['requestId'] as string).endsWith(record['code'] as string), 'a record carries its own request id').toBe(true);
    const summaries = all.filter((r) => r['msg'] === 'request completed');
    expect(new Set(summaries.map((r) => r['requestId'])).size).toBe(60);
  });

  it('the duration is measured with the monotonic clock: it stays positive when the wall clock jumps backwards', async () => {
    const wall = vi.spyOn(Date, 'now');
    let calls = 0;
    wall.mockImplementation(() => 1_800_000_000_000 - (calls += 1) * 3_600_000);
    await obs('GET', '/api/x', okHandler())(requestWith());
    wall.mockRestore();
    expect(cap.all()[0]?.['durationMs'] as number).toBeGreaterThan(0);
    const source = readFileSync(join(ROOT, 'src/server/log/wrapper.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(source).toMatch(/performance\.now\(\)/);
    expect(source).not.toMatch(/Date\.now|new Date/);
  });

  it('an exception escaping an API handler is logged STRUCTURALLY (name, code, stack frames; its message is omitted) and answered with the ARC-API-2 500 envelope: same id, NO stack in the response', async () => {
    const secret = 'test-only-not-a-secret-session-token-aaaabbbbccccdddd1111';
    const failing = obs('POST', '/api/x', async () => {
      throw new Error(`database exploded for ${secret} at /srv/app/db.ts`);
    });
    const response = await failing(requestWith({ 'x-request-id': ID, cookie: `sc_session=${secret}; theme=dark`, authorization: 'Bearer test-only-not-a-secret-bearer-eeeeffff00001111' }));
    expect(response.status).toBe(500);
    expect(response.headers.get('x-request-id')).toBe(ID);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.clone().text();
    expect(await json(response)).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', requestId: ID } });
    expect(text).not.toMatch(/stack|at \/|exploded|db\.ts|Error:/);
    const all = cap.all();
    const failure = all.find((r) => r['msg'] === 'request handler failed') as Json;
    expect(failure).toMatchObject({ level: 'error', scope: 'request', requestId: ID, name: 'Error' });
    expect(failure['message']).toBe(OMITTED); // the free-form message is never emitted ...
    expect(failure['stack']).toMatch(/^ {4}at /); // ...the stack FRAMES are in the log...
    expect(all.find((r) => r['msg'] === 'request completed')).toMatchObject({ status: 500, outcome: 'server_error', requestId: ID }); // ...and the summary agrees with the response
    const printed = cap.stdout() + cap.stderr();
    expect(printed).not.toContain(secret); // the request's own cookie value is a known secret within its context
    expect(printed).not.toContain('test-only-not-a-secret-bearer-eeeeffff00001111');
    expect(printed).not.toMatch(/database exploded|db\.ts/);
  });

  it('a synchronous throw and a non-Error rejection are handled the same way', async () => {
    const syncThrow = obs('GET', '/api/x', (): Response => {
      throw new TypeError('sync boom');
    });
    const first = syncThrow(requestWith({ 'x-request-id': ID }));
    expect(first).toBeInstanceOf(Response);
    expect((first as Response).status).toBe(500);
    const rejected = await obs('GET', '/api/x', () => Promise.reject('plain string'))(requestWith({ 'x-request-id': ID }));
    expect(rejected.status).toBe(500);
    expect(cap.all().filter((r) => r['msg'] === 'request handler failed')).toHaveLength(2);
  });

  it('an operational handler: debug summary only, the response is untouched (no request id added), an exception is RETHROWN UNCHANGED', async () => {
    const response = new Response('{"status":"ok"}', { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    const returned = await obsOp('GET', '/health', () => response)();
    expect(returned).toBe(response);
    expect(returned.headers.get('x-request-id')).toBeNull();
    expect(cap.all()[0]).toMatchObject({ level: 'debug', msg: 'request completed', route: '/health', status: 200 });
    cap.restore();
    vi.stubEnv('LOG_LEVEL', 'info');
    cap = capture();
    await obsOp('GET', '/health', () => response)();
    expect(cap.all()).toEqual([]); // not visible at info
    const error = new Error('operational failure');
    await expect(obsOp('GET', '/ready', () => Promise.reject(error))()).rejects.toBe(error);
    expect(() => obsOp('GET', '/ready', (): Response => { throw error; })()).toThrow(error);
  });

  it('the wrapper never reads a body, never touches the response headers, and never logs the URL, query, host or a header value', async () => {
    const request = requestWith({ 'x-request-id': ID, 'x-custom': 'header-value-canary', cookie: 'sc_session=cookie-canary-0123456789' }, { method: 'POST', body: '{"password":"body-canary-pw"}' });
    await obs('POST', '/api/x', () => new Response(null, { status: 201 }))(request);
    expect(request.bodyUsed).toBe(false);
    const printed = cap.stdout() + cap.stderr();
    expect(printed).not.toMatch(/header-value-canary|cookie-canary|body-canary|querysecret|localhost|http:\/\//);
  });
});

describe('PART 1 — legacy `defaultLog` lines are re-routed through the logger, never printed raw (ARC-OBS-1)', () => {
  let cap: ReturnType<typeof capture>;
  const ID = `req_${'fedcba9876543210'.repeat(2)}`;
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  it('inside a request the line becomes a `request` record with the CONTEXT id (the id the module generated is not trusted); the old `scope` is renamed lockoutScope', () => {
    const legacy = JSON.stringify({ level: 'warn', msg: 'admin login lockout started', scope: 'client', requestId: 'req_00000000000000000000000000000000', extra: 'dropped', password: 'p' });
    runWithRequestContext(CTX(ID), () => logLegacyLine(legacy));
    const [record] = cap.all();
    expect(record).toMatchObject({ level: 'warn', msg: 'admin login lockout started', scope: 'request', requestId: ID, lockoutScope: 'client' });
    expect(cap.stderr()).not.toContain(legacy);
    expect(cap.stderr()).not.toMatch(/dropped|00000000000000000000000000000000/);
  });

  it('outside a request the line is a `system` record with NO request id (the module-generated id matches no response header, so it is not presented as correlated)', () => {
    logLegacyLine(JSON.stringify({ level: 'error', msg: 'rates request failed', code: 'SERVICE_UNAVAILABLE', requestId: `req_${'1'.repeat(32)}` }));
    const [record] = cap.all();
    expect(record).toMatchObject({ level: 'error', msg: 'rates request failed', scope: 'system', code: 'SERVICE_UNAVAILABLE' });
    expect('requestId' in (record as Json)).toBe(false);
  });

  it('an unparseable or non-object line is replaced by a fixed error record and its content is never printed', () => {
    for (const line of ['not json {{ secret-in-line-canary', '[1,2,3]', '"a string"', 'null', '']) logLegacyLine(line);
    const all = cap.all();
    expect(all).toHaveLength(5);
    for (const record of all) expect(record).toMatchObject({ level: 'error', msg: 'unparseable log line dropped', scope: 'system' });
    expect(cap.stderr()).not.toMatch(/secret-in-line-canary/);
  });

  it('a secret of the request being served inside a legacy message is redacted; an environment variable is not read', () => {
    runWithRequestContext(CTX(ID, ['legacy-line-request-cookie-canary-00112233']), () => logLegacyLine(JSON.stringify({ level: 'error', msg: 'boom legacy-line-request-cookie-canary-00112233', code: 'X' })));
    expect(cap.stderr()).not.toContain('legacy-line-request-cookie-canary-00112233');
    expect(cap.stderr()).toContain(REDACTED);
  });

  it('no application file other than the logger writes to stdout or stderr (one emitter; startup validation and the launcher are the documented exceptions)', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mts)$/.test(entry)) {
          const text = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
          if (/process\.(stdout|stderr)|console\.(log|info|warn|error|debug)/.test(text)) offenders.push(relative(ROOT, path));
        }
      }
    };
    walk(join(ROOT, 'src'));
    expect(offenders.sort()).toEqual(['src/server/config/startup.ts', 'src/server/log/logger.ts']);
  });

  it('no module-level mutable "current request id" exists: the only state is the AsyncLocalStorage', () => {
    const context = readFileSync(join(ROOT, 'src/server/log/context.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(context).not.toMatch(/^\s*(let|var)\s/m);
    expect(context).toMatch(/AsyncLocalStorage/);
    const wrapper = readFileSync(join(ROOT, 'src/server/log/wrapper.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(wrapper.match(/runWithRequestContext\(/g)).toHaveLength(1); // entered only by the shared wrapper
  });
});

describe('PART 1 — src/proxy.ts: the one id owner of what it returns or forwards (ARC-API-5 provenance, ARC-SEC-9 unchanged)', () => {
  const ID = `req_${'a1b2c3d4'.repeat(4)}`;
  let cap: ReturnType<typeof capture>;
  const call = (url: string, headers: Record<string, string> = {}, method = 'GET') => proxy(new NextRequest(url, { method, headers }));
  const forwarded = (response: Response, name: string): string | null => response.headers.get(`x-middleware-request-${name}`);
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  it('TRUST_PROXY not `true` (unset, false, TRUE, 1, yes): a valid inbound id is NEVER adopted; a fresh one is minted and replaced on the forwarded request', () => {
    for (const trust of [undefined, 'false', 'TRUE', 'True', '1', 'yes', '']) {
      if (trust === undefined) vi.stubEnv('TRUST_PROXY', undefined as never);
      else vi.stubEnv('TRUST_PROXY', trust);
      const response = call('http://localhost/api/rates', { 'x-request-id': ID });
      const id = response.headers.get('x-request-id') as string;
      expect(id, String(trust)).toMatch(REQUEST_ID);
      expect(id, String(trust)).not.toBe(ID);
      expect(forwarded(response, 'x-request-id'), String(trust)).toBe(id);
      expect(forwarded(response, 'x-sc-request-id-source'), String(trust)).toBe('proxy');
    }
  });

  it('TRUST_PROXY=true adopts exactly one well-formed inbound id; every other shape is ignored and replaced', () => {
    vi.stubEnv('TRUST_PROXY', 'true');
    const adopted = call('http://localhost/api/rates', { 'x-request-id': ID });
    expect(adopted.headers.get('x-request-id')).toBe(ID);
    expect(forwarded(adopted, 'x-request-id')).toBe(ID);
    expect(forwarded(adopted, 'x-sc-request-id-source')).toBe('ingress');
    const malformed = ['', 'x', ID.toUpperCase(), `REQ_${ID.slice(4)}`, `${ID}0`, ID.slice(0, -1), `req_${'g'.repeat(32)}`, `${ID},${ID}`, `${ID}, ${ID}`, '../../etc/passwd', `${ID}x`];
    for (const bad of malformed) {
      const response = call('http://localhost/api/rates', bad === '' ? {} : { 'x-request-id': bad });
      const id = response.headers.get('x-request-id') as string;
      expect(id, JSON.stringify(bad)).toMatch(REQUEST_ID);
      expect(id, JSON.stringify(bad)).not.toBe(bad.trim());
      expect(forwarded(response, 'x-sc-request-id-source'), JSON.stringify(bad)).toBe('proxy');
    }
    // repeated header lines (joined by the Headers API) are never adopted, even when both are well formed
    const headers = new Headers();
    headers.append('x-request-id', ID);
    headers.append('x-request-id', ID);
    const repeated = proxy(new NextRequest('http://localhost/api/rates', { headers }));
    expect(repeated.headers.get('x-request-id')).not.toBe(ID);
    expect(repeated.headers.get('x-request-id')).toMatch(REQUEST_ID);
  });

  it('a client-sent source marker never survives: it is replaced by the proxy\'s own label', () => {
    vi.stubEnv('TRUST_PROXY', 'false');
    const response = call('http://localhost/api/rates', { 'x-sc-request-id-source': 'ingress' });
    expect(forwarded(response, 'x-sc-request-id-source')).toBe('proxy');
  });

  it('every response the proxy returns carries exactly one id: the forwarded response, the trailing-slash 308 and the undecodable-path 400; ARC-SEC-9 stays complete', () => {
    vi.stubEnv('TRUST_PROXY', 'true');
    for (const [url, status] of [['http://localhost/api/rates', 200], ['http://localhost/calculator', 200], ['http://localhost/nope', 200], ['http://localhost/api/rates/', 308], ['http://localhost/%E0%A4%A', 400]] as const) {
      const response = call(url, { 'x-request-id': ID });
      expect(response.status === 200 ? 200 : response.status, url).toBe(status);
      expect(response.headers.get('x-request-id'), url).toBe(ID);
      for (const name of ['content-security-policy', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'permissions-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy']) {
        expect(response.headers.get(name), `${url} ${name}`).not.toBeNull();
      }
      expect(response.headers.has('strict-transport-security')).toBe(false);
    }
  });

  it('the proxy logs the responses it produces itself (308, 400) with the SAME id as the header, and nothing else: no query, no header value, no body', () => {
    vi.stubEnv('TRUST_PROXY', 'true');
    const redirect = call('http://localhost/api/rates/?token=querycanary', { 'x-request-id': ID, cookie: 'sc_session=cookiecanary0123456789', authorization: 'Bearer test-only-not-a-secret-authcanary' });
    const bad = call('http://localhost/%E0%A4%A', { 'x-request-id': ID });
    const forwardedOnly = call('http://localhost/api/rates', { 'x-request-id': ID });
    expect(forwardedOnly.status).toBe(200);
    const all = cap.all();
    expect(all).toHaveLength(2); // the forwarded response is observed by the route wrapper, not here
    expect(all[0]).toMatchObject({ level: 'info', scope: 'request', requestId: redirect.headers.get('x-request-id'), method: 'GET', path: '/api/rates/', status: 308, outcome: 'redirect', idSource: 'ingress' });
    expect(all[1]).toMatchObject({ level: 'warn', scope: 'request', requestId: bad.headers.get('x-request-id'), status: 400, outcome: 'client_error' });
    expect(all[0]?.['durationMs'] as number).toBeGreaterThan(0);
    expect(cap.stdout() + cap.stderr()).not.toMatch(/querycanary|cookiecanary|authcanary/);
  });

  it('the request id feeds no decision: the forwarded scheme, nonce and security headers are identical with and without an inbound id', () => {
    vi.stubEnv('TRUST_PROXY', 'true');
    const withId = call('http://localhost/api/rates', { 'x-request-id': ID, 'x-forwarded-proto': 'https' });
    const without = call('http://localhost/api/rates', { 'x-forwarded-proto': 'https' });
    expect(forwarded(withId, 'x-forwarded-proto')).toBe('https');
    expect(forwarded(without, 'x-forwarded-proto')).toBe('https');
    for (const name of ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'permissions-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy']) {
      expect(withId.headers.get(name)).toBe(without.headers.get(name));
    }
    const source = readFileSync(join(ROOT, 'src/proxy.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(source.match(/requestId/g)?.length).toBeGreaterThan(0);
    expect(source).not.toMatch(/(session|csrf|cookie|auth|rate)[^\n]*requestId|requestId[^\n]*(session|csrf|cookie|auth|rate)/i);
  });
});

describe('PART 1 — the 308 and the 400 that src/proxy.ts produces protect the secrets of their OWN request in the class F `path` (synthetic values only)', () => {
  const ID = `req_${'a1b2c3d4'.repeat(4)}`;
  const PREFIX = 'test-only-not-a-secret-';
  const SECURITY_HEADERS = ['content-security-policy', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'permissions-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy'];
  let cap: ReturnType<typeof capture>;
  const call = (url: string, headers: Record<string, string> = {}): Response => proxy(new NextRequest(url, { headers }));
  const text = (): string => cap.stdout() + cap.stderr();
  /** Independent reference of the span replacement (ARC-OBS-2 / E4): every maximal run of characters covered by any occurrence of any needle becomes ONE marker. */
  const reference = (input: string, needles: readonly string[]): string => {
    const covered = new Array<boolean>(input.length).fill(false);
    for (const needle of needles) {
      if (needle.trim() === '') continue;
      for (let i = 0; i + needle.length <= input.length; i += 1) {
        if (input.startsWith(needle, i)) for (let k = i; k < i + needle.length; k += 1) covered[k] = true;
      }
    }
    let out = '';
    for (let i = 0; i < input.length; ) {
      if (covered[i]) {
        while (i < input.length && covered[i]) i += 1;
        out += REDACTED;
      } else out += input[i++];
    }
    return out;
  };
  const cut = (value: string): string => (value.length > 4000 ? `${value.slice(0, 4000)}…[truncated]` : value);
  /** The one record of one proxy-produced response, with the facts every case shares: emitted once, correlated, class P intact. */
  const onlyRecord = (response: Response, status: number): Record<string, unknown> => {
    const all = cap.all();
    expect(all).toHaveLength(1);
    const record = all[0] as Record<string, unknown>;
    expect(response.status).toBe(status);
    expect(record).toMatchObject({ scope: 'request', requestId: response.headers.get('x-request-id'), method: 'GET', status, outcome: status === 400 ? 'client_error' : 'redirect', level: status === 400 ? 'warn' : 'info' });
    expect(record['requestId']).toMatch(REQUEST_ID);
    expect(record['durationMs'] as number).toBeGreaterThan(0);
    return record;
  };
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    vi.stubEnv('COOKIE_SECRET', undefined);
    vi.stubEnv('ELTOQUE_API_TOKEN', undefined);
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  const P308 = '/api/rates/';
  const P400 = '/%E0%A4%A';

  it('1 and 4: a request with no matching secret keeps its exact path in the 308 and in the 400 (nothing is over-redacted), and the record is emitted', () => {
    const redirect = call(`http://localhost${P308}`, { cookie: 'sc_session=unrelatedvalue1', authorization: 'Bearer unrelated1' });
    expect(onlyRecord(redirect, 308)).toMatchObject({ path: P308, msg: 'request redirected: trailing slash', idSource: 'proxy' });
    cap.restore();
    cap = capture();
    const bad = call(`http://localhost${P400}`, { cookie: 'sc_session=unrelatedvalue1' });
    expect(onlyRecord(bad, 400)).toMatchObject({ path: P400, msg: 'request rejected: undecodable path', idSource: 'proxy' });
  });

  it('2 and 3: a 308 whose Cookie value, Authorization credential or whole Authorization value equals its own path is logged with the path replaced', () => {
    for (const headers of [
      { cookie: `sc_session=${P308}` },
      { cookie: `other=1; sc_session=${P308}; last=2` },
      { authorization: `Bearer ${P308}` },
      { authorization: P308 },
    ] as Array<Record<string, string>>) {
      cap.restore();
      cap = capture();
      const response = call(`http://localhost${P308}`, headers);
      const record = onlyRecord(response, 308);
      expect(record['path'], JSON.stringify(headers)).toBe(REDACTED);
      expect(text(), JSON.stringify(headers)).not.toContain(P308);
    }
  });

  it('5 and 6: a 400 whose Cookie value, Authorization credential or whole Authorization value equals its own undecodable path is logged with the path replaced', () => {
    for (const headers of [
      { cookie: `sc_session=${P400}` },
      { cookie: `other=1; sc_session=${P400}; last=2` },
      { authorization: `Bearer ${P400}` },
      { authorization: P400 },
    ] as Array<Record<string, string>>) {
      cap.restore();
      cap = capture();
      const response = call(`http://localhost${P400}`, headers);
      const record = onlyRecord(response, 400);
      expect(record['path'], JSON.stringify(headers)).toBe(REDACTED);
      expect(text(), JSON.stringify(headers)).not.toContain(P400);
    }
  });

  it('7: a ONE-character request secret is protected in both records, even when it is a letter of the marker or of a class P word', () => {
    for (const [url, header, path] of [
      ['http://localhost/a/', { cookie: 'k=a' }, '/a/'],
      ['http://localhost/R/', { cookie: 'k=R' }, '/R/'],
      ['http://localhost/info/', { authorization: 'Bearer i' }, '/info/'],
      ['http://localhost/%E0%A4%A', { cookie: 'k=A' }, '/%E0%A4%A'],
    ] as Array<[string, Record<string, string>, string]>) {
      cap.restore();
      cap = capture();
      const status = path.startsWith('/%') ? 400 : 308;
      const record = onlyRecord(call(url, header), status);
      const needle = header['cookie'] !== undefined ? header['cookie'].slice(2) : (header['authorization'] as string).slice(-1);
      expect(record['path'], url).toBe(reference(path, [needle]));
      expect(record['path'], url).not.toBe(path);
      expect(record['outcome']).toBe(status === 400 ? 'client_error' : 'redirect'); // class P untouched although `i` and `e` occur in it
    }
  });

  it('8: several request secrets (cookie values and an Authorization credential) are all replaced in one record', () => {
    const response = call('http://localhost/api/rates/', { cookie: 'a=api; b=rates', authorization: 'Bearer ap' });
    expect(onlyRecord(response, 308)['path']).toBe(reference(P308, ['api', 'rates', 'ap', 'Bearer ap']));
    cap.restore();
    cap = capture();
    const bad = call('http://localhost/%E0%A4%A', { cookie: 'a=%E0; b=A', authorization: 'Bearer %A4' });
    expect(onlyRecord(bad, 400)['path']).toBe(reference(P400, ['%E0', 'A', '%A4', 'Bearer %A4']));
  });

  it('9: overlapping and adjacent matches merge into ONE marker (ARC-OBS-2), in the 308 and in the 400, whatever the header order', () => {
    const cases: Array<[string, Record<string, string>, string[], number]> = [
      ['http://localhost/abcd/', { cookie: 'x=abc; y=bcd' }, ['abc', 'bcd'], 308], // overlapping
      ['http://localhost/abcd/', { cookie: 'x=ab; y=cd' }, ['ab', 'cd'], 308], // adjacent
      ['http://localhost/abcd/', { cookie: 'x=cd; y=ab' }, ['ab', 'cd'], 308], // adjacent, other order
      ['http://localhost/abcd/', { cookie: 'x=bc', authorization: 'Bearer abc' }, ['bc', 'abc', 'Bearer abc'], 308], // nested
      ['http://localhost/%E0%A4%A', { cookie: 'x=%E0; y=%A4' }, ['%E0', '%A4'], 400], // adjacent
      ['http://localhost/%E0%A4%A', { cookie: 'x=%E0%A4; y=A4%A' }, ['%E0%A4', 'A4%A'], 400], // overlapping
    ];
    for (const [url, headers, needles, status] of cases) {
      cap.restore();
      cap = capture();
      const path = new URL(url).pathname;
      const record = onlyRecord(call(url, headers), status);
      expect(record['path'], `${url} ${JSON.stringify(headers)}`).toBe(reference(path, needles));
      expect((record['path'] as string).split(REDACTED).length - 1, `${url} ${JSON.stringify(headers)}`).toBeLessThanOrEqual(1);
    }
  });

  it('configured and request-specific secrets share ONE pass on the path (a configured value that overlaps a cookie value is one marker)', () => {
    vi.stubEnv('COOKIE_SECRET', `${PREFIX}proxycfg0001`);
    const path = `/${PREFIX}proxycfg0001tail/`;
    const record = onlyRecord(call(`http://localhost${path}`, { cookie: 'x=cfg0001tail' }), 308);
    expect(record['path']).toBe(reference(path, [`${PREFIX}proxycfg0001`, 'cfg0001tail']));
    expect(record['path']).toBe(`/${REDACTED}/`);
  });

  it('a secret that STRADDLES the former 200-character cut is replaced whole: no readable prefix of a request secret reaches the record', () => {
    const secret = `${PREFIX}${'s'.repeat(40)}`;
    const long = `/${'p'.repeat(170)}${secret}${'q'.repeat(60)}/`; // the secret begins before character 200 and ends after it
    expect(long.indexOf(secret)).toBeLessThan(200);
    expect(long.indexOf(secret) + secret.length).toBeGreaterThan(200);
    const record = onlyRecord(call(`http://localhost${long}`, { cookie: `k=${secret}` }), 308);
    expect(record['path']).toBe(cut(reference(long, [secret])));
    expect(text()).not.toContain(secret.slice(0, 12));
    // the whole path as the secret, and an undecodable long path as a Cookie value, are replaced entirely
    cap.restore();
    cap = capture();
    expect(onlyRecord(call(`http://localhost${long}`, { cookie: `k=${long}` }), 308)['path']).toBe(REDACTED);
    cap.restore();
    cap = capture();
    const badLong = `/${'%E0%A4%A'.repeat(40)}`;
    expect(onlyRecord(call(`http://localhost${badLong}`, { authorization: `Bearer ${badLong}` }), 400)['path']).toBe(REDACTED);
    expect(text()).not.toContain('%E0%A4%A%E0');
  });

  it('request-id correlation is unchanged: the record, the X-Request-Id header and the established id agree, an id equal to a cookie value stays intact (class P), a minted id is correlated', () => {
    vi.stubEnv('TRUST_PROXY', 'true');
    const ingress = call(`http://localhost${P308}`, { 'x-request-id': ID, cookie: `sc_session=${ID}; other=${P308}` });
    const record = onlyRecord(ingress, 308);
    expect(ingress.headers.get('x-request-id')).toBe(ID);
    expect(record).toMatchObject({ requestId: ID, idSource: 'ingress', scope: 'request', path: REDACTED });
    cap.restore();
    cap = capture();
    vi.stubEnv('TRUST_PROXY', 'false');
    const minted = call(`http://localhost${P400}`, { 'x-request-id': ID, cookie: `sc_session=${P400}` });
    const mintedRecord = onlyRecord(minted, 400);
    expect(minted.headers.get('x-request-id')).not.toBe(ID);
    expect(mintedRecord).toMatchObject({ requestId: minted.headers.get('x-request-id'), idSource: 'proxy', path: REDACTED });
  });

  it('11 and 12: the redirect semantics, the 400 body and every ARC-SEC-9 header are unchanged by the protection, and the record carries nothing but the allowlisted fields', () => {
    const redirect = call('http://localhost/api/rates/?token=querycanary', { cookie: `sc_session=${P308}`, authorization: `Bearer ${P308}` });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('location')).toBe('http://localhost/api/rates?token=querycanary');
    for (const name of SECURITY_HEADERS) expect(redirect.headers.get(name), name).not.toBeNull();
    expect(redirect.headers.get('content-security-policy')).toMatch(/^default-src 'self'; script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
    expect(redirect.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(redirect.headers.has('strict-transport-security')).toBe(false);
    const bad = call(`http://localhost${P400}`, { cookie: `sc_session=${P400}` });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(bad.headers.get('cache-control')).toBe('no-store');
    for (const name of SECURITY_HEADERS) expect(bad.headers.get(name), name).not.toBeNull();
    const all = cap.all();
    expect(all).toHaveLength(2);
    for (const record of all) {
      expect(Object.keys(record).sort()).toEqual(['durationMs', 'idSource', 'level', 'method', 'msg', 'outcome', 'path', 'requestId', 'scope', 'status', 'ts']);
      expect(record['path']).toBe(REDACTED);
    }
    expect(text()).not.toMatch(/querycanary/);
  });

  it('the forwarded response is not logged by the proxy and no request secret needs protecting there (the route wrapper owns that record)', () => {
    const forwardedResponse = call('http://localhost/api/rates', { cookie: `sc_session=${P308}` });
    expect(forwardedResponse.status).toBe(200);
    expect(cap.all()).toHaveLength(0);
  });
});

describe('PART 1 — the framework request-error hook `onRequestError` (ARC-OBS-1; U-1 is proven against the production build in PART 2)', () => {
  const ID = `req_${'0f1e2d3c'.repeat(4)}`;
  let cap: ReturnType<typeof capture>;
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
    vi.unstubAllEnvs();
  });

  it('with exactly one valid forwarded id the record is `request` scope with that id, the route TEMPLATE, name, frames and an omitted message; never the raw URL', async () => {
    const error = new Error('render failed for hook-request-cookie-canary-99887766554433');
    await onRequestError(error, { path: '/products/abc?token=querycanary', method: 'GET', headers: { 'x-request-id': ID, cookie: 'sc_session=hook-request-cookie-canary-99887766554433', host: 'h' } }, { routerKind: 'App Router', routePath: '/products/[id]/page', routeType: 'render', renderSource: 'react-server-components' });
    const [record] = cap.all();
    expect(record).toMatchObject({ level: 'error', msg: 'framework request error', scope: 'request', requestId: ID, method: 'GET', route: '/products/[id]/page', routerKind: 'App Router', routeType: 'render', name: 'Error', message: OMITTED });
    expect(record?.['stack']).toMatch(/^ {4}at /);
    expect('correlated' in (record as Json)).toBe(false);
    const printed = cap.stdout() + cap.stderr();
    expect(printed).not.toMatch(/querycanary|hook-request-cookie-canary|render failed/);
    expect(printed).not.toContain('/products/abc');
  });

  describe('— a request cookie value inside framework error text never reaches the log (reproduces the review finding)', () => {
    const COOKIE = 'test-only-not-a-secret-framework-cookie-canary-0011223344';
    const context = { routerKind: 'App Router', routePath: '/x/page', routeType: 'render' };
    const cookieRequest = (cookie: string, id = ID) => ({ path: '/x', method: 'GET', headers: { 'x-request-id': id, cookie, host: 'h' } as Record<string, string | string[] | undefined> });

    it('canary in Error.message: the review reproduction (logFrameworkRequestError with the cookie value as the message) prints no cookie value', async () => {
      await onRequestError(new Error(COOKIE), cookieRequest(`sc_session=${COOKIE}`), context);
      await onRequestError(new Error(`Failed to render with cookie: sc_session=${COOKIE}; theme=dark`), cookieRequest(`sc_session=${COOKIE}; theme=dark`), context);
      const printed = cap.stdout() + cap.stderr();
      expect(printed).not.toContain(COOKIE);
      expect(cap.all()).toHaveLength(2);
      for (const record of cap.all()) expect(record).toMatchObject({ scope: 'request', requestId: ID, message: OMITTED, route: '/x/page' });
    });

    it('canary in Error.stack and in a nested cause (Error, string and object causes)', async () => {
      const error = new Error('outer', { cause: new Error(`inner ${COOKIE}`, { cause: `string cause ${COOKIE}` }) });
      error.stack = `Error: outer\n    at one (/srv/app/a.ts:1:1)\ncookie: sc_session=${COOKIE}\n    at two (/srv/app/b.ts:2:2)`;
      await onRequestError(error, cookieRequest(`sc_session=${COOKIE}`), context);
      await onRequestError(new Error('o', { cause: { headers: { cookie: COOKIE }, detail: COOKIE } }), cookieRequest(`sc_session=${COOKIE}`), context);
      await onRequestError(new Error('o', { cause: `plain ${COOKIE}` }), cookieRequest(`sc_session=${COOKIE}`), context);
      const printed = cap.stdout() + cap.stderr();
      expect(printed).not.toContain(COOKIE);
      const [first, second, third] = cap.all();
      expect(first?.['stack']).toBe('    at one (/srv/app/a.ts:1:1)\n    at two (/srv/app/b.ts:2:2)');
      expect((first?.['cause'] as Json)).toMatchObject({ name: 'Error', message: OMITTED, cause: OMITTED });
      expect(second?.['cause']).toBe(OMITTED);
      expect(third?.['cause']).toBe(OMITTED);
    });

    it('several cookies, special characters, URL-encoded and JSON-escaped forms, an Authorization credential and array-valued headers', async () => {
      const values = [`${COOKIE}-one`, `${COOKIE} two/+=&;%`, `${COOKIE}"three\\`];
      const cookie = `a=${values[0]}; b=${encodeURIComponent(values[1] as string)}; c=${encodeURIComponent(values[2] as string)}`;
      const bearer = 'test-only-not-a-secret-framework-bearer-canary-5566778899';
      for (const value of values) {
        const error = new Error(`${value} | ${encodeURIComponent(value)} | ${JSON.stringify(value)} | ${bearer}`);
        error.stack = `Error: ${error.message}\n    at fn (/srv/${encodeURIComponent(value)}/f.ts:1:1)\n    at ok (/srv/app/f.ts:2:2)`;
        await onRequestError(error, { path: '/x', method: 'GET', headers: { 'x-request-id': ID, Cookie: [cookie], Authorization: `Bearer ${bearer}` } }, context);
      }
      const printed = cap.stdout() + cap.stderr();
      for (const value of values) for (const form of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) expect(printed, form).not.toContain(form);
      expect(printed).not.toContain(bearer);
      expect(cap.all()).toHaveLength(3);
    });

    it('concurrent requests with different cookies keep their own id, and neither cookie appears in any record', async () => {
      const ids = Array.from({ length: 24 }, (_, i) => `req_${i.toString(16).padStart(2, '0').repeat(16)}`);
      const cookies = ids.map((_, i) => `test-only-not-a-secret-concurrent-cookie-${String(i).padStart(2, '0')}-abcdef0123456789`);
      await Promise.all(ids.map(async (id, i) => {
        await Promise.resolve();
        await onRequestError(new Error(`failed ${cookies[i]} and the neighbour ${cookies[(i + 1) % cookies.length]}`), cookieRequest(`sc_session=${cookies[i]}`, id), context);
      }));
      const printed = cap.stdout() + cap.stderr();
      for (const value of cookies) expect(printed).not.toContain(value);
      expect(cap.all().map((record) => record['requestId']).sort()).toEqual([...ids].sort());
    });

    it('the request id correlation survives the omission: same single id, level, message marker and route metadata; an unobservable id stays an uncorrelated system record', async () => {
      await onRequestError(new Error(COOKIE), cookieRequest(`sc_session=${COOKIE}`), context);
      await onRequestError(new Error(COOKIE), { path: '/x', method: 'GET', headers: { cookie: `sc_session=${COOKIE}` } }, context);
      const [correlated, uncorrelated] = cap.all();
      expect(correlated).toMatchObject({ level: 'error', msg: 'framework request error', scope: 'request', requestId: ID, method: 'GET', route: '/x/page', routeType: 'render' });
      expect(uncorrelated).toMatchObject({ level: 'error', scope: 'system', correlated: false, message: OMITTED });
      expect('requestId' in (uncorrelated as Json)).toBe(false);
      expect(cap.stdout() + cap.stderr()).not.toContain(COOKIE);
    });
  });

  it('without an observable id the id is NEVER invented, regenerated or copied from a client value: an uncorrelated `system` record (correlated: false)', async () => {
    const cases: Array<Record<string, string | string[] | undefined>> = [{}, { 'x-request-id': undefined }, { 'x-request-id': 'garbage' }, { 'x-request-id': ID.toUpperCase() }, { 'x-request-id': [ID, ID] }, { 'x-request-id': `${ID}, ${ID}` }, { 'X-Request-Id': ID }];
    for (const headers of cases) {
      cap.restore();
      cap = capture();
      await onRequestError(new Error('x'), { path: '/x', method: 'GET', headers }, { routerKind: 'App Router', routePath: '/x/page', routeType: 'render' });
      const [record] = cap.all();
      expect(record, JSON.stringify(headers)).toMatchObject({ scope: 'system', correlated: false, msg: 'framework request error (request id not observable)' });
      expect('requestId' in (record as Json), JSON.stringify(headers)).toBe(false);
    }
  });

  it('a non-Error value, a missing request and the Edge runtime are handled: the hook never throws and logs nothing on Edge', async () => {
    await expect(onRequestError('just a string', { headers: { 'x-request-id': ID } }, {})).resolves.toBeUndefined();
    await expect(onRequestError(undefined, undefined as never, undefined as never)).resolves.toBeUndefined();
    expect(cap.all().length).toBeGreaterThanOrEqual(1);
    cap.restore();
    cap = capture();
    vi.stubEnv('NEXT_RUNTIME', 'edge');
    await expect(onRequestError(new Error('edge'), { headers: { 'x-request-id': ID } }, {})).resolves.toBeUndefined();
    expect(cap.all()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* PART 2 — the REAL production build, direct run (no ingress), over raw sockets                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface App {
  readonly port: number;
  readonly run: ProductionServer;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly text: () => string;
  readonly records: () => Json[];
  readonly get: (target: string, headers?: readonly string[], method?: string, body?: string) => Promise<RawResponse>;
  readonly stop: () => Promise<void>;
}

/**
 * The production server of this repository (the image's `node server.js`) with an explicit environment. `ProductionServer.start` fixes the
 * environment, so the harness is used only through `prepare()` (import only) and the server is spawned here with the variables a test needs.
 * A `undefined` value removes the variable.
 */
async function startApp(env: Record<string, string | undefined> = {}): Promise<App> {
  const run = await ProductionServer.prepare();
  const port = await freePort();
  const merged: Record<string, string | undefined> = {
    PATH: process.env['PATH'], HOME: run.dir, PORT: String(port), HOSTNAME: '127.0.0.1', DATA_DIR: run.dataDir, RATE_PROVIDER: 'mock', COOKIE_SECRET: run.secret,
    TRUST_PROXY: 'false', LOG_LEVEL: 'info', ADS_ENABLED: 'false', NEXT_TELEMETRY_DISABLED: '1', ...env,
  };
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) if (value !== undefined) clean[key] = value;
  const child = spawn(process.execPath, ['server.js'], { cwd: run.appDir, env: clean as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const out: string[] = [];
  const err: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => err.push(chunk.toString()));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${out.join('')}${err.join('')}`);
    try {
      if ((await rawRequest(port, 'GET /health HTTP/1.1')).status === 200) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error('server did not become ready');
    await sleep(200);
  }
  return {
    port,
    run,
    stdout: () => out.join(''),
    stderr: () => err.join(''),
    text: () => out.join('') + err.join(''),
    records: () => records(out.join('') + err.join('')),
    get: (target, headers = [], method = 'GET', body) => rawRequest(port, `${method} ${target} HTTP/1.1`, headers, body === undefined ? {} : { body }),
    stop: async () => {
      if (child.exitCode === null) {
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 5000);
        });
      }
      await run.stop();
    },
  };
}

/** Waits (the child's pipes are asynchronous) until a record satisfying the predicate is logged. */
async function recordWhere(app: Pick<App, 'records'>, predicate: (record: Json) => boolean, timeoutMs = 8000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = app.records().find(predicate);
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`no matching record; log was:\n${app.records().map((r) => JSON.stringify(r)).join('\n').slice(-4000)}`);
    await sleep(50);
  }
}

const idOf = (response: RawResponse): string => {
  const values = headerValues(response, 'x-request-id');
  expect(values, `${response.statusLine}: exactly one X-Request-Id value`).toHaveLength(1);
  expect(values[0], 'the value is a valid request id').toMatch(REQUEST_ID);
  return values[0] as string;
};

const everything = (response: RawResponse): string => `${response.statusLine}\n${response.headers.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${response.body}`;

/** The seven fields of the schema plus the allowlist; `requestId` exactly when the scope is `request` (ARC-OBS-1). */
function schemaProblems(record: Json): string[] {
  const problems: string[] = [];
  const allowed = new Set(['ts', 'level', 'msg', 'scope', 'requestId', ...ALLOWED_FIELDS]);
  for (const key of Object.keys(record)) if (!allowed.has(key)) problems.push(`unexpected field ${key}`);
  if (typeof record['ts'] !== 'string' || new Date(record['ts']).toISOString() !== record['ts']) problems.push('ts');
  if (!['error', 'warn', 'info', 'debug'].includes(record['level'] as string)) problems.push('level');
  if (typeof record['msg'] !== 'string') problems.push('msg');
  if (record['scope'] === 'request') {
    if (!isRequestId(record['requestId'])) problems.push('request scope without a valid requestId');
  } else if (record['scope'] === 'system') {
    if ('requestId' in record) problems.push('system scope with a requestId');
  } else problems.push('scope');
  return problems;
}

describe('PART 2 — production build, direct run, TRUST_PROXY=false, LOG_LEVEL=debug (U-2 direct, U-4, Evidence 1,2,6,8,9,12,13)', () => {
  let app: App;
  beforeAll(async () => {
    app = await startApp({ LOG_LEVEL: 'debug' });
  }, 900_000);
  afterAll(async () => {
    await app?.stop();
  });

  it('U-4: the production build with the proxy importing and calling the shared emitter builds, starts and emits (records exist and parse)', async () => {
    const response = await app.get('/api/rates/');
    expect(response.status).toBe(308);
    const record = await recordWhere(app, (r) => r['requestId'] === idOf(response));
    expect(record).toMatchObject({ msg: 'request redirected: trailing slash', status: 308, idSource: 'proxy' });
  });

  it('U-2 / Evidence 6,13: every application response class carries EXACTLY ONE valid id (proxy + handler + wrapper set it, one value results) and the id equals the log id', async () => {
    const rows: Array<[string, string, string[], string, string | null]> = [
      // [label, method, target, headers..., matching log msg]
      ['API handler 200', 'GET', ['/api/rates'], '', 'request completed'],
      ['API handler 200 session', 'GET', ['/api/session'], '', 'request completed'],
      ['API 405 (method guard)', 'POST', ['/api/rates'], '', 'request completed'],
      ['API 404 (admin disabled)', 'GET', ['/api/admin/rates'], '', 'request completed'],
      ['API 404 envelope', 'GET', ['/api/ads'], '', 'request completed'],
      ['operational /health', 'GET', ['/health'], '', 'request completed'],
      ['operational /ready', 'GET', ['/ready'], '', 'request completed'],
      ['operational /version', 'GET', ['/version'], '', 'request completed'],
      ['operational 405', 'POST', ['/health'], '', 'request completed'],
      ['proxy 308', 'GET', ['/api/rates/'], '', 'request redirected: trailing slash'],
      ['proxy 400', 'GET', ['/products/%E0%A4%A'], '', 'request rejected: undecodable path'],
      ['HTML page', 'GET', ['/'], '', null],
      ['HTML page /calculator', 'GET', ['/calculator'], '', null],
      ['dynamic 404', 'GET', ['/nope'], '', null],
      ['favicon 404 (HTML)', 'GET', ['/favicon.ico'], '', null],
    ];
    for (const [label, method, [target], , msg] of rows) {
      const response = await app.get(target as string, [], method);
      const id = idOf(response);
      expect(arcSec9Problems(response), label).toEqual([]);
      if (msg !== null) {
        const record = await recordWhere(app, (r) => r['requestId'] === id && r['msg'] === msg);
        expect(record['status'], label).toBe(response.status);
        expect(record['level'], label).toBe(label.startsWith('operational') && msg === 'request completed' ? 'debug' : response.status >= 400 ? 'warn' : 'info');
      }
    }
  });

  it('Evidence 6: for API errors the header, the envelope `error.requestId` and the log record are ONE id', async () => {
    for (const [method, target] of [['POST', '/api/rates'], ['GET', '/api/admin/metrics'], ['DELETE', '/api/session'], ['GET', '/api/ads']] as const) {
      const response = await app.get(target, [], method);
      const id = idOf(response);
      if (response.body.startsWith('{')) expect((JSON.parse(response.body) as { error?: { requestId?: string } }).error?.requestId, `${method} ${target}`).toBe(id);
      const summary = await recordWhere(app, (r) => r['requestId'] === id && r['msg'] === 'request completed');
      expect(summary).toMatchObject({ status: response.status, method, scope: 'request' });
    }
  });

  it('Evidence 12: the operational endpoints keep status, body (byte for byte), content type, no-store and their 405s, and gain exactly one valid id', async () => {
    const health = await app.get('/health');
    expect(health.status).toBe(200);
    expect(health.body).toBe('{"status":"ok"}');
    const ready = await app.get('/ready');
    expect(ready.status).toBe(200);
    expect(JSON.parse(ready.body)).toMatchObject({ status: 'ready' });
    const version = await app.get('/version');
    expect(version.status).toBe(200);
    expect(JSON.parse(version.body)).toHaveProperty('name', 'sacacuenta');
    for (const response of [health, ready, version]) {
      expect(headerValues(response, 'content-type')).toEqual(['application/json']);
      expect(headerValues(response, 'cache-control')).toEqual(['no-store']);
      expect(headerValues(response, 'set-cookie')).toEqual([]);
      idOf(response);
    }
    for (const path of ['/health', '/ready', '/version']) {
      for (const method of ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const response = await app.get(path, [], method);
        expect(response.status, `${method} ${path}`).toBe(405);
        expect(headerValues(response, 'allow'), `${method} ${path}`).toEqual(['GET']);
        expect(headerValues(response, 'cache-control'), `${method} ${path}`).toEqual(['no-store']);
        expect(response.body, `${method} ${path}`).toBe('');
        idOf(response);
      }
    }
  });

  it('Evidence 2: every log line the application logger printed parses as JSON and matches the documented schema', async () => {
    await app.get('/api/rates');
    await app.get('/nope');
    const lines = app.text().split('\n').filter((line) => line.startsWith('{'));
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      const record = JSON.parse(line) as Json;
      expect(schemaProblems(record), line).toEqual([]);
    }
    // stream assignment: error/warn on stderr, info/debug on stdout
    for (const record of records(app.stderr())) expect(['error', 'warn']).toContain(record['level']);
    for (const record of records(app.stdout())) expect(['info', 'debug']).toContain(record['level']);
  });

  it('Evidence 8: the summary status equals the response status for 2xx, 3xx, 4xx and 5xx', async () => {
    const cases: Array<[string, string, number]> = [['GET', '/api/rates', 200], ['GET', '/api/rates/', 308], ['GET', '/api/ads', 404], ['POST', '/api/rates', 405], ['GET', '/%E0%A4%A', 400]];
    for (const [method, target, status] of cases) {
      const response = await app.get(target, [], method);
      expect(response.status).toBe(status);
      const record = await recordWhere(app, (r) => r['requestId'] === idOf(response));
      expect(record['status']).toBe(status);
    }
    const broken = await startApp({ DATA_DIR: '/proc/sacacuenta-no-such-dir/x', LOG_LEVEL: 'debug' });
    try {
      const response = await broken.get('/api/rates');
      expect(response.status).toBe(503);
      const id = idOf(response);
      expect((JSON.parse(response.body) as { error: { requestId: string; code: string } }).error).toMatchObject({ requestId: id, code: 'SERVICE_UNAVAILABLE' });
      const summary = await recordWhere(broken, (r) => r['requestId'] === id && r['msg'] === 'request completed');
      expect(summary).toMatchObject({ status: 503, level: 'error', outcome: 'server_error' });
      // the rerouted legacy failure line carries the SAME id (one id for the request), and no stack/cause/path reaches the response
      const failure = await recordWhere(broken, (r) => r['requestId'] === id && r['msg'] === 'rates request failed');
      expect(failure).toMatchObject({ level: 'error', code: 'SERVICE_UNAVAILABLE', scope: 'request' });
      expect(response.body).not.toMatch(/stack|\/proc|node_modules|at /);
      // startup: the migration-skipped line is a `system` record
      const startup = broken.records().find((r) => r['msg'] === 'startup migrations skipped: database unavailable');
      expect(startup).toMatchObject({ level: 'error', scope: 'system', code: 'DATA_DIR_UNUSABLE' });
      expect('requestId' in (startup as Json)).toBe(false);
    } finally {
      await broken.stop();
    }
  });

  it('Evidence 9: durationMs is a positive number in every summary', async () => {
    await app.get('/api/rates');
    const summaries = app.records().filter((r) => r['msg'] === 'request completed');
    expect(summaries.length).toBeGreaterThan(3);
    for (const record of summaries) expect(record['durationMs'] as number).toBeGreaterThan(0);
  });

  it('Evidence 5 (TRUST_PROXY=false): forged ids of every shape are never adopted: the response id differs and the forged value never appears in a log record', async () => {
    const valid = `req_${'deadbeef'.repeat(4)}`;
    const forgeries: Array<[string, string[]]> = [
      ['valid shape', [`X-Request-Id: ${valid}`]],
      ['upper-case', [`X-Request-Id: ${valid.toUpperCase()}`]],
      ['malformed', ['X-Request-Id: not-an-id']],
      ['empty', ['X-Request-Id:']],
      ['repeated lines', [`X-Request-Id: ${valid}`, `X-Request-Id: ${valid}`]],
      ['case-variant name', [`x-REQUEST-id: ${valid}`]],
      ['with log injection', ['X-Request-Id: req_x","msg":"FORGED']],
    ];
    for (const [label, headers] of forgeries) {
      const response = await app.get('/api/rates', headers);
      const id = idOf(response);
      expect(id, label).not.toBe(valid);
      const summary = await recordWhere(app, (r) => r['requestId'] === id && r['msg'] === 'request completed');
      expect(summary['idSource'], label).toBe('proxy');
    }
    expect(app.text()).not.toContain(valid);
    expect(app.text()).not.toContain('FORGED');
  });

  it('Evidence 7: 60 concurrent requests across routes never share an id; each id has exactly one summary with its own route and status', async () => {
    const targets: Array<[string, string, string]> = [['GET', '/api/rates', '/api/rates'], ['GET', '/api/session', '/api/session'], ['GET', '/health', '/health'], ['POST', '/api/rates', '/api/rates'], ['GET', '/api/ads', '/api/ads'], ['GET', '/api/admin/rates', '/api/admin/rates']];
    const jobs = Array.from({ length: 60 }, (_, index) => targets[index % targets.length] as [string, string, string]);
    const responses = await Promise.all(jobs.map(([method, target]) => app.get(target, [], method)));
    const ids = responses.map(idOf);
    expect(new Set(ids).size).toBe(60);
    for (const [index, id] of ids.entries()) {
      const [method, , route] = jobs[index] as [string, string, string];
      await recordWhere(app, (r) => r['requestId'] === id && r['msg'] === 'request completed');
      const mine = app.records().filter((r) => r['requestId'] === id && r['msg'] === 'request completed');
      expect(mine, id).toHaveLength(1);
      expect(mine[0], id).toMatchObject({ method, route, status: (responses[index] as RawResponse).status });
    }
  });

  it('U-1 (direct): a REAL failing request (RSC with a malformed router-state header -> Next.js 500) reaches onRequestError with the authoritative id: response header, hook record and the redacted stack agree; the response body has no stack', async () => {
    const secret = 'test-only-not-a-secret-u1-session-cookie-5566778899';
    const headers = ['RSC: 1', 'Next-Router-State-Tree: %%%not-json', 'Accept: text/x-component', `Cookie: sc_session=${secret}`, `X-Request-Id: req_${'0'.repeat(32)}`];
    const first = await app.get('/calculator', headers);
    expect(first.status).toBe(307); // Next computes the _rsc cache-busting parameter first
    const location = headerValues(first, 'location')[0] as string;
    const response = await app.get(location, headers);
    expect(response.status).toBe(500);
    const id = idOf(response);
    expect(id).not.toBe(`req_${'0'.repeat(32)}`);
    const record = await recordWhere(app, (r) => r['msg'] === 'framework request error' && r['requestId'] === id);
    expect(record).toMatchObject({ level: 'error', scope: 'request', route: '/calculator/page', routerKind: 'App Router', routeType: 'render', name: 'Error' });
    expect(record['message']).toBe(OMITTED); // free-form framework error text is never emitted; the record keeps name, route metadata and frames
    expect(record['stack']).toEqual(expect.stringMatching(/^ {4}at /));
    expect(JSON.stringify(record)).not.toContain('router state header');
    expect('correlated' in record).toBe(false);
    expect(response.body).toBe('Internal Server Error');
    expect(response.body).not.toMatch(/stack|Error:|at |node_modules/);
    expect(app.text()).not.toContain(secret);
    expect(app.text()).not.toContain(`req_${'0'.repeat(32)}`);
  });

  it('Evidence 13 (direct run): the enumerated residual — classes N, A, M, P and the proxy-excluded static resources — carries NO id, asserted exactly; it is not conformant', async () => {
    const residual: Array<[string, RawResponse]> = [
      ['class N //products', await app.get('//products')],
      ['class N backslash', await app.get('/\\products')],
      ['class A absolute-form', await rawRequest(app.port, 'GET http://evil.example//x HTTP/1.1')],
      ['class M TRACE', await rawRequest(app.port, 'TRACE / HTTP/1.1')],
      ['class M OPTIONS *', await rawRequest(app.port, 'OPTIONS * HTTP/1.1')],
      ['class P no Host', await rawRequest(app.port, 'GET / HTTP/1.1', [], { hostHeader: false })],
      ['class P bad Content-Length', await rawRequest(app.port, 'POST /api/products HTTP/1.1', ['Content-Length: abc'])],
      ['class P 20 KB header', await rawRequest(app.port, 'GET / HTTP/1.1', [`X-Big: ${'a'.repeat(20_000)}`])],
      ['static asset', await app.get('/_next/static/chunks/nope.js')],
      ['image endpoint', await app.get('/_next/image?url=%2Fx&w=64&q=75')],
    ];
    for (const [label, response] of residual) expect(headerValues(response, 'x-request-id'), label).toEqual([]);
  });
});

describe('PART 2 — production build, direct run, TRUST_PROXY=true without an ingress (adoption is a deployment property, not proof)', () => {
  let app: App;
  beforeAll(async () => {
    app = await startApp({ TRUST_PROXY: 'true', LOG_LEVEL: 'info' });
  }, 900_000);
  afterAll(async () => {
    await app?.stop();
  });

  it('Evidence 4/5: a well-formed single id is adopted as a label (idSource ingress) and used by header, envelope and log; every other shape is replaced by a fresh id', async () => {
    const valid = `req_${'0a1b2c3d'.repeat(4)}`;
    const adopted = await app.get('/api/rates', [`X-Request-Id: ${valid}`]);
    expect(idOf(adopted)).toBe(valid);
    expect(await recordWhere(app, (r) => r['requestId'] === valid && r['msg'] === 'request completed')).toMatchObject({ idSource: 'ingress', status: 200 });
    const envelope = await app.get('/api/rates', [`X-Request-Id: ${valid}`], 'POST');
    expect(idOf(envelope)).toBe(valid);
    expect((JSON.parse(envelope.body) as { error: { requestId: string } }).error.requestId).toBe(valid);
    const rejected: Array<[string, string[]]> = [
      ['upper-case', [`X-Request-Id: ${valid.toUpperCase()}`]],
      ['too short', [`X-Request-Id: ${valid.slice(0, -1)}`]],
      ['too long', [`X-Request-Id: ${valid}0`]],
      ['malformed', ['X-Request-Id: nope']],
      ['repeated lines', [`X-Request-Id: ${valid}`, `X-Request-Id: ${valid}`]],
      ['comma joined', [`X-Request-Id: ${valid}, ${valid}`]],
    ];
    for (const [label, headers] of rejected) {
      const response = await app.get('/api/rates', headers);
      const id = idOf(response);
      expect(id, label).not.toBe(valid);
      expect((await recordWhere(app, (r) => r['requestId'] === id && r['msg'] === 'request completed'))['idSource'], label).toBe('proxy');
    }
  });

  it('the id decides nothing: an adopted id does not change the status, body, cookies or ARC-SEC-9 set of a response', async () => {
    const plain = await app.get('/api/session');
    const labelled = await app.get('/api/session', [`X-Request-Id: req_${'1'.repeat(32)}`]);
    expect(labelled.status).toBe(plain.status);
    expect(labelled.body).toBe(plain.body);
    expect(headerValues(labelled, 'content-type')).toEqual(headerValues(plain, 'content-type'));
    expect(headerValues(labelled, 'set-cookie').length).toBe(headerValues(plain, 'set-cookie').length);
    expect(arcSec9Problems(labelled)).toEqual([]);
  });
});

describe('PART 2 — LOG_LEVEL filtering in the real server: every level, and a missing value (Evidence 3)', () => {
  const driveAndCollect = async (level: string | undefined): Promise<string[]> => {
    const app = await startApp({ LOG_LEVEL: level });
    try {
      await app.get('/health'); // debug summary
      await app.get('/api/rates'); // info summary
      await app.get('/api/ads'); // warn summary (404)
      await app.get('/api/rates/'); // proxy 308 -> info
      await app.get('/%E0%A4%A'); // proxy 400 -> warn
      await sleep(700);
      const seen = app.records().filter((r) => r['scope'] === 'request');
      return [...new Set(seen.map((r) => `${r['level'] as string}`))].sort();
    } finally {
      await app.stop();
    }
  };

  it.each([
    ['error', []],
    ['warn', ['warn']],
    ['info', ['info', 'warn']],
    ['debug', ['debug', 'info', 'warn']],
  ] as Array<[string, string[]]>)('LOG_LEVEL=%s emits exactly the levels it enables', async (level, expected) => {
    expect(await driveAndCollect(level)).toEqual(expected);
  });

  it('a MISSING LOG_LEVEL behaves as the configuration default `info`', async () => {
    expect(await driveAndCollect(undefined)).toEqual(['info', 'warn']);
  });
});

describe('PART 2 — canaries: known secrets never reach a captured log or a response (Evidence 10; E-LOG-2; synthetic values only)', () => {
  const C = {
    cookieSecret: 'test-only-not-a-secret-COOKIE_SECRET-canary-aa11bb22cc33dd44ee55',
    eltoque: 'test-only-not-a-secret-ELTOQUE_API_TOKEN-canary-ff66aa77bb88cc99dd00',
    sessionCookie: 'test-only-not-a-secret-session-cookie-canary-0123456789abcdef',
    adminCookie: 'test-only-not-a-secret-admin-cookie-canary-fedcba9876543210',
    bearer: 'test-only-not-a-secret-bearer-canary-1a2b3c4d5e6f7a8b9c0d',
    password: 'test-only-not-a-secret-admin-password-canary-9z8y7x6w5v',
    query: 'test-only-not-a-secret-query-canary-q1w2e3r4t5y6',
    bodySecret: 'test-only-not-a-secret-body-canary-p0o9i8u7y6t5',
    header: 'test-only-not-a-secret-header-canary-h1g2f3d4s5a6',
  };
  let app: App;
  const responses: RawResponse[] = [];
  beforeAll(async () => {
    app = await startApp({ COOKIE_SECRET: C.cookieSecret, ELTOQUE_API_TOKEN: C.eltoque, LOG_LEVEL: 'debug', ADMIN_USERNAME: 'p10t06-admin', ADMIN_ACCESS: 'private', ADMIN_PASSWORD_HASH: testAdminHash('a-different-real-password-for-the-hash') });
  }, 900_000);
  afterAll(async () => {
    await app?.stop();
  });

  it('cookies, Authorization, the admin password input, request bodies, query strings and arbitrary headers never appear in the log or in any response', async () => {
    const origin = `http://127.0.0.1:${app.port}`;
    const cookie = `Cookie: sc_session=${C.sessionCookie}; __Host-sc_admin=${C.adminCookie}; theme=dark`;
    const auth = `Authorization: Bearer ${C.bearer}`;
    const sent: Array<Promise<RawResponse>> = [
      app.get(`/api/rates?token=${C.query}`, [cookie, auth, `X-Custom: ${C.header}`]),
      app.get('/api/session', [cookie, auth]),
      app.get(`/api/products?cursor=${C.query}`, [cookie, auth]),
      app.get('/api/admin/rates', [cookie, auth]),
      app.get('/api/admin/metrics', [cookie, auth]),
      app.get('/api/admin/session', [cookie, auth], 'POST', JSON.stringify({ username: 'p10t06-admin', password: C.password })),
      app.get('/api/admin/session', [cookie, auth, 'Content-Type: application/json', `Origin: ${origin}`, 'Sec-Fetch-Site: same-origin'], 'POST', JSON.stringify({ username: 'p10t06-admin', password: C.password })),
      app.get('/api/products', [cookie, 'Content-Type: application/json', `Origin: ${origin}`, 'Sec-Fetch-Site: same-origin'], 'POST', `{"name":"${C.bodySecret}","password":"${C.bodySecret}"`),
      app.get('/api/products', [cookie, 'Content-Type: application/json', `Origin: ${origin}`, 'Sec-Fetch-Site: same-origin'], 'POST', JSON.stringify({ name: C.bodySecret, password: C.bodySecret })),
      app.get(`/api/rates/?secret=${C.query}`, [cookie, auth]), // proxy 308 (query preserved in the Location, never in a log)
      app.get('/%E0%A4%A', [cookie, auth]), // proxy 400 (configured values sent in the path are exercised by the test below)
      app.get('/nope', [cookie, auth]),
      app.get('/api/rates', [cookie, auth], 'DELETE'),
    ];
    for (const response of await Promise.all(sent)) responses.push(response);
    await sleep(800);
    const log = app.text();
    expect(log.length).toBeGreaterThan(500);
    for (const [name, value] of Object.entries(C)) {
      expect(log, `log must not contain ${name}`).not.toContain(value);
      for (const response of responses) {
        // a 308 echoes the request's own query in `Location` by contract (the client sent it); everything else must not carry any canary
        if (response.status === 308 && name === 'query') continue;
        expect(everything(response), `response must not contain ${name}`).not.toContain(value);
      }
    }
    for (const record of app.records()) expect(schemaProblems(record), JSON.stringify(record)).toEqual([]);
  });

  it('a configured value inside an emitted string (the client-chosen path of a proxy-answered 400 and 308) is replaced by [REDACTED]; the canaries appear in no log line', async () => {
    const rejected = await app.get(`/${C.cookieSecret}/%E0%A4%A`);
    const redirected = await app.get(`/${C.eltoque}/`);
    expect(rejected.status).toBe(400);
    expect(redirected.status).toBe(308);
    const a = await recordWhere(app, (r) => r['requestId'] === idOf(rejected) && r['msg'] === 'request rejected: undecodable path');
    const b = await recordWhere(app, (r) => r['requestId'] === idOf(redirected) && r['msg'] === 'request redirected: trailing slash');
    expect(a).toMatchObject({ scope: 'request', path: `/${REDACTED}/%E0%A4%A`, status: 400 });
    expect(b).toMatchObject({ scope: 'request', path: `/${REDACTED}/`, status: 308 });
    await sleep(500);
    expect(app.text()).not.toContain(C.cookieSecret);
    expect(app.text()).not.toContain(C.eltoque);
    for (const record of app.records()) expect(schemaProblems(record), JSON.stringify(record)).toEqual([]);
  });

  it('Evidence 11: a 5xx has no stack in its body (the stack, where one exists, is in the log with the same id) — a server error through the real handler', async () => {
    const broken = await startApp({ DATA_DIR: '/proc/sacacuenta-canary-no-dir/x', COOKIE_SECRET: C.cookieSecret, LOG_LEVEL: 'debug' });
    try {
      const response = await broken.get('/api/session', [`Cookie: sc_session=${C.sessionCookie}`]);
      expect([500, 503]).toContain(response.status);
      expect(response.body).not.toMatch(/stack|\bat \w|node_modules|\/proc|\/var\/|\.ts:|\.js:/);
      const id = idOf(response);
      await recordWhere(broken, (r) => r['requestId'] === id && r['msg'] === 'session request failed');
      expect(broken.text()).not.toContain(C.cookieSecret);
      expect(broken.text()).not.toContain(C.sessionCookie);
    } finally {
      await broken.stop();
    }
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* PART 3 — the REAL nginx at the pinned digest in front of the REAL application (opt-in: SACACUENTA_NGINX_IMAGE)        */
/* ------------------------------------------------------------------------------------------------------------------ */

const NGINX_CONF_TEXT = readFileSync(join(ROOT, 'docs', 'operations', 'nginx', 'sacacuenta.conf'), 'utf8');

describe('PART 3 — the repository nginx configuration: request-id directives (source shape; always run)', () => {
  const active = NGINX_CONF_TEXT.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');

  it('nginx mints `req_` + $request_id, OVERWRITES the request header (proxy_set_header), sets the id on every response it generates, and fills a proxied response only when the upstream sent none', () => {
    expect(active).toMatch(/proxy_set_header\s+X-Request-Id\s+"req_\$request_id";/);
    expect(active).toMatch(/^\s{4}add_header X-Request-Id "req_\$request_id" always;/m); // server level: redirects, 501, error pages
    expect(active).toMatch(/map \$upstream_http_x_request_id \$sc_request_id_fill \{ default ""; "" "req_\$request_id"; \}/);
    expect(active).toMatch(/^\s{8}add_header X-Request-Id \$sc_request_id_fill always;/m); // inside location /
    expect(active.match(/X-Request-Id/g)).toHaveLength(3);
    // the trust boundary lines are untouched
    for (const line of ['proxy_set_header X-Forwarded-Proto $scheme;', 'proxy_set_header X-Forwarded-For   $remote_addr;', 'proxy_set_header Forwarded         "";', 'return 501;', 'return 308 https://$server_name$request_uri;']) {
      expect(active, line).toContain(line);
    }
  });
});

describe.skipIf(!INGRESS_ENABLED)(`PART 3 — the repository nginx configuration on ${NGINX_IMAGE || 'SACACUENTA_NGINX_IMAGE'} (U-2 ingress, U-3, Evidence 4,5,13,14)`, () => {
  it('Evidence 14: the actual sacacuenta.conf passes `nginx -t` at the pinned digest', () => {
    const result = docker(['run', '--rm', '--add-host', 'sacacuenta-app:127.0.0.1', '-v', `${join(ROOT, 'docs', 'operations', 'nginx', 'sacacuenta.conf')}:/etc/nginx/conf.d/default.conf:ro`, '-v', `${makeTls()}:/etc/nginx/tls:ro`, NGINX_IMAGE, 'nginx', '-t']);
    expect(result.stderr + result.stdout).toContain('syntax is ok');
    expect(result.stderr + result.stdout).toContain('test is successful');
  });

  describe('against the real application behind the real nginx (TRUST_PROXY=true, isolated network)', () => {
    let topology: Topology;
    const requestIdOf = (response: RawResponse): string => idOf(response);
    /** The application's own records (docker logs of the app container, polled because the log pipe is asynchronous). */
    const appRecord = async (predicate: (record: Json) => boolean, timeoutMs = 10_000): Promise<Json> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = records(topology.appLog()).find(predicate);
        if (found !== undefined) return found;
        if (Date.now() > deadline) throw new Error(`no matching application record:\n${topology.appLog().slice(-3000)}`);
        await sleep(100);
      }
    };

    beforeAll(async () => {
      topology = await Topology.start({ trustProxy: true });
    }, 900_000);
    afterAll(() => topology?.down());

    it('U-2 / Evidence 13 — rows the APPLICATION answers: exactly one valid id through nginx; where the application logs the response (API routes, proxy 308/400 at info; operational at debug) the id equals the one in its own log (idSource ingress)', async () => {
      // [label, method, target, logged at LOG_LEVEL=info]: operational summaries are debug-level and the completion of HTML/404 renders is deployment-owned
      const rows: Array<[string, string, string, boolean]> = [
        ['API handler', 'GET', '/api/rates', true], ['API session', 'GET', '/api/session', true], ['API 405', 'POST', '/api/rates', true], ['API 404', 'GET', '/api/ads', true],
        ['operational', 'GET', '/health', false], ['operational', 'GET', '/ready', false], ['operational', 'GET', '/version', false], ['operational 405', 'POST', '/health', false],
        ['proxy 308', 'GET', '/api/rates/', true], ['proxy 400 (valid escapes, invalid UTF-8: nginx passes it, the proxy answers)', 'GET', '/products/%C0%AF', true],
        ['HTML', 'GET', '/', false], ['HTML', 'GET', '/calculator', false], ['dynamic 404', 'GET', '/nope', false], ['HTML 404', 'GET', '/favicon.ico', false],
      ];
      const seen = new Set<string>();
      for (const [label, method, target, logged] of rows) {
        const response = await topology.https(`${method} ${target} HTTP/1.1`);
        const id = requestIdOf(response);
        expect(arcSec9Problems(response), `${label} ${target}`).toEqual([]);
        expect(seen.has(id), `${label} ${target}: distinct per request`).toBe(false);
        seen.add(id);
        if (logged) {
          const record = await appRecord((r) => r['requestId'] === id && typeof r['status'] === 'number');
          expect(record, `${label} ${target}`).toMatchObject({ status: response.status, idSource: 'ingress', scope: 'request' });
        }
      }
    });

    it('U-2 / Evidence 13 — rows NGINX answers (N, A, M, P, 4xx, the port-80 308): exactly one valid id, `req_` + the same $request_id nginx uses as the CSP nonce, distinct per request, no application involved', async () => {
      const cases: Array<[string, RawResponse]> = [
        ['class N', await topology.https('GET //products HTTP/1.1')],
        ['class N backslash', await topology.https('GET /\\products HTTP/1.1')],
        ['class N deep', await topology.https('GET /a//b///c HTTP/1.1')],
        ['class A', await topology.https('GET http://evil.example//x HTTP/1.1')],
        ['class M TRACE', await topology.https('TRACE / HTTP/1.1')],
        ['class M FOO', await topology.https('FOO / HTTP/1.1')],
        ['class M OPTIONS *', await topology.https('OPTIONS * HTTP/1.1')],
        ['class M CONNECT', await topology.https('CONNECT example.com:443 HTTP/1.1')],
        ['class P no Host', await topology.https('GET / HTTP/1.1', [], { hostHeader: false })],
        ['class P bad Content-Length', await topology.https('POST /api/products HTTP/1.1', ['Content-Length: abc'])],
        ['class P conflicting Content-Length', await topology.https('POST /api/products HTTP/1.1', ['Content-Length: 2', 'Content-Length: 3'], { body: '{}' })],
        ['class P 9 KB header', await topology.https('GET / HTTP/1.1', [`X-Big: ${'a'.repeat(9000)}`])],
        ['class P 20 KB request line', await topology.https(`GET /${'a'.repeat(20_000)} HTTP/1.1`)],
        ['malformed escape (nginx rejects the URI)', await topology.https('GET /products/%E0%A4%A HTTP/1.1')],
        ['413', await topology.https('POST /api/products HTTP/1.1', ['Content-Type: application/json'], { body: 'x'.repeat(2 * 1024 * 1024) })],
        ['414', await topology.https(`GET /${'a'.repeat(9000)} HTTP/1.1`)],
        ['port-80 308', await topology.http('GET /products//x?q=1 HTTP/1.1', [], { hostHeader: 'attacker.example' })],
      ];
      const seen = new Set<string>();
      for (const [label, response] of cases) {
        const id = requestIdOf(response);
        expect(seen.has(id), `${label}: distinct`).toBe(false);
        seen.add(id);
        const nonce = cspNonceOf(response);
        if (nonce !== null) expect(id, `${label}: id is req_ + the nginx $request_id`).toBe(`req_${nonce}`);
        expect(arcSec9Problems(response), label).toEqual([]);
      }
      // none of these reached the application: its log holds none of the ids
      const log = topology.appLog();
      for (const id of seen) expect(log, id).not.toContain(id);
    });

    it('U-2 — a static resource the application proxy does not cover (excluded from its matcher) gets the id from nginx; one value, no duplicate', async () => {
      for (const target of ['/_next/static/chunks/nope.js', '/_next/image?url=%2Fx&w=64&q=75', '/_next/static/nope.css']) {
        const response = await topology.https(`GET ${target} HTTP/1.1`);
        const values = headerValues(response, 'x-request-id');
        expect(values, target).toHaveLength(1);
        expect(values[0], target).toMatch(REQUEST_ID);
      }
    });

    it('Evidence 5 — through nginx, forged ids (valid shape, malformed, repeated, upper-case, case-variant name, injection) are OVERWRITTEN: never the response id, never the application\'s id, never in its log', async () => {
      const valid = `req_${'cafebabe'.repeat(4)}`;
      const forgeries: Array<[string, string[]]> = [
        ['valid shape', [`X-Request-Id: ${valid}`]],
        ['upper-case', [`X-Request-Id: ${valid.toUpperCase()}`]],
        ['malformed', ['X-Request-Id: x']],
        ['repeated', [`X-Request-Id: ${valid}`, `X-Request-Id: ${valid}`]],
        ['case-variant name', [`x-REQUEST-id: ${valid}`]],
        ['source marker', [`X-Sc-Request-Id-Source: ingress`, `X-Request-Id: ${valid}`]],
        ['injection', ['X-Request-Id: req_x","msg":"FORGED']],
      ];
      for (const [label, headers] of forgeries) {
        const response = await topology.https('GET /api/rates HTTP/1.1', headers);
        const id = requestIdOf(response);
        expect(id, label).not.toBe(valid);
        const record = await appRecord((r) => r['requestId'] === id && typeof r['status'] === 'number');
        expect(record, label).toMatchObject({ idSource: 'ingress', status: 200 });
      }
      expect(topology.appLog()).not.toContain(valid);
      expect(topology.appLog()).not.toContain('FORGED');
    });

    it('U-3 — nginx $request_id of the pinned image: 400 requests, every id is req_ + 32 lowercase hex, all distinct, digits uniform within 5 sigma (a measurement, not a proof of the generator)', async () => {
      const ids: string[] = [];
      for (let batch = 0; batch < 20; batch += 1) {
        const responses = await Promise.all(Array.from({ length: 20 }, () => topology.https('GET //u3 HTTP/1.1')));
        for (const response of responses) ids.push(requestIdOf(response));
      }
      expect(ids).toHaveLength(400);
      expect(new Set(ids).size).toBe(400);
      for (const id of ids) expect(id).toMatch(REQUEST_ID);
      const counts = new Map<string, number>();
      for (const id of ids) for (const digit of id.slice(4)) counts.set(digit, (counts.get(digit) ?? 0) + 1);
      const expected = (400 * 32) / 16;
      const sigma = Math.sqrt(400 * 32 * (1 / 16) * (15 / 16));
      expect(counts.size).toBe(16);
      for (const [digit, count] of counts) expect(Math.abs(count - expected), digit).toBeLessThan(5 * sigma);
      const version = docker(['run', '--rm', NGINX_IMAGE, 'nginx', '-V']);
      const text = version.stderr + version.stdout;
      expect(text).toContain('nginx/1.28.0');
      expect(text).toMatch(/built with OpenSSL/);
    });

    it('U-1 (behind the proxy) — the real failing request (RSC with a malformed router-state header): one id through nginx, equal to the hook record\'s id; no stack in the response', async () => {
      const headers = ['RSC: 1', 'Next-Router-State-Tree: %%%not-json', 'Accept: text/x-component'];
      const first = await topology.https('GET /calculator HTTP/1.1', headers);
      expect(first.status).toBe(307);
      const response = await topology.https(`GET ${headerValues(first, 'location')[0] as string} HTTP/1.1`, headers);
      expect(response.status).toBe(500);
      const id = requestIdOf(response);
      const record = await appRecord((r) => r['msg'] === 'framework request error' && r['requestId'] === id);
      expect(record).toMatchObject({ level: 'error', scope: 'request', route: '/calculator/page', routeType: 'render' });
      expect(record['message']).toBe(OMITTED);
      expect(record['stack']).toEqual(expect.stringMatching(/^ {4}at /));
      expect(response.body).toBe('Internal Server Error');
      expect(response.body).not.toMatch(/stack|Error:|node_modules/);
    });

    it('Evidence 5 / 6 — the application records with the id nginx minted: header, envelope and log record are one id through the ingress', async () => {
      const response = await topology.https('POST /api/rates HTTP/1.1');
      const id = requestIdOf(response);
      expect((JSON.parse(response.body) as { error: { requestId: string } }).error.requestId).toBe(id);
      const record = await appRecord((r) => r['requestId'] === id && r['msg'] === 'request completed');
      expect(record).toMatchObject({ method: 'POST', route: '/api/rates', status: 405, idSource: 'ingress' });
    });

    it('U-2 / Evidence 13 — when the application is down nginx answers its own 502/503/504 with exactly one id (a failure it owns); this test runs last', async () => {
      topology.stopApp();
      const response = await topology.https('GET /api/rates HTTP/1.1');
      expect([502, 503, 504]).toContain(response.status);
      const id = requestIdOf(response);
      expect(id).toBe(`req_${cspNonceOf(response) as string}`);
      expect(arcSec9Problems(response)).toEqual([]);
    });
  });

  describe('against an echo upstream: what nginx forwards (the request header is OVERWRITTEN, never appended or passed through)', () => {
    let topology: Topology;
    beforeAll(async () => {
      topology = await Topology.start({ trustProxy: true, mode: 'echo' });
    }, 900_000);
    afterAll(() => topology?.down());

    const echoed = (response: RawResponse): { headers: Record<string, string | string[] | undefined> } => JSON.parse(response.body) as never;

    it('U-2 — the upstream receives ONE nginx-minted id whatever the client sent, and the response carries that same single id (nginx fills it: the upstream sends none)', async () => {
      const forged = `req_${'0'.repeat(32)}`;
      const cases: Array<[string, string[]]> = [
        ['none', []],
        ['valid shape', [`X-Request-Id: ${forged}`]],
        ['repeated lines', [`X-Request-Id: ${forged}`, `X-Request-Id: ${forged}`]],
        ['malformed', ['X-Request-Id: nope']],
        ['upper-case name', [`X-REQUEST-ID: ${forged}`]],
      ];
      for (const [label, headers] of cases) {
        const response = await topology.https('GET /echo HTTP/1.1', headers);
        expect(response.status, label).toBe(200);
        const received = echoed(response).headers['x-request-id'];
        expect(typeof received, `${label}: a single value reached the upstream`).toBe('string');
        expect(received, label).toMatch(REQUEST_ID);
        expect(received, label).not.toBe(forged);
        expect(idOf(response), `${label}: the response id is the id the upstream received`).toBe(received);
      }
    });

    it('U-2 — an upstream that already sets an id keeps it: nginx adds none (checked with the real application above); here the echo upstream sets none, so exactly nginx\'s value is present', async () => {
      const ids = new Set<string>();
      for (let index = 0; index < 20; index += 1) ids.add(idOf(await topology.https('GET /echo HTTP/1.1')));
      expect(ids.size).toBe(20);
    });
  });
});

function cspNonceOf(response: RawResponse): string | null {
  return /script-src 'self' 'nonce-([^']+)';/.exec(headerValues(response, 'content-security-policy')[0] ?? '')?.[1] ?? null;
}

/** A throw-away certificate directory for `nginx -t` (made inside the pinned image, like the harness does). */
function makeTls(): string {
  return makeTestCertificate(mkdtempSync(join(tmpdir(), 'sacacuenta-p10t06-tls-')));
}
