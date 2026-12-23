/** Author: Roberto Martin — www.getconnection.us */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ProductionServer, arcSec9Problems, cspNonce, headerValues, rawRequest, type RawResponse } from './support/production-server';

// real sockets, a production build and Docker: the default 5 s per test is not enough
vi.setConfig({ testTimeout: 180_000 });

/**
 * The ARC-SEC-9 header set and the per-response CSP nonce on the REAL production build (raw HTTP, `node server.js`):
 * header values on `/`, `/api/rates`, `/admin/login`, the product pages, a 308 and a 404; the nonce in the response CSP is the nonce on the page's
 * scripts, differs per response and never comes from client input; no `unsafe-inline`/`unsafe-eval` in `script-src`; one CSP; no HSTS from the app.
 * The trust-boundary and pre-Proxy-response evidence is in `proxy-trust.test.ts` and `preproxy-responses.test.ts`.
 */

const UUID = '00000000-0000-4000-8000-000000000000';
const HTML_PAGES = ['/', '/calculator', '/products', '/products/new', `/products/${UUID}`, `/products/${UUID}/edit`, `/products/${UUID}/edit/correct`, `/products/${UUID}/edit/delete`, '/admin/login'];

describe.each([false, true])('ARC-SEC-9 on the production build (TRUST_PROXY=%s)', (trustProxy) => {
  let server: ProductionServer;
  // HTTP/1.0 keeps the body un-chunked and closes the connection, which is all these page reads need
  const page = (target: string, headers: readonly string[] = []): Promise<RawResponse> => rawRequest(server.port, `GET ${target} HTTP/1.0`, headers);

  beforeAll(async () => {
    server = await ProductionServer.start({ trustProxy });
  }, 900_000);
  afterAll(async () => {
    await server?.stop();
  });

  it.each([...HTML_PAGES, '/api/rates', '/api/session', '/health', '/ready', '/version', '/nonexistent', '/api/nonexistent', '/products/', '/calculator/'])(
    'AC-6 %s: all seven headers once with the exact ARC-SEC-9 values, one CSP, no unsafe-inline/unsafe-eval in script-src, no third-party origin, no HSTS from the application',
    async (target) => {
      const response = await page(target);
      expect(response.status).toBeGreaterThan(0);
      expect(arcSec9Problems(response)).toEqual([]);
      const csp = headerValues(response, 'content-security-policy');
      expect(csp).toHaveLength(1);
      expect(csp[0]).not.toMatch(/https?:|\*/); // ads are off: nothing third-party
      expect(headerValues(response, 'content-security-policy-report-only')).toEqual([]);
      expect(headerValues(response, 'strict-transport-security')).toEqual([]);
    },
  );

  it.each(HTML_PAGES)('AC-6 %s: every inline script carries the nonce announced in the response CSP, and so does every external script', async (target) => {
    const response = await page(target);
    expect(response.status).toBeLessThan(500);
    const nonce = cspNonce(headerValues(response, 'content-security-policy')[0] ?? '');
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    const scripts = [...response.body.matchAll(/<script\b([^>]*)>/g)].map((match) => match[1] ?? '');
    expect(scripts.length).toBeGreaterThan(0);
    const inline = scripts.filter((attributes) => !/\bsrc=/.test(attributes));
    expect(inline.length).toBeGreaterThan(0);
    for (const attributes of scripts) expect(attributes, 'a script without the response nonce').toContain(`nonce="${nonce}"`);
    expect(response.body).not.toMatch(/<style\b|\sstyle=/); // inline styles / style attributes would violate style-src 'self' (no unsafe-inline, no ADR)
    expect(response.body).not.toMatch(/\son[a-z]+=/i); // no inline event handler attribute
  });

  it('AC-6 the 404 page is rendered per request: it carries the nonce on its scripts as well (conditional src/app/not-found.tsx)', async () => {
    for (const target of ['/nonexistent', '/products/new/nonexistent', '/favicon.ico', '/_next/staticx']) {
      const response = await page(target);
      expect(response.status, target).toBe(404);
      const nonce = cspNonce(headerValues(response, 'content-security-policy')[0] ?? '');
      expect(nonce, target).not.toBeNull();
      const scripts = [...response.body.matchAll(/<script\b([^>]*)>/g)].map((match) => match[1] ?? '');
      for (const attributes of scripts) expect(attributes, `${target}: script without nonce`).toContain(`nonce="${nonce}"`);
      expect(response.body, target).not.toMatch(/<style\b/);
    }
  });

  it('AC-6 the nonce is distinct for every response, 128 bits, and never taken from client input (a hostile CSP or nonce header is replaced)', async () => {
    const seen = new Set<string>();
    for (let index = 0; index < 40; index += 1) {
      const response = await page(HTML_PAGES[index % HTML_PAGES.length] as string);
      seen.add(cspNonce(headerValues(response, 'content-security-policy')[0] ?? '') ?? '');
    }
    expect(seen.size).toBe(40);
    const hostile = await page('/', ["Content-Security-Policy: default-src *; script-src 'unsafe-inline' 'unsafe-eval' 'nonce-ATTACKER'", 'X-Nonce: ATTACKER', 'Content-Security-Policy-Report-Only: script-src *']);
    expect(hostile.status).toBe(200);
    expect(arcSec9Problems(hostile)).toEqual([]);
    expect(hostile.body).not.toContain('ATTACKER');
    expect(headerValues(hostile, 'content-security-policy')[0]).not.toContain('ATTACKER');
  });

  it('AC-6 a 308 redirect and error responses carry the set: trailing slash (proxy), undecodable escape (400), method not allowed (405)', async () => {
    for (const [target, status, method] of [['/calculator/', 308, 'GET'], ['/products/%E0%A4%A', 400, 'GET'], ['/api/rates', 405, 'POST'], ['/nonexistent', 404, 'GET']] as const) {
      const response = await rawRequest(server.port, `${method} ${target} HTTP/1.1`);
      expect(response.status, target).toBe(status);
      expect(arcSec9Problems(response), target).toEqual([]);
    }
  });
});
