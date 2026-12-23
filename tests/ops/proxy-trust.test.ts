/** Author: Roberto Martin — www.getconnection.us */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readTrustProxy } from '../../src/server/config';
import { proxy } from '../../src/proxy';
import {
  ARC_SEC_9_HEADER_NAMES,
  INGRESS_ENABLED,
  NGINX_IMAGE,
  ProductionServer,
  PUBLIC_HOST,
  TEST_ADMIN_PASSWORD,
  TEST_ADMIN_USERNAME,
  Topology,
  arcSec9Problems,
  cspNonce,
  headerValues,
  rawRequest,
  setCookies,
  testAdminHash,
  type RawResponse,
} from './support/production-server';

// real sockets, a production build and Docker: the default 5 s per test is not enough
vi.setConfig({ testTimeout: 180_000 });

/**
 * The forwarded-scheme trust boundary, proven with REAL HTTP against the
 * production build (raw sockets, `node server.js`), never with mock request objects, under both `TRUST_PROXY` values.
 *
 * What is under test (ARC-SEC-11, ARC-SEC-8, ARC-ID-10):
 *   - `TRUST_PROXY=false`: no client-controlled forwarding information, and no value the framework derives from it (Next.js builds
 *     `request.url` from `X-Forwarded-Proto` with a substring test), may determine the trusted scheme, the cookie name or `Secure`
 *     attribute, the CSRF effective origin, the admin cookie or the client identity.
 *   - `TRUST_PROXY=true`: the FIRST `X-Forwarded-Proto` value, exactly `https` after trimming and lower-casing, is the only elevation; later,
 *     repeated, conflicting, substring or malformed values never are. That the header comes from the one trusted nginx hop is a DEPLOYMENT
 *     property, so the topology layer below (opt-in, real nginx) proves that nginx overwrites what a client sends.
 */

const SESSION_VALUE = '[A-Za-z0-9_-]{43}';
const PLAIN_COOKIE = new RegExp(`^sc_session=${SESSION_VALUE}; Max-Age=15552000; Path=/; HttpOnly; SameSite=Lax$`);
const SECURE_COOKIE = new RegExp(`^__Host-sc_session=${SESSION_VALUE}; Max-Age=15552000; Path=/; HttpOnly; SameSite=Lax; Secure$`);

const session = (server: { port: number }, forwarded: readonly string[] = []): Promise<RawResponse> => rawRequest(server.port, 'GET /api/session HTTP/1.1', forwarded);

/** Values of `X-Forwarded-Proto` a client can send, as header lines, with what the contract says per `TRUST_PROXY` value. */
const PROTO_CASES: ReadonlyArray<{ readonly label: string; readonly lines: readonly string[]; readonly trustedSecure: boolean }> = [
  { label: 'absent', lines: [], trustedSecure: false },
  { label: 'https', lines: ['X-Forwarded-Proto: https'], trustedSecure: true },
  { label: 'http', lines: ['X-Forwarded-Proto: http'], trustedSecure: false },
  { label: 'HTTPS (case)', lines: ['X-Forwarded-Proto: HTTPS'], trustedSecure: true },
  { label: ' https  (whitespace)', lines: ['X-Forwarded-Proto:    https   '], trustedSecure: true },
  { label: 'https,http (first value)', lines: ['X-Forwarded-Proto: https,http'], trustedSecure: true },
  { label: 'https, http (first value, space)', lines: ['X-Forwarded-Proto: https, http'], trustedSecure: true },
  { label: 'http,https (first value is http)', lines: ['X-Forwarded-Proto: http,https'], trustedSecure: false },
  { label: 'http, https', lines: ['X-Forwarded-Proto: http, https'], trustedSecure: false },
  { label: 'two lines http then https', lines: ['X-Forwarded-Proto: http', 'X-Forwarded-Proto: https'], trustedSecure: false },
  { label: 'two lines https then http', lines: ['X-Forwarded-Proto: https', 'X-Forwarded-Proto: http'], trustedSecure: true },
  { label: 'nothttps (substring)', lines: ['X-Forwarded-Proto: nothttps'], trustedSecure: false },
  { label: 'httpsx (substring)', lines: ['X-Forwarded-Proto: httpsx'], trustedSecure: false },
  { label: 'xhttps', lines: ['X-Forwarded-Proto: xhttps'], trustedSecure: false },
  { label: 'https; (malformed)', lines: ['X-Forwarded-Proto: https;'], trustedSecure: false },
  { label: ',https (empty first value)', lines: ['X-Forwarded-Proto: ,https'], trustedSecure: false },
  { label: 'ht tps (malformed)', lines: ['X-Forwarded-Proto: ht tps'], trustedSecure: false },
  { label: 'empty', lines: ['X-Forwarded-Proto:'], trustedSecure: false },
  { label: 'https https (malformed)', lines: ['X-Forwarded-Proto: https https'], trustedSecure: false },
  { label: 'Forwarded: proto=https (not X-Forwarded-Proto)', lines: ['Forwarded: for=1.2.3.4;proto=https'], trustedSecure: false },
  { label: 'X-Forwarded-Ssl/X-Url-Scheme (other scheme headers)', lines: ['X-Forwarded-Ssl: on', 'X-Url-Scheme: https', 'Front-End-Https: on'], trustedSecure: false },
];

