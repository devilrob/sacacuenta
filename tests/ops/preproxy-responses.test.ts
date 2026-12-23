/** Author: Roberto Martin — www.getconnection.us */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ARC_SEC_9_HEADER_NAMES,
  ARC_SEC_9_STATIC_HEADERS,
  INGRESS_ENABLED,
  NGINX_CONF,
  NGINX_IMAGE,
  ProductionServer,
  PUBLIC_HOST,
  TEST_ADMIN_USERNAME,
  Topology,
  arcSec9Csp,
  arcSec9Problems,
  cspNonce,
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
 * Every response Next.js (or Node) generates BEFORE `src/proxy.ts` runs needs one
 * verified enforcement owner. This file is the inventory and the proof, with real HTTP against the production build and raw sockets (so the
 * client never normalizes a path), in this order:
 *   (i)  application level — the proxy covers everything that reaches it, and the classes it CAN cover are covered here (section 1);
 *   (ii) a validated ingress — for the classes no application mechanism can reach (section 2 pins them as the enumerated, test-pinned residual
 *        of a direct run, section 3 proves that the repository's nginx configuration, a real nginx at a pinned digest, owns them).
 * Section 4 pins the evidence that no application-level mechanism exists for the normalization 308 (so (i) is demonstrated impossible, not assumed).
 */

const ROOT = process.cwd();

/** Next.js' own normalization (shared/lib/utils `normalizeRepeatedSlashes`): backslashes to '/', runs of '/' to one '/', query kept. */
const normalizedTarget = (target: string): string => {
  const question = target.indexOf('?');
  const path = question === -1 ? target : target.slice(0, question);
  const query = question === -1 ? '' : target.slice(question);
  return path.replace(/\\/g, '/').replace(/\/\/+/g, '/') + query;
};

/** The request targets that Next.js answers with its own 308 before the proxy: a backslash or a repeated slash in the path. */
const DIRTY_TARGETS: readonly string[] = [
  '//products',
  '/\\products',
  '/products//new',
  '/products\\new',
  '//',
  '///',
  '/a//b',
  '/a///b////c',
  '/api//rates',
  '/api/rates//',
  '//api/rates',
  '/admin//login',
  '//admin/login',
  '/\\admin\\login',
  '/api//admin//session',
  '//evil.example.com',
  '//evil.example.com/x?y=1',
  '/\\evil.example.com/x',
  '/a\\\\//b/',
  '/x%20y//z',
  '/a%0d%0aX-Evil:1//b',
  '/a%25//z?x=%20&y=%2F//',
  '/q\\r//s?a=1&b=%5C%5C',
];

const hexNonceOf = (response: RawResponse): string | null => cspNonce(headerValues(response, 'content-security-policy')[0] ?? '');

/* ------------------------------------------------------------------------------------------------------------------ */
/* Sections 1, 2 and 4: the production build, run directly                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

describe('AC-4/AC-5/AC-6, production HTTP, direct run (no ingress)', () => {
  let server: ProductionServer;
  const get = (target: string, headers: readonly string[] = [], method = 'GET'): Promise<RawResponse> => rawRequest(server.port, `${method} ${target} HTTP/1.1`, headers);

  beforeAll(async () => {
    server = await ProductionServer.start({ trustProxy: false, admin: { username: TEST_ADMIN_USERNAME, hash: testAdminHash() } });
  }, 900_000);
  afterAll(async () => {
    await server?.stop();
  });

  describe('1. classes the APPLICATION owns: exactly one ARC-SEC-9 set on every HTML and API response (ordinary, redirect, error)', () => {
    it.each([
      ['/', 200], ['/calculator', 200], ['/products', 200], ['/products/new', 200], ['/products/not-a-real-id', null], ['/products/not-a-real-id/edit', null],
      ['/api/rates', 200], ['/api/session', 200], ['/health', 200], ['/ready', 200], ['/version', 200], ['/admin/login', 200], ['/admin/rates', null], ['/admin/ads', null], ['/admin/metrics', null],
      ['/api/admin/session', null], ['/api/admin/rates', null], ['/api/admin/metrics', null], ['/api/products', null], ['/api/ads', null],
      ['/nonexistent', 404], ['/api/nonexistent', 404], ['/products/new/nonexistent', 404], ['/favicon.ico', 404],
    ] as Array<[string, number | null]>)('GET %s carries the full set once (status %s)', async (target, status) => {
      const response = await get(target);
      if (status !== null) expect(response.status).toBe(status);
      expect(response.status).toBeGreaterThan(0);
      expect(arcSec9Problems(response)).toEqual([]);
      expect(headerValues(response, 'strict-transport-security')).toEqual([]); // HSTS belongs to nginx
    });

    it.each([
      ['HEAD', '/', 200], ['POST', '/api/rates', 405], ['DELETE', '/api/session', 405], ['OPTIONS', '/api/rates', 405], ['PUT', '/api/session', 405],
    ] as Array<[string, string, number]>)('%s %s (status %i) carries the full set once', async (method, target, status) => {
      const response = await get(target, [], method);
      expect(response.status).toBe(status);
      expect(arcSec9Problems(response)).toEqual([]);
    });

    it('the single-trailing-slash 308 (the former next.config redirect) is issued by the proxy with the full set, a relative Location and the query kept', async () => {
      const cases: Array<[string, string]> = [
        ['/calculator/', '/calculator'], ['/api/rates/', '/api/rates'], ['/products/', '/products'], ['/products/new/?a=1&b=two', '/products/new?a=1&b=two'],
        ['/adminish/', '/adminish'], ['/api/administrator/', '/api/administrator'], ['/admin/', '/admin'], ['/admin/login/', '/admin/login'], ['/api/admin/session/', '/api/admin/session'],
        ['/x%20y/', '/x%20y'],
      ];
      const nonces = new Set<string>();
      for (const [from, to] of cases) {
        const response = await get(from);
        expect(response.status, from).toBe(308);
        expect(headerValues(response, 'location'), from).toEqual([to]);
        expect(arcSec9Problems(response), from).toEqual([]);
        nonces.add(hexNonceOf(response) ?? '');
      }
      expect(nonces.size).toBe(cases.length);
      // the redirect never depends on a client-supplied scheme or host
      const spoofed = await get('/calculator/', ['Host: evil.example.com', 'X-Forwarded-Host: evil.example.com', 'X-Forwarded-Proto: https']);
      expect(headerValues(spoofed, 'location')).toEqual(['/calculator']);
      // the root is not redirected, and POST keeps its method semantics (308)
      expect((await get('/')).status).toBe(200);
      expect((await get('/calculator/', [], 'POST')).status).toBe(308);
    });

    it('encoded path variants never become a normalization redirect: a plain 404 with the full set (the proxy sees them)', async () => {
      for (const target of ['/%2fproducts', '/%5cproducts', '/products%2fnew', '/%252f', '/%2e%2e/x', '/a%2f%2fb', '/%00', '/a%00b', '/%2F%2Fevil.example.com']) {
        const response = await get(target);
        expect(response.status, target).toBe(404);
        expect(response.headers.some(([name]) => name === 'location'), target).toBe(false);
        expect(arcSec9Problems(response), target).toEqual([]);
      }
    });

    it('a percent-escape that cannot be decoded is a 400 that carries the full set, not Next\'s bare 500 (the proxy answers it, so it owns the class)', async () => {
      for (const target of ['/products/%E0%A4%A', '/api/products/%E0%A4%A', '/products/%zz/edit', '/%', '/%E0%A4%A', '/products/%C0%AF', '/admin/%E0%A4%A', '/api/admin/%zz']) {
        const response = await get(target);
        expect(response.status, target).toBe(400);
        expect(headerValues(response, 'content-type')[0], target).toContain('text/plain');
        expect(arcSec9Problems(response), target).toEqual([]);
      }
      // well-formed escapes, including multi-byte UTF-8, are untouched
      expect((await get('/products/ok%20x')).status).toBe(200);
      expect((await get('/products/%E2%82%AC')).status).toBe(200);
    });

    it('the documented exclusions are non-HTML, non-API resources: static assets and the image endpoint (the favicon is NOT excluded: without a file it is an HTML 404 and carries the set)', async () => {
      for (const target of ['/_next/static/chunks/nope.js', '/_next/image?url=%2Fx&w=64&q=75']) {
        const response = await get(target);
        expect(headerValues(response, 'content-type')[0] ?? '', target).not.toContain('text/html');
        expect(response.headers.some(([name]) => name === 'content-security-policy'), `${target} is excluded`).toBe(false);
      }
      for (const target of ['/_next/staticx', '/_next/imagery', '/favicon.ico', '/favicon.icox', '/Favicon.ico', '/_next/static']) {
        expect(arcSec9Problems(await get(target)), target).toEqual([]);
      }
    });

    it('AC-6 a prefetch-style or conditional header cannot obtain an unprotected HTML or API response', async () => {
      for (const header of ['Next-Router-Prefetch: 1', 'Purpose: prefetch', 'Sec-Purpose: prefetch', 'RSC: 1', 'Next-URL: /', 'If-None-Match: "x"']) {
        for (const target of ['/', '/products', '/api/rates', '/admin/login']) {
          const response = await get(target, [header]);
          expect(arcSec9Problems(response), `${target} + ${header}`).toEqual([]);
        }
      }
    });

    it('AC-6 no authentication or authorization bypass: unauthenticated administrative requests stay rejected, with and without the canonical form, and the proxy adds no restriction to public routes', async () => {
      for (const target of ['/api/admin/rates', '/api/admin/metrics', '/api/admin/ads', '/api/admin/rates/manual']) {
        const response = await get(target);
        expect([401, 404], target).toContain(response.status);
        expect(response.body, target).not.toMatch(/"data"\s*:\s*\{[^}]*"(rates|entries|metrics)"/);
        const slashed = await get(`${target}/`);
        expect(slashed.status, target).toBe(308);
        const followed = await get(headerValues(slashed, 'location')[0] as string);
        expect(followed.status, target).toBe(response.status);
      }
      for (const target of ['/', '/calculator', '/products', '/api/rates', '/health', '/api/session']) expect((await get(target)).status, target).toBe(200);
    });
  });

  describe('2. the ENUMERATED RESIDUAL of a direct run: responses generated before src/proxy.ts (no application mechanism reaches them; owner = ingress, section 3)', () => {
    it.each(DIRTY_TARGETS.map((target) => [target] as const))('class N (normalization 308): %s -> Next answers 308 to the normalized target and NO ARC-SEC-9 header (pinned residual)', async (target) => {
      const response = await get(target);
      expect(response.status).toBe(308);
      expect(headerValues(response, 'location')).toEqual([normalizedTarget(target)]);
      for (const name of ARC_SEC_9_HEADER_NAMES) expect(headerValues(response, name), name).toEqual([]);
      // an origin-form target is only ever redirected to a path on the same origin, never to a scheme-relative or absolute URL
      expect(headerValues(response, 'location')[0]).toMatch(/^\/(?!\/)/);
    });

    it('class N is exactly "a backslash or a repeated slash in the raw path": nothing else is redirected by the normalization step (a 308 here is the proxy\'s own, with the set)', async () => {
      for (const target of ['/products', '/products/', '/a/b', '/x%2fy', '/x%5cy', '/a?b=//c', '/a?b=\\c', '/api/rates?next=//evil.example.com\\x']) {
        const response = await get(target);
        expect(arcSec9Problems(response), target).toEqual([]);
      }
      expect((await get('/products?next=//evil.example.com\\x')).status).toBe(200);
    });

    it('class A (absolute-form request target): a request line carrying a URL is a normalization 308 as well (the "//" of "http://"); a browser never sends it to an origin server, the ingress turns it into an origin-form path', async () => {
      const response = await rawRequest(server.port, 'GET http://evil.example//x HTTP/1.1');
      expect(response.status).toBe(308);
      expect(arcSec9Problems(response)).not.toEqual([]);
    });

    it('class M (a method Next cannot build a request for): TRACE and OPTIONS * fail inside the proxy adapter with a bare 500 and no header (pinned residual)', async () => {
      for (const line of ['TRACE / HTTP/1.1', 'OPTIONS * HTTP/1.1']) {
        const response = await rawRequest(server.port, line);
        expect(response.status, line).toBe(500);
        for (const name of ARC_SEC_9_HEADER_NAMES) expect(headerValues(response, name), `${line} ${name}`).toEqual([]);
      }
    });

    it('class P (Node HTTP parser rejections): malformed or oversized requests are answered by Node before Next and carry no header (pinned residual)', async () => {
      const cases: Array<[string, RawResponse]> = [
        ['no Host header', await rawRequest(server.port, 'GET / HTTP/1.1', [], { hostHeader: false })],
        ['unknown method token', await rawRequest(server.port, 'FOO / HTTP/1.1')],
        ['non-numeric Content-Length', await rawRequest(server.port, 'POST /api/products HTTP/1.1', ['Content-Length: abc'])],
        ['conflicting Content-Length', await rawRequest(server.port, 'POST /api/products HTTP/1.1', ['Content-Length: 2', 'Content-Length: 3'], { body: '{}' })],
        ['20 KB header', await rawRequest(server.port, 'GET / HTTP/1.1', [`X-Big: ${'a'.repeat(20_000)}`])],
        ['20 KB request line', await rawRequest(server.port, `GET /${'a'.repeat(20_000)} HTTP/1.1`)],
      ];
      for (const [label, response] of cases) {
        expect([400, 431], label).toContain(response.status);
        for (const name of ARC_SEC_9_HEADER_NAMES) expect(headerValues(response, name), `${label} ${name}`).toEqual([]);
      }
    });

    it('classes N, A, M and P are the WHOLE residual: a broad sweep of other request shapes finds no further response without the set (only the documented exclusions)', async () => {
      const targets = [
        '/', '/index', '/index.html', '/robots.txt', '/sitemap.xml', '/.well-known/security.txt', '/.env', '/api', '/api/', '/api/v1/rates', '/admin', '/admin/', '/_next', '/_next/', '/_next/data/x/y.json',
        '/products/0', '/products/00000000-0000-4000-8000-000000000000', '/products/00000000-0000-4000-8000-000000000000/edit', '/products/new?x=1', '/calculator?from=cup&to=usd',
        '/a'.repeat(300), `/${'b'.repeat(8000)}`, '/%7e', '/~', '/a;b', '/a,b', '/a:b', '/a@b', '/a b', '/a"b', '/a<b>', '/a|b', '/a^b', '/a`b', '/{x}',
      ];
      const missing: string[] = [];
      for (const target of targets) {
        let response: RawResponse;
        try {
          response = await get(target.replace(/ /g, '%20'));
        } catch {
          continue;
        }
        const excluded = /^\/_next\/(static\/|image)/.test(target);
        if (!excluded && arcSec9Problems(response).length > 0) missing.push(`${target.slice(0, 40)} -> ${response.status}`);
      }
      expect(missing).toEqual([]);
    });
  });

  describe('4. evidence that no APPLICATION-level mechanism exists for the normalization 308 (so the ordered choice moves to the ingress)', () => {
    const resolveRoutes = readFileSync(join(ROOT, 'node_modules', 'next', 'dist', 'server', 'lib', 'router-utils', 'resolve-routes.js'), 'utf8');

    it('Next.js 16.4.6 answers the repeated-slash/backslash path with its own 308 at the very start of route resolution, unconditionally', () => {
      expect(JSON.parse(readFileSync(join(ROOT, 'node_modules', 'next', 'package.json'), 'utf8')).version).toBe('16.4.6');
      const start = resolveRoutes.indexOf('async function resolveRoutes(');
      const normalization = resolveRoutes.indexOf('normalizeRepeatedSlashes', start);
      expect(start).toBeGreaterThan(0);
      expect(normalization).toBeGreaterThan(start);
      expect(resolveRoutes.slice(start, normalization)).not.toContain('await '); // before any asynchronous route processing (and so before the proxy)
      const block = resolveRoutes.slice(resolveRoutes.lastIndexOf('if (', normalization), normalization + 400);
      expect(block).toContain('.match(/(\\\\|\\/\\/)/)');
      expect(block).toMatch(/statusCode:\s*308/);
      expect(block).not.toMatch(/skipProxyUrlNormalize|skipMiddlewareUrlNormalize|config\./); // no configuration gates it
    });

    it('the configuration surface of the application does not contain the options that were measured not to help: no skipProxyUrlNormalize, no headers(), no redirects()', () => {
      const config = readFileSync(join(ROOT, 'next.config.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(config).not.toMatch(/skipProxyUrlNormalize|skipMiddlewareUrlNormalize|\bheaders\b|\bredirects\b|\brewrites\b/);
      expect(config).toMatch(/skipTrailingSlashRedirect:\s*true/);
    });
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Section 3: the ingress, validated with the repository's own nginx configuration at a pinned digest                    */
/* ------------------------------------------------------------------------------------------------------------------ */

describe.skipIf(!INGRESS_ENABLED)(`AC-4 validated ingress: docs/operations/nginx/sacacuenta.conf on ${NGINX_IMAGE || 'SACACUENTA_NGINX_IMAGE'}`, () => {
  it('the configuration passes `nginx -t` in the pinned image (the upstream host must resolve, as the file documents)', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'sacacuenta-p10t05-nginxt-'));
    try {
      const tlsDir = makeTestCertificate(scratch);
      const result = docker(['run', '--rm', '--add-host', 'sacacuenta-app:127.0.0.1', '-v', `${NGINX_CONF}:/etc/nginx/conf.d/default.conf:ro`, '-v', `${tlsDir}:/etc/nginx/tls:ro`, NGINX_IMAGE, 'nginx', '-t']);
      expect(result.stderr + result.stdout).toContain('syntax is ok');
      expect(result.stderr + result.stdout).toContain('test is successful');
      const unresolved = docker(['run', '--rm', '-v', `${NGINX_CONF}:/etc/nginx/conf.d/default.conf:ro`, '-v', `${tlsDir}:/etc/nginx/tls:ro`, NGINX_IMAGE, 'nginx', '-t']);
      expect(unresolved.status).not.toBe(0); // without the upstream host it must fail loudly, never start half-configured
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  describe('against the real application behind the real nginx', () => {
    let topology: Topology;
    beforeAll(async () => {
      topology = await Topology.start({ trustProxy: true });
    }, 900_000);
    afterAll(() => topology?.down());

    /** An nginx-generated response: exactly one of each ARC-SEC-9 header with the exact values, a 128-bit hex nonce, one HSTS. */
    const expectNginxSet = (response: RawResponse, label: string): void => {
      expect(arcSec9Problems(response), label).toEqual([]);
      expect(hexNonceOf(response), label).toMatch(/^[0-9a-f]{32}$/); // the 128-bit $request_id
      expect(headerValues(response, 'strict-transport-security'), label).toEqual(['max-age=31536000']);
      expect(headerValues(response, 'server')[0] ?? '', label).not.toMatch(/\d/); // server_tokens off
    };

    it('AC-4 class N: every normalization target is answered by nginx with a 308, the Next-equivalent relative Location (raw bytes kept) and the full set; the application is not involved', async () => {
      const nonces = new Set<string>();
      for (const target of DIRTY_TARGETS) {
        const response = await topology.https(`GET ${target} HTTP/1.1`);
        expect(response.status, target).toBe(308);
        expect(headerValues(response, 'location'), target).toEqual([normalizedTarget(target)]);
        expectNginxSet(response, target);
        // Nginx owns the request id of the responses it generates: exactly one valid value (was: none).
        const requestIds = headerValues(response, 'x-request-id');
        expect(requestIds, target).toHaveLength(1);
        expect(requestIds[0], target).toMatch(/^req_[0-9a-f]{32}$/);
        nonces.add(hexNonceOf(response) ?? '');
      }
      expect(nonces.size).toBe(DIRTY_TARGETS.length);
    });

    it('AC-4 the Location is always a same-origin path: never scheme-relative, never absolute, never an injected header (CR/LF stays percent-encoded)', async () => {
      for (const target of DIRTY_TARGETS) {
        const location = headerValues(await topology.https(`GET ${target} HTTP/1.1`), 'location')[0] ?? '';
        expect(location, target).toMatch(/^\/(?!\/)/);
        expect(location, target).not.toMatch(/[\r\n]/);
      }
      const injected = await topology.https('GET /a%0d%0aX-Evil:1//b HTTP/1.1');
      expect(injected.headers.some(([name]) => name === 'x-evil')).toBe(false);
      expect(headerValues(injected, 'location')).toEqual(['/a%0d%0aX-Evil:1/b']);
      // the client-supplied Host is not reflected into a redirect
      const hostile = await topology.https('GET //products HTTP/1.1', [], { hostHeader: 'attacker.example' });
      expect(headerValues(hostile, 'location')).toEqual(['/products']);
    });

    it('AC-4 convergence: a path with more dirty runs than one nginx response collapses (8) still ends clean, every hop carrying the set', async () => {
      const path = `/${Array.from({ length: 12 }, (_, index) => `a${index}`).join('//')}`;
      let target = path;
      let hops = 0;
      for (; hops < 5; hops += 1) {
        const response = await topology.https(`GET ${target} HTTP/1.1`);
        if (response.status !== 308) {
          expect(response.status).toBe(404);
          expect(arcSec9Problems(response)).toEqual([]);
          break;
        }
        expectNginxSet(response, target);
        target = headerValues(response, 'location')[0] as string;
      }
      expect(target).toBe(normalizedTarget(path));
      expect(hops).toBe(2);
    });

    it('AC-4/AC-6 the nginx 308 and the application 308 are the SAME header set (only the nonce differs), so a client cannot tell which layer answered', async () => {
      const fromNginx = await topology.https('GET //products HTTP/1.1');
      const fromApp = await topology.https('GET /products/ HTTP/1.1');
      expect(fromNginx.status).toBe(308);
      expect(fromApp.status).toBe(308);
      for (const [name, value] of ARC_SEC_9_STATIC_HEADERS) {
        expect(headerValues(fromNginx, name)).toEqual([value]);
        expect(headerValues(fromApp, name)).toEqual([value]);
      }
      expect(headerValues(fromNginx, 'content-security-policy')).toEqual([arcSec9Csp(hexNonceOf(fromNginx) as string)]);
      expect(headerValues(fromApp, 'content-security-policy')).toEqual([arcSec9Csp(hexNonceOf(fromApp) as string)]);
      expect(hexNonceOf(fromApp)).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    });

    it('AC-6 header ownership: an application response keeps exactly its own set (its own base64 nonce, no nginx copy), and nginx adds only HSTS', async () => {
      const nonces = new Set<string>();
      for (const target of ['/', '/calculator', '/products', '/api/rates', '/api/session', '/health', '/nonexistent', '/products/', '/%2fproducts', '/favicon.ico']) {
        const response = await topology.https(`GET ${target} HTTP/1.1`);
        expect(arcSec9Problems(response), target).toEqual([]);
        expect(hexNonceOf(response), target).toMatch(/^[A-Za-z0-9+/]{22}==$/);
        expect(headerValues(response, 'strict-transport-security'), target).toEqual(['max-age=31536000']);
        nonces.add(hexNonceOf(response) ?? '');
      }
      expect(nonces.size).toBe(10);
    });

    it('AC-6 admin through the ingress: dirty admin paths are redirected by nginx, then the canonical request is authenticated exactly as a direct one (no bypass)', async () => {
      for (const [dirty, canonical] of [['//api/admin/rates', '/api/admin/rates'], ['/api//admin//metrics', '/api/admin/metrics'], ['/\\api\\admin\\ads', '/api/admin/ads'], ['/admin//login', '/admin/login']] as const) {
        const redirect = await topology.https(`GET ${dirty} HTTP/1.1`);
        expect(redirect.status, dirty).toBe(308);
        expect(headerValues(redirect, 'location'), dirty).toEqual([canonical]);
        const followed = await topology.https(`GET ${headerValues(redirect, 'location')[0] as string} HTTP/1.1`);
        const direct = await topology.https(`GET ${canonical} HTTP/1.1`);
        expect(followed.status, dirty).toBe(direct.status);
        expect([401, 404], dirty).toContain(direct.status);
        expect(arcSec9Problems(followed), dirty).toEqual([]);
      }
    });

    it('AC-4 classes M and P: a method Next cannot serve, a malformed request, an oversized line or header, a missing Host and an oversized body are answered by nginx with the full set', async () => {
      const cases: Array<[string, RawResponse, number]> = [
        ['TRACE', await topology.https('TRACE / HTTP/1.1'), 405],
        ['unknown method', await topology.https('FOO / HTTP/1.1'), 501],
        ['CONNECT', await topology.https('CONNECT example.com:443 HTTP/1.1'), 400],
        ['OPTIONS *', await topology.https('OPTIONS * HTTP/1.1'), 400],
        ['no Host', await topology.https('GET / HTTP/1.1', [], { hostHeader: false }), 400],
        ['non-numeric Content-Length', await topology.https('POST /api/products HTTP/1.1', ['Content-Length: abc']), 400],
        ['conflicting Content-Length', await topology.https('POST /api/products HTTP/1.1', ['Content-Length: 2', 'Content-Length: 3'], { body: '{}' }), 400],
        ['Transfer-Encoding with Content-Length', await topology.https('POST /api/products HTTP/1.1', ['Transfer-Encoding: chunked', 'Content-Length: 5'], { body: '0\r\n\r\n' }), 400],
        ['9 KB header', await topology.https('GET / HTTP/1.1', [`X-Big: ${'a'.repeat(9000)}`]), 400],
        ['9 KB cookie', await topology.https('GET /api/session HTTP/1.1', [`Cookie: sc_session=${'a'.repeat(9000)}`]), 400],
        ['9 KB request line', await topology.https(`GET /${'a'.repeat(9000)} HTTP/1.1`), 414],
        ['20 KB request line', await topology.https(`GET /${'a'.repeat(20_000)} HTTP/1.1`), 414],
        ['undecodable escape', await topology.https('GET /products/%E0%A4%A HTTP/1.1'), 400],
        ['2 MiB body', await topology.https('POST /api/products HTTP/1.1', ['Content-Type: application/json'], { body: 'x'.repeat(2 * 1024 * 1024) }), 413],
      ];
      for (const [label, response, status] of cases) {
        expect(response.status, label).toBe(status);
        expect(arcSec9Problems(response), label).toEqual([]);
      }
    });

    it('AC-4 an absolute-form request target is reduced to its path by nginx: no redirect to the attacker-controlled host', async () => {
      const plain = await topology.https('GET http://evil.example/x HTTP/1.1');
      expect(headerValues(plain, 'location')).toEqual([]);
      expect(arcSec9Problems(plain)).toEqual([]);
      const dirty = await topology.https('GET http://evil.example//x HTTP/1.1');
      expect(dirty.status).toBe(308);
      expect(headerValues(dirty, 'location')[0]).toMatch(/^\/(?!\/)/);
      expect(headerValues(dirty, 'location')[0]).not.toContain('evil.example');
    });

    it('AC-4/AC-2 plain HTTP is only ever redirected to the fixed public HTTPS origin (never the client Host), with the set and WITHOUT HSTS (RFC 6797)', async () => {
      const response = await topology.http('GET /products//x?q=1 HTTP/1.1', [], { hostHeader: 'attacker.example' });
      expect(response.status).toBe(308);
      expect(headerValues(response, 'location')).toEqual([`https://${PUBLIC_HOST}/products//x?q=1`]);
      expect(arcSec9Problems(response)).toEqual([]);
      expect(headerValues(response, 'strict-transport-security')).toEqual([]);
    });

    it('AC-4 when the application is down nginx answers its own gateway error (502/503/504) with the full set (a failure it owns); this test runs last', async () => {
      topology.stopApp();
      const response = await topology.https('GET /api/rates HTTP/1.1');
      expect([502, 503, 504]).toContain(response.status);
      expect(hexNonceOf(response)).toMatch(/^[0-9a-f]{32}$/);
      expect(arcSec9Problems(response)).toEqual([]);
      const redirect = await topology.https('GET //api/rates HTTP/1.1');
      expect(redirect.status).toBe(308); // normalization does not need the application
      expect(arcSec9Problems(redirect)).toEqual([]);
    });
  });
});
