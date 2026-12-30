/** Author: Roberto Martin — www.getconnection.us */
import { createHash, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import nextConfig from '../../next.config';
import { config as proxyConfig, proxy } from '../../src/proxy';
import AdminAdsPage from '../../src/app/admin/ads/page';
import AdminLoginPage from '../../src/app/admin/login/page';
import AdminEltoquePage from '../../src/app/admin/eltoque/page';
import AdminMetricsPage from '../../src/app/admin/metrics/page';
import AdminHomePage from '../../src/app/admin/page';
import AdminSecurityPage from '../../src/app/admin/security/page';
import AdminSystemPage from '../../src/app/admin/system/page';
import AdminRatesPage from '../../src/app/admin/rates/page';
import { ADMIN_AUDIT_SUMMARIES } from '../../src/server/admin/audit';
import { settleAdminSessions,
  ADMIN_ABSOLUTE_LIFETIME_SECONDS,
  ADMIN_IDLE_TIMEOUT_SECONDS,
  ADMIN_PLAIN_COOKIE_NAME,
  ADMIN_SECURE_COOKIE_NAME,
  CLIENT_FAILURE_LIMIT,
  GLOBAL_BREAKER_FAILURE_LIMIT,
  GLOBAL_ONLY_FAILURE_LIMIT,
  LOCKOUT_BASE_MS,
  LOCKOUT_MAX_MS,
  LOGIN_WINDOW_MS,
  createAdminLoginState,
  handleAdminLogin,
  handleAdminLogout,
  hashAdminToken,
  type AdminAuthOptions,
  type PasswordVerifier,
} from '../../src/server/admin/auth';
import { captureAdsFlagAtStartup } from '../../src/server/ads/flag';
import { ADMIN_SHELL_PAGES, ADMIN_UNAUTHENTICATED_INGRESS, requireAdmin } from '../../src/server/admin/guard';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { defaultProviderSync } from '../../src/server/rates/http';
import { DATABASE_FILE_NAME } from '../../src/server/db/connection';
import { createAdminSessionRepository } from '../../src/server/db/admin-session-repository';
import { SECURE_COOKIE_NAME as USER_SECURE_COOKIE_NAME, PLAIN_COOKIE_NAME as USER_PLAIN_COOKIE_NAME } from '../../src/server/identity/http';
import type { AdminCredentials } from '../../src/server/config';
import { fileBytesContain, installMigratedTemplate, newMigratedDataDir, operatorSql, query } from '../identity/support';
import { simulatedAnswer } from '../support/eltoque-simulator.mjs';

/**
 * Independent-grade verification of the admin surface (ARC-ADM-1…4, ARC-ID-16, ARC-SEC-4/8/10/11/12,
 * ARC-API-5/6/8/10, ARC-ENT-13). Nothing here changes behaviour: every check drives the REAL route modules, handlers and
 * repositories over real SQLite and compares them against inventories derived from the file tree and from the code that owns
 * the contract (the route files, `ADMIN_SHELL_PAGES`, `ADMIN_UNAUTHENTICATED_INGRESS`, `ADMIN_AUDIT_SUMMARIES`, the limiter
 * constants), so a new admin page, route, mutation or audit action that is not covered fails a test here.
 * The checklist `docs/operations/ADMIN_SECURITY_CHECKLIST.md` maps each control to the test names below.
 */

installMigratedTemplate();
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const MINUTE = 60_000;
const T0 = Date.UTC(2030, 0, 15, 12, 0, 0, 0);
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Canaries and fixtures (test-only values; no real secret exists in this file)                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

const USERNAME = 'canary-admin-user-8842';
const PASSWORD = 'canary-admin-password-8842 (test only)';
const WRONG_PASSWORD = 'canary-wrong-password-7713 (test only)';
/** Fixed salt: the fixture hash is the same on every run (E-TEST-1: no randomness without a seeded source). */
const SALT = createHash('sha256').update('p08-t06r1/fixture-salt').digest().subarray(0, 16);
const HASH_STRING = formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: SALT, hash: scryptSync(PASSWORD.normalize('NFC'), SALT, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 268435456 }) });
const parsedHash = parseScryptPhc(HASH_STRING);
if (!parsedHash.ok) throw new Error('fixture hash must parse');
const CREDENTIALS: AdminCredentials = { username: USERNAME, passwordHash: parsedHash.value, access: 'private', secondStep: { state: 'OFF' } };

/* ------------------------------------------------------------------------------------------------------------------ */
/* Deterministic entropy and time (E-TEST-1): a seeded byte source and a frozen Date; nothing here reads the real clock   */
/* ------------------------------------------------------------------------------------------------------------------ */

let drawn = 0;
/** `length` bytes from a SHA-256 counter stream seeded by a fixed label; the counter restarts before every test, so a run is reproducible. */
function seededBytes(length: number): Buffer {
  const out = Buffer.alloc(length);
  const draw = drawn++;
  for (let offset = 0, block = 0; offset < length; block += 1, offset += 32) {
    createHash('sha256').update(`p08-t06r1/seeded-bytes/${draw}/${block}`).digest().copy(out, offset, 0, Math.min(32, length - offset));
  }
  return out;
}
const seededToken = (): string => seededBytes(32).toString('base64url');
/** A version-4-shaped UUID built from the seeded source. */
function seededUuid(): string {
  const bytes = seededBytes(16);
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

beforeEach(() => {
  drawn = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
const COOKIE_SECRET_CANARY = 'canary-cookie-secret-0123456789abcdef0123456789abcdef';
const GATE_CANARY = 'D-424';
const DB_FAILURE_CANARY = 'canary-db-failure-5521';
const ORIGIN = 'http://localhost:3000';
/** Next's own compiler of `config.matcher` (the regexp it evaluates at runtime). The package ships it untyped, so it is loaded and typed here. */
const { getMiddlewareMatchers } = createRequire(import.meta.url)('next/dist/build/analysis/get-page-static-info') as {
  getMiddlewareMatchers: (matcher: unknown, nextConfig: unknown) => Array<{ regexp: string; originalSource: string }>;
};
const SAME_ORIGIN = { origin: ORIGIN, host: 'localhost:3000', 'content-type': 'application/json' };

interface Env {
  readonly dir: string;
  readonly dbPath: string;
}

/** Enables admin through the environment, like production: the route modules read `ADMIN_*`, `DATA_DIR` and `TRUST_PROXY` themselves. */
function enableAdmin(): Env {
  closeDatabase();
  const dir = newMigratedDataDir();
  vi.stubEnv('ADMIN_USERNAME', USERNAME);
  vi.stubEnv('ADMIN_ACCESS', 'private');
  vi.stubEnv('ADMIN_PASSWORD_HASH', HASH_STRING);
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('TRUST_PROXY', 'false');
  vi.stubEnv('COOKIE_SECRET', COOKIE_SECRET_CANARY);
  vi.stubEnv('ADS_GATE_APPROVAL_REF', GATE_CANARY);
  vi.stubEnv('ADS_ENABLED', 'true'); // only so that the sweep covers its routes too; while it is off they are 404 (panel.test.ts)
  captureAdsFlagAtStartup();
  return { dir, dbPath: join(dir, DATABASE_FILE_NAME) };
}

/** elTOQUE as the source, answered in memory with invented values that include a currency not known here (GBP). */
function useSimulatedEltoque(): void {
  vi.stubEnv('RATE_PROVIDER', 'eltoque');
  vi.stubEnv('ELTOQUE_API_TOKEN', 'test-only-not-a-secret-security-sweep');
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(simulatedAnswer('new-currency', new Date()))));
}

function disableAdmin(): void {
  vi.stubEnv('ADMIN_USERNAME', '');
  vi.stubEnv('ADMIN_PASSWORD_HASH', '');
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Inventory of the real admin surface (derived from the file tree, never hardcoded)                                     */
/* ------------------------------------------------------------------------------------------------------------------ */

type Handler = (request: Request, context?: unknown) => Response | Promise<Response>;
interface RouteModule {
  readonly path: string;
  readonly file: string;
  readonly methods: Map<string, Handler>;
}

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));

async function inventory(): Promise<{ pages: string[]; routes: RouteModule[] }> {
  const app = join(root, 'src/app');
  const pages: string[] = [];
  const routes: RouteModule[] = [];
  for (const base of ['admin', join('api', 'admin')]) {
    for (const file of walk(join(app, base))) {
      const name = file.slice(file.lastIndexOf(sep) + 1);
      const path = `/${relative(app, file.slice(0, file.lastIndexOf(sep))).split(sep).join('/')}`;
      if (/^page\.(tsx|ts|jsx|js)$/.test(name)) pages.push(path);
      if (/^route\.(ts|js)$/.test(name)) {
        const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
        const methods = new Map<string, Handler>();
        for (const method of HTTP_METHODS) if (typeof mod[method] === 'function') methods.set(method, mod[method] as Handler);
        routes.push({ path, file: relative(root, file), methods });
      }
    }
  }
  return { pages: pages.sort(), routes: routes.sort((a, b) => a.path.localeCompare(b.path)) };
}

/** Dynamic segments of the route paths get a value; the context is a rejecting promise when the guard must run first. */
const paramsOf = (path: string): Record<string, string> => Object.fromEntries([...path.matchAll(/\[(\w+)\]/g)].map((m) => [m[1] as string, m[1] === 'id' ? seededUuid() : 'advertisers']));
const urlOf = (path: string): string => `${ORIGIN}${path.replace(/\[(\w+)\]/g, (_m, key: string) => paramsOf(path)[key] ?? 'x')}`;
const rejectingContext = (): { params: Promise<never> } => {
  const params = Promise.reject(new Error('the guard must run before the route parameters are read'));
  params.catch(() => undefined);
  return { params };
};

/* ------------------------------------------------------------------------------------------------------------------ */
/* Recorder: every response of the file is kept for the canary sweep                                                     */
/* ------------------------------------------------------------------------------------------------------------------ */

interface Seen {
  readonly label: string;
  readonly status: number;
  readonly headers: [string, string][];
  readonly body: string;
}
const transcript: Seen[] = [];

async function record(label: string, response: Response): Promise<Response> {
  transcript.push({ label, status: response.status, headers: [...response.headers.entries()], body: await response.clone().text() });
  return response;
}

type HeadersMap = Record<string, string | undefined>;
/** Same-origin JSON by default; a header given as `undefined` is REMOVED from the defaults (to test a missing Origin, for example). */
const request = (method: string, url: string, init: { cookie?: string; body?: unknown; headers?: HeadersMap } = {}): Request => {
  const merged: HeadersMap = { ...SAME_ORIGIN, ...(init.cookie === undefined ? {} : { cookie: init.cookie }), ...init.headers };
  const headers = Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return new Request(url, { method, headers, ...(init.body === undefined || method === 'GET' || method === 'HEAD' ? {} : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }) });
};

async function call(route: RouteModule, method: string, init: { cookie?: string; body?: unknown; headers?: HeadersMap; params?: boolean } = {}): Promise<Response> {
  const handler = route.methods.get(method) as Handler;
  const context = init.params === false ? rejectingContext() : { params: Promise.resolve(paramsOf(route.path)) };
  return record(`${method} ${route.path}`, await handler(request(method, urlOf(route.path), init), context));
}

