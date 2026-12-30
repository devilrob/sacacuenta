/** Author: Roberto Martin — www.getconnection.us */
import { adminErrorResponse, adminFailureResponse, findAdminSession, isAdminEnabled, newAdminRequestId, resolveAdminSession, type AdminAuthOptions } from './auth';
import { adsEnabled, runtimeAdsConfig } from '../ads/flag';

/**
 * Central admin guard (ARC-ADM-1/2, ARC-API-10).
 *
 * Unauthenticated ingress allowlist — exactly these two entries start authentication and run WITHOUT this guard:
 * `GET /admin/login` (the login page; its HEAD form is the same resource request, RFC 9110 §9.3.2, served by the same page —
 * not a separate entry) and `POST /api/admin/session` (login). Every other current or future route and method under
 * `/admin` and `/api/admin` calls `requireAdmin` first; a new ingress needs an explicit design decision, and
 * `tests/admin/guard-audit.test.ts` fails for any admin route or method that is neither allowlisted nor guarded.
 */
export const ADMIN_UNAUTHENTICATED_INGRESS: readonly string[] = ['GET /admin/login', 'POST /api/admin/session'];

/**
 * The `admin-shell` category — the explicitly authorized admin UI pages listed below. A page cannot run this guard (it never sees the request;
 * middleware and `next/headers` are forbidden), so a shell renders NO administrative data server-side and everything real is read
 * and changed only through the guarded `/api/admin/**` routes. It is not unauthenticated ingress,
 * it exempts no API, and it extends to no other page.
 */
export const ADMIN_SHELL_PAGES: readonly string[] = ['GET /admin', 'GET /admin/rates', 'GET /admin/eltoque', 'GET /admin/metrics', 'GET /admin/security', 'GET /admin/system', 'GET /admin/ads'];

/** ARC-SEC-8 safe methods: authenticating them must not change state, so they read the session without recording its use. */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * `null` when the request carries a live admin session (the caller proceeds); otherwise the response to return:
 * `404 NOT_FOUND` while admin is disabled (ARC-ADM-1, nothing reveals that admin exists), `401 UNAUTHENTICATED` when admin
 * is enabled and there is no live admin session (ARC-API-10), or the sanitized `503`/`500` when the session store fails.
 * Authentication: only the admin cookie, only a live, unrevoked session. Safe methods (GET, HEAD, OPTIONS) use the
 * read-only `findAdminSession`, so they never change `admin_sessions` (ARC-SEC-8); every other method uses
 * `resolveAdminSession`, which records the use and slides the idle window (ARC-ID-16).
 */
export function requireAdmin(request: Request, options: AdminAuthOptions = {}): Response | null {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (!isAdminEnabled(options)) return adminErrorResponse('NOT_FOUND', requestId);
  try {
    const session = SAFE_METHODS.has(request.method.toUpperCase()) ? findAdminSession(request, options) : resolveAdminSession(request, options);
    return session === null ? adminErrorResponse('UNAUTHENTICATED', requestId) : null;
  } catch (error) {
    return adminFailureResponse(error, requestId, options);
  }
}

/**
 * The same for the administration of advertising, which does not exist while advertising is off: a signed-in Owner gets `404`. The code and its tables
 * stay for a later version; `ADS_ENABLED` and its gate decide, as for everything else about advertising.
 */
export function requireAdsAdmin(request: Request, options: AdminAuthOptions = {}): Response | null {
  return requireAdmin(request, options) ?? (adsEnabled(runtimeAdsConfig()) ? null : adminErrorResponse('NOT_FOUND', (options.requestId ?? newAdminRequestId)()));
}
