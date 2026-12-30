/** Author: Roberto Martin — www.getconnection.us */
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminSessionRepository, AdminTransaction, NewAdminAuditRecord } from '../../src/domain/admin/repository';
import { ADMIN_AUDIT_SUMMARIES, adminAuditRecord, recordAudit, withAudit } from '../../src/server/admin/audit';
import {
  adminSessionMethodNotAllowed,
  createAdminLoginState,
  handleAdminLogin,
  handleAdminLogout,
  type AdminAuthOptions,
  type PasswordVerifier,
} from '../../src/server/admin/auth';
import { ADMIN_SHELL_PAGES, ADMIN_UNAUTHENTICATED_INGRESS, requireAdmin } from '../../src/server/admin/guard';
import { formatScryptPhc, parseScryptPhc } from '../../src/server/config/admin';
import type { AdminCredentials } from '../../src/server/config';
import { DATABASE_FILE_NAME, closeDatabase } from '../../src/server/db';
import { createAdminSessionRepository } from '../../src/server/db/admin-session-repository';
import { T0, UUID_V4, cookieToken, installMigratedTemplate, newMigratedDataDir, newSessionEnv, operatorSql, query } from '../identity/support';

/**
 * The central admin guard, the admin route registry, the append-only
 * `admin_audit` table and its atomic writes (ARC-ADM-2/3, ARC-API-10, ARC-ENT-13, ARC-DB-4, ARC-LAYER-2, ARC-SEC-11/12).
 * Every audit and atomicity check runs against real SQLite (the migrated template), never a mock of the
 * transaction.
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MINUTE = 60_000;

const USERNAME = 'audit.operator';
const PASSWORD = 'guard-audit correct password (test only)';
const WRONG = 'guard-audit wrong password (test only)';
const parsed = parseScryptPhc(formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }));
if (!parsed.ok) throw new Error('fixture hash must parse');
const CREDENTIALS: AdminCredentials = { username: USERNAME, passwordHash: parsed.value, access: 'private', secondStep: { state: 'OFF' } };

const URL_HTTP = 'http://localhost:3000/api/admin/session';
const SAME_ORIGIN = { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' };

interface AuditRow {
  id: string;
  at: string;
  action: string;
  target: string | null;
  summary: string;
  request_id: string;
}

interface Harness {
  readonly options: AdminAuthOptions;
  readonly sessions: AdminSessionRepository;
  readonly dbPath: string;
  readonly logs: string[];
  clock: number;
}

function harness(overrides: Partial<AdminAuthOptions> = {}): Harness {
  closeDatabase();
  const env = newSessionEnv('guard-audit');
  const sessions = createAdminSessionRepository(env.db);
  const verify: PasswordVerifier = async (password) => password === PASSWORD;
  const h = { sessions, dbPath: env.dbPath, logs: [] as string[], clock: T0 } as Harness;
  (h as { options: AdminAuthOptions }).options = {
    credentials: CREDENTIALS,
    sessions,
    state: createAdminLoginState(),
    trustProxy: false,
    now: () => h.clock,
    verifyPassword: verify,
    log: (line) => h.logs.push(line),
    databaseHealthy: () => true,
    ...overrides,
  };
  return h;
}

const audit = (dbPath: string): AuditRow[] => query<AuditRow>(dbPath, 'SELECT id, at, action, target, summary, request_id FROM admin_audit ORDER BY rowid');
const sessionCount = (dbPath: string): number => (query<{ n: number }>(dbPath, 'SELECT COUNT(*) AS n FROM admin_sessions')[0] as { n: number }).n;
const bodyOf = async (response: Response): Promise<{ error?: { code: string } }> => JSON.parse(await response.clone().text()) as { error?: { code: string } };
const loginReq = (password: string, headers: Record<string, string> = {}, username = USERNAME): Request =>
  new Request(URL_HTTP, { method: 'POST', headers: { ...SAME_ORIGIN, ...headers }, body: JSON.stringify({ username, password }) });
const logoutReq = (cookie?: string): Request => new Request(URL_HTTP, { method: 'DELETE', headers: cookie === undefined ? SAME_ORIGIN : { ...SAME_ORIGIN, cookie } });

async function signIn(h: Harness): Promise<{ response: Response; cookie: string }> {
  const response = await handleAdminLogin(loginReq(PASSWORD), h.options);
  expect(response.status).toBe(201);
  return { response, cookie: `sc_admin=${cookieToken(response.headers.getSetCookie()[0] as string)}` };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Route registry: every admin route/method is the exact ingress allowlist or proves the guard                          */
/* ------------------------------------------------------------------------------------------------------------------ */

const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const INGRESS = ['GET /admin/login', 'POST /api/admin/session'];
// `admin-shell` pages: exactly these; they are not ingress and exempt no API.
const ADMIN_SHELL = ['GET /admin', 'GET /admin/rates', 'GET /admin/eltoque', 'GET /admin/metrics', 'GET /admin/security', 'GET /admin/system', 'GET /admin/ads'];

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
}

/** `/admin/…` pages (GET; their HEAD form is the same page) and `/api/admin/…` route handlers with their exported methods. */
async function adminRegistry(): Promise<{ entries: string[]; handlers: Map<string, (request: Request) => Response | Promise<Response>> }> {
  const entries: string[] = [];
  const handlers = new Map<string, (request: Request) => Response | Promise<Response>>();
  const app = join(root, 'src/app');
  for (const base of ['admin', join('api', 'admin')]) {
    for (const file of walk(join(app, base))) {
      const name = file.slice(file.lastIndexOf(sep) + 1);
      const path = `/${relative(app, file.slice(0, file.lastIndexOf(sep))).split(sep).join('/')}`;
      if (/^page\.(tsx|ts|jsx|js)$/.test(name)) entries.push(`GET ${path}`);
      if (/^route\.(ts|js)$/.test(name)) {
        const routeModule = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
        for (const method of HTTP_METHODS) {
          const handler = routeModule[method];
          if (typeof handler === 'function') {
            entries.push(`${method} ${path}`);
            handlers.set(`${method} ${path}`, handler as (request: Request) => Response | Promise<Response>);
          }
        }
      }
    }
  }
  return { entries: entries.sort(), handlers };
}

function enableAdminEnvironment(): string {
  const dataDir = newMigratedDataDir();
  vi.stubEnv('ADMIN_USERNAME', USERNAME);
  vi.stubEnv('ADMIN_ACCESS', 'private');
  vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc(CREDENTIALS.passwordHash));
  vi.stubEnv('DATA_DIR', dataDir);
  vi.stubEnv('TRUST_PROXY', 'false');
  return dataDir;
}