/** A live admin session inserted through the real repository; returns its cookie header. */
function newSession(env: Env, options: { createdMs?: number; expiresMs?: number; revokedAt?: string } = {}): string {
  settleAdminSessions(); // the process takes charge of the sessions first; what was open before is closed
  const sessions = createAdminSessionRepository(openDatabase({ dataDir: env.dir }));
  const token = seededToken();
  const createdMs = options.createdMs ?? T0;
  sessions.create({ id: seededUuid(), tokenHash: hashAdminToken(token), createdAt: new Date(createdMs).toISOString(), expiresAt: new Date(options.expiresMs ?? createdMs + ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000).toISOString() });
  if (options.revokedAt !== undefined) sessions.revoke(hashAdminToken(token), options.revokedAt);
  return `${ADMIN_PLAIN_COOKIE_NAME}=${token}`;
}

/** Every route and method with a fresh live session and a harmless body: records the answers (used by the header and cookie checks). */
async function sweepAuthenticated(env: Env): Promise<void> {
  const { routes } = await inventory();
  for (const route of routes) {
    for (const method of HTTP_METHODS) {
      if (route.path === '/api/admin/session' && method === 'POST') continue;
      await call(route, method, { cookie: newSession(env), body: method === 'GET' || method === 'HEAD' ? undefined : {} });
    }
  }
}

const rowsOf = (env: Env, table: string): unknown[] => query(env.dbPath, `SELECT * FROM ${table} ORDER BY rowid`);
const countOf = (env: Env, table: string): number => (query<{ n: number }>(env.dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;
const STATE_TABLES = ['admin_sessions', 'admin_audit', 'manual_rates', 'advertisers', 'ad_slots', 'campaigns', 'creatives', 'campaign_slots', 'sessions', 'users'];
/**
 * Every state table, row by row. `admin_sessions.last_seen_at` is masked: by design (ARC-ID-16) an UNSAFE request that
 * presents a live session records its use before the CSRF check, so a refused mutation may slide the idle window; nothing else changes.
 */
const snapshot = (env: Env): unknown[] =>
  STATE_TABLES.map((table) => rowsOf(env, table).map((row) => (table === 'admin_sessions' ? { ...(row as Record<string, unknown>), last_seen_at: '*' } : row)));
const auditRows = (env: Env): { action: string; target: string | null; summary: string; request_id: string; at: string }[] =>
  query(env.dbPath, 'SELECT action, target, summary, request_id, at FROM admin_audit ORDER BY rowid');

interface Body {
  data?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  error?: { code: string; requestId: string };
}
const bodyOf = async (response: Response): Promise<Body> => JSON.parse(await response.clone().text()) as Body;
const setCookieOf = (response: Response): string[] => response.headers.getSetCookie();

/** The pages a request can reach, with their classification from the code that owns it. */
const SHELL = [...ADMIN_SHELL_PAGES];
const INGRESS = [...ADMIN_UNAUTHENTICATED_INGRESS];
const PAGE_COMPONENTS: Record<string, () => unknown> = {
  '/admin': () => (AdminHomePage() as ReactElement<{ children: ReactElement }>).props.children, // its frame needs a request
  '/admin/security': () => AdminSecurityPage(),
  '/admin/system': () => AdminSystemPage(),
  '/admin/login': () => AdminLoginPage({ searchParams: Promise.resolve({}) }),
  '/admin/ads': () => AdminAdsPage(),
  '/admin/eltoque': () => AdminEltoquePage(),
  '/admin/metrics': () => AdminMetricsPage(),
  '/admin/rates': () => AdminRatesPage(),
};

/* ================================================================================================================== */
/* 1. Unauthenticated route sweep (ARC-ADM-1, ARC-API-10, ARC-SEC-8)                                                     */
/* ================================================================================================================== */

describe('1. unauthenticated route sweep', () => {
  it('SEC-1.1 every admin page and route file is classified: ingress, admin-shell or protected; an unclassified page fails here', async () => {
    const { pages, routes } = await inventory();
    const pageEntries = pages.map((path) => `GET ${path}`);
    // pages cannot run the guard: each must be the exact ingress page or an explicit admin-shell page
    expect(pageEntries.sort()).toEqual([...new Set([...INGRESS.filter((e) => e.startsWith('GET ')), ...SHELL])].sort());
    expect(INGRESS.slice().sort()).toEqual(['GET /admin/login', 'POST /api/admin/session']);
    expect(SHELL.some((entry) => entry.includes('/api/'))).toBe(false);
    for (const entry of SHELL) expect(INGRESS).not.toContain(entry);
    // every route file exports all seven methods, so no method can fall through to a framework default (HEAD, OPTIONS)
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) expect([...route.methods.keys()].sort(), route.path).toEqual([...HTTP_METHODS].sort());
    // every page has a component this suite renders (the shell/disabled checks below iterate PAGE_COMPONENTS)
    for (const path of pages) expect(Object.keys(PAGE_COMPONENTS), path).toContain(path);
  });

  it('SEC-1.2 every method of every protected route is 401 UNAUTHENTICATED for: no cookie, malformed cookies, unknown token, expired, idle-expired and revoked sessions — before CSRF and before the params are read — and writes nothing', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const ingress = new Set(INGRESS);
    const now = T0;
    const unknown = `${ADMIN_PLAIN_COOKIE_NAME}=${seededToken()}`;
    const absoluteExpired = newSession(env, { createdMs: now - 5 * 3_600_000, expiresMs: now - 3_600_000 });
    const idleExpired = newSession(env, { createdMs: now - 20 * MINUTE });
    const revoked = newSession(env, { revokedAt: new Date(now).toISOString() });
    const valid = newSession(env);
    const token = valid.slice(`${ADMIN_PLAIN_COOKIE_NAME}=`.length);
    const cookies: [string, string | undefined][] = [
      ['no cookie', undefined],
      ['empty value', `${ADMIN_PLAIN_COOKIE_NAME}=`],
      ['too short', `${ADMIN_PLAIN_COOKIE_NAME}=abc`],
      ['not base64url', `${ADMIN_PLAIN_COOKIE_NAME}=${'!'.repeat(43)}`],
      ['oversized header', `${ADMIN_PLAIN_COOKIE_NAME}=${'a'.repeat(9000)}`],
      ['duplicated name', `${valid}; ${ADMIN_PLAIN_COOKIE_NAME}=${token}`],
      ['wrong name', `session=${token}`],
      ['secure-prefixed name over http', `${ADMIN_SECURE_COOKIE_NAME}=${token}`],
      ['unknown session', unknown],
      ['absolute-expired session', absoluteExpired],
      ['idle-expired session', idleExpired],
      ['revoked session', revoked],
    ];
    const before = snapshot(env);
    for (const route of routes) {
      for (const method of HTTP_METHODS) {
        if (ingress.has(`${method} ${route.path}`)) continue;
        for (const [label, cookie] of cookies) {
          for (const headers of [{}, { origin: 'https://evil.example' }]) {
            const response = await call(route, method, { ...(cookie === undefined ? {} : { cookie }), headers, body: method === 'GET' || method === 'HEAD' ? undefined : '{}', params: false });
            const where = `${method} ${route.path} [${label}] ${JSON.stringify(headers)}`;
            expect(response.status, where).toBe(401);
            expect(response.headers.get('x-request-id'), where).toMatch(REQUEST_ID);
            expect(setCookieOf(response), where).toEqual([]);
            expect(response.headers.get('allow'), where).toBeNull();
            if (method !== 'HEAD') expect((await bodyOf(response)).error?.code, where).toBe('UNAUTHENTICATED');
          }
        }
      }
    }
    expect(snapshot(env)).toEqual(before);
  }, 120_000);

  it('SEC-1.3 a live session passes the guard on every protected route and method (the sweep above is not vacuous)', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const ingress = new Set(INGRESS);
    for (const route of routes) {
      for (const method of HTTP_METHODS) {
        if (ingress.has(`${method} ${route.path}`)) continue;
        const cookie = newSession(env);
        const response = await call(route, method, { cookie, body: method === 'GET' || method === 'HEAD' ? undefined : '{}' });
        expect(response.status, `${method} ${route.path}`).not.toBe(401);
      }
    }
  }, 120_000);

  it('SEC-1.4 admin disabled: every route and method is 404 NOT_FOUND with no Allow header, no cookie and no body detail (the area does not reveal itself); every page is notFound()', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const valid = newSession(env);
    disableAdmin();
    const before = snapshot(env);
    for (const route of routes) {
      for (const method of HTTP_METHODS) {
        for (const cookie of [undefined, valid]) {
          const response = await call(route, method, { ...(cookie === undefined ? {} : { cookie }), body: method === 'GET' || method === 'HEAD' ? undefined : '{}', params: false });
          const where = `${method} ${route.path}`;
          expect(response.status, where).toBe(404);
          expect(response.headers.get('allow'), where).toBeNull();
          expect(setCookieOf(response), where).toEqual([]);
          if (method !== 'HEAD') expect((await bodyOf(response)).error?.code, where).toBe('NOT_FOUND');
        }
      }
    }
    for (const [path, render] of Object.entries(PAGE_COMPONENTS)) {
      let caught: unknown;
      try {
        await render();
      } catch (error) {
        caught = error;
      }
      expect(String((caught as { digest?: unknown } | undefined)?.digest), path).toMatch(/404/);
    }
    expect(snapshot(env)).toEqual(before);
  }, 120_000);

  it('SEC-1.5 the guard is first and never reads the request body or params: a hostile unauthenticated body is not parsed and is not echoed', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const before = snapshot(env);
    const hostile = '{"name":"canary-hostile-body-3301","__proto__":{"x":1}';
    for (const route of routes) {
      for (const method of MUTATING) {
        if (INGRESS.includes(`${method} ${route.path}`)) continue;
        const response = await call(route, method, { body: hostile, params: false });
        expect(response.status, `${method} ${route.path}`).toBe(401);
        expect(await response.text()).not.toContain('canary-hostile-body-3301');
      }
    }
    expect(snapshot(env)).toEqual(before);
  });
});

/* ================================================================================================================== */
/* 2. CSRF on every mutation (ARC-SEC-8)                                                                                 */
/* ================================================================================================================== */

