/** Author: Roberto Martin — www.getconnection.us */
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminLoginPage from '../../src/app/admin/login/page';
import { handleAdminSessionForm } from '../../src/server/admin/session-form';
import { messageFor } from '../../src/app/admin/login/logic';
import * as adminRoute from '../../src/app/api/admin/session/route';
import type { AdminSessionRepository } from '../../src/domain/admin/repository';
import {
  ADMIN_ABSOLUTE_LIFETIME_SECONDS,
  ADMIN_IDLE_TIMEOUT_SECONDS,
  GLOBAL_BREAKER_FAILURE_LIMIT,
  LOCKOUT_BASE_MS,
  LOCKOUT_MAX_MS,
  LOGIN_WINDOW_MS,
  MAX_CLIENT_BUCKETS,
  adminSessionMethodNotAllowed,
  createAdminLoginState,
  gateAttempt,
  handleAdminLogin,
  handleAdminLogout,
  hashAdminToken,
  isAdminEnabled,
  resolveAdminSession,
  resolveLoginIdentity,
  verifyScryptPassword,
  type AdminAuthOptions,
  type AdminLoginState,
  type FailureBucket,
  type PasswordVerifier,
} from '../../src/server/admin/auth';
import { ConfigError, loadConfig, loadConfigOrExit, readAdminCredentials, type AdminCredentials } from '../../src/server/config';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import { DatabaseError, closeDatabase } from '../../src/server/db';
import { createAdminSessionRepository } from '../../src/server/db/admin-session-repository';
import { getOrCreateSession } from '../../src/server/identity/http';
import { T0, cookieName, cookieToken, count, fileBytesContain, installMigratedTemplate, newMigratedDataDir, newSessionEnv, query } from '../identity/support';

/**
 * Admin authentication (ARC-ADM-1/2, ARC-ID-16, ARC-SEC-4/5/8/10/11/12, ARC-API-2/5/6/8/10, ARC-ENT-13,
 * ARC-CFG-2/6/7/9) including the 15 admin-login scenarios.
 * Fake clock throughout; the limiter tests inject a fast verifier (the real scrypt verifier has its own tests).
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const MINUTE = 60_000;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Fixtures                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

const USERNAME = 'operator.one';
const PASSWORD = 'correct horse battery staple (test only)';
const WRONG = 'wrong password (test only)';
/** A real hash at the minimum parameters, derived once for this file (test-only password, never a secret). */
const SALT = randomBytes(16);
const HASH_STRING = formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: SALT, hash: scryptSync(PASSWORD.normalize('NFC'), SALT, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 268435456 }) });
const parsed = parseScryptPhc(HASH_STRING);
if (!parsed.ok) throw new Error('fixture hash must parse');
const CREDENTIALS: AdminCredentials = { username: USERNAME, passwordHash: parsed.value, access: 'private', secondStep: { state: 'OFF' } };

/** Fast stand-in for the verifier: counts calls; the correct password is PASSWORD. */
function fakeVerifier(): PasswordVerifier & { calls: number } {
  const verify = (async (password: string) => {
    verify.calls += 1;
    return password === PASSWORD;
  }) as unknown as PasswordVerifier & { calls: number };
  verify.calls = 0;
  return verify;
}

interface Harness {
  readonly options: AdminAuthOptions;
  readonly state: AdminLoginState;
  readonly verify: ReturnType<typeof fakeVerifier>;
  readonly logs: string[];
  readonly dbPath: string;
  readonly sessions: AdminSessionRepository;
  readonly env: ReturnType<typeof newSessionEnv>;
  clock: number;
}

function harness(overrides: Partial<AdminAuthOptions> = {}): Harness {
  closeDatabase(); // one open database per process: a new harness replaces the previous one
  const env = newSessionEnv('admin');
  const sessions = createAdminSessionRepository(env.db);
  const h = {
    state: createAdminLoginState(),
    verify: fakeVerifier(),
    logs: [] as string[],
    dbPath: env.dbPath,
    sessions,
    env,
    clock: T0,
  } as Harness;
  (h as { options: AdminAuthOptions }).options = {
    credentials: CREDENTIALS,
    sessions,
    state: h.state,
    trustProxy: false,
    now: () => h.clock,
    verifyPassword: h.verify,
    log: (line) => h.logs.push(line),
    databaseHealthy: () => true,
    ...overrides,
  };
  return h;
}