describe('admin route registry (ingress allowlist)', () => {
  it('the guard declares exactly the two project-decided ingress entries', () => {
    expect([...ADMIN_UNAUTHENTICATED_INGRESS].sort()).toEqual(INGRESS);
  });

  it('the guard declares exactly the admin-shell pages, and they are not part of the ingress allowlist', () => {
    expect([...ADMIN_SHELL_PAGES]).toEqual(ADMIN_SHELL);
    for (const entry of ADMIN_SHELL) expect(ADMIN_UNAUTHENTICATED_INGRESS).not.toContain(entry);
  });

  it('every current admin route/method is the exact ingress allowlist, the exact admin-shell page or protected; no other category', async () => {
    const { entries, handlers } = await adminRegistry();
    // the allowlist entries exist, and pages contribute GET only (HEAD of a page is its GET form, RFC 9110 §9.3.2)
    for (const ingress of INGRESS) expect(entries, ingress).toContain(ingress);
    expect(entries.filter((e) => e.startsWith('HEAD /admin'))).toEqual([]);
    for (const shell of ADMIN_SHELL) expect(entries, shell).toContain(shell);
    const protectedEntries = entries.filter((e) => !INGRESS.includes(e) && !ADMIN_SHELL.includes(e));
    // a page cannot run the guard (it never sees the request; middleware and next/headers are forbidden), so a new admin
    // page is unclassifiable here and fails this test until a later governance decision classifies it (the one admin-shell page
    // is the explicit `admin-shell` classification and carries no admin data)
    for (const entry of protectedEntries) expect(handlers.has(entry), `${entry} is neither allowlisted, the admin-shell nor a guarded route handler`).toBe(true);
    const methods = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'];
    const forRoute = (path: string, skip: string[] = []): string[] => methods.filter((m) => !skip.includes(m)).map((m) => `${m} ${path}`);
    expect(protectedEntries).toEqual(
      [
        ...forRoute('/api/admin/ads'),
        ...forRoute('/api/admin/ads/[entity]'),
        ...forRoute('/api/admin/ads/[entity]/[id]'),
        ...forRoute('/api/admin/eltoque'),
        ...forRoute('/api/admin/eltoque/instruments/[code]'),
        ...forRoute('/api/admin/eltoque/sync'),
        ...forRoute('/api/admin/eltoque/test'),
        ...forRoute('/api/admin/metrics'),
        ...forRoute('/api/admin/overview'),
        ...forRoute('/api/admin/rates'),
        ...forRoute('/api/admin/rates/manual'),
        ...forRoute('/api/admin/rates/manual/[id]/revoke'),
        ...forRoute('/api/admin/security'),
        ...forRoute('/api/admin/security/sessions'),
        ...forRoute('/api/admin/session', ['POST']),
        ...forRoute('/api/admin/system'),
      ].sort(),
    );
  });

  it('every protected entry rejects an unauthenticated request: 401 UNAUTHENTICATED when enabled, 404 NOT_FOUND when disabled', async () => {
    const { entries, handlers } = await adminRegistry();
    const protectedEntries = entries.filter((e) => !INGRESS.includes(e) && !ADMIN_SHELL.includes(e));
    expect(protectedEntries.length).toBeGreaterThan(0);
    enableAdminEnvironment();
    for (const entry of protectedEntries) {
      const [method] = entry.split(' ') as [string];
      const response = await (handlers.get(entry) as (r: Request) => Response | Promise<Response>)(new Request(URL_HTTP, { method, headers: SAME_ORIGIN }));
      expect(response.status, entry).toBe(401);
      expect(response.headers.get('x-request-id'), entry).toMatch(REQUEST_ID);
      if (method !== 'HEAD') expect((await bodyOf(response)).error?.code, entry).toBe('UNAUTHENTICATED');
      expect(response.headers.getSetCookie(), entry).toEqual([]);
      // the guard runs before any route logic: a cross-site unauthenticated request is 401 too (not the handler's CSRF 403)
      const crossSite = await (handlers.get(entry) as (r: Request) => Response | Promise<Response>)(new Request(URL_HTTP, { method, headers: { ...SAME_ORIGIN, origin: 'https://evil.example' } }));
      expect(crossSite.status, `${entry} cross-site`).toBe(401);
    }
    vi.stubEnv('ADMIN_USERNAME', '');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    for (const entry of protectedEntries) {
      const [method] = entry.split(' ') as [string];
      const response = await (handlers.get(entry) as (r: Request) => Response | Promise<Response>)(new Request(URL_HTTP, { method, headers: SAME_ORIGIN }));
      expect(response.status, entry).toBe(404);
      if (method !== 'HEAD') expect((await bodyOf(response)).error?.code, entry).toBe('NOT_FOUND');
    }
  });

  it('through the real route: POST logs in without a session; with the live admin session DELETE logs out and other methods keep 405 + Allow', async () => {
    const dataDir = enableAdminEnvironment();
    const { handlers } = await adminRegistry();
    const dbPath = join(dataDir, DATABASE_FILE_NAME);
    const salt = randomBytes(16);
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt, hash: scryptSync(PASSWORD.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 268435456 }) }));
    const post = handlers.get('POST /api/admin/session') as (r: Request) => Promise<Response>;
    const ok = await post(loginReq(PASSWORD));
    expect(ok.status).toBe(201);
    const cookie = `sc_admin=${cookieToken(ok.headers.getSetCookie()[0] as string)}`;
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH']) {
      const response = await (handlers.get(`${method} /api/admin/session`) as (r: Request) => Response)(new Request(URL_HTTP, { method, headers: { ...SAME_ORIGIN, cookie } }));
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow'), method).toBe('POST, DELETE');
    }
    const del = handlers.get('DELETE /api/admin/session') as (r: Request) => Promise<Response>;
    const out = await del(new Request(URL_HTTP, { method: 'DELETE', headers: { ...SAME_ORIGIN, cookie } }));
    expect(out.status).toBe(200);
    expect(out.headers.getSetCookie()).toEqual(['sc_admin=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict']);
    const again = await del(new Request(URL_HTTP, { method: 'DELETE', headers: { ...SAME_ORIGIN, cookie } }));
    expect(again.status).toBe(401); // the revoked session no longer passes the guard
    expect(audit(dbPath).map((row) => row.action)).toEqual(['login', 'logout']);
    expect(audit(dbPath).map((row) => row.request_id)).toEqual([ok.headers.get('x-request-id'), out.headers.get('x-request-id')]);
  }, 30_000);
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* requireAdmin (ARC-ADM-1, ARC-API-10)                                                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('requireAdmin(request)', () => {
  it('disabled → 404 NOT_FOUND; enabled without a live admin session → 401 UNAUTHENTICATED; live session → null (proceed)', async () => {
    const h = harness();
    const plain = new Request('http://localhost:3000/api/admin/session', { headers: SAME_ORIGIN });
    const disabled = requireAdmin(plain, { ...h.options, credentials: null }) as Response;
    expect(disabled.status).toBe(404);
    expect((await bodyOf(disabled)).error?.code).toBe('NOT_FOUND');
    const unauthenticated = requireAdmin(plain, h.options) as Response;
    expect(unauthenticated.status).toBe(401);
    const body = (await bodyOf(unauthenticated)) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe('UNAUTHENTICATED');
    expect(body.error.requestId).toBe(unauthenticated.headers.get('x-request-id'));
    expect(body.error.requestId).toMatch(REQUEST_ID);
    const { cookie } = await signIn(h);
    expect(requireAdmin(new Request('http://localhost:3000/x', { headers: { cookie } }), h.options)).toBeNull();
    // an anonymous-user cookie, a malformed or unknown admin token, and a revoked session all stay 401
    for (const header of ['sc_session=' + 'A'.repeat(43), 'sc_admin=short', `sc_admin=${'B'.repeat(43)}`]) {
      expect((requireAdmin(new Request('http://localhost:3000/x', { headers: { cookie: header } }), h.options) as Response).status, header).toBe(401);
    }
    expect((await handleAdminLogout(logoutReq(cookie), h.options)).status).toBe(200);
    expect((requireAdmin(new Request('http://localhost:3000/x', { headers: { cookie } }), h.options) as Response).status).toBe(401);
    // an expired (idle) session is 401 as well
    const second = await signIn(h);
    h.clock += 16 * MINUTE;
    expect((requireAdmin(new Request('http://localhost:3000/x', { headers: { cookie: second.cookie } }), h.options) as Response).status).toBe(401);
  });

  it('a failing session store is the sanitized 503/500, never an authorization (safe methods read, others touch)', () => {
    const h = harness();
    const fail = (): never => {
      throw new Error('internal detail /data/sacacuenta.sqlite');
    };
    const broken = { ...h.sessions, findLive: fail, touchLive: fail } as AdminSessionRepository;
    for (const method of ['GET', 'DELETE']) {
      const failing = requireAdmin(new Request('http://localhost:3000/x', { method, headers: { cookie: `sc_admin=${'A'.repeat(43)}` } }), { ...h.options, sessions: broken }) as Response;
      expect(failing.status, method).toBe(500);
    }
    const response = requireAdmin(new Request('http://localhost:3000/x', { headers: { cookie: `sc_admin=${'A'.repeat(43)}` } }), { ...h.options, sessions: broken }) as Response;
    expect(response.status).toBe(500);
    expect(h.logs.join('\n')).not.toMatch(/internal detail|sacacuenta\.sqlite/);
    const unhealthy = requireAdmin(new Request('http://localhost:3000/x', { headers: { cookie: `sc_admin=${'A'.repeat(43)}` } }), { ...h.options, sessions: broken, databaseHealthy: () => false }) as Response;
    expect(unhealthy.status).toBe(503);
  });

  it('with a live session the unsupported methods keep 405 + Allow (the guard does not turn them into operations)', () => {
    const h = harness();
    const response = adminSessionMethodNotAllowed(h.options);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, DELETE');
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* admin_audit schema: APPEND-ONLY and the ARC-ENT-1 / ARC-ENT-13 CHECKs, on real SQLite                               */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('admin_audit table (migrations/0008_admin_audit.sql)', () => {
  const insert = (dbPath: string, row: Partial<AuditRow> = {}): void => {
    const r = { id: '0c7a4a5e-5b1c-4d2e-9f00-123456789abc', at: '2030-01-15T12:00:00.000Z', action: 'login', target: null, summary: 'Admin login succeeded.', request_id: `req_${'a'.repeat(32)}`, ...row };
    operatorSql(dbPath, 'INSERT INTO admin_audit (id, at, action, target, summary, request_id) VALUES (?, ?, ?, ?, ?, ?)', ...([r.id, r.at, r.action, r.target, r.summary, r.request_id] as (string | number)[]));
  };

  it('is exactly (id, at, action, target, summary, request_id), STRICT, with only target nullable, and no foreign key', () => {
    const h = harness();
    expect(query(h.dbPath, "SELECT name, type, \"notnull\" AS nn, pk FROM pragma_table_info('admin_audit') ORDER BY cid")).toEqual([
      { name: 'id', type: 'TEXT', nn: 1, pk: 1 },
      { name: 'at', type: 'TEXT', nn: 1, pk: 0 },
      { name: 'action', type: 'TEXT', nn: 1, pk: 0 },
      { name: 'target', type: 'TEXT', nn: 0, pk: 0 },
      { name: 'summary', type: 'TEXT', nn: 1, pk: 0 },
      { name: 'request_id', type: 'TEXT', nn: 1, pk: 0 },
    ]);
    expect(query(h.dbPath, "SELECT strict FROM pragma_table_list WHERE name = 'admin_audit'")).toEqual([{ strict: 1 }]);
    expect(query(h.dbPath, "SELECT count(*) AS n FROM pragma_foreign_key_list('admin_audit')")).toEqual([{ n: 0 }]);
  });

  it('UPDATE and DELETE on admin_audit raise (append-only triggers in SQLite, not only a missing repository method)', () => {
    const h = harness();
    insert(h.dbPath);
    const before = audit(h.dbPath);
    expect(() => operatorSql(h.dbPath, "UPDATE admin_audit SET summary = 'rewritten'")).toThrow(/admin_audit is append-only: UPDATE is not allowed/);
    expect(() => operatorSql(h.dbPath, "UPDATE admin_audit SET target = 'x' WHERE action = 'login'")).toThrow(/append-only/);
    expect(() => operatorSql(h.dbPath, 'DELETE FROM admin_audit')).toThrow(/admin_audit is append-only: DELETE is not allowed/);
    expect(audit(h.dbPath)).toEqual(before);
    expect(query(h.dbPath, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'admin_audit' ORDER BY name")).toEqual([
      { name: 'admin_audit_no_delete' },
      { name: 'admin_audit_no_update' },
    ]);
  });

  it('CHECKs: UUIDv4 id, ISO-8601 ms Z timestamp, lowercase action, non-empty target or NULL, summary 1…500 without NUL, ARC-API-5 request id', () => {
    const h = harness();
    insert(h.dbPath, { summary: 'x'.repeat(500) }); // boundary: 500 accepted
    insert(h.dbPath, { id: '1c7a4a5e-5b1c-4d2e-9f00-123456789abc', target: 'admin_session' });
    const bad: [string, Partial<AuditRow>][] = [
      ['summary 501', { summary: 'x'.repeat(501) }],
      ['summary empty', { summary: '' }],
      ['summary NUL', { summary: 'ok\u0000hidden' }],
      ['target empty', { target: '' }],
      ['target NUL', { target: 'a\u0000b' }],
      ['id not uuid', { id: 'not-a-uuid' }],
      ['id uppercase', { id: '0C7A4A5E-5B1C-4D2E-9F00-123456789ABC' }],
      ['at no ms', { at: '2030-01-15T12:00:00Z' }],
      ['at impossible', { at: '2030-02-30T12:00:00.000Z' }],
      ['action upper', { action: 'Login' }],
      ['action empty', { action: '' }],
      ['action space', { action: 'log in' }],
      ['request_id shape', { request_id: 'req_short' }],
      ['request_id upper', { request_id: `req_${'A'.repeat(32)}` }],
      ['request_id NUL', { request_id: `req_${'a'.repeat(31)}\u0000` }],
    ];
    for (const [label, row] of bad) expect(() => insert(h.dbPath, { id: '2c7a4a5e-5b1c-4d2e-9f00-123456789abc', ...row }), label).toThrow();
    expect(audit(h.dbPath)).toHaveLength(2);
  });

  it('every fixed server summary fits ARC-ENT-13 and carries no placeholder for client data', () => {
    for (const [action, summary] of Object.entries(ADMIN_AUDIT_SUMMARIES)) {
      expect(summary.length, action).toBeGreaterThan(0);
      expect(summary.length, action).toBeLessThanOrEqual(500);
      expect(summary, action).not.toMatch(/\$\{|%s|\{\w+\}/);
    }
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Atomicity (ARC-ADM-3): real SQLite transactions                                                                      */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('withAudit(tx, …): a mutation and its audit row commit together or not at all', () => {
  const record = (requestId = `req_${'c'.repeat(32)}`): NewAdminAuditRecord => adminAuditRecord('login', { id: '3c7a4a5e-5b1c-4d2e-9f00-123456789abc', at: '2030-01-15T12:00:00.000Z', requestId });
  const session = { id: '4c7a4a5e-5b1c-4d2e-9f00-123456789abc', tokenHash: 'a'.repeat(64), createdAt: '2030-01-15T12:00:00.000Z', expiresAt: '2030-01-15T16:00:00.000Z' };

  it('both succeed → both committed', () => {
    const h = harness();
    h.sessions.transaction((tx) => withAudit(tx, record(), () => tx.adminSessions.create(session)));
    expect(sessionCount(h.dbPath)).toBe(1);
    expect(audit(h.dbPath).map((row) => row.action)).toEqual(['login']);
  });

  it('the audit write fails (a real SQLite CHECK violation) → the mutation is rolled back too', () => {
    const h = harness();
    expect(() => h.sessions.transaction((tx) => withAudit(tx, record('not-a-request-id'), () => tx.adminSessions.create(session)))).toThrow();
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('the mutation fails after writing (a real SQLite constraint) → no audit row and no partial mutation', () => {
    const h = harness();
    h.sessions.create({ ...session, id: '5c7a4a5e-5b1c-4d2e-9f00-123456789abc' }); // occupies the token digest
    expect(() =>
      h.sessions.transaction((tx) =>
        withAudit(tx, record(), () => {
          tx.adminSessions.create({ ...session, id: '6c7a4a5e-5b1c-4d2e-9f00-123456789abc', tokenHash: 'b'.repeat(64) });
          tx.adminSessions.create(session); // UNIQUE token_hash violation after a successful write
        }),
      ),
    ).toThrow();
    expect(sessionCount(h.dbPath)).toBe(1); // only the pre-existing row; the first write of the failed unit is rolled back
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('an audit append after the mutation fails inside the same unit → neither side commits (audit is never outside the transaction)', () => {
    const h = harness();
    expect(() =>
      h.sessions.transaction((tx) => {
        recordAudit(tx, record());
        tx.adminSessions.create(session);
        throw new Error('a later step of the same unit fails');
      }),
    ).toThrow('a later step of the same unit fails');
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('withAudit writes no audit row when the mutation reports no change (no audit without its mutation)', () => {
    const h = harness();
    const changed = h.sessions.transaction((tx) => withAudit(tx, record(), () => tx.adminSessions.revoke('c'.repeat(64), '2030-01-15T12:00:00.000Z'), (done) => done));
    expect(changed).toBe(false);
    expect(audit(h.dbPath)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Login / logout / login_failed audit (s)                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('authentication events are audited', () => {
  it('login success: one `login` row in the same transaction as the session, with the response request id', async () => {
    const h = harness();
    const { response } = await signIn(h);
    const rows = audit(h.dbPath);
    expect(rows).toHaveLength(1);
    const row = rows[0] as AuditRow;
    expect(row.action).toBe('login');
    expect(row.target).toBeNull();
    expect(row.summary).toBe(ADMIN_AUDIT_SUMMARIES.login);
    expect(row.request_id).toBe(response.headers.get('x-request-id'));
    expect(row.id).toMatch(UUID_V4);
    expect(row.at).toBe(new Date(T0).toISOString());
    expect(sessionCount(h.dbPath)).toBe(1);
  });

  it('login success whose audit row cannot be written: no session, no cookie, not the normal 201 (fail-closed)', async () => {
    const h = harness({ requestId: () => 'not-a-request-id' }); // the real CHECK on request_id rejects the audit INSERT
    const response = await handleAdminLogin(loginReq(PASSWORD), h.options);
    expect(response.status).not.toBe(201);
    expect([500, 503]).toContain(response.status);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('logout: one `logout` row with the revocation, in one transaction; if the audit fails the session stays live', async () => {
    const h = harness();
    const { cookie } = await signIn(h);
    const failing = await handleAdminLogout(logoutReq(cookie), { ...h.options, requestId: () => 'not-a-request-id' });
    expect(failing.status).not.toBe(200);
    expect(failing.headers.getSetCookie()).toEqual([]);
    expect(query(h.dbPath, 'SELECT revoked_at FROM admin_sessions')).toEqual([{ revoked_at: null }]); // rolled back
    expect(audit(h.dbPath).map((row) => row.action)).toEqual(['login']);
    h.clock += MINUTE;
    const out = await handleAdminLogout(logoutReq(cookie), h.options);
    expect(out.status).toBe(200);
    const rows = audit(h.dbPath);
    expect(rows.map((row) => row.action)).toEqual(['login', 'logout']);
    expect(rows[1]).toMatchObject({ target: null, summary: ADMIN_AUDIT_SUMMARIES.logout, request_id: out.headers.get('x-request-id'), at: new Date(T0 + MINUTE).toISOString() });
    expect(query(h.dbPath, 'SELECT revoked_at FROM admin_sessions')).toEqual([{ revoked_at: new Date(T0 + MINUTE).toISOString() }]);
  });

  it('logout without a revocable admin session: 401, no mutation, no audit row (the old unauthenticated 200 is gone)', async () => {
    const h = harness();
    for (const request of [logoutReq(), logoutReq(`sc_admin=${'A'.repeat(43)}`), logoutReq(`sc_session=${'A'.repeat(43)}`)]) {
      const response = await handleAdminLogout(request, h.options);
      expect(response.status).toBe(401);
      expect((await bodyOf(response)).error?.code).toBe('UNAUTHENTICATED');
    }
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('Each evaluated failed attempt → exactly one `login_failed` row (also the one that starts the lockout); requests refused by an active lockout → none', async () => {
    const h = harness();
    const statuses: number[] = [];
    for (let i = 0; i < 10; i += 1) statuses.push((await handleAdminLogin(loginReq(WRONG), h.options)).status);
    expect(statuses).toEqual(Array(10).fill(401));
    expect(h.logs.filter((line) => line.includes('admin login lockout started'))).toHaveLength(1); // the 10th attempt started it
    expect(audit(h.dbPath).map((row) => row.action)).toEqual(Array(10).fill('login_failed')); // no extra lockout row
    for (let i = 0; i < 5; i += 1) {
      const refused = await handleAdminLogin(loginReq(i % 2 === 0 ? WRONG : PASSWORD), h.options);
      expect(refused.status).toBe(429);
    }
    expect(audit(h.dbPath)).toHaveLength(10); // blocked requests never grow the table
    // malformed bodies and CSRF failures are not evaluated credential attempts either
    await handleAdminLogin(new Request(URL_HTTP, { method: 'POST', headers: SAME_ORIGIN, body: '{' }), h.options);
    await handleAdminLogin(loginReq(WRONG, { origin: 'https://evil.example' }), h.options);
    expect(audit(h.dbPath)).toHaveLength(10);
  });

  it('+ canary: login_failed rows are action login_failed, target NULL, the fixed summary; no client value is ever persisted', async () => {
    const h = harness();
    const canaryUser = 'canary-user-6f1d93';
    const canaryPassword = 'canary-password-8a27c1';
    const canaryIp = '198.51.100.77';
    const canaryAgent = 'canary-agent-40bb2e';
    const canaryCookie = 'canary-cookie-5d90f3';
    const failed = await handleAdminLogin(
      loginReq(canaryPassword, { 'x-forwarded-for': canaryIp, 'user-agent': canaryAgent, cookie: `other=${canaryCookie}` }, canaryUser),
      { ...h.options, trustProxy: true },
    );
    expect(failed.status).toBe(401);
    const { cookie } = await signIn(h);
    await handleAdminLogout(logoutReq(cookie), h.options);
    const rows = audit(h.dbPath);
    expect(rows.map((row) => row.action)).toEqual(['login_failed', 'login', 'logout']);
    expect(rows[0]).toEqual({ id: expect.stringMatching(UUID_V4) as unknown as string, at: new Date(T0).toISOString(), action: 'login_failed', target: null, summary: ADMIN_AUDIT_SUMMARIES.login_failed, request_id: failed.headers.get('x-request-id') as string });
    const persisted = JSON.stringify(query(h.dbPath, 'SELECT * FROM admin_audit'));
    const token = cookie.slice('sc_admin='.length);
    for (const canary of [canaryUser, canaryPassword, canaryIp, canaryAgent, canaryCookie, USERNAME, PASSWORD, token, 'x-forwarded-for']) {
      expect(persisted, canary).not.toContain(canary);
    }
    for (const row of rows) {
      expect(row.request_id).toMatch(REQUEST_ID);
      expect(row.at).toMatch(ISO_MS);
    }
  });

  it('Invalid credentials whose login_failed row cannot be persisted → 503 SERVICE_UNAVAILABLE, never 401; nothing written', async () => {
    const h = harness({ requestId: () => 'not-a-request-id' }); // real SQLite CHECK failure on the mandatory row
    const response = await handleAdminLogin(loginReq(WRONG), h.options);
    expect(response.status).toBe(503);
    expect((await bodyOf(response)).error?.code).toBe('SERVICE_UNAVAILABLE');
    expect(audit(h.dbPath)).toEqual([]);
    expect(h.logs).toEqual([JSON.stringify({ level: 'error', msg: 'admin audit write failed', code: 'SERVICE_UNAVAILABLE', requestId: 'not-a-request-id' })]);
    // same when the store itself is unavailable
    const down = { ...h.sessions, transaction: () => { throw new Error('database is locked'); } } as AdminSessionRepository;
    const unavailable = await handleAdminLogin(loginReq(WRONG), { ...h.options, sessions: down, requestId: undefined });
    expect(unavailable.status).toBe(503);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* a Promise/thenable cannot carry work out of the synchronous SQLite transaction                                       */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('transaction(work) refuses asynchronous work and closes its scope (ARC-ADM-3)', () => {
  const session = { id: '7c7a4a5e-5b1c-4d2e-9f00-123456789abc', tokenHash: 'd'.repeat(64), createdAt: '2030-01-15T12:00:00.000Z', expiresAt: '2030-01-15T16:00:00.000Z' };
  const auditRecord = (requestId: string, id = '8c7a4a5e-5b1c-4d2e-9f00-123456789abc'): NewAdminAuditRecord => adminAuditRecord('login', { id, at: '2030-01-15T12:00:00.000Z', requestId });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  it('the review exploit: session write → await → failing audit insert leaves NO committed session (real SQLite)', async () => {
    const h = harness();
    const late: unknown[] = [];
    // exactly the review's callback: write the session, yield, then append an audit row whose INSERT fails its CHECK
    expect(() =>
      h.sessions.transaction(async (tx) => {
        tx.adminSessions.create(session);
        await Promise.resolve();
        try {
          tx.audit.append(auditRecord('not-a-request-id'));
        } catch (error) {
          late.push(error);
          throw error;
        }
      }),
    ).toThrow(/must be synchronous/);
    await flush();
    expect(sessionCount(h.dbPath)).toBe(0); // rolled back inside the transaction, not committed
    expect(audit(h.dbPath)).toEqual([]);
    expect(String(late[0])).toMatch(/scope has ended/); // the continuation hit the closed scope, never SQLite
  });

  it('a late continuation cannot write through the expired transaction scope, even with a VALID audit row', async () => {
    const h = harness();
    const late: string[] = [];
    expect(() =>
      h.sessions.transaction(async (tx) => {
        await Promise.resolve();
        for (const write of [() => tx.adminSessions.create(session), () => tx.audit.append(auditRecord(`req_${'e'.repeat(32)}`)), () => tx.adminSessions.revoke('d'.repeat(64), '2030-01-15T12:01:00.000Z')]) {
          try {
            write();
          } catch (error) {
            late.push(String(error));
          }
        }
      }),
    ).toThrow(/must be synchronous/);
    await flush();
    expect(late).toHaveLength(3);
    for (const message of late) expect(message).toMatch(/scope has ended/);
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('a non-Promise thenable is refused the same way and its earlier write is rolled back', () => {
    const h = harness();
    expect(() =>
      h.sessions.transaction((tx) => {
        tx.adminSessions.create(session);
        return { then: (resolve: (v: unknown) => void) => resolve(undefined) } as unknown as void;
      }),
    ).toThrow(/must be synchronous/);
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('a tx captured during a synchronous transaction is unusable afterwards (no write outside the transaction)', () => {
    const h = harness();
    let captured: AdminTransaction | undefined;
    h.sessions.transaction((tx) => {
      captured = tx;
    });
    const tx = captured as AdminTransaction;
    expect(() => tx.adminSessions.create(session)).toThrow(/scope has ended/);
    expect(() => tx.audit.append(auditRecord(`req_${'f'.repeat(32)}`))).toThrow(/scope has ended/);
    expect(() => tx.adminSessions.findLive('d'.repeat(64), '2030-01-15T12:00:00.000Z', '2030-01-15T11:45:00.000Z')).toThrow(/scope has ended/);
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('the synchronous atomic path still commits both rows, and a synchronous throw still rolls both back', () => {
    const h = harness();
    expect(h.sessions.transaction((tx) => withAudit(tx, auditRecord(`req_${'1'.repeat(32)}`), () => tx.adminSessions.create(session)))).toBeUndefined();
    expect(sessionCount(h.dbPath)).toBe(1);
    expect(audit(h.dbPath).map((row) => row.action)).toEqual(['login']);
    expect(() =>
      h.sessions.transaction((tx) =>
        withAudit(tx, auditRecord(`req_${'2'.repeat(32)}`, '9c7a4a5e-5b1c-4d2e-9f00-123456789abc'), () => {
          tx.adminSessions.create({ ...session, id: 'ac7a4a5e-5b1c-4d2e-9f00-123456789abc', tokenHash: '9'.repeat(64) });
          throw new Error('synchronous failure after a write');
        }),
      ),
    ).toThrow('synchronous failure after a write');
    expect(sessionCount(h.dbPath)).toBe(1);
    expect(audit(h.dbPath)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* a genuine Promise is refused by its identity, not by the shape of its visible `then`                                */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('a genuine Promise is refused even when its own `then` is shadowed (ARC-ADM-3)', () => {
  const session = { id: '7c7a4a5e-5b1c-4d2e-9f00-123456789abc', tokenHash: 'd'.repeat(64), createdAt: '2030-01-15T12:00:00.000Z', expiresAt: '2030-01-15T16:00:00.000Z' };
  const validRecord = (): NewAdminAuditRecord => adminAuditRecord('login', { id: '8c7a4a5e-5b1c-4d2e-9f00-123456789abc', at: '2030-01-15T12:00:00.000Z', requestId: `req_${'e'.repeat(32)}` });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  /** Records every process-level `unhandledRejection` until `stop()`. */
  const watchUnhandled = (): { seen: unknown[]; stop: () => void } => {
    const seen: unknown[] = [];
    const listener = (reason: unknown): void => {
      seen.push(reason);
    };
    process.on('unhandledRejection', listener);
    return { seen, stop: () => process.off('unhandledRejection', listener) };
  };
  const shadow = <P extends Promise<unknown>>(promise: P, then: unknown): P => {
    Object.defineProperty(promise, 'then', { value: then, configurable: true, writable: true });
    return promise;
  };

  it('the review exploit: session write, delayed VALID audit append, returned Promise with own then = undefined → refused, nothing committed', async () => {
    const h = harness();
    const late: unknown[] = [];
    let appended = false;
    expect(() =>
      h.sessions.transaction((tx) => {
        tx.adminSessions.create(session);
        const pending = Promise.resolve().then(() => {
          try {
            tx.audit.append(validRecord());
            appended = true;
          } catch (error) {
            late.push(error);
          }
        });
        return shadow(pending, undefined) as unknown as void;
      }),
    ).toThrow(/must be synchronous/);
    await flush();
    expect(sessionCount(h.dbPath)).toBe(0); // rolled back before COMMIT (R1 committed it: 1)
    expect(audit(h.dbPath)).toEqual([]);
    expect(appended).toBe(false);
    expect(late.map(String)).toEqual([expect.stringMatching(/scope has ended/)]); // the delayed append never reached SQLite
  });

  it.each([
    ['a plain Promise', (p: Promise<unknown>) => p],
    ['own then = undefined', (p: Promise<unknown>) => shadow(p, undefined)],
    ['own then = null', (p: Promise<unknown>) => shadow(p, null)],
    ['own then = a string', (p: Promise<unknown>) => shadow(p, 'then')],
    ['own then = a number', (p: Promise<unknown>) => shadow(p, 42)],
    ['own then = a plain object', (p: Promise<unknown>) => shadow(p, {})],
    ['then shadowed by a getter returning undefined', (p: Promise<unknown>) => Object.defineProperty(p, 'then', { get: () => undefined, configurable: true })],
    ['then shadowed and constructor poisoned', (p: Promise<unknown>) => Object.defineProperty(shadow(p, undefined), 'constructor', { get: () => { throw new Error('poisoned constructor'); } })],
  ])('a genuine Promise (%s) is refused and its earlier session write rolled back', async (_label, disguise) => {
    const h = harness();
    expect(() =>
      h.sessions.transaction((tx) => {
        tx.adminSessions.create(session);
        return disguise(Promise.resolve()) as unknown as void;
      }),
    ).toThrow(/must be synchronous/);
    await flush();
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('a Promise subclass instance, even with its own then shadowed, is refused the same way', () => {
    class SubPromise<T> extends Promise<T> {}
    const h = harness();
    expect(() =>
      h.sessions.transaction((tx) => {
        tx.adminSessions.create(session);
        return shadow(SubPromise.resolve(undefined), undefined) as unknown as void;
      }),
    ).toThrow(/must be synchronous/);
    expect(sessionCount(h.dbPath)).toBe(0);
  });

  it('an already-rejected Promise with a shadowed then: refused, rolled back, no unhandledRejection, and its own then is never read', async () => {
    const h = harness();
    const unhandled = watchUnhandled();
    let thenReads = 0;
    try {
      expect(() =>
        h.sessions.transaction((tx) => {
          tx.adminSessions.create(session);
          const rejected = Promise.reject(new Error('late failure'));
          Object.defineProperty(rejected, 'then', {
            get: () => {
              thenReads += 1;
              return undefined;
            },
            configurable: true,
          });
          return rejected as unknown as void;
        }),
      ).toThrow(/must be synchronous/);
      await flush();
    } finally {
      unhandled.stop();
    }
    expect(unhandled.seen).toEqual([]);
    expect(thenReads).toBe(0);
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('a genuine Promise whose own then is a callable spy: refused without calling it', async () => {
    const h = harness();
    const spy = vi.fn();
    expect(() =>
      h.sessions.transaction((tx) => {
        tx.adminSessions.create(session);
        return shadow(Promise.resolve(), spy) as unknown as void;
      }),
    ).toThrow(/must be synchronous/);
    await flush();
    expect(spy).not.toHaveBeenCalled();
    expect(sessionCount(h.dbPath)).toBe(0);
  });

  it('an ordinary object with then = undefined is still a synchronous result: returned as is and committed', () => {
    const h = harness();
    const value = { then: undefined };
    const result = h.sessions.transaction((tx) => {
      withAudit(tx, validRecord(), () => tx.adminSessions.create(session));
      return value;
    });
    expect(result).toBe(value);
    expect(sessionCount(h.dbPath)).toBe(1);
    expect(audit(h.dbPath).map((row) => row.action)).toEqual(['login']);
  });

  it('an ordinary object whose then getter throws: that error reaches the caller and everything rolls back (never a success)', () => {
    const h = harness();
    expect(() =>
      h.sessions.transaction((tx) => {
        tx.adminSessions.create(session);
        return Object.defineProperty({}, 'then', {
          get: () => {
            throw new Error('then getter failure');
          },
        }) as unknown as void;
      }),
    ).toThrow('then getter failure');
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });

  it('an ordinary thenable whose callable then throws: refused, rolled back, and its later throw is absorbed (no unhandledRejection)', async () => {
    const h = harness();
    const unhandled = watchUnhandled();
    const then = vi.fn(() => {
      throw new Error('then call failure');
    });
    try {
      expect(() =>
        h.sessions.transaction((tx) => {
          tx.adminSessions.create(session);
          return { then } as unknown as void;
        }),
      ).toThrow(/must be synchronous/);
      expect(then).not.toHaveBeenCalled(); // never called synchronously, inside the transaction
      await flush();
    } finally {
      unhandled.stop();
    }
    expect(unhandled.seen).toEqual([]);
    expect(sessionCount(h.dbPath)).toBe(0);
  });

  it.each([
    ['a committed transaction', () => undefined],
    ['a rolled-back synchronous transaction', () => {
      throw new Error('synchronous failure');
    }],
    ['a refused genuine Promise with own then = undefined', () => shadow(Promise.resolve(), undefined)],
    ['a refused ordinary thenable', () => ({ then: (resolve: (v: unknown) => void) => resolve(undefined) })],
  ])('a tx captured in %s cannot write sessions or audit rows afterwards', async (_label, finish) => {
    const h = harness();
    let captured: AdminTransaction | undefined;
    try {
      h.sessions.transaction((tx) => {
        captured = tx;
        return finish() as unknown as void;
      });
    } catch {
      // the refused or failing cases throw here; the captured tx is what is under test
    }
    await flush();
    const tx = captured as AdminTransaction;
    expect(() => tx.adminSessions.create(session)).toThrow(/scope has ended/);
    expect(() => tx.adminSessions.revoke('d'.repeat(64), '2030-01-15T12:01:00.000Z')).toThrow(/scope has ended/);
    expect(() => tx.audit.append(validRecord())).toThrow(/scope has ended/);
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* a refused Promise's rejection is absorbed even when its own `constructor` is hostile                                */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('a rejected Promise with a hostile own constructor is refused and its rejection absorbed (ARC-ADM-3)', () => {
  const session = { id: '9c7a4a5e-5b1c-4d2e-9f00-123456789abc', tokenHash: 'f'.repeat(64), createdAt: '2030-01-15T12:00:00.000Z', expiresAt: '2030-01-15T16:00:00.000Z' };
  const validRecord = (): NewAdminAuditRecord => adminAuditRecord('login', { id: 'ac7a4a5e-5b1c-4d2e-9f00-123456789abc', at: '2030-01-15T12:00:00.000Z', requestId: `req_${'f'.repeat(32)}` });
  /** Several event-loop turns (immediates and timers), long enough for Node to report an unhandled rejection. */
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 25));
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const hostileConstructor = (configurable: boolean): PropertyDescriptor => ({
    get: () => {
      throw new Error('poisoned constructor');
    },
    configurable,
  });

  it('the review case: rejected Promise, own then = undefined, configurable throwing constructor getter → refused, nothing persisted, no unhandledRejection', async () => {
    const h = harness();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const late: unknown[] = [];
    process.on('unhandledRejection', listener);
    try {
      expect(() =>
        h.sessions.transaction((tx) => {
          tx.adminSessions.create(session);
          setTimeout(() => {
            try {
              tx.audit.append(validRecord());
            } catch (error) {
              late.push(error);
            }
          }, 5);
          const rejected = Promise.reject(new Error('original rejection'));
          Object.defineProperty(rejected, 'then', { value: undefined, configurable: true, writable: true });
          Object.defineProperty(rejected, 'constructor', hostileConstructor(true));
          return rejected as unknown as void;
        }),
      ).toThrow(/must be synchronous/);
      await flush();
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]); // R2: [Error: original rejection]
    expect(sessionCount(h.dbPath)).toBe(0); // rolled back, never committed
    expect(audit(h.dbPath)).toEqual([]);
    expect(late.map(String)).toEqual([expect.stringMatching(/scope has ended/)]); // no late audit row: the scope is closed
  });

  it('out of contract (project decision): a FROZEN Promise with a hostile constructor is still refused and rolled back; absorbing its rejection is not guaranteed', async () => {
    const h = harness();
    const rejected = Promise.reject(new Error('frozen rejection'));
    // The test itself handles this rejection before poisoning, so it asserts only refusal and rollback, never absorption.
    rejected.catch(() => undefined);
    Object.defineProperty(rejected, 'constructor', hostileConstructor(true));
    Object.freeze(rejected);
    expect(() =>
      h.sessions.transaction((tx) => {
        tx.adminSessions.create(session);
        return rejected as unknown as void;
      }),
    ).toThrow(/must be synchronous/);
    await flush();
    expect(sessionCount(h.dbPath)).toBe(0);
    expect(audit(h.dbPath)).toEqual([]);
    expect(Object.isFrozen(rejected)).toBe(true); // left as it was: no attempt to force past the freeze
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Safe methods authenticate without changing admin_sessions (ARC-SEC-8)                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('GET/HEAD/OPTIONS authenticate read-only; other methods still record the use (ARC-SEC-8, ARC-ID-16)', () => {
  const lastSeen = (dbPath: string): string => (query<{ last_seen_at: string }>(dbPath, 'SELECT last_seen_at FROM admin_sessions')[0] as { last_seen_at: string }).last_seen_at;
  const guarded = (method: string, cookie?: string): Request => new Request(URL_HTTP, { method, headers: cookie === undefined ? SAME_ORIGIN : { ...SAME_ORIGIN, cookie } });

  it('authenticated GET, HEAD and OPTIONS pass the guard and leave the persisted admin session row byte-identical', async () => {
    const h = harness();
    const { cookie } = await signIn(h);
    const before = query(h.dbPath, 'SELECT * FROM admin_sessions');
    expect(lastSeen(h.dbPath)).toBe(new Date(T0).toISOString());
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      h.clock += 4 * MINUTE; // stays inside the 15-minute idle window (read-only checks never slide it)
      expect(requireAdmin(guarded(method, cookie), h.options), method).toBeNull(); // authenticated
      expect(query(h.dbPath, 'SELECT * FROM admin_sessions'), method).toEqual(before); // nothing written
    }
    expect(audit(h.dbPath).map((row) => row.action)).toEqual(['login']);
  });

  it('safe methods keep the authentication contract: no cookie, unknown, revoked or idle-expired → 401; admin disabled → 404', async () => {
    const h = harness();
    const { cookie } = await signIn(h);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect((requireAdmin(guarded(method), h.options) as Response).status, method).toBe(401);
      expect((requireAdmin(guarded(method, `sc_admin=${'Z'.repeat(43)}`), h.options) as Response).status, method).toBe(401);
      expect((requireAdmin(guarded(method, cookie), { ...h.options, credentials: null }) as Response).status, method).toBe(404);
    }
    // read-only validation never extends the idle window: 16 minutes of GET-only use still expires the session
    for (let minute = 4; minute <= 16; minute += 4) {
      h.clock = T0 + minute * MINUTE;
      const result = requireAdmin(guarded('GET', cookie), h.options);
      if (minute < 15) expect(result, String(minute)).toBeNull();
      else expect((result as Response).status, String(minute)).toBe(401);
    }
    expect(lastSeen(h.dbPath)).toBe(new Date(T0).toISOString());
    const second = await signIn(h);
    expect((await handleAdminLogout(logoutReq(second.cookie), h.options)).status).toBe(200);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) expect((requireAdmin(guarded(method, second.cookie), h.options) as Response).status, method).toBe(401);
  });

  it('unsafe methods still record the use and slide the idle window (DELETE, PUT, PATCH through the guard)', async () => {
    const h = harness();
    const { cookie } = await signIn(h);
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      h.clock += 5 * MINUTE;
      expect(requireAdmin(guarded(method, cookie), h.options), method).toBeNull();
      expect(lastSeen(h.dbPath), method).toBe(new Date(h.clock).toISOString());
    }
  });

  it('through the real route: authenticated GET/HEAD/OPTIONS answer 405 and leave last_seen_at unchanged in SQLite', async () => {
    const dataDir = enableAdminEnvironment();
    const dbPath = join(dataDir, DATABASE_FILE_NAME);
    const salt = randomBytes(16);
    vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt, hash: scryptSync(PASSWORD.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 268435456 }) }));
    const { handlers } = await adminRegistry();
    const ok = await (handlers.get('POST /api/admin/session') as (r: Request) => Promise<Response>)(loginReq(PASSWORD));
    expect(ok.status).toBe(201);
    const cookie = `sc_admin=${cookieToken(ok.headers.getSetCookie()[0] as string)}`;
    const before = query(dbPath, 'SELECT * FROM admin_sessions');
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      await new Promise((resolve) => setTimeout(resolve, 5)); // real clock moves on, so a touch would change last_seen_at
      const response = await (handlers.get(`${method} /api/admin/session`) as (r: Request) => Response)(guarded(method, cookie));
      expect(response.status, method).toBe(405);
      expect(query(dbPath, 'SELECT * FROM admin_sessions'), method).toEqual(before);
    }
  }, 30_000);

  it('findLive is the read-only counterpart of touchLive on real SQLite: same liveness rule, no write', async () => {
    const h = harness();
    const { cookie } = await signIn(h);
    const tokenHash = createHash('sha256').update(cookie.slice('sc_admin='.length), 'ascii').digest('hex');
    const at = (ms: number): string => new Date(ms).toISOString();
    const before = query(h.dbPath, 'SELECT * FROM admin_sessions');
    expect(h.sessions.findLive(tokenHash, at(T0 + 10 * MINUTE), at(T0 - 5 * MINUTE))?.lastSeenAt).toBe(at(T0));
    expect(h.sessions.findLive(tokenHash, at(T0 + 15 * MINUTE), at(T0))).toBeNull(); // idle boundary, as touchLive
    expect(h.sessions.findLive('0'.repeat(64), at(T0 + MINUTE), at(T0 - 14 * MINUTE))).toBeNull();
    expect(query(h.dbPath, 'SELECT * FROM admin_sessions')).toEqual(before);
    expect(h.sessions.touchLive(tokenHash, at(T0 + 10 * MINUTE), at(T0 - 5 * MINUTE))?.lastSeenAt).toBe(at(T0 + 10 * MINUTE)); // the mutating one does write
  });
});