/** Next.js-internal middleware/routing headers a client might forge to inject its own forwarded scheme or policy past the proxy. */
const INTERNAL_HEADER_CASES: ReadonlyArray<{ readonly label: string; readonly lines: readonly string[] }> = [
  { label: 'x-middleware-override-headers + x-middleware-request-x-forwarded-proto', lines: ['x-middleware-override-headers: x-forwarded-proto', 'x-middleware-request-x-forwarded-proto: https'] },
  { label: 'override list with CSP and a hostile policy', lines: ['x-middleware-override-headers: x-forwarded-proto,content-security-policy', 'x-middleware-request-x-forwarded-proto: https', 'x-middleware-request-content-security-policy: script-src *'] },
  { label: 'x-middleware-request-x-forwarded-proto alone', lines: ['x-middleware-request-x-forwarded-proto: https'] },
  { label: 'x-middleware-rewrite / x-middleware-next', lines: ['x-middleware-rewrite: /api/session', 'x-middleware-next: 1'] },
];

describe('Finding A, unit: the proxy replaces the forwarded scheme before Next.js builds request.url from it', () => {
  const forwarded = (value: string | null, trust: string | undefined): string | null => {
    const previous = process.env['TRUST_PROXY'];
    if (trust === undefined) delete process.env['TRUST_PROXY'];
    else process.env['TRUST_PROXY'] = trust;
    try {
      const headers: Record<string, string> = value === null ? {} : { 'x-forwarded-proto': value };
      return proxy(new NextRequest('http://localhost:3000/api/session', { headers })).headers.get('x-middleware-request-x-forwarded-proto');
    } finally {
      if (previous === undefined) delete process.env['TRUST_PROXY'];
      else process.env['TRUST_PROXY'] = previous;
    }
  };

  it('with TRUST_PROXY not exactly `true` every client value, however it looks, is replaced by `http`', () => {
    for (const trust of [undefined, 'false', 'TRUE', 'True', '1', 'yes', '', ' true', 'true ', 'on']) {
      for (const value of [null, 'https', 'HTTPS', 'http,https', 'https,http', 'nothttps', ' https ']) {
        expect(forwarded(value, trust), `TRUST_PROXY=${String(trust)} value=${String(value)}`).toBe('http');
      }
    }
  });

  it('with TRUST_PROXY=true only a first value of exactly `https` (trimmed, case-folded) becomes `https`; everything else becomes `http`', () => {
    const table: Array<[string | null, string]> = [
      [null, 'http'], ['https', 'https'], ['HTTPS', 'https'], [' https ', 'https'], ['https,http', 'https'], ['https, http', 'https'],
      ['http,https', 'http'], ['http', 'http'], ['nothttps', 'http'], ['httpsx', 'http'], [',https', 'http'], ['https;', 'http'], ['', 'http'], ['ht tps', 'http'],
    ];
    for (const [value, expected] of table) expect(forwarded(value, 'true'), `value=${String(value)}`).toBe(expected);
  });

  it('the proxy reads TRUST_PROXY with the same exact-`true` rule as readTrustProxy', () => {
    for (const trust of [undefined, 'true', 'false', 'TRUE', '1', '', ' true']) {
      const environment = trust === undefined ? {} : { TRUST_PROXY: trust };
      expect(forwarded('https', trust) === 'https', `TRUST_PROXY=${String(trust)}`).toBe(readTrustProxy(environment));
    }
  });

  it('it is the only forwarded value rewritten: the other forwarded headers reach the application as received (which ignores them unless TRUST_PROXY=true)', () => {
    const response = proxy(new NextRequest('http://localhost:3000/api/session', { headers: { 'x-forwarded-for': '6.6.6.6', 'x-forwarded-host': 'evil.example', 'x-real-ip': '6.6.6.6', 'x-forwarded-proto': 'https' } }));
    expect(response.headers.get('x-middleware-request-x-forwarded-proto')).toBe('http');
    expect(response.headers.get('x-middleware-request-x-forwarded-for')).toBe('6.6.6.6');
    expect(response.headers.get('x-middleware-request-x-forwarded-host')).toBe('evil.example');
    expect(response.headers.get('x-middleware-request-x-real-ip')).toBe('6.6.6.6');
    expect(response.headers.get('x-middleware-request-content-security-policy')).toBe(response.headers.get('content-security-policy'));
  });
});