/** The mutating admin endpoints the contract knows. A live mutation that is not listed here fails the inventory test below. */
const MUTATION_REGISTRY: Record<string, { csrfProbeBody: unknown; actions: string[] }> = {
  'POST /api/admin/session': { csrfProbeBody: { username: USERNAME, password: PASSWORD }, actions: ['login', 'login_failed'] },
  'DELETE /api/admin/session': { csrfProbeBody: {}, actions: ['logout'] },
  'POST /api/admin/security/sessions': { csrfProbeBody: {}, actions: ['sessions_close_others'] },
  'POST /api/admin/rates/manual': { csrfProbeBody: { code: 'USD', mode: 'OVERRIDE', cupPerUnit: '500.00', reason: 'sec' }, actions: ['manual_rate_create'] },
  'POST /api/admin/eltoque/test': { csrfProbeBody: {}, actions: [] }, // stores nothing, so it leaves no audit row
  'POST /api/admin/eltoque/sync': { csrfProbeBody: {}, actions: ['rates_sync', 'rates_sync_join'] },
  'POST /api/admin/eltoque/instruments/[code]': { csrfProbeBody: { visible: true }, actions: ['instrument_show', 'instrument_hide'] },
  'POST /api/admin/rates/manual/[id]/revoke': { csrfProbeBody: {}, actions: ['manual_rate_revoke'] },
  'POST /api/admin/ads/[entity]': { csrfProbeBody: { name: 'x' }, actions: ['advertiser_create', 'ad_slot_create', 'campaign_create', 'creative_create'] },
  'PATCH /api/admin/ads/[entity]/[id]': {
    csrfProbeBody: { name: 'x' },
    actions: ['advertiser_update', 'advertiser_deactivate', 'advertiser_reactivate', 'ad_slot_update', 'ad_slot_deactivate', 'ad_slot_reactivate', 'campaign_update', 'campaign_deactivate', 'campaign_reactivate', 'creative_update', 'creative_deactivate', 'creative_reactivate'],
  },
};

describe('2. CSRF on every mutation (Origin / Fetch-Metadata / content type; there is no CSRF token in the contract)', () => {
  it('SEC-2.1 the live mutation inventory equals the registry: a mutating method that answers anything but 405 must be registered; a registered one must be live', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const live: string[] = [];
    for (const route of routes) {
      for (const method of MUTATING) {
        const cookie = newSession(env);
        const response = await call(route, method, { cookie, body: method === 'POST' && route.path === '/api/admin/session' ? { username: USERNAME, password: WRONG_PASSWORD } : {} });
        if (response.status !== 405) live.push(`${method} ${route.path}`);
      }
    }
    expect(live.sort()).toEqual(Object.keys(MUTATION_REGISTRY).sort());
    // every pure stub states Allow (405 is the contract answer for a method the route does not own)
    const stub = routes.find((route) => route.path === '/api/admin/rates');
    expect((await call(stub as RouteModule, 'POST', { cookie: newSession(env), body: {} })).headers.get('allow')).toBe('GET');
  }, 120_000);

  it('SEC-2.2 every live mutation refuses, with nothing written: cross-site origin, scheme/port/host mismatch, `Origin: null`, cross/same-site Fetch-Metadata, missing Origin and Sec-Fetch-Site, forged forwarded headers, and a non-JSON content type', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const byKey = new Map<string, RouteModule>(routes.flatMap((route) => [...route.methods.keys()].map((method): [string, RouteModule] => [`${method} ${route.path}`, route])));
    const forbidden: [string, HeadersMap][] = [
      ['cross-site origin', { origin: 'https://evil.example' }],
      ['scheme mismatch', { origin: 'https://localhost:3000' }],
      ['port mismatch', { origin: 'http://localhost:3001' }],
      ['host mismatch', { origin: 'http://evil.localhost:3000' }],
      ['null origin', { origin: 'null' }],
      ['sec-fetch-site cross-site', { origin: undefined, 'sec-fetch-site': 'cross-site' }],
      ['sec-fetch-site same-site', { origin: undefined, 'sec-fetch-site': 'same-site' }],
      ['sec-fetch-site none', { origin: undefined, 'sec-fetch-site': 'none' }],
      ['forged x-forwarded-host (TRUST_PROXY=false ignores it)', { origin: 'https://evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' }],
    ];
    for (const [key, spec] of Object.entries(MUTATION_REGISTRY)) {
      const route = byKey.get(key) as RouteModule;
      const method = key.split(' ')[0] as string;
      const isLogin = key === 'POST /api/admin/session';
      for (const [label, headers] of forbidden) {
        const cookie = isLogin ? undefined : newSession(env);
        const before = snapshot(env);
        const response = await call(route, method, { ...(cookie === undefined ? {} : { cookie }), body: spec.csrfProbeBody, headers });
        expect(response.status, `${key} ${label}`).toBe(403);
        expect((await bodyOf(response)).error?.code, `${key} ${label}`).toBe('FORBIDDEN_ORIGIN');
        expect(snapshot(env), `${key} ${label}`).toEqual(before);
      }
      // neither Origin nor Sec-Fetch-Site
      const noSignals = await record(`${key} no signals`, await (route.methods.get(method) as Handler)(new Request(urlOf(route.path), { method, headers: { host: 'localhost:3000', 'content-type': 'application/json', ...(isLogin ? {} : { cookie: newSession(env) }) }, body: JSON.stringify(spec.csrfProbeBody) }), { params: Promise.resolve(paramsOf(route.path)) }));
      expect(noSignals.status, `${key} no origin and no fetch-metadata`).toBe(403);
      // wrong content types are 415 once the origin is right
      for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/json-patch+json', 'text/json']) {
        if (isLogin && type === 'application/x-www-form-urlencoded') continue; // the pages' HTML forms, see session-form.ts
        const cookie = isLogin ? undefined : newSession(env);
        const before = snapshot(env);
        const response = await call(route, method, { ...(cookie === undefined ? {} : { cookie }), body: JSON.stringify(spec.csrfProbeBody), headers: { 'content-type': type } });
        expect(response.status, `${key} ${type}`).toBe(415);
        expect((await bodyOf(response)).error?.code, `${key} ${type}`).toBe('UNSUPPORTED_MEDIA_TYPE');
        expect(snapshot(env), `${key} ${type}`).toEqual(before);
      }
    }
  }, 120_000);

  it('SEC-2.3 the same requests with a same-origin Origin (or Sec-Fetch-Site: same-origin) and application/json pass the CSRF gate and reach the handler (so the refusals above are the check, not a dead route)', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const byKey = new Map<string, RouteModule>(routes.flatMap((route) => [...route.methods.keys()].map((method): [string, RouteModule] => [`${method} ${route.path}`, route])));
    for (const key of Object.keys(MUTATION_REGISTRY)) {
      const route = byKey.get(key) as RouteModule;
      const method = key.split(' ')[0] as string;
      const body = key === 'POST /api/admin/session' ? { username: USERNAME, password: WRONG_PASSWORD } : {};
      for (const headers of [{ ...SAME_ORIGIN } as HeadersMap, { host: 'localhost:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; charset=utf-8', origin: undefined }]) {
        const cookie = key === 'POST /api/admin/session' ? undefined : newSession(env);
        const response = await call(route, method, { ...(cookie === undefined ? {} : { cookie }), body, headers });
        expect([403, 415], key).not.toContain(response.status);
      }
    }
  }, 120_000);

  it('SEC-2.4 a mutation with a valid CSRF signal but a revoked or unknown session is still 401 (authentication precedes everything else)', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const target = routes.find((route) => route.path === '/api/admin/ads/[entity]') as RouteModule;
    const before = snapshot(env);
    const revoked = newSession(env, { revokedAt: new Date(T0).toISOString() });
    const response = await call(target, 'POST', { cookie: revoked, body: { name: 'x' } });
    expect(response.status).toBe(401);
    expect(snapshot(env).slice(2)).toEqual(before.slice(2));
  });
});

/* ================================================================================================================== */
/* 3. Cookie attributes (ARC-ID-16, ARC-ADM-2, ARC-SEC-11)                                                               */
/* ================================================================================================================== */

describe('3. admin session cookie attributes', () => {
  const attributes = (setCookie: string): { name: string; value: string; flags: string[]; pairs: Record<string, string> } => {
    const [first, ...rest] = setCookie.split(';').map((part) => part.trim());
    const [name, ...value] = (first as string).split('=');
    const flags: string[] = [];
    const pairs: Record<string, string> = {};
    for (const part of rest) {
      const eq = part.indexOf('=');
      if (eq === -1) flags.push(part.toLowerCase());
      else pairs[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
    }
    return { name: name as string, value: value.join('='), flags, pairs };
  };

  it('SEC-3.1 the real login route issues exactly one cookie: HttpOnly, SameSite=Strict, Path=/, Max-Age = the 4 h absolute lifetime, no Domain, no Expires, not Secure over plain http; the token is 43 base64url characters', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const login = routes.find((route) => route.path === '/api/admin/session') as RouteModule;
    const response = await call(login, 'POST', { body: { username: USERNAME, password: PASSWORD } });
    expect(response.status).toBe(201);
    const cookies = setCookieOf(response);
    expect(cookies).toHaveLength(1);
    const cookie = attributes(cookies[0] as string);
    expect(cookie.name).toBe(ADMIN_PLAIN_COOKIE_NAME);
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.flags.sort()).toEqual(['httponly']);
    expect(cookie.pairs).toEqual({ 'max-age': String(ADMIN_ABSOLUTE_LIFETIME_SECONDS), path: '/', samesite: 'Strict' });
    expect(Object.keys(cookie.pairs)).not.toContain('domain');
    expect(Object.keys(cookie.pairs)).not.toContain('expires');
    // contract bounds (ARC-ID-16): idle ≤ 30 min, absolute ≤ 8 h
    expect(ADMIN_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(30 * 60);
    expect(ADMIN_ABSOLUTE_LIFETIME_SECONDS).toBeLessThanOrEqual(8 * 3600);
    // the response body never carries the token; the store keeps only its digest, never the token
    expect(await response.text()).not.toContain(cookie.value);
    expect(query<{ token_hash: string }>(env.dbPath, 'SELECT token_hash FROM admin_sessions').map((row) => row.token_hash)).toEqual([hashAdminToken(cookie.value)]);
    expect(fileBytesContain(env.dbPath, cookie.value)).toBe(false);
  });

  it('SEC-3.2 over https (URL scheme, or X-Forwarded-Proto only when TRUST_PROXY=true) the cookie is __Host-sc_admin with Secure, Path=/ and no Domain; forwarded headers are ignored when TRUST_PROXY=false', async () => {
    const options = (trustProxy: boolean): AdminAuthOptions => ({
      credentials: CREDENTIALS,
      sessions: createAdminSessionRepository(openDatabase({ dataDir: enableAdmin().dir })),
      state: createAdminLoginState(),
      trustProxy,
      verifyPassword: async (password) => password === PASSWORD,
      log: () => undefined,
      databaseHealthy: () => true,
    });
    const loginAt = async (url: string, trustProxy: boolean, headers: Record<string, string>): Promise<string> => {
      const origin = new URL(url).origin;
      const response = await handleAdminLogin(request('POST', url, { body: { username: USERNAME, password: PASSWORD }, headers: { origin, host: new URL(url).host, ...headers } }), options(trustProxy));
      expect(response.status).toBe(201);
      return (setCookieOf(response) as string[])[0] as string;
    };
    const direct = attributes(await loginAt('https://admin.example/api/admin/session', false, {}));
    expect(direct.name).toBe(ADMIN_SECURE_COOKIE_NAME);
    expect(direct.flags.sort()).toEqual(['httponly', 'secure']);
    expect(direct.pairs).toEqual({ 'max-age': String(ADMIN_ABSOLUTE_LIFETIME_SECONDS), path: '/', samesite: 'Strict' });
    const proxied = attributes(await loginAt('http://admin.example/api/admin/session', true, { 'x-forwarded-proto': 'https', origin: 'https://admin.example', 'x-forwarded-host': 'admin.example' }));
    expect(proxied.name).toBe(ADMIN_SECURE_COOKIE_NAME);
    expect(proxied.flags).toContain('secure');
    const spoofed = await handleAdminLogin(request('POST', 'http://localhost:3000/api/admin/session', { body: { username: USERNAME, password: PASSWORD }, headers: { 'x-forwarded-proto': 'https' } }), options(false));
    expect(attributes((setCookieOf(spoofed) as string[])[0] as string).name).toBe(ADMIN_PLAIN_COOKIE_NAME);
    expect(attributes((setCookieOf(spoofed) as string[])[0] as string).flags).not.toContain('secure');
  });

  it('SEC-3.3 logout clears the cookie with the same name and attributes (empty value, Max-Age=0) and the cleared session is dead', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const login = routes.find((route) => route.path === '/api/admin/session') as RouteModule;
    const cookie = (setCookieOf(await call(login, 'POST', { body: { username: USERNAME, password: PASSWORD } })) as string[])[0]?.split(';')[0] as string;
    const response = await call(login, 'DELETE', { cookie, body: '{}' });
    expect(response.status).toBe(200);
    const cleared = attributes((setCookieOf(response) as string[])[0] as string);
    expect(cleared).toMatchObject({ name: ADMIN_PLAIN_COOKIE_NAME, value: '' });
    expect(cleared.flags.sort()).toEqual(['httponly']);
    expect(cleared.pairs).toEqual({ 'max-age': '0', path: '/', samesite: 'Strict' });
    expect((await call(login, 'DELETE', { cookie, body: '{}' })).status).toBe(401);
    expect(query(env.dbPath, 'SELECT revoked_at FROM admin_sessions WHERE revoked_at IS NOT NULL')).toHaveLength(1);
  });

  it('SEC-3.4 no response of any admin route sets a cookie other than the admin session cookie, and only the session routes set it', async () => {
    const start = transcript.length;
    await sweepAuthenticated(enableAdmin());
    const mine = transcript.slice(start);
    expect(mine.length).toBeGreaterThan(40);
    for (const seen of mine) {
      const cookies = seen.headers.filter(([name]) => name === 'set-cookie').map(([, value]) => value);
      for (const value of cookies) {
        expect(value, seen.label).toMatch(new RegExp(`^(${ADMIN_PLAIN_COOKIE_NAME}|${ADMIN_SECURE_COOKIE_NAME})=`));
        expect(seen.label, seen.label).toMatch(/\/api\/admin\/session$/);
      }
    }
  });
});

