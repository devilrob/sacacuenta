/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { checkCsrf, csrfFailureResponse, effectiveOrigin } from '../../src/server/identity/http';

/**
 * The CSRF helper (ARC-SEC-5, ARC-SEC-8): Sec-Fetch-Site, Origin against the effective origin, then the JSON content
 * type. `403 FORBIDDEN_ORIGIN` for steps 1–3, `415 UNSUPPORTED_MEDIA_TYPE` for step 4.
 */

const FORBIDDEN = { ok: false, status: 403, code: 'FORBIDDEN_ORIGIN' } as const;
const UNSUPPORTED = { ok: false, status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' } as const;
const OK = { ok: true } as const;

function post(url: string, headers: Record<string, string> = {}, body?: string, method = 'POST'): Request {
  return new Request(url, { method, headers, ...(body === undefined ? {} : { body }) });
}


describe('checkCsrf: which requests are checked', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])('%s is not state-changing: it passes even with no origin information', (method) => {
    expect(checkCsrf(new Request('http://localhost:3000/x', { method }), { trustProxy: false })).toEqual(OK);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s is checked: no Origin and no Sec-Fetch-Site fails (step 3)', (method) => {
    expect(checkCsrf(post('http://localhost:3000/x', {}, undefined, method), { trustProxy: false })).toEqual(FORBIDDEN);
    expect(checkCsrf(post('http://localhost:3000/x', { origin: 'http://localhost:3000' }, undefined, method), { trustProxy: false })).toEqual(OK);
  });
});

describe('checkCsrf: Sec-Fetch-Site (step 1)', () => {
  it('same-origin passes on its own; same-site, cross-site and none fail', () => {
    expect(checkCsrf(post('http://localhost:3000/x', { 'sec-fetch-site': 'same-origin' }), { trustProxy: false })).toEqual(OK);
    for (const value of ['same-site', 'cross-site', 'none', '', 'nonsense']) {
      expect(checkCsrf(post('http://localhost:3000/x', { 'sec-fetch-site': value }), { trustProxy: false }), value).toEqual(FORBIDDEN);
    }
  });

  it('a non-same-origin Sec-Fetch-Site fails even when Origin matches (it is evaluated first)', () => {
    expect(checkCsrf(post('http://localhost:3000/x', { 'sec-fetch-site': 'cross-site', origin: 'http://localhost:3000' }), { trustProxy: false })).toEqual(FORBIDDEN);
  });
});

describe('checkCsrf: Origin against the effective origin (step 2)', () => {
  const at = (url: string, origin: string, trustProxy = false, extra: Record<string, string> = {}): ReturnType<typeof checkCsrf> =>
    checkCsrf(post(url, { origin, ...extra }), { trustProxy });

  it('allows the same origin: scheme, host and port equal; case-insensitive; default ports normalized', () => {
    expect(at('http://localhost:3000/x', 'http://localhost:3000')).toEqual(OK);
    expect(at('http://LocalHost:3000/x', 'http://localhost:3000')).toEqual(OK);
    expect(at('https://example.test/x', 'https://example.test')).toEqual(OK);
    expect(at('https://example.test/x', 'HTTPS://EXAMPLE.TEST')).toEqual(OK);
    expect(at('https://example.test/x', 'https://example.test:443')).toEqual(OK); // default port 443 normalized
    expect(at('http://example.test/x', 'http://example.test:80')).toEqual(OK); // default port 80 normalized
    expect(at('http://localhost/x', 'http://localhost', false, { host: 'localhost' })).toEqual(OK);
  });

  it('the Host header defines the host (the request URL is only the fallback)', () => {
    expect(at('http://internal:3000/x', 'http://public.test', false, { host: 'public.test' })).toEqual(OK);
    expect(at('http://internal:3000/x', 'http://internal:3000', false, { host: 'public.test' })).toEqual(FORBIDDEN);
  });

  it.each([
    ['cross-site origin', 'https://evil.test'],
    ['the literal null origin', 'null'],
    ['a different port', 'http://localhost:3001'],
    ['a longer port that starts with the real one (substring attack)', 'http://localhost:30000'],
    ['a different scheme (https vs the http request)', 'https://localhost:3000'],
    ['a different host', 'http://other.test:3000'],
    ['a suffix-extended host (substring attack)', 'http://localhost:3000.evil.test'],
    ['a prefix-extended host (substring attack)', 'http://evil-localhost:3000'],
    ['an origin that contains the real one in its path', 'http://evil.test/http://localhost:3000'],
    ['userinfo that smuggles the real host', 'http://localhost:3000@evil.test'],
    ['an origin with a path', 'http://localhost:3000/'],
    ['an origin with a query', 'http://localhost:3000?x=1'],
    ['a non-http scheme', 'ftp://localhost:3000'],
    ['an empty origin', ''],
    ['whitespace', ' '],
    ['garbage', '%%%'],
  ])('rejects %s', (_label, origin) => {
    expect(at('http://localhost:3000/x', origin)).toEqual(FORBIDDEN);
  });

  it('a longer host that merely STARTS with the real host is rejected (structured comparison, never a substring test)', () => {
    expect(at('http://example.test/x', 'http://example.test.evil.test')).toEqual(FORBIDDEN);
    expect(at('https://example.test/x', 'https://example.test.evil.test')).toEqual(FORBIDDEN);
    expect(at('https://example.test/x', 'https://example.test:4430')).toEqual(FORBIDDEN);
    expect(at('http://example.test/x', 'http://example.test')).toEqual(OK);
  });

  it('a secure request must be answered by an https origin: the http origin of the same host fails', () => {
    expect(at('https://example.test/x', 'http://example.test')).toEqual(FORBIDDEN);
    expect(at('https://example.test/x', 'https://example.test')).toEqual(OK);
  });

  it('X-Forwarded-Host and X-Forwarded-Proto count ONLY with TRUST_PROXY=true', () => {
    const forwarded = { 'x-forwarded-host': 'public.test', 'x-forwarded-proto': 'https' };
    // trusted: the effective origin is the forwarded one
    expect(at('http://internal:3000/x', 'https://public.test', true, forwarded)).toEqual(OK);
    expect(at('http://internal:3000/x', 'http://internal:3000', true, forwarded)).toEqual(FORBIDDEN);
    // not trusted: forwarded headers are ignored entirely, so the spoofed origin is rejected and the real one is accepted
    expect(at('http://internal:3000/x', 'https://public.test', false, forwarded)).toEqual(FORBIDDEN);
    expect(at('http://internal:3000/x', 'http://internal:3000', false, forwarded)).toEqual(OK);
    // only the FIRST forwarded host is used
    expect(at('http://internal:3000/x', 'https://a.test', true, { 'x-forwarded-host': 'a.test, b.test', 'x-forwarded-proto': 'https' })).toEqual(OK);
    expect(at('http://internal:3000/x', 'https://b.test', true, { 'x-forwarded-host': 'a.test, b.test', 'x-forwarded-proto': 'https' })).toEqual(FORBIDDEN);
  });

  it('effectiveOrigin is the ARC-SEC-8 origin, and null when the host is unusable', () => {
    expect(effectiveOrigin(new Request('http://localhost:3000/x'), false)).toBe('http://localhost:3000');
    expect(effectiveOrigin(new Request('https://Example.Test/x'), false)).toBe('https://example.test');
    expect(effectiveOrigin(new Request('http://x/x', { headers: { host: 'bad host with spaces' } }), false)).toBeNull();
  });
});

