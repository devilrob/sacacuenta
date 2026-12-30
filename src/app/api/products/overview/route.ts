/** Author: Roberto Martin — www.getconnection.us */
import { handleProductRequest, productsMethodNotAllowed } from '../../../../server/inventory/http';
import { overviewOf } from '../../../../server/inventory/overview';
import { parseOverviewQuery } from '../../../../server/inventory/schemas';
import { decorateProductResponse } from '../../../../server/inventory/valuation-service';
import { observed } from '../../../../server/log';

const ROUTE = '/api/products/overview';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** The caller's products that match a search and filters, one page at a time, with the totals of all of them and the rates of the site. */
export const GET = observed('GET', ROUTE, async (request: Request): Promise<Response> => {
  const query = parseOverviewQuery(new URL(request.url).searchParams);
  return decorateProductResponse(await handleProductRequest('overview', request, null), { withPublicRates: true, ...(query.ok ? { arrange: overviewOf(query.value) } : {}) });
});

// Every other method is 405 METHOD_NOT_ALLOWED with `Allow` (ARC-API-6); Next would otherwise derive HEAD from GET.
const ALLOW = 'GET';
export const HEAD = observed('HEAD', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const POST = observed('POST', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PUT = observed('PUT', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PATCH = observed('PATCH', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const DELETE = observed('DELETE', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