describe('Finding A, production HTTP: TRUST_PROXY=false (direct run; every forwarded value is untrusted)', () => {
  let server: ProductionServer;
  beforeAll(async () => {
    server = await ProductionServer.start({ trustProxy: false, admin: { username: TEST_ADMIN_USERNAME, hash: testAdminHash() } });
  }, 900_000);
  afterAll(async () => {
    await server?.stop();
  });

  it.each(PROTO_CASES.map((entry) => [entry.label, entry] as const))('AC-1 session cookie for X-Forwarded-Proto %s: always the plain `sc_session` without Secure', async (_label, entry) => {
    const response = await session(server, entry.lines);
    expect(response.status).toBe(200);
    const cookies = setCookies(response);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]?.name).toBe('sc_session');
    expect(cookies[0]?.secure).toBe(false);
    expect(cookies[0]?.raw).toMatch(PLAIN_COOKIE);
    expect(arcSec9Problems(response)).toEqual([]);
  });

  it.each(INTERNAL_HEADER_CASES.map((entry) => [entry.label, entry] as const))('AC-1 a client-forged Next-internal header (%s) neither elevates the scheme nor replaces the policy', async (_label, entry) => {
    const response = await session(server, entry.lines);
    expect(response.status).toBe(200);
    expect(setCookies(response).map((cookie) => [cookie.name, cookie.secure])).toEqual([['sc_session', false]]);
    expect(arcSec9Problems(response)).toEqual([]);
    expect(headerValues(response, 'content-security-policy')[0]).not.toContain('script-src *');
  });

  it('AC-1 the mandatory regression: HTTP + X-Forwarded-Proto: https never yields __Host-sc_session or Secure, and a Cookie header carrying the secure name is not honoured as that session', async () => {
    const forged = await session(server, ['X-Forwarded-Proto: https']);
    expect(forged.headers.filter(([name, value]) => name === 'set-cookie' && /__Host-|; Secure/i.test(value))).toEqual([]);
    const token = /sc_session=([^;]+)/.exec(headerValues(forged, 'set-cookie')[0] ?? '')?.[1] ?? '';
    // resuming works only through the plain name; the secure name is ignored when the request is not secure
    const resumedPlain = await session(server, [`Cookie: sc_session=${token}`, 'X-Forwarded-Proto: https']);
    expect(setCookies(resumedPlain).every((cookie) => cookie.name === 'sc_session' && !cookie.secure)).toBe(true);
    const wrongName = await session(server, [`Cookie: __Host-sc_session=${token}`, 'X-Forwarded-Proto: https']);
    expect(setCookies(wrongName)[0]?.name).toBe('sc_session');
    expect(setCookies(wrongName)[0]?.raw).not.toContain(token);
  });

  it('AC-1 other forged forwarding information has no effect on the cookie either (host, client address, Real-IP, Forwarded, Ssl hints)', async () => {
    const response = await session(server, ['X-Forwarded-Host: evil.example', 'X-Forwarded-For: 6.6.6.6', 'X-Real-IP: 6.6.6.6', 'Forwarded: for=6.6.6.6;host=evil.example;proto=https', 'X-Forwarded-Proto: https', 'X-Forwarded-Port: 443']);
    expect(setCookies(response).map((cookie) => [cookie.name, cookie.secure])).toEqual([['sc_session', false]]);
    expect(setCookies(response)[0]?.attributes.some((attribute) => /^domain=/i.test(attribute) || /^expires=/i.test(attribute))).toBe(false);
  });

  it('AC-1 CSRF effective origin follows the real HTTP request, never a forged scheme or host: an https Origin with a forged https hint is refused, the http Origin of the real Host passes the origin step', async () => {
    const host = `127.0.0.1:${server.port}`;
    const post = (headers: readonly string[]): Promise<RawResponse> => rawRequest(server.port, 'POST /api/products HTTP/1.1', ['Content-Type: application/json', ...headers], { body: '{}' });
    const code = (response: RawResponse): string | undefined => (JSON.parse(response.body || '{}') as { error?: { code?: string } }).error?.code;
    const same = await post([`Origin: http://${host}`]);
    expect(code(same)).not.toBe('FORBIDDEN_ORIGIN');
    const forgedScheme = await post([`Origin: https://${host}`, 'X-Forwarded-Proto: https']);
    expect(forgedScheme.status).toBe(403);
    expect(code(forgedScheme)).toBe('FORBIDDEN_ORIGIN');
    const forgedHost = await post(['Origin: http://evil.example', 'X-Forwarded-Host: evil.example', 'X-Forwarded-Proto: https']);
    expect(forgedHost.status).toBe(403);
    expect(code(forgedHost)).toBe('FORBIDDEN_ORIGIN');
    const forgedBoth = await post(['Origin: https://evil.example', 'X-Forwarded-Host: evil.example', 'X-Forwarded-Proto: https']);
    expect(code(forgedBoth)).toBe('FORBIDDEN_ORIGIN');
  });

  it('AC-3 admin cookie: a forged https hint never makes it __Host-sc_admin or Secure; the CSRF step uses the same direct-HTTP origin', async () => {
    const host = `127.0.0.1:${server.port}`;
    const login = (headers: readonly string[]): Promise<RawResponse> =>
      rawRequest(server.port, 'POST /api/admin/session HTTP/1.1', ['Content-Type: application/json', ...headers], { body: JSON.stringify({ username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD }) });
    const refused = await login([`Origin: https://${host}`, 'X-Forwarded-Proto: https']);
    expect(refused.status).toBe(403);
    expect(setCookies(refused)).toEqual([]);
    const ok = await login([`Origin: http://${host}`, 'X-Forwarded-Proto: https', 'X-Forwarded-Host: evil.example']);
    expect(ok.status).toBe(201);
    const cookie = setCookies(ok)[0];
    expect(cookie?.name).toBe('sc_admin');
    expect(cookie?.secure).toBe(false);
    expect(cookie?.attributes.join('; ')).toMatch(/HttpOnly/);
    expect(arcSec9Problems(ok)).toEqual([]);
  });

  it('AC-1 client identity: a forged X-Forwarded-For creates no per-client admin-login bucket (no trusted client address exists), so rotating it cannot evade the global limit', async () => {
    const host = `127.0.0.1:${server.port}`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 14; attempt += 1) {
      const response = await rawRequest(server.port, 'POST /api/admin/session HTTP/1.1', ['Content-Type: application/json', `Origin: http://${host}`, `X-Forwarded-For: 10.9.${attempt}.${attempt + 1}`, `X-Real-IP: 10.8.${attempt}.1`], {
        body: JSON.stringify({ username: TEST_ADMIN_USERNAME, password: `wrong-${attempt}` }),
      });
      statuses.push(response.status);
    }
    expect(statuses).toContain(429);
    expect(statuses.indexOf(429)).toBeLessThanOrEqual(12);
  });
});