/* ================================================================================================================== */
/* 4. Brute-force throttling (ARC-ADM-2, ARC-SEC-10/11) — the existing thresholds, nothing new                             */
/* ================================================================================================================== */

describe('4. brute-force throttling of admin login', () => {
  function limiter() {
    const env = enableAdmin();
    const sessions = createAdminSessionRepository(openDatabase({ dataDir: env.dir }));
    let clock = T0;
    const verifier = Object.assign(async (password: string) => {
      verifier.calls += 1;
      return password === PASSWORD;
    }, { calls: 0 }) as PasswordVerifier & { calls: number };
    const state = createAdminLoginState();
    const logs: string[] = [];
    const attempt = async (password: string, ip: string | null, trustProxy = ip !== null): Promise<Response> =>
      record(
        `login ${password === PASSWORD ? 'ok' : 'wrong'}`,
        await handleAdminLogin(request('POST', `${ORIGIN}/api/admin/session`, { body: { username: USERNAME, password }, headers: ip === null ? {} : { 'x-forwarded-for': `10.9.9.9, ${ip}` } }), {
          credentials: CREDENTIALS,
          sessions,
          state,
          trustProxy,
          now: () => clock,
          verifyPassword: verifier,
          log: (line) => logs.push(line),
          databaseHealthy: () => true,
        }),
      );
    return { env, sessions, verifier, state, logs, attempt, advance: (ms: number) => (clock += ms), now: () => clock };
  }

  it('SEC-4.1 per client (trusted IP): exactly CLIENT_FAILURE_LIMIT failures are verified, then 429 RATE_LIMITED with an integer Retry-After before the password is looked at; a correct password never bypasses; locked attempts write nothing', async () => {
    const t = limiter();
    for (let i = 0; i < CLIENT_FAILURE_LIMIT; i += 1) expect((await t.attempt(WRONG_PASSWORD, '203.0.113.7')).status).toBe(401);
    expect(t.verifier.calls).toBe(CLIENT_FAILURE_LIMIT);
    const rowsBefore = snapshot(t.env);
    const locked = await t.attempt(WRONG_PASSWORD, '203.0.113.7');
    expect(locked.status).toBe(429);
    expect((await bodyOf(locked)).error?.code).toBe('RATE_LIMITED');
    expect(locked.headers.get('retry-after')).toMatch(/^[1-9][0-9]*$/);
    // An attempt against a locked bucket doubles the lockout from now (base 60 s -> 120 s)
    expect(locked.headers.get('retry-after')).toBe(String((LOCKOUT_BASE_MS * 2) / 1000));
    const correctWhileLocked = await t.attempt(PASSWORD, '203.0.113.7');
    expect(correctWhileLocked.status).toBe(429);
    expect(setCookieOf(correctWhileLocked)).toEqual([]);
    expect(t.verifier.calls).toBe(CLIENT_FAILURE_LIMIT); // the locked attempts never reached the verifier
    expect(snapshot(t.env)).toEqual(rowsBefore); // no session, no audit row for a refused attempt
    expect(countOf(t.env, 'admin_audit')).toBe(CLIENT_FAILURE_LIMIT);
    expect(auditRows(t.env).every((row) => row.action === 'login_failed' && row.target === null)).toBe(true);
    expect(t.logs.join('\n')).not.toMatch(/canary|203\.0\.113\.7/);
  });

  it('SEC-4.2 hammering a locked client doubles the lockout up to LOCKOUT_MAX_MS; honoring Retry-After eventually lets the correct password in, within the maximum lockout plus one window', async () => {
    const t = limiter();
    for (let i = 0; i < CLIENT_FAILURE_LIMIT; i += 1) await t.attempt(WRONG_PASSWORD, '198.51.100.1');
    let expected = LOCKOUT_BASE_MS;
    for (let i = 0; i < 10; i += 1) {
      expected = Math.min(expected * 2, LOCKOUT_MAX_MS);
      const response = await t.attempt(WRONG_PASSWORD, '198.51.100.1');
      expect(response.status).toBe(429);
      expect(Number(response.headers.get('retry-after')) * 1000).toBe(expected);
    }
    expect(expected).toBe(LOCKOUT_MAX_MS);
    // an obedient client waits exactly what it is told until it is let in
    const started = t.now();
    let status = 429;
    for (let i = 0; i < 12 && status === 429; i += 1) {
      const response = await t.attempt(PASSWORD, '198.51.100.1');
      status = response.status;
      if (status === 429) t.advance(Number(response.headers.get('retry-after')) * 1000);
    }
    expect(status).toBe(201);
    expect(t.now() - started).toBeLessThanOrEqual(LOCKOUT_MAX_MS + LOGIN_WINDOW_MS);
  });

  it('SEC-4.3 failures older than LOGIN_WINDOW_MS no longer count', async () => {
    const t = limiter();
    for (let i = 0; i < CLIENT_FAILURE_LIMIT - 1; i += 1) await t.attempt(WRONG_PASSWORD, '192.0.2.50');
    t.advance(LOGIN_WINDOW_MS + 1);
    for (let i = 0; i < CLIENT_FAILURE_LIMIT - 1; i += 1) expect((await t.attempt(WRONG_PASSWORD, '192.0.2.50')).status).toBe(401);
    expect((await t.attempt(PASSWORD, '192.0.2.50')).status).toBe(201);
  });

  it('SEC-4.4 buckets are per client: a locked client does not lock another trusted client; TRUST_PROXY=false puts everyone in ONE global-only bucket that a forged X-Forwarded-For cannot escape', async () => {
    const t = limiter();
    for (let i = 0; i < CLIENT_FAILURE_LIMIT; i += 1) await t.attempt(WRONG_PASSWORD, '203.0.113.1');
    expect((await t.attempt(WRONG_PASSWORD, '203.0.113.1')).status).toBe(429);
    expect((await t.attempt(PASSWORD, '203.0.113.2')).status).toBe(201);
    const g = limiter();
    for (let i = 0; i < GLOBAL_ONLY_FAILURE_LIMIT; i += 1) expect((await g.attempt(WRONG_PASSWORD, `203.0.113.${i + 10}`, false)).status).toBe(401);
    for (const ip of ['203.0.113.99', '198.51.100.77', 'not-an-ip']) expect((await g.attempt(PASSWORD, ip, false)).status, ip).toBe(429);
    expect((await g.attempt(PASSWORD, null, false)).status).toBe(429);
  });

  it('SEC-4.5 the global breaker (GLOBAL_BREAKER_FAILURE_LIMIT, trusted clients) locks every client after enough failures spread over many IPs', async () => {
    const t = limiter();
    let failures = 0;
    for (let client = 0; failures < GLOBAL_BREAKER_FAILURE_LIMIT; client += 1) {
      for (let i = 0; i < CLIENT_FAILURE_LIMIT - 1 && failures < GLOBAL_BREAKER_FAILURE_LIMIT; i += 1) {
        expect((await t.attempt(WRONG_PASSWORD, `100.64.0.${client + 1}`)).status).toBe(401);
        failures += 1;
      }
    }
    expect((await t.attempt(PASSWORD, '100.64.200.200')).status).toBe(429);
  });

  it('SEC-4.6 a lockout never touches a valid admin session: requireAdmin still authenticates while login is locked', async () => {
    const t = limiter();
    const live = (await t.attempt(PASSWORD, '203.0.113.30')).headers.getSetCookie()[0]?.split(';')[0] as string;
    for (let i = 0; i < CLIENT_FAILURE_LIMIT + 1; i += 1) await t.attempt(WRONG_PASSWORD, '203.0.113.31');
    expect((await t.attempt(WRONG_PASSWORD, '203.0.113.31')).status).toBe(429);
    const guard = requireAdmin(request('GET', `${ORIGIN}/api/admin/ads`, { cookie: live }), { credentials: CREDENTIALS, sessions: t.sessions, now: () => t.now(), databaseHealthy: () => true });
    expect(guard).toBeNull();
  });
});

/* ================================================================================================================== */
/* 5. Session expiry (ARC-ID-16: idle 15 min, absolute 4 h; fake clock, no sleeps)                                       */
/* ================================================================================================================== */

