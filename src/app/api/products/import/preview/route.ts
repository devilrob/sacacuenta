/** Author: Roberto Martin — www.getconnection.us */
import { handleImport } from '../../../../../server/inventory/backup';
import { productsMethodNotAllowed } from '../../../../../server/inventory/http';
import { observed } from '../../../../../server/log';

const ROUTE = '/api/products/import/preview';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** What a copy would bring to the caller. It changes nothing. */
export const POST = observed('POST', ROUTE, (request: Request): Promise<Response> => handleImport('preview', request));

// Every other method is 405 METHOD_NOT_ALLOWED with `Allow` (ARC-API-6); Next would otherwise derive HEAD from GET.
const ALLOW = 'POST';
export const GET = observed('GET', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const HEAD = observed('HEAD', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PUT = observed('PUT', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PATCH = observed('PATCH', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const DELETE = observed('DELETE', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
