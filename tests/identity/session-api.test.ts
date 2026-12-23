/** Author: Roberto Martin — www.getconnection.us */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sessionRoute from '../../src/app/api/session/route';
import { GET as healthGET } from '../../src/app/health/route';
import { GET as readyGET } from '../../src/app/ready/route';
import { GET as versionGET } from '../../src/app/version/route';
import { DatabaseError, closeDatabase } from '../../src/server/db';
import { findExistingSessionUser, handleSessionRequest, serializeSessionCookie, type SessionIdentity } from '../../src/server/identity/http';
import {
  DAY,
  T0,
  cookieName,
  cookieToken,
  count,
  fileBytesContain,
  newMigratedDataDir,
  newSessionEnv,
  sessionRow,
  tempDir,
  installMigratedTemplate,
} from './support';

/**
 * The session probe `GET /api/session` and its API behaviour: ARC-API-2 envelope, ARC-API-5 request id, ARC-API-6
 * status mapping (405, 500, 503), ARC-ID-10 (Cache-Control: no-store with Set-Cookie), ARC-ID-7 (no user from any other route),
 * ARC-SEC-4/12 (no secret, token or cause in any response or log line).
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const URL_HTTP = 'http://localhost:3000/api/session';
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const req = (headers: Record<string, string> = {}, url = URL_HTTP): Request => new Request(url, { headers });

async function bodyOf(response: Response): Promise<unknown> {
  return JSON.parse(await response.clone().text());
}

describe('GET /api/session (ARC-ID-7 bootstrap, ARC-API-2/4/5)', () => {
  it('answers 200 {"data":{"anonymous":true}} with a request id, no-store and exactly one Set-Cookie on first contact', async () => {
    const env = newSessionEnv('probe');
    const first = await handleSessionRequest(req(), { identity: env.identity, trustProxy: false });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/json');
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(await bodyOf(first)).toEqual({ data: { anonymous: true } });
    const cookies = first.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookieName(cookies[0] as string)).toBe('sc_session');

    // the body carries no identity internals: no user id, no session id, no token, no digest, no timestamp
    const text = await first.clone().text();
    const token = cookieToken(cookies[0] as string);
    expect(text).toBe('{"data":{"anonymous":true}}');
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/user|session|token|hash|expires|created/i);

    // the next request with the cookie: 200, same body, NO Set-Cookie, a different request id
    const second = await handleSessionRequest(req({ cookie: `sc_session=${token}` }), { identity: env.identity, trustProxy: false });
    expect(second.status).toBe(200);
    expect(second.headers.getSetCookie()).toEqual([]);
    expect(second.headers.get('cache-control')).toBe('no-store');
    expect(second.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(second.headers.get('x-request-id')).not.toBe(first.headers.get('x-request-id'));
    expect(count(env.dbPath, 'users')).toBe(1);
  });

  it('an inbound X-Request-Id is ignored (ARC-API-5) and a renewal re-issues exactly one Set-Cookie with the same token', async () => {
    const env = newSessionEnv('probe-renew');
    const first = await handleSessionRequest(req(), { identity: env.identity, trustProxy: false });
    const token = cookieToken(first.headers.getSetCookie()[0] as string);
    env.clock.set(T0 + 2 * DAY);
    const renewed = await handleSessionRequest(req({ cookie: `sc_session=${token}`, 'x-request-id': 'req_attacker-controlled' }), { identity: env.identity, trustProxy: false });
    expect(renewed.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(renewed.headers.get('x-request-id')).not.toContain('attacker');
    expect(renewed.headers.getSetCookie()).toEqual([serializeSessionCookie(token, false)]);
    expect(renewed.headers.get('cache-control')).toBe('no-store');
  });

  it('through the real route with the default wiring (DATA_DIR): creates, resumes, and follows TRUST_PROXY from the environment', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NODE_ENV', 'test');
    const dbPath = join(dataDir, 'sacacuenta.sqlite');
    const first = await sessionRoute.GET(req());
    expect(first.status).toBe(200);
    expect(await bodyOf(first)).toEqual({ data: { anonymous: true } });
    const token = cookieToken(first.headers.getSetCookie()[0] as string);
    expect(count(dbPath, 'users')).toBe(1);
    const again = await sessionRoute.GET(req({ cookie: `sc_session=${token}` }));
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(count(dbPath, 'users')).toBe(1);

    // TRUST_PROXY unset/false: a spoofed forwarded protocol changes nothing; true: it is honoured
    const spoofed = await sessionRoute.GET(req({ 'x-forwarded-proto': 'https' }));
    expect(cookieName(spoofed.headers.getSetCookie()[0] as string)).toBe('sc_session');
    vi.stubEnv('TRUST_PROXY', 'true');
    const trusted = await sessionRoute.GET(req({ 'x-forwarded-proto': 'https' }));
    expect(cookieName(trusted.headers.getSetCookie()[0] as string)).toBe('__Host-sc_session');
    expect(trusted.headers.getSetCookie()[0]).toContain('; Secure');
  });
});

describe('METHOD_NOT_ALLOWED (ARC-API-6, ARC-API-8)', () => {
  it.each(['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const)('%s → 405 with Allow: GET, the error envelope and no user', async (method) => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    const response = await sessionRoute[method]();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('application/json');
    const requestId = response.headers.get('x-request-id');
    expect(requestId).toMatch(REQUEST_ID);
    expect(await bodyOf(response)).toEqual({ error: { code: 'METHOD_NOT_ALLOWED', message: 'The method is not allowed for this endpoint.', requestId } });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(existsSync(join(dataDir, 'sacacuenta.sqlite')) ? count(join(dataDir, 'sacacuenta.sqlite'), 'users') : 0).toBe(0);
  });
});

describe('SERVICE_UNAVAILABLE and INTERNAL_ERROR are sanitized (ARC-API-2/6, ARC-SEC-4/12)', () => {
  const SECRET_TEXT = 'SELECT token_hash FROM sessions /home/secret/path canary-token-Zx9Zx9Zx9Zx9Zx9Zx9Zx9Zx9Zx9Zx9Zx9Zx9abc';

  function failing(error: unknown): SessionIdentity {
    return {
      createAnonymousUser: () => Promise.reject(error),
      resolveAndRenewSession: () => Promise.reject(error),
    };
  }

  it('an unexpected failure with a healthy database is 500 INTERNAL_ERROR; an unreachable or unmigrated one is 503 SERVICE_UNAVAILABLE', async () => {
    for (const [healthy, status, code] of [
      [true, 500, 'INTERNAL_ERROR'],
      [false, 503, 'SERVICE_UNAVAILABLE'],
    ] as const) {
      const lines: string[] = [];
      const response = await handleSessionRequest(req({ cookie: `sc_session=${'A'.repeat(43)}` }), {
        identity: failing(new Error(SECRET_TEXT)),
        trustProxy: false,
        databaseHealthy: () => healthy,
        log: (line) => lines.push(line),
      });
      expect(response.status).toBe(status);
      const requestId = response.headers.get('x-request-id');
      expect(requestId).toMatch(REQUEST_ID);
      const body = (await bodyOf(response)) as { error: { code: string; message: string; requestId: string } };
      expect(Object.keys(body)).toEqual(['error']);
      expect(Object.keys(body.error).sort()).toEqual(['code', 'message', 'requestId']);
      expect(body.error.code).toBe(code);
      expect(body.error.requestId).toBe(requestId);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.getSetCookie()).toEqual([]);
      // nothing of the cause, SQL, path, stack or token anywhere: body, headers, log
      const everything = `${await response.clone().text()} ${JSON.stringify([...response.headers])} ${lines.join('\n')}`;
      for (const leak of ['SELECT', 'secret', 'path', 'canary', 'Zx9', 'stack', 'Error:', 'at ', 'token_hash']) expect(everything).not.toContain(leak);
      // exactly one redacted log line: level, message, code and request id only
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toEqual({ level: 'error', msg: 'session request failed', code, requestId });
    }
  });

  it('a DatabaseError is always 503; a failing health probe is 503 too; no user is created on failure', async () => {
    const env = newSessionEnv('failure');
    const dbError = await handleSessionRequest(req(), {
      identity: failing(new DatabaseError('CLOSED', 'x')),
      trustProxy: false,
      databaseHealthy: () => true,
      log: () => undefined,
    });
    expect(dbError.status).toBe(503);
    const probeThrows = await handleSessionRequest(req(), {
      identity: failing(new Error('boom')),
      trustProxy: false,
      databaseHealthy: () => {
        throw new Error('probe failed');
      },
      log: () => undefined,
    });
    expect(probeThrows.status).toBe(503);
    expect(count(env.dbPath, 'users')).toBe(0);
  });

  it('with the real default wiring: a missing DATA_DIR and an unmigrated database are 503 SERVICE_UNAVAILABLE and create nothing', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('DATA_DIR', join(tempDir(), 'absent'));
    const missing = await sessionRoute.GET(req());
    expect(missing.status).toBe(503);
    expect(((await bodyOf(missing)) as { error: { code: string } }).error.code).toBe('SERVICE_UNAVAILABLE');

    const emptyDir = tempDir(); // opens fine (a new empty database) but was never migrated: no `users` table
    vi.stubEnv('DATA_DIR', emptyDir);
    const unmigrated = await sessionRoute.GET(req());
    expect(unmigrated.status).toBe(503);
    expect(((await bodyOf(unmigrated)) as { error: { code: string } }).error.code).toBe('SERVICE_UNAVAILABLE');
    const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(logged).not.toContain('no such table');
    expect(logged).not.toContain(emptyDir);
    expect(logged).toContain('session request failed');
  });
});

describe('COOKIE_SECRET canary and independence (ARC-ID-9, ARC-SEC-4/12)', () => {
  const CANARY = 'canary-cookie-secret-9f3a7c1e-not-a-real-secret-0123456789';

  it('the token does not depend on COOKIE_SECRET (same seed, different secrets → identical token); the canary never appears anywhere', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('COOKIE_SECRET', CANARY);
    const rendered: string[] = [];
    const collect = async (response: Response): Promise<void> => {
      rendered.push(await response.clone().text(), JSON.stringify([...response.headers]), ...response.headers.getSetCookie());
    };

    const env = newSessionEnv('canary');
    const created = await handleSessionRequest(req(), { identity: env.identity, trustProxy: false });
    await collect(created);
    const token = cookieToken(created.headers.getSetCookie()[0] as string);
    env.clock.set(T0 + 2 * DAY);
    await collect(await handleSessionRequest(req({ cookie: `sc_session=${token}` }), { identity: env.identity, trustProxy: false })); // renewal
    await collect(await handleSessionRequest(req(), { identity: { createAnonymousUser: () => Promise.reject(new Error(`boom ${CANARY}`)), resolveAndRenewSession: () => Promise.reject(new Error('x')) }, trustProxy: false, databaseHealthy: () => true }));
    await collect(sessionRoute.POST());

    vi.stubEnv('COOKIE_SECRET', 'a-completely-different-cookie-secret-value-0123456789');
    closeDatabase(); // the managed connection is process-global: release it before the second database directory is opened
    const other = newSessionEnv('canary'); // same seed
    const again = await handleSessionRequest(req(), { identity: other.identity, trustProxy: false });
    expect(cookieToken(again.headers.getSetCookie()[0] as string)).toBe(token);

    const logs = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(rendered.join('\n')).not.toContain(CANARY);
    expect(logs).not.toContain(CANARY);
    expect(fileBytesContain(env.dbPath, CANARY)).toBe(false);
    expect(fileBytesContain(env.dbPath, Buffer.from(CANARY).toString('base64'))).toBe(false);
  });
});

describe('no user is created by any other route (ARC-ID-7)', () => {
  it('/health, /ready and /version create zero users — with or without a session cookie', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NODE_ENV', 'test');
    const dbPath = join(dataDir, 'sacacuenta.sqlite');
    for (const handler of [healthGET, readyGET, versionGET]) {
      // The operational handlers take no request at all: they cannot see a cookie, so none is ever read, resolved or created.
      expect(handler.length).toBe(0);
      const response = await handler();
      expect(response.status).toBeLessThan(600);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(count(dbPath, 'users')).toBe(0);
    expect(count(dbPath, 'sessions')).toBe(0);
    // the identity-requiring probe, in the same database, creates exactly one
    await sessionRoute.GET(req());
    expect(count(dbPath, 'users')).toBe(1);
  });

  it('static assets and pages cannot create users: there is no middleware/proxy, and session integration is reachable only from the probe route', () => {
    for (const forbidden of ['middleware.ts', 'src/middleware.ts', 'middleware.js', 'src/middleware.js']) {
      expect(existsSync(join(root, forbidden)), forbidden).toBe(false);
    }
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else files.push(path);
      }
    };
    walk(join(root, 'src'));
    const referencing = files.filter((file) => /getOrCreateSession|handleSessionRequest|identity\/http/.test(readFileSync(file, 'utf8'))).map((file) => relative(root, file)).sort();
    // The ad tracking layer reads the existing session through identity/http (read-only lookup only).
    // Admin auth uses only the CSRF, secure-request and request-id helpers of identity/http.
    expect(referencing).toEqual(['src/app/api/session/route.ts', 'src/server/admin/auth.ts', 'src/server/ads/tracking.ts', 'src/server/identity/http.ts', 'src/server/inventory/http.ts']);
    for (const file of files.filter((f) => f.startsWith(join(root, 'src/app')))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/next\/headers|\bcookies\s*\(/);
    }
  });
});

describe('rate limiting is NOT part of the identity service (ARC-SEC-10)', () => {
  it('the HTTP layer has no limiter code, no RATE_LIMITED/429/Retry-After and no client-IP sourcing', () => {
    const source = readFileSync(join(root, 'src/server/identity/http.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const forbidden of ['RATE_LIMITED', '429', 'Retry-After', 'retry-after', 'x-forwarded-for', 'X-Forwarded-For', 'bucket', 'limiter']) expect(source).not.toContain(forbidden);
    const routeSource = readFileSync(join(root, 'src/app/api/session/route.ts'), 'utf8');
    expect(routeSource).not.toMatch(/429|RATE_LIMITED|limiter/);
  });

  it('behaviourally: 70 first contacts from one and the same forwarded client address (more than the reserved 60/hour) are all served', async () => {
    const env = newSessionEnv('no-limit');
    for (let i = 0; i < 70; i += 1) {
      const response = await handleSessionRequest(req({ 'x-forwarded-for': '203.0.113.7' }), { identity: env.identity, trustProxy: true });
      expect(response.status).toBe(200);
    }
    expect(count(env.dbPath, 'users')).toBe(70);
    // 70 real creations, each a durable commit (`synchronous = FULL`): 9.6 s at 100 ms per fsync, so a local 60 s limit for this test only.
  }, 60_000);
});

describe('findExistingSessionUser: read-only existing-session lookup for the per-user ad limit (ARC-ID-7, ARC-ID-12)', () => {
  const AD_URL = 'http://localhost:3000/api/ads/click?token=x';
  const writes = () => {
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
    return () => [...prepare.mock.calls, ...exec.mock.calls].map((call) => String(call[0])).filter((sql) => !/^\s*SELECT\b/i.test(sql));
  };

  it('a valid existing session resolves to its user id; nothing is written (no last_seen_at, no renewal) and no user or session is created', async () => {
    const env = newSessionEnv('lookup');
    const created = await env.identity.createAnonymousUser();
    env.clock.set(T0 + 2 * DAY); // due for both a last_seen_at write and a renewal if this were a resolving/renewing call
    const before = sessionRow(env.dbPath, created.token);
    const nonSelect = writes();
    const userId = await findExistingSessionUser(req({ cookie: `sc_session=${created.token}` }, AD_URL), { sessions: env.repo, trustProxy: false, now: () => env.clock.now() });
    expect(userId).toBe(created.userId);
    expect(nonSelect()).toEqual([]);
    expect(sessionRow(env.dbPath, created.token)).toEqual(before);
    expect(count(env.dbPath, 'users')).toBe(1);
    expect(count(env.dbPath, 'sessions')).toBe(1);
  });

  it('no cookie, a malformed, unknown, expired or revoked token, or the wrong cookie name for the request → null, and nothing is created', async () => {
    const env = newSessionEnv('lookup-none');
    const live = await env.identity.createAnonymousUser();
    const revoked = await env.identity.createAnonymousUser();
    await env.identity.revoke(revoked.token);
    const lookup = (headers: Record<string, string>, url = AD_URL, now = T0) => findExistingSessionUser(req(headers, url), { sessions: env.repo, trustProxy: false, now: () => new Date(now) });
    const nonSelect = writes();
    expect(await lookup({})).toBeNull();
    expect(await lookup({ cookie: 'sc_session=not-a-token' })).toBeNull();
    expect(await lookup({ cookie: `sc_session=${'A'.repeat(43)}` })).toBeNull();
    expect(await lookup({ cookie: `sc_session=${revoked.token}` })).toBeNull();
    expect(await lookup({ cookie: `sc_session=${live.token}` }, AD_URL, T0 + 181 * DAY)).toBeNull(); // expired
    expect(await lookup({ cookie: `sc_session=${live.token}` }, 'https://localhost/api/ads/click?token=x')).toBeNull(); // secure request reads only __Host-sc_session
    expect(await lookup({ cookie: `sc_session=${live.token}` })).toBe(live.userId); // positive control
    expect(nonSelect()).toEqual([]);
    expect(count(env.dbPath, 'users')).toBe(2);
    expect(count(env.dbPath, 'sessions')).toBe(2);
  });

  it('returns only a user id: no Set-Cookie can arise, and without a cookie it does not even open the database', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    const nonSelect = writes();
    expect(await findExistingSessionUser(req({}, AD_URL), { trustProxy: false })).toBeNull();
    expect(nonSelect()).toEqual([]);
    expect(count(join(dataDir, 'sacacuenta.sqlite'), 'users')).toBe(0);
    const source = readFileSync(join(root, 'src/server/identity/http.ts'), 'utf8');
    const body = source.slice(source.indexOf('export async function findExistingSessionUser'), source.indexOf('/* API envelope'));
    expect(body).not.toMatch(/createAnonymousUser|recordSeen|renewSession|resolveAndRenewSession|resolveSession|serializeSessionCookie|Set-Cookie|touch\(/);
  });
});