describe('5. admin session expiry', () => {
  function sessionClock() {
    const env = enableAdmin();
    const sessions = createAdminSessionRepository(openDatabase({ dataDir: env.dir }));
    let clock = T0;
    const options: AdminAuthOptions = { credentials: CREDENTIALS, sessions, state: createAdminLoginState(), trustProxy: false, now: () => clock, verifyPassword: async (p) => p === PASSWORD, log: () => undefined, databaseHealthy: () => true };
    const guard = (method: string, cookie: string): Response | null => requireAdmin(request(method, `${ORIGIN}/api/admin/ads`, { cookie }), options);
    return { env, sessions, options, guard, advance: (ms: number) => (clock += ms), now: () => clock };
  }
  const loginCookie = async (c: ReturnType<typeof sessionClock>): Promise<string> => {
    const response = await handleAdminLogin(request('POST', `${ORIGIN}/api/admin/session`, { body: { username: USERNAME, password: PASSWORD } }), c.options);
    expect(response.status).toBe(201);
    return (setCookieOf(response)[0] as string).split(';')[0] as string;
  };

  it('SEC-5.1 works inside the idle window, is refused at the idle limit, and an unsafe request slides the idle window while a safe one does not', async () => {
    const c = sessionClock();
    const cookie = await loginCookie(c);
    c.advance(ADMIN_IDLE_TIMEOUT_SECONDS * 1000 - 1);
    expect(c.guard('GET', cookie)).toBeNull();
    c.advance(1);
    expect(c.guard('GET', cookie)?.status).toBe(401);
    // a fresh session: a GET at +10 min does not extend it; a POST does
    const d = sessionClock();
    const second = await loginCookie(d);
    d.advance(10 * MINUTE);
    expect(d.guard('GET', second)).toBeNull();
    d.advance(5 * MINUTE);
    expect(d.guard('GET', second)?.status).toBe(401);
    const e = sessionClock();
    const third = await loginCookie(e);
    e.advance(10 * MINUTE);
    expect(e.guard('POST', third)).toBeNull(); // records the use
    e.advance(10 * MINUTE);
    expect(e.guard('GET', third)).toBeNull(); // 10 min after the use, inside the idle window
  });

  it('SEC-5.2 the absolute lifetime is a hard limit that sliding cannot extend; an expired cookie never revives, is not refreshed and gets no Set-Cookie', async () => {
    const c = sessionClock();
    const cookie = await loginCookie(c);
    for (let elapsed = 0; elapsed + 10 * MINUTE < ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000; elapsed += 10 * MINUTE) {
      c.advance(10 * MINUTE);
      expect(c.guard('POST', cookie), `at +${elapsed + 10 * MINUTE}ms`).toBeNull();
    }
    c.advance(ADMIN_ABSOLUTE_LIFETIME_SECONDS * 1000 - (c.now() - T0));
    expect(c.guard('GET', cookie)?.status).toBe(401);
    const lastSeenBefore = query<{ last_seen_at: string }>(c.env.dbPath, 'SELECT last_seen_at FROM admin_sessions')[0]?.last_seen_at;
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      const response = c.guard(method, cookie) as Response;
      expect(response.status, method).toBe(401);
      expect(setCookieOf(response)).toEqual([]);
    }
    expect(query<{ last_seen_at: string }>(c.env.dbPath, 'SELECT last_seen_at FROM admin_sessions')[0]?.last_seen_at).toBe(lastSeenBefore);
  });

  it('SEC-5.3 logout revokes (SET-ONCE): the cookie is dead for every method afterwards and a second logout is 401 with no new audit row', async () => {
    const c = sessionClock();
    const cookie = await loginCookie(c);
    const logout = await handleAdminLogout(request('DELETE', `${ORIGIN}/api/admin/session`, { cookie, body: '{}' }), c.options);
    expect(logout.status).toBe(200);
    for (const method of ['GET', 'POST', 'DELETE']) expect(c.guard(method, cookie)?.status, method).toBe(401);
    const audits = countOf(c.env, 'admin_audit');
    expect((await handleAdminLogout(request('DELETE', `${ORIGIN}/api/admin/session`, { cookie, body: '{}' }), c.options)).status).toBe(401);
    expect(countOf(c.env, 'admin_audit')).toBe(audits);
  });

  it('SEC-5.4 no session fixation: login ignores a presented cookie, always issues a new token, and a planted token is never adopted', async () => {
    const c = sessionClock();
    const planted = `${ADMIN_PLAIN_COOKIE_NAME}=${seededToken()}`;
    const response = await handleAdminLogin(request('POST', `${ORIGIN}/api/admin/session`, { cookie: planted, body: { username: USERNAME, password: PASSWORD } }), c.options);
    expect(response.status).toBe(201);
    const issued = (setCookieOf(response)[0] as string).split(';')[0] as string;
    expect(issued).not.toBe(planted);
    expect(c.guard('GET', planted)?.status).toBe(401);
    expect(c.guard('GET', issued)).toBeNull();
    const again = await loginCookie(c);
    expect(again).not.toBe(issued);
    expect(c.guard('GET', issued)).toBeNull(); // a second login does not log the first one out, and is a different session
    expect(countOf(c.env, 'admin_sessions')).toBe(2);
  });
});

/* ================================================================================================================== */
/* 6. Audit completeness (ARC-ADM-3)                                                                                      */
/* ================================================================================================================== */

describe('6. audit completeness', () => {
  async function drive() {
    const env = enableAdmin();
    const { routes } = await inventory();
    const route = (path: string): RouteModule => routes.find((r) => r.path === path) as RouteModule;
    const session = route('/api/admin/session');
    const post = (path: string, cookie: string | undefined, body: unknown, params?: Record<string, string>) => {
      const target = route(path);
      return (async () => record(`POST ${path}`, await (target.methods.get('POST') as Handler)(request('POST', `${ORIGIN}${path}`, { ...(cookie === undefined ? {} : { cookie }), body }), { params: Promise.resolve(params ?? {}) })))();
    };
    return { env, route, session, post, routes };
  }

  it('SEC-6.1 every live mutation writes exactly one audit row with the fixed action and summary, a server-generated target, the request id and the event time; the audited actions equal ADMIN_AUDIT_SUMMARIES', async () => {
    const { env, route, session, post } = await drive();
    const seen = new Set<string>();
    const step = async (action: string, run: () => Promise<Response>, expectedStatus: number, target: 'null' | 'id' | 'code'): Promise<Body> => {
      const before = auditRows(env).length;
      const response = await run();
      expect(response.status, action).toBe(expectedStatus);
      const rows = auditRows(env);
      expect(rows.length - before, action).toBe(1);
      const row = rows[rows.length - 1] as (typeof rows)[number];
      expect(row.action).toBe(action);
      expect(row.summary).toBe(ADMIN_AUDIT_SUMMARIES[action as keyof typeof ADMIN_AUDIT_SUMMARIES]);
      expect(row.request_id).toBe(response.headers.get('x-request-id'));
      expect(row.at).toBe(new Date(T0).toISOString());
      if (target === 'null') expect(row.target).toBeNull();
      else if (target === 'code') expect(row.target).toBe('GBP');
      else expect(row.target).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      seen.add(action);
      return bodyOf(response);
    };
    await step('login_failed', () => post('/api/admin/session', undefined, { username: USERNAME, password: WRONG_PASSWORD }), 401, 'null');
    let cookie = '';
    await step('login', async () => {
      const response = await post('/api/admin/session', undefined, { username: USERNAME, password: PASSWORD });
      cookie = (setCookieOf(response)[0] as string).split(';')[0] as string;
      return response;
    }, 201, 'null');
    const ids: Record<string, string> = {};
    const create = async (action: string, entity: string, body: unknown, key: string): Promise<void> => {
      const out = await step(action, () => post('/api/admin/ads/[entity]', cookie, body, { entity }), 201, 'id');
      ids[key] = (out.data?.[key] as { id: string }).id;
      expect(auditRows(env).at(-1)?.target).toBe(ids[key]);
    };
    await create('advertiser_create', 'advertisers', { name: 'Anunciante' }, 'advertiser');
    await create('ad_slot_create', 'slots', { key: 'sec_slot', name: 'Espacio' }, 'slot');
    await create('campaign_create', 'campaigns', { advertiserId: ids['advertiser'], name: 'Campaña', startsAt: '2030-01-01T00:00:00.000Z', weight: 5 }, 'campaign');
    await create('creative_create', 'creatives', { campaignId: ids['campaign'], kind: 'TEXT', headline: 'Titular', targetUrl: 'https://example.com/' }, 'creative');
    const patch = (entity: string, id: string, body: unknown) => async () =>
      record(`PATCH ads ${entity}`, await (route('/api/admin/ads/[entity]/[id]').methods.get('PATCH') as Handler)(request('PATCH', `${ORIGIN}/api/admin/ads/${entity}/${id}`, { cookie, body }), { params: Promise.resolve({ entity, id }) }));
    for (const [entity, key, prefix, lifecycleOff, lifecycleOn, edit] of [
      ['advertisers', 'advertiser', 'advertiser', { active: false }, { active: true }, { name: 'Renombrado' }],
      ['slots', 'slot', 'ad_slot', { active: false }, { active: true }, { name: 'Espacio 2' }],
      ['campaigns', 'campaign', 'campaign', { status: 'PAUSED' }, { status: 'ACTIVE' }, { weight: 9 }],
      ['creatives', 'creative', 'creative', { active: false }, { active: true }, { headline: 'Titular 2' }],
    ] as const) {
      const id = ids[key] as string;
      await step(`${prefix}_update`, patch(entity, id, edit), 200, 'id');
      await step(`${prefix}_deactivate`, patch(entity, id, lifecycleOff), 200, 'id');
      await step(`${prefix}_reactivate`, patch(entity, id, lifecycleOn), 200, 'id');
      expect(auditRows(env).at(-1)?.target).toBe(id);
    }
    const rate = await step('manual_rate_create', () => post('/api/admin/rates/manual', cookie, { code: 'USD', mode: 'OVERRIDE', cupPerUnit: '500.00', reason: 'security verification' }), 201, 'id');
    const rateId = (rate.data?.['manualRate'] as { id: string }).id;
    await step('manual_rate_revoke', () => post('/api/admin/rates/manual/[id]/revoke', cookie, {}, { id: rateId }), 200, 'id');
    expect(auditRows(env).at(-1)?.target).toBe(rateId);
    useSimulatedEltoque();
    // A click while the automatic synchronization is waiting for the answer: it joins it, and its row is the only one.
    const answer = globalThis.fetch;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => { await held; return answer(...args); });
    await step('rates_sync_join', async () => {
      const automatic = defaultProviderSync()?.tick();
      const click = post('/api/admin/eltoque/sync', cookie, {});
      setTimeout(release, 100);
      await automatic;
      return click;
    }, 200, 'null');
    await step('rates_sync', () => post('/api/admin/eltoque/sync', cookie, {}), 200, 'null');
    await step('instrument_show', () => post('/api/admin/eltoque/instruments/[code]', cookie, { visible: true }, { code: 'GBP' }), 200, 'code');
    await step('instrument_hide', () => post('/api/admin/eltoque/instruments/[code]', cookie, { visible: false }, { code: 'GBP' }), 200, 'code');
    newSession(env);
    await step('sessions_close_others', () => post('/api/admin/security/sessions', cookie, {}), 200, 'null');
    await step('logout', async () => record('DELETE session', await (session.methods.get('DELETE') as Handler)(request('DELETE', `${ORIGIN}/api/admin/session`, { cookie, body: '{}' }), {})), 200, 'null');
    // the registry, the audited actions and the fixed table are one and the same set, but for the one that no request asks for
    const requested = Object.keys(ADMIN_AUDIT_SUMMARIES).filter((action) => action !== 'sessions_close_all').sort();
    expect([...seen].sort()).toEqual(requested);
    expect(Object.values(MUTATION_REGISTRY).flatMap((entry) => entry.actions).sort()).toEqual(requested);
    // no-ops and refusals leave no row: re-run a failing request and a no-op change
    const rows = auditRows(env).length;
    await post('/api/admin/ads/[entity]', cookie, { name: '' }, { entity: 'advertisers' });
    expect(auditRows(env).length).toBe(rows);
  }, 120_000);

  it('SEC-6.2 failure behaviour: when the audit append fails, EVERY mutation fails with a sanitized 5xx and nothing is committed (no row of the mutated table, no session, no revocation)', async () => {
    const { env, route, session, post } = await drive();
    const cookie = (setCookieOf(await post('/api/admin/session', undefined, { username: USERNAME, password: PASSWORD }))[0] as string).split(';')[0] as string;
    const advertiser = (await bodyOf(await post('/api/admin/ads/[entity]', cookie, { name: 'A' }, { entity: 'advertisers' }))).data?.['advertiser'] as { id: string };
    const rate = (await bodyOf(await post('/api/admin/rates/manual', cookie, { code: 'USD', mode: 'OVERRIDE', cupPerUnit: '500.00', reason: 'r' }))).data?.['manualRate'] as { id: string };
    useSimulatedEltoque();
    operatorSql(env.dbPath, `CREATE TRIGGER sec_fail_audit BEFORE INSERT ON admin_audit BEGIN SELECT RAISE(ABORT, '${DB_FAILURE_CANARY}'); END`);
    const before = snapshot(env);
    const auditBefore = countOf(env, 'admin_audit');
    const attempts: [string, () => Promise<Response>][] = [
      ['login', () => post('/api/admin/session', undefined, { username: USERNAME, password: PASSWORD })],
      ['login_failed', () => post('/api/admin/session', undefined, { username: USERNAME, password: WRONG_PASSWORD })],
      ['advertiser_create', () => post('/api/admin/ads/[entity]', cookie, { name: 'B' }, { entity: 'advertisers' })],
      ['advertiser_update', async () => record('PATCH', await (route('/api/admin/ads/[entity]/[id]').methods.get('PATCH') as Handler)(request('PATCH', `${ORIGIN}/x`, { cookie, body: { name: 'Z' } }), { params: Promise.resolve({ entity: 'advertisers', id: advertiser.id }) }))],
      ['advertiser_deactivate', async () => record('PATCH', await (route('/api/admin/ads/[entity]/[id]').methods.get('PATCH') as Handler)(request('PATCH', `${ORIGIN}/x`, { cookie, body: { active: false } }), { params: Promise.resolve({ entity: 'advertisers', id: advertiser.id }) }))],
      ['manual_rate_create', () => post('/api/admin/rates/manual', cookie, { code: 'EUR', mode: 'OVERRIDE', cupPerUnit: '600.00', reason: 'r2' })],
      ['manual_rate_revoke', () => post('/api/admin/rates/manual/[id]/revoke', cookie, {}, { id: rate.id })],
      ['rates_sync', () => post('/api/admin/eltoque/sync', cookie, {})],
      ['logout', async () => record('DELETE', await (session.methods.get('DELETE') as Handler)(request('DELETE', `${ORIGIN}/api/admin/session`, { cookie, body: '{}' }), {}))],
    ];
    for (const [label, run] of attempts) {
      const response = await run();
      expect(response.status, label).toBeGreaterThanOrEqual(500);
      const text = await response.text();
      expect(text, label).not.toContain(DB_FAILURE_CANARY);
      expect(text, label).not.toMatch(/RAISE|SQLITE|trigger/i);
      expect(snapshot(env), label).toEqual(before);
    }
    operatorSql(env.dbPath, 'DROP TRIGGER sec_fail_audit');
    // the audit trail is exactly what it was before the failures
    expect(countOf(env, 'admin_audit')).toBe(auditBefore);
  }, 120_000);
});

