/** Author: Roberto Martin — www.getconnection.us */
import { handleRatesRequest, ratesMethodNotAllowed } from '../../../server/rates/http';
import { observed } from '../../../server/log';

const ROUTE = '/api/rates';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The public rates read (ARC-RATE-10): resolved rates and provider state as data. It never creates a user
 * (ARC-ID-7); composition lives in the server layer.
 */
export const GET = observed('GET', ROUTE, (): Promise<Response> => handleRatesRequest());

// Every other method is 405 METHOD_NOT_ALLOWED with `Allow: GET` (ARC-API-6); Next would otherwise derive HEAD from GET.
export const HEAD = observed('HEAD', ROUTE, (): Response => ratesMethodNotAllowed());
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => ratesMethodNotAllowed());
export const POST = observed('POST', ROUTE, (): Response => ratesMethodNotAllowed());
export const PUT = observed('PUT', ROUTE, (): Response => ratesMethodNotAllowed());
export const PATCH = observed('PATCH', ROUTE, (): Response => ratesMethodNotAllowed());
export const DELETE = observed('DELETE', ROUTE, (): Response => ratesMethodNotAllowed());
