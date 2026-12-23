/** Author: Roberto Martin — www.getconnection.us */
import { requireAdmin } from '../../../../server/admin/guard';
import { adminMetricsMethodNotAllowed, handleAdminMetrics } from '../../../../server/metrics/service';
import { observed } from '../../../../server/log';

const ROUTE = '/api/admin/metrics';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The admin operational-metrics endpoint (ARC-ADM-4). `GET` returns the aggregate
 * metrics and changes nothing; every method runs behind `requireAdmin` first (disabled `404`, enabled and unauthenticated
 * `401`), and the other methods answer `405` with `Allow: GET` once authenticated. The `/admin/metrics` page is an
 * `admin-shell` and carries no metrics: it reads them only from this route.
 */
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdmin(request) ?? handleAdminMetrics(request));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminMetricsMethodNotAllowed());
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminMetricsMethodNotAllowed());
export const POST = observed('POST', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminMetricsMethodNotAllowed());
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminMetricsMethodNotAllowed());
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminMetricsMethodNotAllowed());
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminMetricsMethodNotAllowed());
