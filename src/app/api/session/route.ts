/** Author: Roberto Martin — www.getconnection.us */
import { handleSessionRequest, sessionMethodNotAllowed } from '../../../server/identity/http';
import { observed } from '../../../server/log';

const ROUTE = '/api/session';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The session probe (ARC-ID-7): the UI bootstrap call that lazily creates or resumes the anonymous session.
 * It answers `{ "data": { "anonymous": true } }`; the session cookie travels only in `Set-Cookie`.
 */
export const GET = observed('GET', ROUTE, (request: Request): Promise<Response> => handleSessionRequest(request));

// Every other method is 405 METHOD_NOT_ALLOWED with `Allow: GET` (ARC-API-6); Next would otherwise derive HEAD from GET.
export const HEAD = observed('HEAD', ROUTE, (): Response => sessionMethodNotAllowed());
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => sessionMethodNotAllowed());
export const POST = observed('POST', ROUTE, (): Response => sessionMethodNotAllowed());
export const PUT = observed('PUT', ROUTE, (): Response => sessionMethodNotAllowed());
export const PATCH = observed('PATCH', ROUTE, (): Response => sessionMethodNotAllowed());
export const DELETE = observed('DELETE', ROUTE, (): Response => sessionMethodNotAllowed());