const URL_HTTP = 'http://localhost:3000/api/admin/session';
const SAME_ORIGIN = { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' };

function loginReq(password: string, headers: Record<string, string> = {}, username = USERNAME, url = URL_HTTP): Request {
  return new Request(url, { method: 'POST', headers: { ...SAME_ORIGIN, ...headers }, body: JSON.stringify({ username, password }) });
}

async function login(h: Harness, password: string, headers: Record<string, string> = {}, options: Partial<AdminAuthOptions> = {}): Promise<Response> {
  return handleAdminLogin(loginReq(password, headers), { ...h.options, ...options });
}

const bodyOf = async (response: Response): Promise<unknown> => JSON.parse(await response.clone().text());
const trusted = (ip: string): Record<string, string> => ({ 'x-forwarded-for': `203.0.113.250, ${ip}` });
const ipOf = (n: number): string => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
const snapshot = (bucket: FailureBucket): FailureBucket => structuredClone(bucket);

async function fail(h: Harness, times: number, headers: (i: number) => Record<string, string> = () => ({}), options: Partial<AdminAuthOptions> = {}): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i += 1) statuses.push((await login(h, WRONG, headers(i), options)).status);
  return statuses;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Scenarios 1–15 (ARC-SEC-10 / ARC-SEC-11 admin-login limits)                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('Admin-login limits (ARC-SEC-10, ARC-SEC-11)', () => {
  it('1. TRUST_PROXY=false: requests with X-Forwarded-For A and B share exactly the one global bucket', async () => {
    const h = harness();
    expect(await fail(h, 5, () => ({ 'x-forwarded-for': '198.51.100.1' }))).toEqual(Array(5).fill(401));
    expect(await fail(h, 5, () => ({ 'x-forwarded-for': '198.51.100.2' }))).toEqual(Array(5).fill(401));
    expect(h.state.globalOnly.failures).toHaveLength(10);
    expect(h.state.clients.size).toBe(0);
    expect(h.state.breaker.failures).toHaveLength(0);
    expect((await login(h, WRONG, { 'x-forwarded-for': '198.51.100.1' })).status).toBe(429);
    expect((await login(h, WRONG, { 'x-forwarded-for': '198.51.100.2' })).status).toBe(429);
  });

  it('2. TRUST_PROXY=false: rotating X-Forwarded-For (and X-Real-IP) does not escape the threshold', async () => {
    const h = harness();
    expect(await fail(h, 10, (i) => ({ 'x-forwarded-for': ipOf(i), 'x-real-ip': ipOf(1000 + i) }))).toEqual(Array(10).fill(401));
    const next = await login(h, WRONG, { 'x-forwarded-for': ipOf(99), 'x-real-ip': ipOf(98) });
    expect(next.status).toBe(429);
    expect(h.state.clients.size).toBe(0);
    expect(h.verify.calls).toBe(10);
  });

  it('3. TRUST_PROXY=false: rotating X-Forwarded-For does not escape an active lockout', async () => {
    const h = harness();
    await fail(h, 10);
    for (let i = 0; i < 20; i += 1) {
      h.clock += 1000;
      const response = await login(h, i % 2 === 0 ? WRONG : PASSWORD, { 'x-forwarded-for': ipOf(500 + i), 'x-real-ip': ipOf(700 + i) });
      expect(response.status).toBe(429);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(h.verify.calls).toBe(10);
  });

  it('4. global-only mode throttles at 10 failures / 15 minutes', async () => {
    const h = harness();
    expect(await fail(h, 9)).toEqual(Array(9).fill(401));
    expect(h.state.globalOnly.lockedUntil).toBe(0);
    expect((await login(h, WRONG)).status).toBe(401); // the 10th failure is answered, and starts the lockout
    expect(h.state.globalOnly.lockedUntil).toBe(T0 + LOCKOUT_BASE_MS);
    const limited = await login(h, WRONG);
    expect(limited.status).toBe(429);
    expect(await bodyOf(limited)).toEqual({ error: { code: 'RATE_LIMITED', message: 'Too many requests.', requestId: limited.headers.get('x-request-id') } });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    // the lockout alone does not reopen the bucket: 10 failures are still inside the 15-minute window
    h.clock = T0 + 5 * MINUTE;
    expect((await login(h, WRONG)).status).toBe(429);
    // once the window holds fewer than 10 failures and no lockout applies, attempts are verified again
    h.clock = h.state.globalOnly.lockedUntil + LOGIN_WINDOW_MS;
    expect((await login(h, WRONG)).status).toBe(401);
    expect(h.verify.calls).toBe(11);
  });

  it('5. TRUST_PROXY=true: trusted IP A has its own per-client bucket of 10 failures / 15 minutes', async () => {
    const h = harness({ trustProxy: true });
    expect(await fail(h, 10, () => trusted('192.0.2.10'))).toEqual(Array(10).fill(401));
    const bucket = h.state.clients.get('192.0.2.10');
    expect(bucket?.limit).toBe(10);
    expect(bucket?.lockedUntil).toBe(T0 + LOCKOUT_BASE_MS);
    expect((await login(h, WRONG, trusted('192.0.2.10'))).status).toBe(429);
    expect(h.state.globalOnly.failures).toHaveLength(0); // trusted-client mode never touches the global-only bucket
  });

  it('6. TRUST_PROXY=true: trusted IP B has a separate per-client bucket', async () => {
    const h = harness({ trustProxy: true });
    await fail(h, 10, () => trusted('192.0.2.10'));
    expect((await login(h, WRONG, trusted('192.0.2.10'))).status).toBe(429);
    expect((await login(h, WRONG, trusted('192.0.2.20'))).status).toBe(401);
    expect(h.state.clients.get('192.0.2.20')).not.toBe(h.state.clients.get('192.0.2.10'));
    expect(h.state.clients.get('192.0.2.20')?.failures).toHaveLength(1);
  });

  it('7. the per-client counters of IP A and IP B are independent', async () => {
    const h = harness({ trustProxy: true });
    await fail(h, 9, () => trusted('192.0.2.10'));
    await fail(h, 3, () => trusted('192.0.2.20'));
    expect(h.state.clients.get('192.0.2.10')?.failures).toHaveLength(9);
    expect(h.state.clients.get('192.0.2.20')?.failures).toHaveLength(3);
    await fail(h, 1, () => trusted('192.0.2.10')); // A locks
    expect((await login(h, WRONG, trusted('192.0.2.10'))).status).toBe(429);
    expect(await fail(h, 7, () => trusted('192.0.2.20'))).toEqual(Array(7).fill(401)); // B keeps its own 10
    expect((await login(h, WRONG, trusted('192.0.2.20'))).status).toBe(429);
    expect(h.state.breaker.failures).toHaveLength(20); // both fed the shared breaker
  });

  it('8. every IP shares the 50 failures / 15 minutes global breaker', async () => {
    const h = harness({ trustProxy: true });
    expect(await fail(h, 50, (i) => trusted(ipOf(i)))).toEqual(Array(50).fill(401));
    expect(h.state.breaker.limit).toBe(GLOBAL_BREAKER_FAILURE_LIMIT);
    expect(h.state.breaker.lockedUntil).toBe(T0 + LOCKOUT_BASE_MS);
    for (const clientBucket of h.state.clients.values()) expect(clientBucket.failures).toHaveLength(1);
  });

  it('9. the global breaker blocks at its threshold even while the client\'s own bucket is still open', async () => {
    const h = harness({ trustProxy: true });
    await fail(h, 50, (i) => trusted(ipOf(i)));
    const fresh = await login(h, PASSWORD, trusted('192.0.2.99')); // a new client, empty bucket, correct password
    expect(fresh.status).toBe(429);
    expect(h.state.clients.get('192.0.2.99')?.lockedUntil).toBe(0);
    expect((await login(h, WRONG, trusted(ipOf(3)))).status).toBe(429); // a client with 1 of 10 failures
    expect(h.verify.calls).toBe(50);
  });

  it('10. TRUST_PROXY=true without a trusted client IP uses only the global 10 / 15 minutes bucket, no fallback', async () => {
    const h = harness({ trustProxy: true });
    const untrusted: Record<string, string>[] = [
      {},
      { 'x-forwarded-for': 'not-an-ip' },
      { 'x-forwarded-for': '192.0.2.10, garbage' },
      { 'x-forwarded-for': '192.0.2.10, ' },
      { 'x-real-ip': '192.0.2.11' },
      { 'x-forwarded-for': '999.1.1.1', 'x-real-ip': '192.0.2.12', forwarded: 'for=192.0.2.13', 'cf-connecting-ip': '192.0.2.14', 'true-client-ip': '192.0.2.15' },
      { 'x-forwarded-for': '[2001:db8::1]' },
      { 'x-forwarded-for': '192.0.2.16:443' },
      { 'x-forwarded-for': '' },
      { 'x-client-ip': '192.0.2.17' },
    ];
    for (const headers of untrusted) {
      expect(resolveLoginIdentity(new Request(URL_HTTP, { headers }), true)).toEqual({ mode: 'global-only' });
      expect((await login(h, WRONG, headers)).status).toBe(401);
    }
    expect(h.state.globalOnly.failures).toHaveLength(10);
    expect(h.state.clients.size).toBe(0);
    expect(h.state.breaker.failures).toHaveLength(0);
    expect((await login(h, PASSWORD, { 'x-real-ip': '192.0.2.18' })).status).toBe(429);
    // positive controls: a valid last value (IPv4 or IPv6) is the trusted client IP
    expect(resolveLoginIdentity(new Request(URL_HTTP, { headers: { 'x-forwarded-for': 'garbage, 192.0.2.30' } }), true)).toEqual({ mode: 'client', ip: '192.0.2.30' });
    expect(resolveLoginIdentity(new Request(URL_HTTP, { headers: { 'x-forwarded-for': '2001:DB8::1' } }), true)).toEqual({ mode: 'client', ip: '2001:db8::1' });
    expect(resolveLoginIdentity(new Request(URL_HTTP, { headers: { 'x-forwarded-for': '192.0.2.30' } }), false)).toEqual({ mode: 'global-only' });
  });

  it('11. a correct password is rejected while any applicable bucket is locked (global-only, per-client and breaker)', async () => {
    const globalOnly = harness();
    await fail(globalOnly, 10);
    const rejected = await login(globalOnly, PASSWORD);
    expect(rejected.status).toBe(429);
    expect(rejected.headers.getSetCookie()).toEqual([]);
    expect(globalOnly.verify.calls).toBe(10); // the correct password never reached the verifier
    expect(query(globalOnly.dbPath, 'SELECT COUNT(*) AS n FROM admin_sessions')).toEqual([{ n: 0 }]);

    const client = harness({ trustProxy: true });
    await fail(client, 10, () => trusted('192.0.2.10'));
    expect((await login(client, PASSWORD, trusted('192.0.2.10'))).status).toBe(429);
    expect((await login(client, PASSWORD, trusted('192.0.2.11'))).status).toBe(201); // positive control: B is not locked

    const breaker = harness({ trustProxy: true });
    await fail(breaker, 50, (i) => trusted(ipOf(i)));
    expect((await login(breaker, PASSWORD, trusted('192.0.2.200'))).status).toBe(429);
    expect(query(breaker.dbPath, 'SELECT COUNT(*) AS n FROM admin_sessions')).toEqual([{ n: 0 }]);
  });

  it('12. the lockout starts at 1 minute, doubles on each failure during lockout and never exceeds 60 minutes', async () => {
    const h = harness();
    await fail(h, 10);
    expect(h.state.globalOnly.lockoutMs).toBe(LOCKOUT_BASE_MS);
    expect(h.state.globalOnly.lockedUntil - h.clock).toBe(MINUTE);
    const retryAfter: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      h.clock += 1000;
      const response = await login(h, WRONG);
      expect(response.status).toBe(429);
      retryAfter.push(Number(response.headers.get('retry-after')));
    }
    expect(retryAfter).toEqual([120, 240, 480, 960, 1920, 3600, 3600, 3600, 3600]);
    expect(h.state.globalOnly.lockoutMs).toBe(LOCKOUT_MAX_MS);
    // after the lockout and a whole quiet window the backoff level is gone: the next lockout starts at 1 minute again
    h.clock = h.state.globalOnly.lockedUntil + LOGIN_WINDOW_MS;
    await fail(h, 10);
    expect(h.state.globalOnly.lockoutMs).toBe(LOCKOUT_BASE_MS);
    expect(h.verify.calls).toBe(20);
    // the same curve on the per-client bucket and on the breaker
    const t = harness({ trustProxy: true });
    await fail(t, 10, () => trusted('192.0.2.10'));
    t.clock += 1000;
    expect((await login(t, WRONG, trusted('192.0.2.10'))).headers.get('retry-after')).toBe('120');
    const b = harness({ trustProxy: true });
    await fail(b, 50, (i) => trusted(ipOf(i)));
    b.clock += 1000;
    expect((await login(b, WRONG, trusted('192.0.2.201'))).headers.get('retry-after')).toBe('120');
    for (let i = 0; i < 10; i += 1) await login(b, WRONG, trusted('192.0.2.201'));
    expect(b.state.breaker.lockoutMs).toBe(LOCKOUT_MAX_MS);
  });

  it('13. identity headers are never logged or echoed; the lockout log line names only the scope and request id', async () => {
    const canaries = ['198.51.100.123', '2001:db8::dead:beef', 'x-real-ip-canary-7f3a', 'forwarded-canary-9b2c'];
    for (const trustProxy of [false, true]) {
      const h = harness({ trustProxy });
      const texts: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        const response = await login(h, WRONG, { 'x-forwarded-for': `${canaries[2]}, ${canaries[0]}`, 'x-real-ip': canaries[1] as string, forwarded: `for=${canaries[3]}` });
        texts.push(await response.text(), JSON.stringify([...response.headers]));
      }
      expect(h.logs.length).toBeGreaterThan(0);
      for (const line of h.logs) {
        const entry = JSON.parse(line) as Record<string, unknown>;
        expect(Object.keys(entry).sort()).toEqual(['level', 'msg', 'requestId', 'scope']);
        expect(entry['msg']).toBe('admin login lockout started');
      }
      for (const canary of canaries) {
        for (const text of [...h.logs, ...texts]) expect(text, canary).not.toContain(canary);
      }
    }
    // no admin code writes header values or IPs anywhere: the source never logs a request header or the resolved IP
    const source = code(readFileSync(join(root, 'src/server/admin/auth.ts'), 'utf8'));
    expect(source).not.toMatch(/console\./);
    for (const line of source.split('\n').filter((l) => /log\(/.test(l))) expect(line).not.toMatch(/headers|\bip\b|forwarded|identity/i);
  });

  it('14. no middleware, private or internal Next.js API, custom server, Next.js patch or external dependency', () => {
    for (const forbidden of ['middleware.ts', 'src/middleware.ts', 'middleware.js', 'src/middleware.js', 'server.js', 'server.ts', 'patches']) {
      expect(existsSync(join(root, forbidden)), forbidden).toBe(false);
    }
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; scripts: Record<string, string> };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['next', 'react', 'react-dom']);
    expect(pkg.scripts['start']).toBe('node src/server/config/preflight.mts production && NEXT_TELEMETRY_DISABLED=1 next start');
    const admin = readFileSync(join(root, 'src/server/admin/auth.ts'), 'utf8');
    expect(specifiers(admin).sort()).toEqual([
      '../../domain/admin/repository',
      '../../domain/identity',
      '../config',
      '../db',
      '../db/admin-session-repository',
      '../db/migrate',
      '../identity/http',
      '../log', // The legacy log line goes through the shared logger
      './audit',
      './totp',
      'node:crypto',
      'node:net',
    ]);
    const adminFiles = [...walk(join(root, 'src/server/admin')), ...walk(join(root, 'src/app/admin')), ...walk(join(root, 'src/app/api/admin'))];
    for (const file of adminFiles) {
      const text = code(readFileSync(file, 'utf8'));
      if (relative(root, file) === 'src/server/admin/page-session.ts') {
        // Since 1.0.1 the page check reads the request through next/headers: the cookie and the scheme src/proxy.ts established, nothing else.
        expect(text.match(/\.get\('[^']+'\)/g)).toEqual([".get('x-forwarded-proto')", ".get('cookie')"]);
        continue;
      }
      expect(text, file).not.toMatch(/next\/dist|next\/server|NextRequest|\bsocket\b|remoteAddress|x-real-ip|requestAsyncStorage|__NEXT|next\/headers|\bcookies\s*\(/i);
      expect(text, file).not.toMatch(/require\(/);
    }
    // the only identity header read by the limiter is X-Forwarded-For
    expect(code(admin).match(/headers\.get\('([^']+)'\)/g)?.sort()).toEqual(["headers.get('content-length')", "headers.get('cookie')", "headers.get('cookie')", "headers.get('x-forwarded-for')"]);
  });

  describe('15. anti-eviction: client churn beyond 10 000 keys never touches the singleton global buckets', () => {
    it('the per-client map is bounded to 10 000 keys (LRU); the global-only bucket keeps its failures, window, backoff and lockout', async () => {
      const state = createAdminLoginState();
      // lock the global-only bucket at an escalated backoff level (4 minutes)
      const g = harness({ state });
      await fail(g, 10);
      g.clock += 1000;
      await login(g, WRONG);
      g.clock += 1000;
      await login(g, WRONG);
      const before = snapshot(state.globalOnly);
      expect(before.lockoutMs).toBe(4 * MINUTE);
      // churn: 10 001 + 5 000 distinct trusted identities, each one failed attempt, far beyond the 10 000-key bound
      let churnNow = g.clock;
      for (let i = 0; i < MAX_CLIENT_BUCKETS + 5_001; i += 1) {
        const gate = gateAttempt(state, { mode: 'client', ip: ipOf(i) }, churnNow);
        if (gate.allowed) gate.release(i % 2 === 0);
        churnNow += 1;
      }
      expect(state.clients.size).toBe(MAX_CLIENT_BUCKETS);
      expect(state.clients.has(ipOf(0))).toBe(false); // the oldest client keys were evicted…
      expect(state.clients.has(ipOf(MAX_CLIENT_BUCKETS + 5_000))).toBe(true);
      expect(state.globalOnly).toEqual(before); // …the global-only bucket was not touched at all
      // and it still blocks: a request without a trusted IP (correct password) is rejected, never verified
      g.clock = churnNow;
      const calls = g.verify.calls;
      const response = await login(g, PASSWORD);
      expect(response.status).toBe(429);
      expect(g.verify.calls).toBe(calls);
      expect(state.globalOnly.lockoutMs).toBe(8 * MINUTE); // the backoff level continued from 4 minutes, it was not reset
    });

    it('the global breaker keeps its failure count and window through churn (49 → the next failure still locks it)', () => {
      const state = createAdminLoginState();
      for (let i = 0; i < 49; i += 1) {
        const gate = gateAttempt(state, { mode: 'client', ip: `192.0.2.${i}` }, T0 + i);
        expect(gate.allowed).toBe(true);
        if (gate.allowed) gate.release(true);
      }
      const before = snapshot(state.breaker);
      expect(before.failures).toHaveLength(49);
      // churn of successful attempts from 10 001+ new identities (no failures): only client keys change
      for (let i = 0; i < MAX_CLIENT_BUCKETS + 1_000; i += 1) {
        const gate = gateAttempt(state, { mode: 'client', ip: ipOf(i) }, T0 + 100);
        expect(gate.allowed).toBe(true);
        if (gate.allowed) gate.release(false);
      }
      expect(state.clients.size).toBe(MAX_CLIENT_BUCKETS);
      expect(state.breaker).toEqual(before);
      const last = gateAttempt(state, { mode: 'client', ip: '198.51.100.77' }, T0 + 200);
      expect(last.allowed).toBe(true);
      if (last.allowed) expect(last.release(true)).toEqual(['breaker']);
      expect(state.breaker.lockedUntil).toBe(T0 + 200 + LOCKOUT_BASE_MS);
    });

    it('a locked global breaker is never escaped by churn: every one of 10 001 new identities is rejected and the lockout only grows', async () => {
      const h = harness({ trustProxy: true });
      await fail(h, 50, (i) => trusted(`192.0.2.${i}`));
      const before = snapshot(h.state.breaker);
      const calls = h.verify.calls;
      for (let i = 0; i < MAX_CLIENT_BUCKETS + 1; i += 1) {
        const gate = gateAttempt(h.state, { mode: 'client', ip: ipOf(i) }, h.clock + 10);
        expect(gate.allowed).toBe(false);
      }
      expect(h.state.clients.size).toBe(MAX_CLIENT_BUCKETS);
      expect(h.state.breaker.lockedUntil).toBeGreaterThanOrEqual(before.lockedUntil);
      expect(h.state.breaker.lockoutMs).toBeGreaterThanOrEqual(before.lockoutMs);
      expect(h.state.breaker.failures.length).toBeGreaterThanOrEqual(before.failures.length);
      expect((await login(h, PASSWORD, trusted('198.51.100.9'))).status).toBe(429);
      expect(h.verify.calls).toBe(calls);
    });

    it('structurally, the singleton buckets are fields of the state and never keys of the bounded client map', () => {
      const state = createAdminLoginState();
      expect(Object.keys(state).sort()).toEqual(['breaker', 'clients', 'globalOnly']);
      for (let i = 0; i < MAX_CLIENT_BUCKETS + 10; i += 1) gateAttempt(state, { mode: 'client', ip: ipOf(i) }, T0);
      for (const bucket of state.clients.values()) {
        expect(bucket).not.toBe(state.globalOnly);
        expect(bucket).not.toBe(state.breaker);
      }
      const source = code(readFileSync(join(root, 'src/server/admin/auth.ts'), 'utf8'));
      const evictions = source.match(/\.delete\(/g) ?? [];
      expect(evictions).toHaveLength(2); // both inside clientBucket(), on `state.clients` only
      expect(source).toMatch(/state\.clients\.delete\(ip\)/);
      expect(source).toMatch(/while \(state\.clients\.size > MAX_CLIENT_BUCKETS\) state\.clients\.delete\(/);
    });
  });

  it('parallel attempts cannot verify more passwords than a bucket allows (reservation before verification)', async () => {
    let releaseAll: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    let calls = 0;
    const slowVerifier: PasswordVerifier = async () => {
      calls += 1;
      await gate;
      return false;
    };
    const h = harness({ verifyPassword: slowVerifier });
    const pending = Array.from({ length: 14 }, () => login(h, WRONG));
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseAll();
    const statuses = (await Promise.all(pending)).map((r) => r.status).sort();
    expect(statuses).toEqual([...Array(10).fill(401), ...Array(4).fill(429)]);
    expect(calls).toBe(10);
    expect(h.state.globalOnly.inflight).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Login, cookie, sessions (ARC-ID-16, ARC-ENT-13, ARC-ADM-2)                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('login and admin cookie (ARC-ID-16, ARC-ADM-2, ARC-API-2/5/8)', () => {
  it('a correct login answers 201 with exactly one admin cookie carrying every required attribute (plain HTTP)', async () => {
    const h = harness();
    const response = await login(h, PASSWORD);
    expect(response.status).toBe(201);
    expect(await bodyOf(response)).toEqual({ data: { authenticated: true } });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-request-id')).toMatch(REQUEST_ID);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const cookie = cookies[0] as string;
    expect(cookieName(cookie)).toBe('sc_admin');
    expect(cookieToken(cookie)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.split('; ').slice(1)).toEqual([`Max-Age=${ADMIN_ABSOLUTE_LIFETIME_SECONDS}`, 'Path=/', 'HttpOnly', 'SameSite=Strict']);
    expect(cookie).not.toMatch(/Domain|Expires|Secure/i);
  });

  it('on a secure request the cookie is __Host-sc_admin with Secure (https URL, or TRUST_PROXY with X-Forwarded-Proto https)', async () => {
    const h = harness();
    const https = await handleAdminLogin(loginReq(PASSWORD, { origin: 'https://admin.example', host: 'admin.example' }, USERNAME, 'https://admin.example/api/admin/session'), h.options);
    const cookie = https.headers.getSetCookie()[0] as string;
    expect(cookieName(cookie)).toBe('__Host-sc_admin');
    expect(cookie.split('; ').slice(1)).toEqual([`Max-Age=${ADMIN_ABSOLUTE_LIFETIME_SECONDS}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Secure']);
    const proxied = await login(h, PASSWORD, { 'x-forwarded-proto': 'https', origin: 'https://localhost:3000' }, { trustProxy: true });
    expect(cookieName(proxied.headers.getSetCookie()[0] as string)).toBe('__Host-sc_admin');
    // with TRUST_PROXY=false a forwarded proto is ignored (ARC-SEC-11) and the cookie is the plain one
    const ignored = await login(h, PASSWORD, { 'x-forwarded-proto': 'https' });
    expect(cookieName(ignored.headers.getSetCookie()[0] as string)).toBe('sc_admin');
  });

  it('stores only the SHA-256 digest of the token: one admin_sessions row, no plaintext token anywhere in the database', async () => {
    const h = harness();
    const token = cookieToken((await login(h, PASSWORD)).headers.getSetCookie()[0] as string);
    const rows = query<Record<string, unknown>>(h.dbPath, 'SELECT * FROM admin_sessions');
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row['token_hash']).toBe(createHash('sha256').update(token, 'ascii').digest('hex'));
    expect(row['token_hash']).toBe(hashAdminToken(token));
    expect(row['id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(row['created_at']).toBe(new Date(T0).toISOString());
    expect(row['last_seen_at']).toBe(new Date(T0).toISOString());
    expect(row['expires_at']).toBe(new Date(T0 + ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000).toISOString());
    expect(row['revoked_at']).toBeNull();
    expect(fileBytesContain(h.dbPath, token)).toBe(false);
    expect(fileBytesContain(h.dbPath, PASSWORD)).toBe(false);
    expect(fileBytesContain(h.dbPath, HASH_STRING)).toBe(false);
    expect(count(h.dbPath, 'users')).toBe(0); // admin login creates no anonymous user
  });

  it('a wrong password and a wrong username give the same 401 INVALID_CREDENTIALS body and the same verifier work', async () => {
    const h = harness();
    const wrongPassword = await login(h, WRONG);
    expect(h.verify.calls).toBe(1);
    const wrongUser = await handleAdminLogin(loginReq(PASSWORD, {}, 'someone.else'), h.options);
    expect(h.verify.calls).toBe(2); // the password is verified even when the username is wrong
    const strip = async (r: Response) => ({ ...(await bodyOf(r) as { error: Record<string, unknown> }).error, requestId: undefined });
    expect(wrongPassword.status).toBe(401);
    expect(wrongUser.status).toBe(401);
    expect(await strip(wrongPassword)).toEqual(await strip(wrongUser));
    expect(await strip(wrongUser)).toEqual({ code: 'INVALID_CREDENTIALS', message: 'The username or password is incorrect.', requestId: undefined });
    expect(wrongUser.headers.getSetCookie()).toEqual([]);
    expect([...wrongUser.headers.keys()].sort()).toEqual([...wrongPassword.headers.keys()].sort());
  });

  it('the real verifier: correct → true, wrong → false, same timing class for a wrong username and a wrong password', async () => {
    expect(await verifyScryptPassword(PASSWORD, CREDENTIALS.passwordHash)).toBe(true);
    expect(await verifyScryptPassword(WRONG, CREDENTIALS.passwordHash)).toBe(false);
    const h = harness({ verifyPassword: undefined });
    const sample = async (username: string): Promise<number> => {
      const started = performance.now();
      const response = await handleAdminLogin(loginReq(WRONG, {}, username), { ...h.options, verifyPassword: undefined, state: createAdminLoginState() });
      expect(response.status).toBe(401);
      return performance.now() - started;
    };
    const median = (xs: number[]): number => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
    const wrongUser: number[] = [];
    const wrongPassword: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      wrongUser.push(await sample('nobody.here'));
      wrongPassword.push(await sample(USERNAME));
    }
    const ratio = median(wrongUser) / median(wrongPassword);
    expect(ratio).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(2);
    expect(median(wrongUser)).toBeGreaterThan(20); // a real derivation ran for the unknown username
    const ok = await handleAdminLogin(loginReq(PASSWORD), { ...h.options, verifyPassword: undefined, state: createAdminLoginState() });
    expect(ok.status).toBe(201);
  }, 60_000);

  it('validation, malformed and oversized bodies are rejected before the limiter and the verifier (ARC-API-3/7/8)', async () => {
    const h = harness();
    const send = (body: string, headers: Record<string, string> = {}) => handleAdminLogin(new Request(URL_HTTP, { method: 'POST', headers: { ...SAME_ORIGIN, ...headers }, body }), h.options);
    const cases: [string, number, string][] = [
      ['{', 400, 'MALFORMED_JSON'],
      ['[]', 400, 'VALIDATION_FAILED'],
      ['{"username":"operator.one"}', 400, 'VALIDATION_FAILED'],
      [JSON.stringify({ username: USERNAME, password: PASSWORD, extra: 1 }), 400, 'VALIDATION_FAILED'],
      [JSON.stringify({ username: 1, password: PASSWORD }), 400, 'VALIDATION_FAILED'],
      [JSON.stringify({ username: '', password: PASSWORD }), 400, 'VALIDATION_FAILED'],
      [JSON.stringify({ username: USERNAME, password: 'x'.repeat(1025) }), 400, 'VALIDATION_FAILED'],
      [JSON.stringify({ username: USERNAME, password: 'x'.repeat(70_000) }), 413, 'PAYLOAD_TOO_LARGE'],
    ];
    for (const [body, status, errorCode] of cases) {
      const response = await send(body);
      expect(response.status, body.slice(0, 40)).toBe(status);
      const error = ((await bodyOf(response)) as { error: { code: string } }).error;
      expect(error.code).toBe(errorCode);
      expect(JSON.stringify(error)).not.toContain(PASSWORD);
    }
    expect(h.verify.calls).toBe(0);
    expect(h.state.globalOnly.failures).toHaveLength(0);
  });

  it('a store failure is a sanitized 503/500 and one redacted log line; nothing is leaked', async () => {
    const broken: AdminSessionRepository = {
      create() {
        throw new DatabaseError('CLOSED', 'secret path /data/sacacuenta.sqlite');
      },
      findLive() {
        throw new Error('x');
      },
      touchLive() {
        throw new Error('x');
      },
      revoke() {
        throw new Error('internal detail');
      },
      revokeAll() {
        throw new Error('internal detail');
      },
      listLive: () => [],
      newestCreatedAt: () => null,
      transaction(work) {
        return work({ adminSessions: broken, audit: { append() {} } });
      },
    };
    const h = harness({ sessions: broken });
    const unavailable = await login(h, PASSWORD);
    expect(unavailable.status).toBe(503);
    expect(((await bodyOf(unavailable)) as { error: { code: string } }).error.code).toBe('SERVICE_UNAVAILABLE');
    const failing = await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: { ...SAME_ORIGIN, cookie: `sc_admin=${'a'.repeat(43)}` } }), h.options);
    expect(failing.status).toBe(500);
    for (const line of h.logs) {
      expect(line).not.toMatch(/secret path|internal detail|sacacuenta\.sqlite/);
      expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(['code', 'level', 'msg', 'requestId']);
    }
    expect(h.logs).toHaveLength(2);
  });
});

describe('admin sessions: idle and absolute lifetimes, revocation (ARC-ID-16, ARC-ENT-13)', () => {
  async function signedIn(h: Harness): Promise<string> {
    return cookieToken((await login(h, PASSWORD)).headers.getSetCookie()[0] as string);
  }
  const withCookie = (token: string, name = 'sc_admin'): Request => new Request('http://localhost:3000/admin', { headers: { cookie: `${name}=${token}` } });

  it('fixes idle 15 minutes and absolute 4 hours, within the ARC-ID-16 bounds (≤ 30 minutes, ≤ 8 hours)', () => {
    expect(ADMIN_IDLE_TIMEOUT_SECONDS).toBe(900);
    expect(ADMIN_ABSOLUTE_LIFETIME_SECONDS).toBe(14_400);
    expect(ADMIN_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(30 * 60);
    expect(ADMIN_ABSOLUTE_LIFETIME_SECONDS).toBeLessThanOrEqual(8 * 3600);
  });

  it('idle expiry: a session unused for 15 minutes no longer resolves; any use slides the idle window', async () => {
    const h = harness();
    const token = await signedIn(h);
    h.clock = T0 + 14 * MINUTE;
    expect(resolveAdminSession(withCookie(token), h.options)?.lastSeenAt).toBe(new Date(T0 + 14 * MINUTE).toISOString());
    h.clock = T0 + 28 * MINUTE; // 14 minutes after the last use
    expect(resolveAdminSession(withCookie(token), h.options)).not.toBeNull();
    h.clock = T0 + 43 * MINUTE; // exactly 15 minutes idle
    expect(resolveAdminSession(withCookie(token), h.options)).toBeNull();
    h.clock = T0 + 43 * MINUTE + 1;
    expect(resolveAdminSession(withCookie(token), h.options)).toBeNull(); // not revived
  });

  it('absolute expiry: even with activity every 10 minutes the session ends 4 hours after login', async () => {
    const h = harness();
    const token = await signedIn(h);
    for (let t = 10 * MINUTE; t < ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000; t += 10 * MINUTE) {
      h.clock = T0 + t;
      expect(resolveAdminSession(withCookie(token), h.options), String(t)).not.toBeNull();
    }
    h.clock = T0 + ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000;
    expect(resolveAdminSession(withCookie(token), h.options)).toBeNull();
    expect(query(h.dbPath, 'SELECT expires_at FROM admin_sessions')).toEqual([{ expires_at: new Date(T0 + ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000).toISOString() }]);
  });

  it('logout (DELETE) revokes the session once and clears the cookie with Max-Age=0; without a revocable session it is 401', async () => {
    const h = harness();
    const token = await signedIn(h);
    h.clock = T0 + MINUTE;
    const logout = await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: { ...SAME_ORIGIN, cookie: `sc_admin=${token}` } }), h.options);
    expect(logout.status).toBe(200);
    expect(await bodyOf(logout)).toEqual({ data: { authenticated: false } });
    expect(logout.headers.getSetCookie()).toEqual(['sc_admin=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict']);
    expect(resolveAdminSession(withCookie(token), h.options)).toBeNull();
    expect(query(h.dbPath, 'SELECT revoked_at FROM admin_sessions')).toEqual([{ revoked_at: new Date(T0 + MINUTE).toISOString() }]);
    h.clock = T0 + 2 * MINUTE;
    const again = await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: { ...SAME_ORIGIN, cookie: `sc_admin=${token}` } }), h.options);
    expect(again.status).toBe(401);
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(query(h.dbPath, 'SELECT revoked_at FROM admin_sessions')).toEqual([{ revoked_at: new Date(T0 + MINUTE).toISOString() }]); // set once
    const noCookie = await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: SAME_ORIGIN }), h.options);
    expect(noCookie.status).toBe(401);
    expect(((await bodyOf(noCookie)) as { error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    const withBody = await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: SAME_ORIGIN, body: '{"x":1}' }), h.options);
    expect(withBody.status).toBe(400);
  });

  it('malformed, duplicated, unknown or oversized cookies never resolve (no session fixation, no DB access for bad shapes)', async () => {
    const h = harness();
    const token = await signedIn(h);
    const touch = vi.spyOn(h.sessions, 'touchLive');
    for (const header of ['sc_admin=short', `sc_admin=${token}!`, `sc_admin=${token}; sc_admin=${token}`, `x=${'a'.repeat(9000)}; sc_admin=${token}`, '']) {
      expect(resolveAdminSession(new Request('http://localhost/admin', { headers: { cookie: header } }), h.options)).toBeNull();
    }
    expect(touch).not.toHaveBeenCalled();
    expect(resolveAdminSession(withCookie('A'.repeat(43)), h.options)).toBeNull(); // well-formed, unknown
    expect(resolveAdminSession(withCookie(token, '__Host-sc_admin'), h.options)).toBeNull(); // wrong name for a plain request
    expect(resolveAdminSession(withCookie(token), h.options)).not.toBeNull(); // positive control
    expect(resolveAdminSession(withCookie(token), { ...h.options, credentials: null })).toBeNull(); // admin disabled
  });

  it('an anonymous-user cookie cannot access admin, and the admin cookie is never accepted on user routes (ARC-ID-16)', async () => {
    const h = harness();
    const env = h.env;
    const anon = await env.identity.createAnonymousUser();
    for (const name of ['sc_session', 'sc_admin']) {
      // the anonymous token is not an admin session even under the admin cookie name
      expect(resolveAdminSession(new Request('http://localhost/admin', { headers: { cookie: `${name}=${anon.token}` } }), h.options)).toBeNull();
    }
    const logout = await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: { ...SAME_ORIGIN, cookie: `sc_session=${anon.token}` } }), h.options);
    expect(logout.status).toBe(401);
    expect(query<{ revoked_at: string | null }>(env.dbPath, 'SELECT revoked_at FROM sessions')).toEqual([{ revoked_at: null }]);
    const adminToken = await signedIn(h);
    const user = await getOrCreateSession(new Request('http://localhost/api/session', { headers: { cookie: `sc_admin=${adminToken}` } }), { identity: env.identity, trustProxy: false });
    expect(user.outcome).toBe('created'); // the admin cookie is ignored by the user session layer
    expect(user.userId).not.toBe(anon.userId);
  });

  it('migration 0007: STRICT admin_sessions with exactly the ARC-ENT-13 columns, checks, immutability and set-once triggers, no IP', () => {
    const env = newSessionEnv('schema');
    const raw = new DatabaseSync(env.dbPath);
    try {
      const checksum = createHash('sha256').update(readFileSync(join(root, 'migrations', '0007_admin_sessions.sql'))).digest('hex');
      expect(raw.prepare('SELECT id, name, checksum FROM schema_migrations WHERE id = 7').get()).toEqual({ id: 7, name: 'admin_sessions', checksum });
      expect(raw.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get('admin_sessions')).toEqual({ strict: 1 });
      expect(raw.prepare("SELECT name, type, \"notnull\" AS nn, pk FROM pragma_table_info('admin_sessions') ORDER BY cid").all()).toEqual([
        { name: 'id', type: 'TEXT', nn: 1, pk: 1 },
        { name: 'token_hash', type: 'TEXT', nn: 1, pk: 0 },
        { name: 'created_at', type: 'TEXT', nn: 1, pk: 0 },
        { name: 'last_seen_at', type: 'TEXT', nn: 1, pk: 0 },
        { name: 'expires_at', type: 'TEXT', nn: 1, pk: 0 },
        { name: 'revoked_at', type: 'TEXT', nn: 0, pk: 0 },
      ]);
      expect(raw.prepare("SELECT count(*) AS n FROM pragma_foreign_key_list('admin_sessions')").get()).toEqual({ n: 0 });
      const sql = readFileSync(join(root, 'migrations', '0007_admin_sessions.sql'), 'utf8').replace(/--.*$/gm, '');
      expect(sql.match(/CREATE\s+TABLE\s+(\w+)/gi)).toEqual(['CREATE TABLE admin_sessions']);
      expect(sql).not.toMatch(/\bip\b|address|user_agent|user_id|password/i);
      const good = { id: '11111111-1111-4111-8111-111111111111', token_hash: 'a'.repeat(64), created_at: '2030-01-15T12:00:00.000Z', last_seen_at: '2030-01-15T12:00:00.000Z', expires_at: '2030-01-15T16:00:00.000Z', revoked_at: null };
      const insert = (row: Record<string, string | null>) => raw.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)').run(row['id'] ?? null, row['token_hash'] ?? null, row['created_at'] ?? null, row['last_seen_at'] ?? null, row['expires_at'] ?? null, row['revoked_at'] ?? null);
      insert(good);
      const bad: Record<string, string | null>[] = [
        { id: 'not-a-uuid' },
        { token_hash: 'A'.repeat(64) },
        { token_hash: 'a'.repeat(63) },
        { token_hash: `${'a'.repeat(63)}\u0000` },
        { created_at: '2030-01-15 12:00:00' },
        { expires_at: '2030-01-15T12:00:00.000Z' }, // not after created_at
        { last_seen_at: '2030-01-15T11:59:59.999Z' }, // before created_at
        { revoked_at: 'yesterday' },
      ];
      for (const [i, override] of bad.entries()) {
        const row = { ...good, id: `2222222${i}-2222-4222-8222-222222222222`, token_hash: `${String(i)}${'b'.repeat(63)}`, ...override };
        expect(() => insert(row), JSON.stringify(override)).toThrow(/CHECK constraint failed/);
      }
      expect(() => insert({ ...good, id: '33333333-3333-4333-8333-333333333333' })).toThrow(/UNIQUE/);
      for (const column of ['id', 'token_hash', 'created_at', 'expires_at']) {
        expect(() => raw.prepare(`UPDATE admin_sessions SET ${column} = ${column}`).run(), column).toThrow(/immutable/);
      }
      raw.prepare("UPDATE admin_sessions SET last_seen_at = '2030-01-15T12:05:00.000Z'").run();
      raw.prepare("UPDATE admin_sessions SET revoked_at = '2030-01-15T12:06:00.000Z'").run();
      expect(() => raw.prepare("UPDATE admin_sessions SET revoked_at = '2030-01-15T12:07:00.000Z'").run()).toThrow(/set once/);
    } finally {
      raw.close();
    }
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* CSRF, methods, disabled admin (ARC-SEC-8, ARC-API-6, ARC-ADM-1, ARC-API-10)                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('CSRF on login and logout (ARC-SEC-5, ARC-SEC-8)', () => {
  it('cross-site, null, mismatched and header-less requests are 403 and non-JSON bodies 415, before the limiter and verifier', async () => {
    const h = harness();
    const token = cookieToken((await login(h, PASSWORD)).headers.getSetCookie()[0] as string);
    const cases: [Record<string, string>, number][] = [
      [{ origin: 'https://evil.example' }, 403],
      [{ origin: 'null' }, 403],
      [{ origin: 'http://localhost:3001' }, 403],
      [{ 'sec-fetch-site': 'cross-site' }, 403],
      [{ 'sec-fetch-site': 'same-site' }, 403],
      [{ 'content-type': 'text/plain' }, 415],
      [{ 'content-type': 'application/x-www-form-urlencoded' }, 415],
    ];
    for (const [headers, status] of cases) {
      const response = await login(h, PASSWORD, headers);
      expect(response.status, JSON.stringify(headers)).toBe(status);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    const bare = await handleAdminLogin(new Request(URL_HTTP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: USERNAME, password: PASSWORD }) }), h.options);
    expect(bare.status).toBe(403);
    expect(h.verify.calls).toBe(1); // only the initial sign-in
    expect(h.state.globalOnly.failures).toHaveLength(0);
    const crossLogout = await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: { origin: 'https://evil.example', host: 'localhost:3000', cookie: `sc_admin=${token}` } }), h.options);
    expect(crossLogout.status).toBe(403);
    expect(crossLogout.headers.getSetCookie()).toEqual([]);
    expect(resolveAdminSession(new Request('http://localhost/admin', { headers: { cookie: `sc_admin=${token}` } }), h.options)).not.toBeNull();
  });
});

describe('methods and disabled admin (ARC-ADM-1, ARC-API-6, ARC-API-10)', () => {
  it('enabled: every method other than POST/DELETE is 405 with Allow: POST, DELETE', () => {
    const response = adminSessionMethodNotAllowed({ credentials: CREDENTIALS });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, DELETE');
  });

  it('unset credentials: every method of /api/admin/session is 404 NOT_FOUND; the login page is notFound(); the admin pages and routes are exactly these', async () => {
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    expect(isAdminEnabled()).toBe(false);
    const post = await adminRoute.POST(loginReq(PASSWORD));
    const del = await adminRoute.DELETE(new Request(URL_HTTP, { method: 'DELETE', headers: SAME_ORIGIN }));
    const crossSite = await adminRoute.POST(loginReq(PASSWORD, { origin: 'https://evil.example' }));
    const plain = (method: string): Request => new Request(URL_HTTP, { method, headers: SAME_ORIGIN });
    for (const response of [post, del, crossSite, adminRoute.GET(plain('GET')), adminRoute.HEAD(plain('HEAD')), adminRoute.OPTIONS(plain('OPTIONS')), adminRoute.PUT(plain('PUT')), adminRoute.PATCH(plain('PATCH'))]) {
      expect(response.status).toBe(404);
      expect(((await bodyOf(response)) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
      expect(response.headers.get('allow')).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    let caught: unknown;
    try {
      await AdminLoginPage({ searchParams: Promise.resolve({}) });
    } catch (error) {
      caught = error;
    }
    expect(String((caught as { digest?: unknown }).digest)).toMatch(/404/);
    // Any other /admin/* or /api/admin/* has no route at all (Next answers 404)
    expect(walk(join(root, 'src/app/admin')).map((f) => relative(join(root, 'src/app/admin'), f)).sort()).toEqual(['AdminFrame.tsx', 'AdminMenu.tsx', 'OverviewView.tsx', 'ReloadOnRestore.tsx', 'activity.ts', 'admin.css', 'ads/AdsAdmin.tsx', 'ads/ads.css', 'ads/layout.tsx', 'ads/logic.ts', 'ads/page.tsx', 'eltoque/EltoqueAdmin.tsx', 'eltoque/layout.tsx', 'eltoque/logic.ts', 'eltoque/page.tsx', 'login/LoginForm.tsx', 'login/layout.tsx', 'login/logic.ts', 'login/page.tsx', 'metrics/MetricsView.tsx', 'metrics/layout.tsx', 'metrics/logic.ts', 'metrics/page.tsx', 'navigation.ts', 'overview.ts', 'page.tsx', 'parts.tsx', 'rates/RatesAdmin.tsx', 'rates/layout.tsx', 'rates/logic.ts', 'rates/page.tsx', 'security/SecurityView.tsx', 'security/layout.tsx', 'security/page.tsx', 'session-expired.ts', 'system/SystemView.tsx', 'system/layout.tsx', 'system/logic.ts', 'system/page.tsx', 'use-panel-data.ts', 'words.ts']);
    expect(walk(join(root, 'src/app/api/admin')).map((f) => relative(join(root, 'src/app/api/admin'), f)).sort()).toEqual(['ads/[entity]/[id]/route.ts', 'ads/[entity]/route.ts', 'ads/route.ts', 'eltoque/instruments/[code]/route.ts', 'eltoque/route.ts', 'eltoque/sync/route.ts', 'eltoque/test/route.ts', 'metrics/route.ts', 'overview/route.ts', 'rates/manual/[id]/revoke/route.ts', 'rates/manual/route.ts', 'rates/route.ts', 'security/route.ts', 'security/sessions/route.ts', 'session/route.ts', 'system/route.ts']);
    // only one of the two set is not "admin enabled" either (and fails startup, CFG-X5)
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_ACCESS', 'private');
    expect(isAdminEnabled()).toBe(false);
  });

  it('enabled through the environment: the route performs a real login and the login page renders the form', async () => {
    vi.stubEnv('ADMIN_USERNAME', USERNAME);
    vi.stubEnv('ADMIN_ACCESS', 'private');
    vi.stubEnv('ADMIN_PASSWORD_HASH', HASH_STRING);
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('TRUST_PROXY', 'false');
    expect(isAdminEnabled()).toBe(true);
    const ok = await adminRoute.POST(loginReq(PASSWORD));
    expect(ok.status).toBe(201);
    // The guard runs first — without the admin cookie 401, with a live admin session the existing 405
    expect(adminRoute.GET(new Request(URL_HTTP, { method: 'GET', headers: SAME_ORIGIN })).status).toBe(401);
    const cookie = `sc_admin=${cookieToken(ok.headers.getSetCookie()[0] as string)}`;
    expect(adminRoute.GET(new Request(URL_HTTP, { method: 'GET', headers: { ...SAME_ORIGIN, cookie } })).status).toBe(405);
    const html = renderToStaticMarkup(await AdminLoginPage({ searchParams: Promise.resolve({ status: 'invalid' }) }));
    expect(html).toContain('name="username"');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toMatch(/<form(?=[^>]* method="post")(?=[^>]* action="\/api\/admin\/session")/); // without it the browser would put the credentials in the address
    expect(html).toContain('Usuario o contraseña incorrectos.');
    expect(html).toContain('autoComplete="current-password"');
    expect(html).not.toContain(HASH_STRING);
    expect(html).not.toContain(USERNAME);
  }, 30_000);

  it('the HTML form goes through the same checks: the same cookie on success, the same lockout, and no submitted value in any answer', async () => {
    const h = harness();
    const post = (fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> =>
      handleAdminSessionForm(new Request(URL_HTTP, { method: 'POST', headers: { ...SAME_ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() }), h.options);
    const ok = await post({ username: USERNAME, password: PASSWORD });
    expect([ok.status, ok.headers.get('location'), ok.headers.get('cache-control')]).toEqual([303, '/admin', 'no-store']);
    expect(ok.headers.getSetCookie()[0]).toMatch(/^sc_admin=[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Strict$/);
    expect((await post({ username: USERNAME, password: PASSWORD }, { origin: 'https://evil.example' })).headers.get('location')).toBe('/admin/login?status=error');
    expect((await post({ username: '', password: '' })).headers.get('location')).toBe('/admin/login?status=invalid');
    for (let i = 0; i < 10; i += 1) expect((await post({ username: USERNAME, password: `wrong-${i}` })).headers.get('location')).toBe('/admin/login?status=invalid');
    const locked = await post({ username: USERNAME, password: PASSWORD });
    expect([locked.headers.get('location'), locked.headers.getSetCookie()]).toEqual(['/admin/login?status=limited', []]);
  });

  it('the login page shows only its own fixed messages, never text taken from the address', () => {
    expect(messageFor('invalid')).toBe('Usuario o contraseña incorrectos.');
    for (const unknown of [undefined, '', 'x', '<b>', 'constructor', '__proto__', ['invalid']]) expect(messageFor(unknown)).toBe('');
  });

  it('a DELETE whose body is an empty stream (what the server presents for a browser DELETE without a body) logs out; one with content and no content type stays 415', async () => {
    const h = harness();
    const token = cookieToken((await login(h, PASSWORD)).headers.getSetCookie()[0] as string);
    const send = (chunks: string[]): Promise<Response> => {
      const body = new ReadableStream({ start: (c) => { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); } });
      return handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: { origin: SAME_ORIGIN.origin, host: SAME_ORIGIN.host, cookie: `sc_admin=${token}` }, body, duplex: 'half' } as RequestInit), h.options);
    };
    expect((await send(['{}'])).status).toBe(415);
    expect((await send([])).status).toBe(200);
    expect((await send([])).status).toBe(401);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Configuration (§4 rows, CFG-X5, ARC-CFG-2/6/9)                                                                      */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('ADMIN_USERNAME / ADMIN_PASSWORD_HASH configuration (CFG-X5)', () => {
  const BASE = { NODE_ENV: 'development' };
  const issuesOf = (env: Record<string, string>): unknown => {
    try {
      loadConfig({ ...BASE, ...env });
      return null;
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain(env['ADMIN_PASSWORD_HASH'] || '\u0000never');
      return (error as ConfigError).issues;
    }
  };
  const b64 = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');
  const phc = (ln: number, r: number, p: number, salt = randomBytes(16), hash = randomBytes(32)): string => `$scrypt$ln=${ln},r=${r},p=${p}$${b64(salt)}$${b64(hash)}`;

  it('a valid pair loads and leaves the Config shape unchanged; unset or empty (E≡U) both mean admin disabled', () => {
    const config = loadConfig({ ...BASE, ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: HASH_STRING });
    expect(Object.keys(config).sort()).toEqual(['adsEnabled', 'appVersion', 'buildSha', 'buildTime', 'dataDir', 'logLevel', 'nodeEnv', 'port', 'rateProvider']);
    expect(issuesOf({ ADMIN_USERNAME: '', ADMIN_PASSWORD_HASH: '' })).toBeNull();
    expect(issuesOf({})).toBeNull();
    expect(readAdminCredentials({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: HASH_STRING })?.username).toBe(USERNAME);
    expect(readAdminCredentials({ ADMIN_USERNAME: '', ADMIN_PASSWORD_HASH: '' })).toBeNull();
    expect(readAdminCredentials({})).toBeNull();
  });

  it('CFG-X5: exactly one of the two set fails startup naming the missing variable (both directions); a passing control', () => {
    expect(issuesOf({ ADMIN_USERNAME: USERNAME })).toEqual([{ variable: 'ADMIN_PASSWORD_HASH', rule: 'CFG-X5' }]);
    expect(issuesOf({ ADMIN_PASSWORD_HASH: HASH_STRING })).toEqual([{ variable: 'ADMIN_USERNAME', rule: 'CFG-X5' }]);
    expect(issuesOf({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: '' })).toEqual([{ variable: 'ADMIN_PASSWORD_HASH', rule: 'CFG-X5' }]);
    expect(issuesOf({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: HASH_STRING })).toBeNull();
    expect(readAdminCredentials({ ADMIN_USERNAME: USERNAME })).toBeNull();
  });

  it('ADMIN_USERNAME must match ^[A-Za-z0-9._-]{3,64}$', () => {
    for (const bad of ['ab', 'a'.repeat(65), 'has space', 'ünïcode', 'semi;colon']) {
      expect(issuesOf({ ADMIN_USERNAME: bad, ADMIN_PASSWORD_HASH: HASH_STRING }), bad).toEqual([{ variable: 'ADMIN_USERNAME', rule: 'ADMIN_USERNAME_FORMAT' }]);
    }
    for (const good of ['abc', 'a'.repeat(64), 'Op.er_a-tor9']) expect(issuesOf({ ADMIN_USERNAME: good, ADMIN_PASSWORD_HASH: HASH_STRING }), good).toBeNull();
  });

  it('plaintext, placeholders, other algorithms and malformed PHC strings are refused at startup; the value is never echoed', () => {
    const cases: [string, string][] = [
      ['correct horse battery staple', 'ADMIN_PASSWORD_HASH_FORMAT'],
      ['hunter2', 'ADMIN_PASSWORD_HASH_FORMAT'],
      ['REPLACE_ME', 'ADMIN_PASSWORD_HASH_PLACEHOLDER'],
      ['$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g', 'ADMIN_PASSWORD_HASH_FORMAT'],
      ['$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234', 'ADMIN_PASSWORD_HASH_FORMAT'],
      [HASH_STRING.replace('$scrypt$', '$SCRYPT$'), 'ADMIN_PASSWORD_HASH_FORMAT'],
      [`${HASH_STRING}=`, 'ADMIN_PASSWORD_HASH_FORMAT'],
      [`${HASH_STRING}$extra`, 'ADMIN_PASSWORD_HASH_FORMAT'],
      [HASH_STRING.replace('ln=17', 'ln=017'), 'ADMIN_PASSWORD_HASH_FORMAT'],
      [HASH_STRING.replace(',r=8,p=1', ',p=1,r=8'), 'ADMIN_PASSWORD_HASH_FORMAT'],
      [` ${HASH_STRING}`, 'ADMIN_PASSWORD_HASH_FORMAT'],
      [phc(16, 8, 1), 'ADMIN_PASSWORD_HASH_PARAMETERS'],
      [phc(17, 7, 1), 'ADMIN_PASSWORD_HASH_PARAMETERS'],
      [phc(17, 8, 5), 'ADMIN_PASSWORD_HASH_PARAMETERS'],
      [phc(19, 8, 1), 'ADMIN_PASSWORD_HASH_PARAMETERS'], // 512 MiB > 256 MiB ceiling
      [phc(17, 8, 1, randomBytes(15)), 'ADMIN_PASSWORD_HASH_PARAMETERS'],
      [phc(17, 8, 1, randomBytes(16), randomBytes(31)), 'ADMIN_PASSWORD_HASH_PARAMETERS'],
      [phc(17, 8, 1, randomBytes(65)), 'ADMIN_PASSWORD_HASH_PARAMETERS'],
    ];
    for (const [value, rule] of cases) {
      expect(issuesOf({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: value }), value).toEqual([{ variable: 'ADMIN_PASSWORD_HASH', rule }]);
      expect(readAdminCredentials({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: value }), value).toBeNull(); // fails closed
    }
    for (const value of [phc(17, 8, 1), phc(18, 8, 1), phc(17, 16, 1), phc(17, 8, 4, randomBytes(64), randomBytes(64))]) {
      expect(issuesOf({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: value }), value).toBeNull();
    }
  });

  it('Malformed base64 fields stay FORMAT at any length; well-formed oversized fields stay PARAMETERS with no decode', () => {
    const fromSpy = vi.spyOn(Buffer, 'from');
    const decodes = (): number => fromSpy.mock.calls.filter((call) => (call as unknown[])[1] === 'base64').length;
    const salt = b64(randomBytes(16));
    const hash = b64(randomBytes(32));
    const withSalt = (text: string): string => `$scrypt$ln=17,r=8,p=1$${text}$${hash}`;
    const withHash = (text: string): string => `$scrypt$ln=17,r=8,p=1$${salt}$${text}`;
    const expectRule = (value: string, rule: string, zeroDecode: boolean): void => {
      fromSpy.mockClear();
      const result = parseScryptPhc(value);
      expect(result.ok ? 'OK' : result.rule, value.slice(0, 40)).toBe(rule);
      if (zeroDecode) expect(decodes(), value.slice(0, 40)).toBe(0);
      expect(issuesOf({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: value }), value.slice(0, 40)).toEqual(rule === 'OK' ? null : [{ variable: 'ADMIN_PASSWORD_HASH', rule }]);
    };
    // The reported vectors: 89 and 93 characters (≡ 1 mod 4) encode nothing → FORMAT, in either field, without decoding.
    for (const length of [89, 93]) {
      expect(length % 4).toBe(1);
      expectRule(withSalt('A'.repeat(length)), 'ADMIN_PASSWORD_HASH_FORMAT', true);
      expectRule(withHash('A'.repeat(length)), 'ADMIN_PASSWORD_HASH_FORMAT', true);
    }
    // Same class: an oversized field whose final quantum carries non-zero unused bits is not a canonical spelling → FORMAT.
    expectRule(withSalt(`${'A'.repeat(86)}B`), 'ADMIN_PASSWORD_HASH_FORMAT', true); // 87 chars (≡ 3), low 2 bits set
    expectRule(withHash(`${'A'.repeat(89)}B`), 'ADMIN_PASSWORD_HASH_FORMAT', true); // 90 chars (≡ 2), low 4 bits set
    // Unchanged below the ceiling: 85 (≡ 1) and a non-canonical 86 are FORMAT.
    expectRule(withSalt('A'.repeat(85)), 'ADMIN_PASSWORD_HASH_FORMAT', false);
    expectRule(withSalt(`${'A'.repeat(85)}B`), 'ADMIN_PASSWORD_HASH_FORMAT', false);
    // Stays closed: well-formed oversized fields (87/88 chars = 65/66 bytes, 8 MiB) are PARAMETERS with zero decodes.
    for (const text of [b64(randomBytes(65)), b64(randomBytes(66)), 'A'.repeat(8 * 1024 * 1024)]) {
      expectRule(withSalt(text), 'ADMIN_PASSWORD_HASH_PARAMETERS', true);
      expectRule(withHash(text), 'ADMIN_PASSWORD_HASH_PARAMETERS', true);
    }
    // Valid encodings still load, at the 64-byte ceiling (86 chars) and at the minimums.
    expectRule(withSalt(b64(randomBytes(64))), 'OK', false);
    expectRule(withHash(b64(randomBytes(64))), 'OK', false);
    expectRule(withSalt(salt), 'OK', false);
  });

  it('plaintext-looking ADMIN_PASSWORD_HASH → startup error: one redacted line naming the variable and rule, exit 1', () => {
    const lines: string[] = [];
    const exit = vi.fn((code: number) => {
      throw new Error(`exit ${code}`);
    }) as unknown as (code: number) => never;
    const plaintext = 'MyAdminPassw0rd-canary-51c2';
    expect(() => loadConfigOrExit({ NODE_ENV: 'production', COOKIE_SECRET: 'x'.repeat(40), RATE_PROVIDER: 'manual', DATA_DIR: '/data', ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: plaintext }, { writeError: (l) => lines.push(l), exit })).toThrow('exit 1');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({ level: 'error', msg: 'invalid configuration', issues: [{ variable: 'ADMIN_PASSWORD_HASH', rule: 'ADMIN_PASSWORD_HASH_FORMAT' }] });
    expect(lines[0]).not.toContain(plaintext);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Canary (ARC-SEC-4, ARC-SEC-12)                                                                                      */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('canary: password, hash and cookie never appear in logs or responses (ARC-SEC-4, ARC-SEC-12)', () => {
  it('across success, failure, lockout, logout and store failure, no canary reaches a body, a non-cookie header or a log line', async () => {
    const h = harness({ verifyPassword: undefined });
    const outputs: string[] = [];
    const record = async (response: Response): Promise<Response> => {
      outputs.push(await response.clone().text(), JSON.stringify([...response.headers].filter(([k]) => k !== 'set-cookie')));
      return response;
    };
    const ok = await record(await login(h, PASSWORD));
    const token = cookieToken(ok.headers.getSetCookie()[0] as string);
    await record(await handleAdminLogout(new Request(URL_HTTP, { method: 'DELETE', headers: { ...SAME_ORIGIN, cookie: `sc_admin=${token}` } }), h.options));
    const fast = { ...h.options, verifyPassword: fakeVerifier() };
    for (let i = 0; i < 12; i += 1) await record(await handleAdminLogin(loginReq(`${WRONG}-${i}`), fast));
    await record(await handleAdminLogin(loginReq(PASSWORD), { ...fast, sessions: canarySessions(token), state: createAdminLoginState() }));
    const all = [...outputs, ...h.logs].join('\n');
    for (const canary of [PASSWORD, HASH_STRING, b64Salt(), token, hashAdminToken(token), USERNAME, WRONG]) expect(all, canary.slice(0, 12)).not.toContain(canary);
    expect(h.logs.length).toBeGreaterThan(0);
  }, 30_000);
});

/** A session store whose writes fail with a message full of canaries (the port now includes `transaction`). */
function canarySessions(token: string): AdminSessionRepository {
  const store: AdminSessionRepository = {
    create: () => {
      throw new Error(`${PASSWORD} ${HASH_STRING} ${token}`);
    },
    findLive: () => null,
    touchLive: () => null,
    revoke: () => false,
    revokeAll: () => 0,
    listLive: () => [],
    newestCreatedAt: () => null,
    transaction: (work) => work({ adminSessions: store, audit: { append() {} } }),
  };
  return store;
}

function b64Salt(): string {
  return SALT.toString('base64').replace(/=+$/, '');
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Source helpers                                                                                                      */
/* ------------------------------------------------------------------------------------------------------------------ */

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function specifiers(text: string): string[] {
  return [...code(text).matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1] as string);
}
