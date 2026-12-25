/** Author: Roberto Martin — www.getconnection.us */
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { ID_SOURCE_HEADER, emit, isRequestId, mintRequestId, secretsFromHeaders, type IdSource } from './server/log';

/**
 * ARC-SEC-9 header mechanism (it extends the early admin-only protection).
 *
 * This is the ONE effective header mechanism of the application: every HTML and API response that reaches the application gets
 * exactly one copy of each ARC-SEC-9 header, including redirects (the trailing-slash 308 issued below), 404/405 and error responses,
 * with a fresh per-response CSP nonce that is propagated on the request so that Next stamps its own scripts. Nothing else in the
 * application emits these headers (`next.config.ts` has no `headers()` or `redirects()` entry).
 *
 * Defined exclusions (static, non-HTML, non-API resources only; nothing can match an HTML page or an API route):
 *   - `_next/static/**`  built, content-hashed JS/CSS/media assets;
 *   - `_next/image`      the image optimizer endpoint (it returns image bytes; the app uses no `next/image`).
 * `favicon.ico` is deliberately NOT excluded: the application ships no such file, so `/favicon.ico` is Next's HTML 404 page (measured), which
 * must carry the headers; if a real icon is added later the headers on an image are harmless.
 * The negative lookahead is anchored on a full segment (`_next/static/`, `_next/image` followed by `/`, `?` or the end), so a prefix such as
 * `/_next/staticx` or `/_next/imagery` is NOT excluded and gets the headers.
 * There is no prefetch exclusion: a document request cannot obtain an unprotected HTML or API response by sending a prefetch header.
 *
 * NOT covered by this file, by construction: a response Next.js generates BEFORE the proxy runs. Measured in the pinned production build
 * the repeated-slash and backslash path normalization 308 is unconditional
 * (`resolve-routes.js`), is not controlled by `skipProxyUrlNormalize` and is not reached by a Next `headers()` rule, so the application
 * cannot cover it. Its enforcement owner is the validated nginx ingress (docs/operations/nginx/sacacuenta.conf); a direct run
 * without the ingress leaves exactly that class (and Node HTTP-parser rejections) without the headers, a residual pinned by tests/ops.
 *
 * This file is also the ONE owner of the request id of the responses it returns or forwards. It
 * adopts or mints ONE id per request (below), REPLACES it on the request it forwards (so the route wrapper, the request context, the response
 * header and every log record of the request carry one value), and sets `X-Request-Id` with replace semantics on every response it returns
 * (`NextResponse.next()`, the 308 and the 400). It logs the responses it produces itself (308, 400); a forwarded response is observed by the
 * route wrapper. The id is a correlation label only: it feeds no authentication, authorization, CSRF, session, cookie, rate-limit or
 * trusted-scheme decision, and nothing below changes an ARC-SEC-9 header, the matcher or the forwarded-scheme replacement.
 *
 * The header values are those of ARC-SEC-9; this file adds no header ARC-SEC-9 does not list.
 * `Strict-Transport-Security` belongs to the reverse proxy (ARC-DOCKER-8) and is not set here.
 */
export const config = {
  matcher: ['/((?!_next/static/|_next/image(?:/|$)).*)'],
};

const STATIC_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'same-origin'],
  ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'],
  ['Cross-Origin-Opener-Policy', 'same-origin'],
  ['Cross-Origin-Resource-Policy', 'same-origin'],
  ['X-Frame-Options', 'DENY'],
];

/** A fresh, unpredictable nonce for ONE response: 128 bits from the Web Crypto CSPRNG, base64 (a valid CSP nonce-source). */
function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** A path with ONE trailing slash and no empty segment, e.g. `/foo/`, `/admin/login/`, `/api/rates/` (never `/`; `//` is normalized before the proxy). */
const SINGLE_TRAILING_SLASH = /^\/(?:[^/]+\/)*[^/]+\/$/;

function withSecurityHeaders(response: NextResponse, policy: string, requestId: string): NextResponse {
  for (const [name, value] of STATIC_HEADERS) response.headers.set(name, value);
  response.headers.set('Content-Security-Policy', policy);
  response.headers.set('X-Request-Id', requestId); // replace semantics: exactly one value, whatever the downstream handler also sets
  return response;
}

/**
 * ARC-API-5 identifier contract. The inbound `X-Request-Id` is ADOPTED only if `TRUST_PROXY` is exactly `true` (the reader of the forwarded-scheme
 * replacement) AND the header has exactly one value (repeated header lines are joined with a comma by the Headers API and cannot match) that
 * matches `^req_[0-9a-f]{32}$` (upper-case or malformed values do not). In every other case a fresh id is minted from a CSPRNG and the inbound
 * value is ignored, so an arbitrary direct client can never choose the authoritative id of its request. A well-formed header alone does not
 * establish trust: provenance is `TRUST_PROXY=true` together with the isolated nginx topology, a deployment property.
 */
function establishRequestId(request: NextRequest): { readonly id: string; readonly source: IdSource } {
  if (process.env['TRUST_PROXY'] === 'true') {
    const inbound = request.headers.get('x-request-id');
    if (isRequestId(inbound)) return { id: inbound, source: 'ingress' };
  }
  return { id: mintRequestId(), source: 'proxy' };
}

