/** Author: Roberto Martin — www.getconnection.us */
import { handleProductRequest, productsMethodNotAllowed } from '../../../../../server/inventory/http';
import { decorateProductResponse } from '../../../../../server/inventory/valuation-service';
import { observed } from '../../../../../server/log';

const ROUTE = '/api/products/[id]/purchases';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface ProductContext {
  readonly params: Promise<{ id: string }>;
}

/** The purchases of one of the caller's products, with their corrections, and another purchase of it, which also adds to the quantity on hand. */
export const GET = observed('GET', ROUTE, async (request: Request, context: ProductContext): Promise<Response> => handleProductRequest('purchases', request, (await context.params).id));
export const POST = observed('POST', ROUTE, async (request: Request, context: ProductContext): Promise<Response> => decorateProductResponse(await handleProductRequest('purchase', request, (await context.params).id)));

// Every other method is 405 METHOD_NOT_ALLOWED with `Allow` (ARC-API-6); Next would otherwise derive HEAD from GET.
const ALLOW = 'GET, POST';
export const HEAD = observed('HEAD', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PUT = observed('PUT', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PATCH = observed('PATCH', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const DELETE = observed('DELETE', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
