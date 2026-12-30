/** Author: Roberto Martin — www.getconnection.us */
import { adminAdsMethodNotAllowed, handleAdminAdsOverview } from '../../../../server/admin/ads-service';
import { requireAdsAdmin } from '../../../../server/admin/guard';
import { observed } from '../../../../server/log';

const ROUTE = '/api/admin/ads';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The admin ads overview endpoint (ARC-ADM-3/4, ARC-ADS-1). `GET` returns the four
 * entity lists, the effective ads switch and gate-reference presence (read-only) and the campaign/day report, and changes nothing;
 * every method runs behind `requireAdmin` first (disabled `404`, enabled and unauthenticated `401`), and the other methods
 * answer `405` with `Allow: GET` once authenticated. The `/admin/ads` page is an `admin-shell` and carries none of this data.
 */
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? handleAdminAdsOverview(request));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('GET'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('GET'));
export const POST = observed('POST', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('GET'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('GET'));
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('GET'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('GET'));