describe('Finding A, production HTTP: TRUST_PROXY=true (the first X-Forwarded-Proto value is the only elevation)', () => {
  let server: ProductionServer;
  beforeAll(async () => {
    server = await ProductionServer.start({ trustProxy: true, admin: { username: TEST_ADMIN_USERNAME, hash: testAdminHash() } });
  }, 900_000);
  afterAll(async () => {
    await server?.stop();
  });

  it.each(PROTO_CASES.map((entry) => [entry.label, entry] as const))('AC-2/AC-3 session cookie for X-Forwarded-Proto %s', async (_label, entry) => {
    const response = await session(server, entry.lines);
    expect(response.status).toBe(200);
    const cookies = setCookies(response);
    expect(cookies).toHaveLength(1);
    if (entry.trustedSecure) {
      expect(cookies[0]?.name).toBe('__Host-sc_session');
      expect(cookies[0]?.raw).toMatch(SECURE_COOKIE);
      expect(cookies[0]?.attributes.some((attribute) => /^domain=/i.test(attribute))).toBe(false);
    } else {
      expect(cookies[0]?.raw).toMatch(PLAIN_COOKIE);
    }
    expect(arcSec9Problems(response)).toEqual([]);
  });

  it.each(INTERNAL_HEADER_CASES.map((entry) => [entry.label, entry] as const))('AC-2 a client-forged Next-internal header (%s) neither elevates the scheme nor replaces the policy', async (_label, entry) => {
    const response = await session(server, entry.lines);
    expect(response.status).toBe(200);
    expect(setCookies(response).map((cookie) => [cookie.name, cookie.secure])).toEqual([['sc_session', false]]);
    expect(arcSec9Problems(response)).toEqual([]);
    expect(headerValues(response, 'content-security-policy')[0]).not.toContain('script-src *');
  });

  it('AC-2 CSRF effective origin follows the trusted scheme and the first trusted host: https Origin passes only with a trusted https first value', async () => {
    const post = (headers: readonly string[]): Promise<RawResponse> => rawRequest(server.port, 'POST /api/products HTTP/1.1', ['Content-Type: application/json', 'X-Forwarded-Host: shop.example', ...headers], { body: '{}' });
    const code = (response: RawResponse): string | undefined => (JSON.parse(response.body || '{}') as { error?: { code?: string } }).error?.code;
    expect(code(await post(['X-Forwarded-Proto: https', 'Origin: https://shop.example']))).not.toBe('FORBIDDEN_ORIGIN');
    expect(code(await post(['X-Forwarded-Proto: https', 'Origin: http://shop.example']))).toBe('FORBIDDEN_ORIGIN');
    expect(code(await post(['X-Forwarded-Proto: http', 'Origin: https://shop.example']))).toBe('FORBIDDEN_ORIGIN');
    expect(code(await post(['X-Forwarded-Proto: http,https', 'Origin: https://shop.example']))).toBe('FORBIDDEN_ORIGIN');
    expect(code(await post(['X-Forwarded-Proto: nothttps', 'Origin: https://shop.example']))).toBe('FORBIDDEN_ORIGIN');
    expect(code(await post(['X-Forwarded-Proto: https', 'Origin: https://other.example']))).toBe('FORBIDDEN_ORIGIN');
  });

  it('AC-3 admin cookie: __Host-sc_admin with Secure only for a trusted https first value; coherent with the session cookie and the CSRF origin', async () => {
    const login = (headers: readonly string[]): Promise<RawResponse> =>
      rawRequest(server.port, 'POST /api/admin/session HTTP/1.1', ['Content-Type: application/json', 'X-Forwarded-Host: shop.example', ...headers], { body: JSON.stringify({ username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD }) });
    const https = await login(['X-Forwarded-Proto: https', 'Origin: https://shop.example']);
    expect(https.status).toBe(201);
    expect(setCookies(https)[0]?.name).toBe('__Host-sc_admin');
    expect(setCookies(https)[0]?.secure).toBe(true);
    const mixed = await login(['X-Forwarded-Proto: http,https', 'Origin: https://shop.example']);
    expect(mixed.status).toBe(403);
    expect(setCookies(mixed)).toEqual([]);
    const http = await login(['X-Forwarded-Proto: http', 'Origin: http://shop.example']);
    expect(http.status).toBe(201);
    expect(setCookies(http)[0]?.name).toBe('sc_admin');
    expect(setCookies(http)[0]?.secure).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* The trusted topology with the REAL nginx configuration (opt-in: SACACUENTA_NGINX_IMAGE)                               */
/* ------------------------------------------------------------------------------------------------------------------ */

describe.skipIf(!INGRESS_ENABLED)(`AC-2 trusted topology: client -> HTTPS -> nginx (${NGINX_IMAGE || 'set SACACUENTA_NGINX_IMAGE'}) -> internal HTTP -> application`, () => {
  describe('what nginx forwards (an echo upstream records the request exactly as the application would receive it)', () => {
    let topology: Topology;
    beforeAll(async () => {
      topology = await Topology.start({ trustProxy: true, mode: 'echo' });
    }, 300_000);
    afterAll(() => topology?.down());

    const echoed = async (headers: readonly string[] = []): Promise<{ method: string; url: string; headers: Record<string, string>; remote: string }> => {
      const response = await topology.https('GET /echo?q=1 HTTP/1.1', headers);
      expect(response.status).toBe(200);
      return JSON.parse(response.body) as { method: string; url: string; headers: Record<string, string>; remote: string };
    };

    it('nginx OVERWRITES X-Forwarded-Proto, X-Forwarded-Host and X-Forwarded-For with values it derived itself, whatever the client sent', async () => {
      const plain = await echoed();
      expect(plain.headers['x-forwarded-proto']).toBe('https');
      expect(plain.headers['x-forwarded-host']).toBe(PUBLIC_HOST);
      expect(plain.headers['x-forwarded-for']).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
      const forged = await echoed(['X-Forwarded-Proto: http', 'X-Forwarded-Proto: http,https', 'X-Forwarded-Host: evil.example', 'X-Forwarded-For: 6.6.6.6', 'X-Forwarded-For: 7.7.7.7, 8.8.8.8']);
      expect(forged.headers['x-forwarded-proto']).toBe('https');
      expect(forged.headers['x-forwarded-host']).toBe(PUBLIC_HOST);
      expect(forged.headers['x-forwarded-for']).toBe(plain.headers['x-forwarded-for']);
      expect(forged.headers['x-forwarded-for']).not.toContain('6.6.6.6');
      expect(forged.headers['x-forwarded-for']).not.toContain(',');
    });

    it('X-Real-IP and Forwarded are dropped, and the request URI reaches the upstream byte for byte (no decoding, no normalization)', async () => {
      const response = await echoed(['X-Real-IP: 6.6.6.6', 'Forwarded: for=6.6.6.6;proto=http']);
      expect(response.headers['x-real-ip']).toBeUndefined();
      expect(response.headers['forwarded']).toBeUndefined();
      expect(response.url).toBe('/echo?q=1');
      const encoded = await topology.https('GET /a%20b/%2fc%5cd?x=%2F HTTP/1.1');
      expect((JSON.parse(encoded.body) as { url: string }).url).toBe('/a%20b/%2fc%5cd?x=%2F');
    });
  });

  describe('the real application behind the real nginx (TRUST_PROXY=true)', () => {
    let topology: Topology;
    beforeAll(async () => {
      topology = await Topology.start({ trustProxy: true, admin: { username: TEST_ADMIN_USERNAME, hash: testAdminHash() } });
    }, 900_000);
    afterAll(() => topology?.down());

    it('AC-2 the application port is not published, sits on an internal network, and a client on the edge network cannot reach it; only nginx joins both networks', () => {
      expect(topology.appPublishedPorts()).toBe('');
      expect(topology.isInternalNetwork()).toBe(true);
      expect(topology.edgeClientReachesApp()).toBe(false);
      expect(topology.networksOf('app')).toEqual([`${topology.id}-int`]);
      expect(topology.networksOf('nginx')).toEqual([`${topology.id}-edge`, `${topology.id}-int`]);
    });

    it('AC-3 a genuine HTTPS request gets the Secure __Host-sc_session cookie, and a client-forged http / conflicting scheme cannot downgrade it (nginx overwrites it)', async () => {
      for (const forged of [[], ['X-Forwarded-Proto: http'], ['X-Forwarded-Proto: http,https'], ['X-Forwarded-Proto: nothttps'], ['X-Forwarded-Proto: http', 'X-Forwarded-Proto: http']]) {
        const response = await topology.https('GET /api/session HTTP/1.1', forged);
        expect(response.status).toBe(200);
        expect(setCookies(response).map((cookie) => [cookie.name, cookie.secure])).toEqual([['__Host-sc_session', true]]);
        expect(arcSec9Problems(response)).toEqual([]);
        expect(headerValues(response, 'strict-transport-security')).toEqual(['max-age=31536000']);
      }
    });

    it('AC-2 the effective origin is the public https origin: CSRF passes for it and fails for http or another host, with forged host hints overwritten', async () => {
      const post = (headers: readonly string[]): Promise<RawResponse> => topology.https('POST /api/products HTTP/1.1', ['Content-Type: application/json', ...headers], { body: '{}' });
      const code = (response: RawResponse): string | undefined => (JSON.parse(response.body || '{}') as { error?: { code?: string } }).error?.code;
      expect(code(await post([`Origin: https://${PUBLIC_HOST}`]))).not.toBe('FORBIDDEN_ORIGIN');
      expect(code(await post([`Origin: https://${PUBLIC_HOST}`, 'X-Forwarded-Host: evil.example', 'X-Forwarded-Proto: http']))).not.toBe('FORBIDDEN_ORIGIN');
      expect(code(await post([`Origin: http://${PUBLIC_HOST}`]))).toBe('FORBIDDEN_ORIGIN');
      expect(code(await post(['Origin: https://evil.example', 'X-Forwarded-Host: evil.example']))).toBe('FORBIDDEN_ORIGIN');
    });

    it('AC-3 the admin cookie is __Host-sc_admin with Secure behind nginx, and nginx adds nothing to the application CSP of that response', async () => {
      const response = await topology.https('POST /api/admin/session HTTP/1.1', ['Content-Type: application/json', `Origin: https://${PUBLIC_HOST}`, 'X-Forwarded-Proto: http'], {
        body: JSON.stringify({ username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD }),
      });
      expect(response.status).toBe(201);
      expect(setCookies(response).map((cookie) => [cookie.name, cookie.secure])).toEqual([['__Host-sc_admin', true]]);
      const nonce = cspNonce(headerValues(response, 'content-security-policy')[0] ?? '') ?? '';
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/); // the application's own base64 nonce, not nginx's hex request id
      for (const name of ARC_SEC_9_HEADER_NAMES) expect(headerValues(response, name), name).toHaveLength(1);
    });
  });
});
