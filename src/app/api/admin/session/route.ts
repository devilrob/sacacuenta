/** Author: Roberto Martin — www.getconnection.us */
import { adminSessionMethodNotAllowed, handleAdminLogin, handleAdminLogout } from '../../../../server/admin/auth';
import { requireAdmin } from '../../../../server/admin/guard';
import { handleAdminSessionForm, isFormPost } from '../../../../server/admin/session-form';
import { observed } from '../../../../server/log';

const ROUTE = '/api/admin/session';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The admin session endpoint (ARC-ADM-1/2, ARC-ID-16, ARC-SEC-8/10). `POST` logs in, `DELETE` logs out, and a form `POST` does either for the
 * pages (`src/server/admin/session-form.ts`); the whole
 * behaviour (disabled 404, CSRF, limits, verification, cookie, audit) lives in `src/server/admin/auth.ts`.
 *
 * `POST` is one of the two unauthenticated ingress entries; every other method runs behind `requireAdmin`
 * (disabled `404`, enabled and unauthenticated `401`), so logout requires a valid admin session.
 */
export const POST = observed('POST', ROUTE, (request: Request): Promise<Response> => (isFormPost(request) ? handleAdminSessionForm(request) : handleAdminLogin(request)));
export const DELETE = observed('DELETE', ROUTE, async (request: Request): Promise<Response> => requireAdmin(request) ?? handleAdminLogout(request));

// Every other method: the guard first; with a live admin session, 405 with `Allow: POST, DELETE` (ARC-API-6, ARC-API-10).
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminSessionMethodNotAllowed());
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminSessionMethodNotAllowed());
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminSessionMethodNotAllowed());
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminSessionMethodNotAllowed());
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminSessionMethodNotAllowed());
