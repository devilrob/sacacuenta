/** Author: Roberto Martin — www.getconnection.us */
import { handleClickRequest, trackingMethodNotAllowed } from '../../../../server/ads/tracking';
import { observed } from '../../../../server/log';

const ROUTE = '/api/ads/click';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The click navigation (the narrow ARC-SEC-8/ARC-API-2 exceptions): `GET /api/ads/click?token=…`.
 * `404` while ads are off; a valid click is recorded once and redirected (`302`) to the creative's stored target.
 */
export const GET = observed('GET', ROUTE, (request: Request): Promise<Response> => handleClickRequest(request));

// Every other method: `404` while off, `405` with `Allow: GET` while on. HEAD and OPTIONS are explicit because Next would
// otherwise derive HEAD from GET; they read no request, so they never consume a token, record a click or redirect.
export const HEAD = observed('HEAD', ROUTE, (): Response => trackingMethodNotAllowed('GET'));
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => trackingMethodNotAllowed('GET'));
export const POST = observed('POST', ROUTE, (): Response => trackingMethodNotAllowed('GET'));
export const PUT = observed('PUT', ROUTE, (): Response => trackingMethodNotAllowed('GET'));
export const PATCH = observed('PATCH', ROUTE, (): Response => trackingMethodNotAllowed('GET'));
export const DELETE = observed('DELETE', ROUTE, (): Response => trackingMethodNotAllowed('GET'));