/**
 * One summary of a response this proxy produced itself (the 308 and the 400): method, path without query, status, outcome. Never a header or a body.
 * `path` is client-chosen class F text, so the secrets of THIS request (its cookie values and
 * `Authorization` value and credential, `secretsFromHeaders`) are handed to the emitter, which replaces them on the ORIGINAL text in its one span pass. The path is
 * therefore passed whole: a cut made before the replacement could split a secret and leave a readable prefix of it; the emitter bounds every string after the replacement.
 */
function logOwnResponse(request: NextRequest, requestId: string, source: IdSource, status: number, pathname: string, startedAt: number, msg: string): void {
  emit(status >= 400 ? 'warn' : 'info', msg, {
    method: request.method,
    path: pathname,
    status,
    durationMs: Math.max(0.001, Math.round((performance.now() - startedAt) * 1000) / 1000),
    outcome: status >= 400 ? 'client_error' : 'redirect',
    idSource: source,
  }, { requestId, secrets: secretsFromHeaders((name) => request.headers.get(name)) });
}

/**
 * Trust boundary. Next.js builds `request.url` (the scheme every `isSecureRequest` consumer
 * can see) from the request's `X-Forwarded-Proto` with a substring test, so a client could make an untrusted HTTP request look like HTTPS.
 * The value forwarded to the application is therefore REPLACED here by a canonical one: `https` only when `TRUST_PROXY=true` (the exact
 * value `true`, as `readTrustProxy`) and the FIRST client-or-proxy value is exactly `https` (trimmed, lowercased); `http` in every other
 * case, including `TRUST_PROXY=false`, a missing header, `http,https`, `HTTPS,http`-style lists that do not start with `https`, and
 * substrings such as `nothttps`. Whether the value really comes from the one trusted nginx hop is a deployment property (PROXY_TLS.md).
 */
function trustedForwardedProto(request: NextRequest): 'http' | 'https' {
  if (process.env['TRUST_PROXY'] !== 'true') return 'http';
  const first = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return first === 'https' ? 'https' : 'http';
}

/**
 * A path with a percent-escape that cannot be decoded (`/%E0%A4%A`, `/%C0%AF`, `/%zz`). Next.js decodes dynamic segments AFTER this proxy
 * and answers a failure with a bare `500 Internal Server Error` that carries none of the headers (measured in the production build:
 * `GET /products/%E0%A4%A`, `GET /api/products/%E0%A4%A`). Answering it here makes this proxy, the one header mechanism, its owner, and the
 * status is the 400 that Next intends for a DecodeError instead of an accidental 500.
 */
function isUndecodablePath(pathname: string): boolean {
  try {
    decodeURIComponent(pathname);
    return false;
  } catch {
    return true;
  }
}

export function proxy(request: NextRequest): NextResponse {
  const startedAt = performance.now();
  const policy = contentSecurityPolicy(newNonce());
  const { pathname } = request.nextUrl;
  const { id: requestId, source } = establishRequestId(request);

  if (isUndecodablePath(pathname)) {
    const bad = withSecurityHeaders(new NextResponse('Bad Request', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } }), policy, requestId);
    logOwnResponse(request, requestId, source, 400, pathname, startedAt, 'request rejected: undecodable path');
    return bad;
  }

  // `skipTrailingSlashRedirect` (next.config.ts) lets a single-trailing-slash request reach this proxy instead of receiving Next's own
  // unprotected 308 (for every path). The canonicalization is unchanged (permanent 308 to
  // the slash-less path, query string preserved); the redirect carries the full header set with its own fresh nonce. The target is the
  // request's own (already normalized) URL with the last slash removed: no client-supplied header builds it, and Next emits a Location
  // that is relative to the origin it received the request on (verified in the production build, tests/ops/preproxy-responses.test.ts).
  if (SINGLE_TRAILING_SLASH.test(pathname)) {
    const target = new URL(request.url); // a plain URL: NextURL would re-append the slash
    target.pathname = pathname.slice(0, -1);
    const redirect = withSecurityHeaders(NextResponse.redirect(target, 308), policy, requestId);
    logOwnResponse(request, requestId, source, 308, pathname, startedAt, 'request redirected: trailing slash');
    return redirect;
  }

  // Before 1.0.1 the login form could put credentials in its own address. An address kept in a history or bookmark is replaced by the clean one.
  if (pathname === '/admin/login' && [...request.nextUrl.searchParams.keys()].some((key) => /^(?:username|password)$/i.test(key))) {
    const clean = withSecurityHeaders(NextResponse.redirect(new URL('/admin/login', request.url), 303), policy, requestId);
    clean.headers.set('Cache-Control', 'no-store');
    logOwnResponse(request, requestId, source, 303, pathname, startedAt, 'request redirected: credentials removed from the address');
    return clean;
  }

  // Standard Next nonce propagation: the policy travels on the forwarded REQUEST, from which Next reads the nonce and stamps
  // its own scripts; the same policy is returned on the response. Any client-sent value is replaced, never trusted.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('Content-Security-Policy', policy);
  requestHeaders.set('X-Forwarded-Proto', trustedForwardedProto(request));
  // The established id (and where it came from) replaces whatever the client sent; the route wrapper reads exactly these two.
  requestHeaders.set('X-Request-Id', requestId);
  requestHeaders.set(ID_SOURCE_HEADER, source);

  return withSecurityHeaders(NextResponse.next({ request: { headers: requestHeaders } }), policy, requestId);
}
