/** Author: Roberto Martin — www.getconnection.us */
import { adsStubMethodNotAllowed, handleAdsStubRequest } from '../../../server/ads/flag';
import { observed } from '../../../server/log';

const ROUTE = '/api/ads';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The advertising stub (ARC-ADS-1/2): `404` while `ADS_ENABLED` is off, `204` with an empty body while it is on.
 * The request is never read, so nothing a client sends can change the flag; the flag decision lives in the server layer.
 */
export const GET = observed('GET', ROUTE, (): Response => handleAdsStubRequest());

// Every other method: `404` while off, `405` with `Allow: GET` while on. Next would otherwise derive HEAD from GET.
export const HEAD = observed('HEAD', ROUTE, (): Response => adsStubMethodNotAllowed());
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => adsStubMethodNotAllowed());
export const POST = observed('POST', ROUTE, (): Response => adsStubMethodNotAllowed());
export const PUT = observed('PUT', ROUTE, (): Response => adsStubMethodNotAllowed());
export const PATCH = observed('PATCH', ROUTE, (): Response => adsStubMethodNotAllowed());
export const DELETE = observed('DELETE', ROUTE, (): Response => adsStubMethodNotAllowed());
