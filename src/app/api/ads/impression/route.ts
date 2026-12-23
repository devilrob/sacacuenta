/** Author: Roberto Martin — www.getconnection.us */
import { handleImpressionRequest, trackingMethodNotAllowed } from '../../../../server/ads/tracking';
import { observed } from '../../../../server/log';

const ROUTE = '/api/ads/impression';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The impression endpoint: a CSRF-checked JSON POST carrying one impression token. `404` while ads are
 * off; the tracking layer validates, enforces single use and the limits, and records at most one impression.
 */
export const POST = observed('POST', ROUTE, (request: Request): Promise<Response> => handleImpressionRequest(request));

// Every other method (HEAD and OPTIONS explicitly): `404` while off, `405` with `Allow: POST` while on. None reads the
// request, so none can consume a token or record anything; there is no GET impression path.
export const GET = observed('GET', ROUTE, (): Response => trackingMethodNotAllowed('POST'));
export const HEAD = observed('HEAD', ROUTE, (): Response => trackingMethodNotAllowed('POST'));
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => trackingMethodNotAllowed('POST'));
export const PUT = observed('PUT', ROUTE, (): Response => trackingMethodNotAllowed('POST'));
export const PATCH = observed('PATCH', ROUTE, (): Response => trackingMethodNotAllowed('POST'));
export const DELETE = observed('DELETE', ROUTE, (): Response => trackingMethodNotAllowed('POST'));