describe('checkCsrf: JSON content type when there is a body (step 4)', () => {
  const same = { 'sec-fetch-site': 'same-origin' };
  const withBody = (contentType: string | undefined, body = '{"a":1}'): Request =>
    post('http://localhost:3000/x', { ...same, ...(contentType === undefined ? {} : { 'content-type': contentType }) }, body);

  it('application/json and application/json; charset=utf-8 pass', () => {
    expect(checkCsrf(withBody('application/json'), { trustProxy: false })).toEqual(OK);
    expect(checkCsrf(withBody('application/json; charset=utf-8'), { trustProxy: false })).toEqual(OK);
    expect(checkCsrf(withBody('Application/JSON;charset=UTF-8'), { trustProxy: false })).toEqual(OK);
  });

  it.each([
    'application/x-www-form-urlencoded',
    'text/plain',
    'text/plain;charset=UTF-8',
    'multipart/form-data; boundary=x',
    'application/json; charset=latin1',
    'application/jsonp',
    'application/json-patch+json',
    'application/vnd.api+json',
    '',
  ])('a body with Content-Type %j is 415 UNSUPPORTED_MEDIA_TYPE', (contentType) => {
    expect(checkCsrf(withBody(contentType), { trustProxy: false })).toEqual(UNSUPPORTED);
  });

  it('a body with no Content-Type at all is 415', () => {
    const request = new Request('http://localhost:3000/x', { method: 'POST', headers: { ...same, 'content-length': '7' }, body: '{"a":1}' });
    request.headers.delete('content-type');
    expect(checkCsrf(request, { trustProxy: false })).toEqual(UNSUPPORTED);
  });

  it('a request WITHOUT a body needs no content type (nothing to parse)', () => {
    expect(checkCsrf(post('http://localhost:3000/x', same), { trustProxy: false })).toEqual(OK);
    expect(checkCsrf(post('http://localhost:3000/x', { ...same, 'content-length': '0', 'content-type': 'text/plain' }), { trustProxy: false })).toEqual(OK);
  });

  it('origin failures win over the media type (403 before 415)', () => {
    expect(checkCsrf(post('http://localhost:3000/x', { 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }, 'x'), { trustProxy: false })).toEqual(FORBIDDEN);
    expect(checkCsrf(post('http://localhost:3000/x', { origin: 'https://evil.test', 'content-type': 'text/plain' }, 'x'), { trustProxy: false })).toEqual(FORBIDDEN);
    expect(checkCsrf(post('http://localhost:3000/x', { 'content-type': 'text/plain' }, 'x'), { trustProxy: false })).toEqual(FORBIDDEN); // neither header
  });
});

describe('csrfFailureResponse (ARC-API-2/8)', () => {
  it('maps the failure to the error envelope with the contracted status and code', async () => {
    const forbidden = csrfFailureResponse(FORBIDDEN, { requestId: () => 'req_' + '0'.repeat(32) });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: { code: 'FORBIDDEN_ORIGIN', message: 'The request origin is not allowed.', requestId: 'req_' + '0'.repeat(32) } });
    const unsupported = csrfFailureResponse(UNSUPPORTED);
    expect(unsupported.status).toBe(415);
    expect(((await unsupported.json()) as { error: { code: string } }).error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(unsupported.headers.get('cache-control')).toBe('no-store');
    expect(unsupported.headers.get('x-request-id')).toMatch(/^req_[0-9a-f]{32}$/);
  });
});