/* ================================================================================================================== */
/* 7. Secret canary sweep (ARC-ADM-4, ARC-SEC-4/12)                                                                      */
/* ================================================================================================================== */

describe('7. secret canary sweep', () => {
  it('SEC-7.1 no canary secret appears in any admin response (bodies, headers), page HTML, audit row, log line, error payload or database file; the session token only ever travels in Set-Cookie', async () => {
    const env = enableAdmin();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
    const { routes } = await inventory();
    const route = (path: string): RouteModule => routes.find((r) => r.path === path) as RouteModule;
    // drive logins, failures, a mutation, reads of every protected GET and a forced store failure
    const login = route('/api/admin/session');
    const ok = await call(login, 'POST', { body: { username: USERNAME, password: PASSWORD } });
    const cookie = (setCookieOf(ok)[0] as string).split(';')[0] as string;
    const token = cookie.slice(`${ADMIN_PLAIN_COOKIE_NAME}=`.length);
    await call(login, 'POST', { body: { username: USERNAME, password: WRONG_PASSWORD } });
    await call(route('/api/admin/ads/[entity]'), 'POST', { cookie, body: { name: 'Anunciante público' } });
    await call(route('/api/admin/rates/manual'), 'POST', { cookie, body: { code: 'USD', mode: 'OVERRIDE', cupPerUnit: '500.00', reason: 'canary-reason-1199' } });
    for (const getter of routes.filter((r) => r.methods.has('GET') && !INGRESS.includes(`GET ${r.path}`) && r.path !== '/api/admin/session')) await call(getter, 'GET', { cookie });
    operatorSql(env.dbPath, `CREATE TRIGGER sec_canary_fail BEFORE INSERT ON admin_audit BEGIN SELECT RAISE(ABORT, '${DB_FAILURE_CANARY}'); END`);
    await call(route('/api/admin/ads/[entity]'), 'POST', { cookie, body: { name: 'fails' } });
    await call(login, 'POST', { body: { username: USERNAME, password: WRONG_PASSWORD } });
    operatorSql(env.dbPath, 'DROP TRIGGER sec_canary_fail');
    // pages
    const pages = await Promise.all(Object.entries(PAGE_COMPONENTS).map(async ([path, render]) => [path, renderToStaticMarkup((await render()) as ReactElement)] as const));
    const secrets = [PASSWORD, WRONG_PASSWORD, HASH_STRING, SALT.toString('base64'), SALT.toString('base64url'), SALT.toString('hex'), COOKIE_SECRET_CANARY, GATE_CANARY, DB_FAILURE_CANARY, 'canary-hostile', USERNAME];
    const outputs: [string, string][] = [
      ...transcript.map((seen): [string, string] => [seen.label, `${seen.status}\n${seen.headers.map(([k, v]) => (k === 'set-cookie' ? '' : `${k}: ${v}`)).join('\n')}\n${seen.body}`]),
      ...pages.map(([path, html]): [string, string] => [`page ${path}`, html]),
      ['audit rows', JSON.stringify(query(env.dbPath, 'SELECT * FROM admin_audit'))],
      ['stderr', stderr.mock.calls.map((c) => String(c[0])).join('')],
      ['console.error', logged.join('\n')],
    ];
    expect(outputs.length).toBeGreaterThan(12);
    for (const [label, text] of outputs) {
      for (const secret of secrets) expect(text, `${label} leaks ${secret.slice(0, 12)}…`).not.toContain(secret);
      expect(text, label).not.toContain(token);
    }
    // the reason text of a manual rate is operator input: it is stored in manual_rates but never in the audit row
    expect(JSON.stringify(query(env.dbPath, 'SELECT * FROM admin_audit'))).not.toContain('canary-reason-1199');
    // the credential material never reaches the database file; the token only as its digest
    for (const secret of [PASSWORD, WRONG_PASSWORD, HASH_STRING, COOKIE_SECRET_CANARY, GATE_CANARY, token]) expect(fileBytesContain(env.dbPath, secret), secret.slice(0, 12)).toBe(false);
    // the only place the token appears is the login Set-Cookie header
    const withToken = transcript.filter((seen) => seen.headers.some(([k, v]) => k === 'set-cookie' && v.includes(token)));
    expect(withToken.map((seen) => seen.label)).toEqual(['POST /api/admin/session']);
    // the ads overview shows the gate reference only as a boolean
    const overview = transcript.filter((seen) => seen.label === 'GET /api/admin/ads' && seen.status === 200).at(-1);
    expect((JSON.parse(overview?.body ?? '{}') as Body).data?.['settings']).toEqual({ adsEnabled: true, gateReferencePresent: true });
  }, 120_000);

  it('SEC-7.2 every error payload of the admin API is the sanitized envelope: code, fixed message and request id, never a stack, a store error or an input value', async () => {
    const start = transcript.length;
    await sweepAuthenticated(enableAdmin());
    for (const seen of transcript.slice(start).filter((s) => s.status >= 400 && s.body.length > 0 && s.headers.some(([k, v]) => k === 'content-type' && v.includes('json')))) {
      const parsed = JSON.parse(seen.body) as Body;
      expect(Object.keys(parsed), seen.label).toEqual(['error']);
      expect(parsed.error?.requestId, seen.label).toMatch(REQUEST_ID);
      expect(seen.body, seen.label).not.toMatch(/\bat\s+\S+\s+\(|node_modules|SQLITE_|constraint failed|stack/i);
    }
  });
});

/* ================================================================================================================== */
/* 8. Admin / user cookie isolation (ARC-ID-16)                                                                          */
/* ================================================================================================================== */

describe('8. admin and user sessions never cross', () => {
  it('SEC-8.1 the two cookies have distinct names and distinct stores; the admin token is not a user session on user routes and the user token is not an admin session on admin routes', async () => {
    const env = enableAdmin();
    const { routes } = await inventory();
    const adminCookie = newSession(env);
    const adminToken = adminCookie.slice(`${ADMIN_PLAIN_COOKIE_NAME}=`.length);
    const userRoute = (await import(pathToFileURL(join(root, 'src/app/api/session/route.ts')).href)) as Record<string, Handler>;
    expect([ADMIN_PLAIN_COOKIE_NAME, ADMIN_SECURE_COOKIE_NAME]).not.toContain(USER_PLAIN_COOKIE_NAME);
    expect([ADMIN_PLAIN_COOKIE_NAME, ADMIN_SECURE_COOKIE_NAME]).not.toContain(USER_SECURE_COOKIE_NAME);
    // admin cookie on the user route (under its own name and disguised as the user cookie): a NEW anonymous user is created each time
    const usersBefore = countOf(env, 'users');
    for (const cookie of [adminCookie, `${USER_PLAIN_COOKIE_NAME}=${adminToken}`, `${adminCookie}; ${USER_PLAIN_COOKIE_NAME}=${adminToken}`]) {
      const response = await record('GET /api/session', await (userRoute['GET'] as Handler)(request('GET', `${ORIGIN}/api/session`, { cookie })));
      expect(response.status).toBe(200);
      const issued = (setCookieOf(response)[0] as string).split(';')[0] as string;
      expect(issued.startsWith(`${USER_PLAIN_COOKIE_NAME}=`)).toBe(true);
      expect(issued).not.toContain(adminToken);
    }
    expect(countOf(env, 'users') - usersBefore).toBe(3);
    // the admin session was not touched by user traffic
    expect(query(env.dbPath, 'SELECT revoked_at FROM admin_sessions')).toEqual([{ revoked_at: null }]);
    // user cookie on admin routes: under the user name, under the admin name, and both
    const fresh = await (userRoute['GET'] as Handler)(request('GET', `${ORIGIN}/api/session`));
    const userToken = ((setCookieOf(fresh)[0] as string).split(';')[0] as string).slice(`${USER_PLAIN_COOKIE_NAME}=`.length);
    const ads = routes.find((route) => route.path === '/api/admin/ads') as RouteModule;
    for (const cookie of [`${USER_PLAIN_COOKIE_NAME}=${userToken}`, `${ADMIN_PLAIN_COOKIE_NAME}=${userToken}`, `${USER_PLAIN_COOKIE_NAME}=${userToken}; ${ADMIN_PLAIN_COOKIE_NAME}=${userToken}`]) {
      for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
        const response = await call(ads, method, { cookie, body: method === 'GET' ? undefined : '{}' });
        expect(response.status, `${method} ${cookie.split('=')[0]}`).toBe(401);
      }
    }
    // the stores are disjoint: no user token digest is an admin session and vice versa
    const userHash = hashAdminToken(userToken);
    expect(query(env.dbPath, 'SELECT COUNT(*) AS n FROM admin_sessions WHERE token_hash = ?', userHash)).toEqual([{ n: 0 }]);
    expect(query(env.dbPath, 'SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?', hashAdminToken(adminToken))).toEqual([{ n: 0 }]);
    // the admin token also grants nothing on user data routes: a products list with only the admin cookie is a fresh, empty user
    const products = (await import(pathToFileURL(join(root, 'src/app/api/products/route.ts')).href)) as Record<string, Handler>;
    const listed = await record('GET /api/products', await (products['GET'] as Handler)(request('GET', `${ORIGIN}/api/products`, { cookie: adminCookie })));
    expect(listed.status).toBe(200);
    expect(((await bodyOf(listed)) as { data?: unknown }).data).toEqual([]);
    expect(await listed.clone().text()).not.toContain(adminToken);
  }, 120_000);

  it('SEC-8.2 the admin cookie is never accepted by the identity code and the user cookie never by the admin code: a read of the sources shows two cookie names and two repositories', () => {
    const adminAuth = readFileSync(join(root, 'src/server/admin/auth.ts'), 'utf8');
    const identity = readFileSync(join(root, 'src/server/identity/http.ts'), 'utf8');
    expect(adminAuth).toContain("'__Host-sc_admin'");
    expect(adminAuth).toContain("'sc_admin'");
    expect(identity).toContain("'__Host-sc_session'");
    expect(identity).toContain("'sc_session'");
    expect(adminAuth).not.toMatch(/SECURE_COOKIE_NAME\b.*sc_session|PLAIN_COOKIE_NAME\b.*sc_session/);
  });
});

