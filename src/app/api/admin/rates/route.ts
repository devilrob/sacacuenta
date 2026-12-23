/** Author: Roberto Martin — www.getconnection.us */
import { requireAdmin } from '../../../../server/admin/guard';
import { adminRatesMethodNotAllowed, handleAdminRatesStatus } from '../../../../server/admin/rates-service';
import { observed } from '../../../../server/log';

const ROUTE = '/api/admin/rates';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The admin rates status endpoint (ARC-ADM-4, ARC-RATE-10). `GET` returns the
 * provider status; every method runs behind `requireAdmin` first (disabled `404`, enabled and unauthenticated `401`), and
 * the other methods answer `405` with `Allow: GET` once authenticated. Only this route reads admin rates state: the
 * `/admin/rates` page is an `admin-shell` and carries none.
 */
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdmin(request) ?? handleAdminRatesStatus(request));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('GET'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('GET'));
export const POST = observed('POST', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('GET'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('GET'));
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('GET'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('GET'));
