/** Author: Roberto Martin — www.getconnection.us */
import { getDictionary } from '../../../../i18n';
import { havanaDay } from '../../../../i18n/havana-date';
import { productsCsv, type ExportedProduct } from '../../../../server/inventory/export-csv';
import { handleProductRequest, productsMethodNotAllowed } from '../../../../server/inventory/http';
import { decorateProductResponse } from '../../../../server/inventory/valuation-service';
import { observed } from '../../../../server/log';
import type { ApiRate } from '../../../../server/rates/http';

const ROUTE = '/api/products/export';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Every product of the caller as a CSV file, with the prices also in `currency` when it is given. */
export const GET = observed('GET', ROUTE, async (request: Request): Promise<Response> => {
  const answer = await decorateProductResponse(await handleProductRequest('overview', request, null), { withPublicRates: true });
  if (!answer.ok) return answer;
  const { data, meta } = (await answer.json()) as { data: ExportedProduct[]; meta: { rates: ApiRate[] } };
  const d = getDictionary();
  const labels = { ...d.productCsv, column: d.productCsvColumn, source: d.productCsvSource, basis: d.productBasis, method: d.calculatorMarginMode, status: d.rateStatus, attribution: d.rateAttribution.eltoque.replace('{0}', d.rateAttributionName.eltoque) };
  const headers = new Headers(answer.headers);
  headers.set('Content-Type', 'text/csv; charset=utf-8');
  headers.set('Content-Disposition', `attachment; filename="sacacuenta-productos-${havanaDay(new Date())}.csv"`);
  return new Response(productsCsv(data, meta.rates, new URL(request.url).searchParams.get('currency'), labels), { headers });
});

// Every other method is 405 METHOD_NOT_ALLOWED with `Allow` (ARC-API-6); Next would otherwise derive HEAD from GET.
const ALLOW = 'GET';
export const HEAD = observed('HEAD', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const OPTIONS = observed('OPTIONS', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const POST = observed('POST', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PUT = observed('PUT', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const PATCH = observed('PATCH', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
export const DELETE = observed('DELETE', ROUTE, (): Response => productsMethodNotAllowed(ALLOW));
