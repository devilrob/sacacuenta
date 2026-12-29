/** Author: Roberto Martin — www.getconnection.us */
import { handleProductRequest, productsMethodNotAllowed } from '../../../../server/inventory/http';
import { decorateProductResponse } from '../../../../server/inventory/valuation-service';
import { observed } from '../../../../server/log';

const ROUTE = '/api/products/[id]';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface ProductContext {
  readonly params: Promise<{ id: string }>;
}

/** One of the caller's products: read, patch non-basis fields, soft delete. Reading one also gives the rates of the site, to show its price in other currencies. Composition lives in the server layerand adds read-time valuation to successful responses. */
export const GET = observed('GET', ROUTE, async (request: Request, context: ProductContext): Promise<Response> => decorateProductResponse(await handleProductRequest('get', request, (await context.params).id), { withPublicRates: true }));
export const PATCH = observed('PATCH', ROUTE, async (request: Request, context: ProductContext): Promise<Response> => decorateProductResponse(await handleProductRequest('patch', request, (await context.params).id)));
export const DELETE = observed('DELETE', ROUTE, async (request: Request, context: ProductContext): Promise<Response> => decorateProductResponse(await handleProductRequest('delete', request, (await context.params).id)));

// Every other method is 405 METHOD_NOT_ALLOWED with `Allow` (ARC-API-6); Next would otherwise derive HEAD from GET.
const ALLOW = 'GET, PATCH, DELETE';
export const HEAD = observed('HEAD', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const POST = observed('POST', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PUT = observed('PUT', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