/* ================================================================================================================== */
/* 9. Response headers of the admin surface                                                                              */
/* ================================================================================================================== */

describe('9. response headers of the admin surface (what the existing contracts already require)', () => {
  it('SEC-9.1 every admin API response is JSON with no-store caching and an ARC-API-5 request id; none sets CORS, a wildcard, or a header that contradicts ARC-SEC-9 (X-Frame-Options other than DENY, a script CSP with unsafe-inline/unsafe-eval)', async () => {
    const start = transcript.length;
    await sweepAuthenticated(enableAdmin());
    const api = transcript.slice(start).filter((seen) => /\/api\/admin\//.test(seen.label) && seen.body.length > 0);
    expect(api.length).toBeGreaterThan(40);
    for (const seen of api) {
      const header = (name: string): string | undefined => seen.headers.find(([key]) => key === name)?.[1];
      expect(header('content-type'), seen.label).toMatch(/^application\/json/);
      expect(header('cache-control'), seen.label).toBe('no-store');
      expect(header('x-request-id'), seen.label).toMatch(REQUEST_ID);
      expect(header('access-control-allow-origin'), seen.label).toBeUndefined();
      expect(header('access-control-allow-credentials'), seen.label).toBeUndefined();
      const frame = header('x-frame-options');
      if (frame !== undefined) expect(frame.toUpperCase(), seen.label).toBe('DENY');
      const csp = header('content-security-policy');
      if (csp !== undefined) expect(csp.split(';').find((part) => part.trim().startsWith('script-src')) ?? '', seen.label).not.toMatch(/unsafe-inline|unsafe-eval/);
    }
  });

  it('SEC-9.2 the Next configuration adds no header that weakens the ARC-SEC-9 set for the admin pages (no CORS, no frame permission, no script unsafe-inline); the full ARC-SEC-9 set is tested separately', () => {
    const config = readFileSync(join(root, 'next.config.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(config).not.toMatch(/Access-Control-Allow|X-Frame-Options:\s*SAMEORIGIN|ALLOWALL|unsafe-inline|unsafe-eval/i);
    const sources = walk(join(root, 'src')).filter((file) => /\.(ts|tsx)$/.test(file));
    const offenders = sources.filter((file) => /X-Frame-Options['"]?\s*[:,]\s*['"]?(SAMEORIGIN|ALLOW)|script-src[^'"`]*unsafe-(inline|eval)/i.test(readFileSync(file, 'utf8')));
    expect(offenders.map((file) => relative(root, file))).toEqual([]);
  });

  /* SEC-9.4: the EARLY, ADMIN-ONLY ARC-SEC-9 protection of src/proxy.ts. The expected values are written here from
   * ARC-SEC-9, never imported from the proxy. Global coverage (`/`, `/api/rates`, every other response) is tested in tests/ops. */
  const ARC_SEC_9_STATIC: [string, string][] = [
    ['x-content-type-options', 'nosniff'],
    ['referrer-policy', 'same-origin'],
    ['permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'],
    ['cross-origin-opener-policy', 'same-origin'],
    ['cross-origin-resource-policy', 'same-origin'],
    ['x-frame-options', 'DENY'],
  ];
  const arcSec9Csp = (nonce: string): string =>
    `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;
  const nonceOf = (csp: string): string => {
    const match = /script-src 'self' 'nonce-([^']+)';/.exec(csp);
    expect(match, csp).not.toBeNull();
    return (match as RegExpExecArray)[1] as string;
  };
  const through = (path: string, headers: Record<string, string> = {}): Response => proxy(new NextRequest(`${ORIGIN}${path}`, { headers }));

  /* SEC-9.4a (behavioral contract; replaces the former exact-matcher pin `['/admin/:path*', '/api/admin/:path*']`): the matcher is now
   * evaluated the way Next evaluates it (the compiled regexp of `getMiddlewareMatchers`), against the real route inventory. The proxy is the ONE
   * header mechanism of the application, so what matters is that no HTML page or API route can fall outside it and that the admin surface keeps
   * its early protection and full header set. No admin protection assertion is removed or weakened. */
  const matcherRegexps = (): RegExp[] => getMiddlewareMatchers(proxyConfig.matcher, {}).map((entry) => new RegExp(entry.regexp));
  const proxyApplies = (path: string): boolean => matcherRegexps().some((regexp) => regexp.test(path));
  /** Every page and API route path of the real file tree (dynamic segments get a value), admin and public alike. */
  const appRoutePaths = (): { pages: string[]; routes: string[] } => {
    const app = join(root, 'src/app');
    const pages: string[] = [];
    const routes: string[] = [];
    for (const file of walk(app)) {
      const name = file.slice(file.lastIndexOf(sep) + 1);
      const dir = relative(app, file.slice(0, file.lastIndexOf(sep))).split(sep).join('/');
      const path = (`/${dir}`.replace(/\/+$/, '') || '/').replace(/\[(\w+)\]/g, 'x');
      if (/^page\.(tsx|ts|jsx|js)$/.test(name)) pages.push(path);
      if (/^route\.(ts|js)$/.test(name)) routes.push(path);
    }
    return { pages: pages.sort(), routes: routes.sort() };
  };

  it('SEC-9.4a1 every page and API route of the product, the admin surface included, in its slashed and unslashed forms, is inside the proxy matcher (no accidental gap lets an HTML or API response go without the header set)', () => {
    const { pages, routes } = appRoutePaths();
    expect(pages.length).toBeGreaterThan(5);
    expect(routes.length).toBeGreaterThan(10);
    expect(pages).toEqual(expect.arrayContaining(['/', '/calculator', '/products', '/products/new', '/admin/login']));
    expect(routes).toEqual(expect.arrayContaining(['/api/rates', '/api/session', '/health', '/ready', '/version', '/api/admin/session']));
    for (const path of [...pages, ...routes]) {
      expect(proxyApplies(path), `${path} must be covered`).toBe(true);
      if (path !== '/') expect(proxyApplies(`${path}/`), `${path}/ must be covered`).toBe(true);
    }
  });

  it('SEC-9.4a2 the only exclusions are static, non-HTML, non-API resources and they are whole-segment exact: nothing an HTML page, an API route, a 404 or a prefetch-style request can reach is excluded', () => {
    for (const excluded of ['/_next/static/chunks/main.js', '/_next/static/css/a.css', '/_next/image', '/_next/image?url=%2Fa.png&w=64&q=75']) {
      const pathname = excluded.split('?')[0] as string;
      expect(proxyApplies(pathname), `${excluded} is a documented static exclusion`).toBe(false);
    }
    for (const covered of ['/favicon.ico', '/_next/static', '/_next/staticx', '/_next/static-x/a.js', '/_next/imagery', '/_next/images', '/favicon.icox', '/favicon.ico/x', '/favicon', '/_next', '/_next/data/b/products.json', '/products.rsc', '/api/rates.json', '/%5fnext/static/a.js', '/Favicon.ico', '/x/favicon.ico']) {
      expect(proxyApplies(covered), `${covered} must NOT be excluded`).toBe(true);
    }
    // a document request cannot obtain an unprotected response by adding a prefetch-style header: the matcher has no `missing`/`has` conditions at all
    for (const entry of getMiddlewareMatchers(proxyConfig.matcher, {})) expect(Object.keys(entry).sort()).toEqual(['originalSource', 'regexp']);
    const forbidden = /next-router-prefetch|purpose|sec-purpose|next-url/i;
    expect(JSON.stringify(proxyConfig.matcher)).not.toMatch(forbidden);
  });

  it('SEC-9.4a3 every admin page and admin API path, slashed and unslashed, still reaches the early protection: the full ARC-SEC-9 set from the proxy, or the canonical 308 that carries it', async () => {
    const { pages, routes } = await inventory();
    const paths = ['/admin', '/api/admin', ...pages, ...routes.map((route) => route.path)].map((path) => path.replace(/\[(\w+)\]/g, 'x'));
    for (const path of paths) {
      for (const variant of [path, `${path}/`]) {
        expect(proxyApplies(variant), variant).toBe(true);
        const response = through(variant);
        expect(response.status, variant).toBe(variant.endsWith('/') ? 308 : 200);
        for (const [name, value] of ARC_SEC_9_STATIC) expect(response.headers.get(name), `${variant} ${name}`).toBe(value);
        const csp = response.headers.get('content-security-policy') as string;
        expect(csp, variant).toBe(arcSec9Csp(nonceOf(csp)));
      }
    }
  });

  it('SEC-9.4a4 the widened coverage adds NO access restriction to public routes: the proxy lets every public page and API through (200 with the propagated policy, never a redirect to login, a 401/403 or an authentication challenge)', () => {
    const { pages, routes } = appRoutePaths();
    for (const path of [...pages, ...routes].filter((entry) => !/^\/(api\/)?admin(\/|$)/.test(entry))) {
      const response = through(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.has('location'), path).toBe(false);
      expect(response.headers.has('www-authenticate'), path).toBe(false);
      expect(response.headers.has('set-cookie'), path).toBe(false);
      expect(response.headers.get('x-middleware-request-content-security-policy'), path).toBe(response.headers.get('content-security-policy'));
      for (const [name, value] of ARC_SEC_9_STATIC) expect(response.headers.get(name), `${path} ${name}`).toBe(value);
    }
  });

  it('SEC-9.4b every admin page and admin API response carries all seven ARC-SEC-9 headers with the exact values, one Content-Security-Policy, and no Strict-Transport-Security', async () => {
    const { pages, routes } = await inventory();
    const paths = [...pages, ...routes.map((route) => route.path)].map((path) => path.replace(/\[(\w+)\]/g, 'x'));
    expect(paths.length).toBeGreaterThan(0);
    for (const path of ['/admin', ...paths]) {
      const response = through(path);
      for (const [name, value] of ARC_SEC_9_STATIC) expect(response.headers.get(name), `${path} ${name}`).toBe(value);
      const csp = response.headers.get('content-security-policy') as string;
      expect(csp, path).toBe(arcSec9Csp(nonceOf(csp)));
      const scriptSrc = /script-src ([^;]*);/.exec(csp)?.[1] as string;
      expect(scriptSrc).not.toMatch(/unsafe-inline|unsafe-eval/);
      expect(csp).not.toMatch(/https?:|\*/);
      expect(response.headers.has('strict-transport-security'), path).toBe(false);
      const names = [...response.headers.keys()].filter((name) => !name.startsWith('x-middleware-'));
      // The proxy also sets exactly one valid request id (a duplicate would be a comma-joined value and not match).
      expect(names.sort(), path).toEqual([...ARC_SEC_9_STATIC.map(([name]) => name), 'content-security-policy', 'x-request-id'].sort());
      expect(response.headers.get('x-request-id'), path).toMatch(/^req_[0-9a-f]{32}$/);
    }
  });

  it('SEC-9.4c the nonce is distinct for every response, unpredictable in shape (128 bits, base64), and the nonce announced is the one forwarded to Next on the request', () => {
    const seen = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      const response = through(index % 2 === 0 ? '/admin/login' : '/api/admin/session');
      const csp = response.headers.get('content-security-policy') as string;
      const nonce = nonceOf(csp);
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      seen.add(nonce);
      expect(response.headers.get('x-middleware-override-headers')?.split(',')).toContain('content-security-policy');
      expect(response.headers.get('x-middleware-request-content-security-policy')).toBe(csp);
    }
    expect(seen.size).toBe(200);
  });

  it('SEC-9.4d a client-supplied policy or nonce header is never trusted: the forwarded and returned policy is always the proxy’s own', () => {
    const hostile = "default-src *; script-src 'unsafe-inline' 'unsafe-eval' 'nonce-ATTACKER'";
    const response = through('/admin/login', { 'content-security-policy': hostile, 'x-nonce': 'ATTACKER' });
    const csp = response.headers.get('content-security-policy') as string;
    expect(csp).toBe(arcSec9Csp(nonceOf(csp)));
    expect(response.headers.get('x-middleware-request-content-security-policy')).toBe(csp);
    expect(csp).not.toContain('ATTACKER');
  });

  /* SEC-9.4f/g: `/admin/` used to get Next's own 308 BEFORE the proxy ran, with none of the headers. These two tests pin the
   * two halves of the fix (the proxy side and the next.config.ts side); the production HTTP probe in the checklist proves the whole chain. */
  it('SEC-9.4f a single-trailing-slash admin path is canonicalized by the proxy with a 308 to the slash-less path (query kept), and that redirect carries all seven headers with its own fresh nonce', () => {
    const variants: [string, string][] = [
      ['/admin/', '/admin'],
      ['/admin/login/', '/admin/login'],
      ['/admin/ads/?x=1&y=2', '/admin/ads?x=1&y=2'],
      ['/api/admin/', '/api/admin'],
      ['/api/admin/session/', '/api/admin/session'],
      ['/api/admin/ads/00000000-0000-4000-8000-000000000000/', '/api/admin/ads/00000000-0000-4000-8000-000000000000'],
    ];
    const nonces = new Set<string>();
    for (const [from, to] of variants) {
      const response = through(from);
      expect(response.status, from).toBe(308);
      const location = new URL(response.headers.get('location') as string);
      expect(location.pathname + location.search, from).toBe(to);
      for (const [name, value] of ARC_SEC_9_STATIC) expect(response.headers.get(name), `${from} ${name}`).toBe(value);
      const csp = response.headers.get('content-security-policy') as string;
      expect(csp, from).toBe(arcSec9Csp(nonceOf(csp)));
      expect(response.headers.has('strict-transport-security'), from).toBe(false);
      nonces.add(nonceOf(csp));
    }
    expect(nonces.size).toBe(variants.length);
    const hostile = through('/admin/login/', { 'content-security-policy': "script-src 'unsafe-inline' 'nonce-ATTACKER'", 'x-nonce': 'ATTACKER' });
    expect(hostile.status).toBe(308);
    expect(hostile.headers.get('content-security-policy')).not.toContain('ATTACKER');
    expect(hostile.headers.get('content-security-policy')).not.toContain('unsafe-inline');
    // already canonical admin paths are not redirected: they continue to Next with the propagated policy
    for (const canonical of ['/admin', '/admin/login', '/api/admin', '/api/admin/session']) {
      const response = through(canonical);
      expect(response.status, canonical).toBe(200);
      expect(response.headers.has('location'), canonical).toBe(false);
      expect(response.headers.get('x-middleware-request-content-security-policy'), canonical).toBe(response.headers.get('content-security-policy'));
    }
  });

  it('SEC-9.4g next.config.ts lets every single-trailing-slash request reach the proxy (skipTrailingSlashRedirect) and keeps NO redirects() or headers() entry, so the permanent 308 for every path (admin and public) is issued by the one header mechanism with the full set (replaces the former redirects() rule)', async () => {
    expect(nextConfig.skipTrailingSlashRedirect).toBe(true);
    expect('headers' in nextConfig, 'next.config.ts must not emit headers (the proxy is the only mechanism)').toBe(false);
    expect('redirects' in nextConfig, 'next.config.ts must not redirect: a redirect that bypasses the proxy would carry none of the ARC-SEC-9 headers').toBe(false);
    expect('rewrites' in nextConfig).toBe(false);
    const nonces = new Set<string>();
    const cases: [string, string][] = [
      ['/calculator/', '/calculator'],
      ['/api/rates/', '/api/rates'],
      ['/health/', '/health'],
      ['/products/', '/products'],
      ['/products/abc/', '/products/abc'],
      ['/products/new/?a=1&b=two', '/products/new?a=1&b=two'],
      ['/adminish/', '/adminish'],
      ['/api/administrator/', '/api/administrator'],
      ['/admin.json/', '/admin.json'],
      ['/api/adminx/y/', '/api/adminx/y'],
      ['/admin/', '/admin'],
      ['/api/admin/session/', '/api/admin/session'],
    ];
    for (const [from, to] of cases) {
      const response = through(from);
      expect(response.status, from).toBe(308);
      const location = new URL(response.headers.get('location') as string);
      expect(location.origin, from).toBe(ORIGIN);
      expect(location.pathname + location.search, from).toBe(to);
      for (const [name, value] of ARC_SEC_9_STATIC) expect(response.headers.get(name), `${from} ${name}`).toBe(value);
      const csp = response.headers.get('content-security-policy') as string;
      expect(csp, from).toBe(arcSec9Csp(nonceOf(csp)));
      expect(response.headers.has('strict-transport-security'), from).toBe(false);
      nonces.add(nonceOf(csp));
    }
    expect(nonces.size).toBe(cases.length);
    // the root is never redirected, and the redirect target never depends on a client-supplied scheme or host header
    expect(through('/').status).toBe(200);
    const spoofed = through('/calculator/', { host: 'evil.example.com', 'x-forwarded-host': 'evil.example.com', 'x-forwarded-proto': 'https' });
    expect(new URL(spoofed.headers.get('location') as string).origin).toBe(ORIGIN);
  });

  it('SEC-9.4e the early protection is the only response-header mechanism in the product: no other source or Next configuration emits an ARC-SEC-9 header, so no response can carry two', () => {
    const config = readFileSync(join(root, 'next.config.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(config).not.toMatch(/\bheaders\b/);
    const emitters = walk(join(root, 'src'))
      .filter((file) => /\.(ts|tsx|mts)$/.test(file))
      .filter((file) => /Content-Security-Policy|X-Content-Type-Options|Referrer-Policy|Permissions-Policy|Cross-Origin-(Opener|Resource)-Policy|X-Frame-Options/i.test(readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')))
      .map((file) => relative(root, file).split(sep).join('/'));
    expect(emitters).toEqual(['src/proxy.ts']);
    const proxySource = readFileSync(join(root, 'src/proxy.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(proxySource).not.toMatch(/Strict-Transport-Security|unsafe-inline|unsafe-eval|https?:\/\//i);
  });

  it('SEC-9.3 every admin page is either the exact ingress page or an admin-shell page rendered through the same common mechanism (a disabled-admin notFound and no administrative data), so no admin page can bypass the shared path', async () => {
    const env = enableAdmin();
    for (const [path, render] of Object.entries(PAGE_COMPONENTS)) {
      const html = renderToStaticMarkup((await render()) as ReactElement);
      expect(html, path).not.toContain(GATE_CANARY);
      expect(html, path).not.toContain(PASSWORD);
      expect(html, path).not.toMatch(/sc_admin|token_hash|ADS_GATE|G-CPG/);
      expect(html.length, path).toBeGreaterThan(50);
    }
    expect(env.dbPath).toBeTruthy();
  });
});
