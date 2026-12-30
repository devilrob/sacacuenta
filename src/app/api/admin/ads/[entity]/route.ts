/** Author: Roberto Martin — www.getconnection.us */
import { adminAdsMethodNotAllowed, handleAdminAdsCreate } from '../../../../../server/admin/ads-service';
import { requireAdsAdmin } from '../../../../../server/admin/guard';
import { observed } from '../../../../../server/log';

const ROUTE = '/api/admin/ads/[entity]';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Context = { readonly params: Promise<{ readonly entity: string }> };

/**
 * Create an advertiser, slot, campaign or creative (ARC-ADM-3/4). `POST` runs behind `requireAdmin` and the
 * ARC-SEC-8 CSRF check; the row and its audit row are one transaction. An unknown entity is `404`. Every other method answers
 * `405` with `Allow: POST` once authenticated: there is no `DELETE` of an ad entity. The guard runs before the route parameters
 * are read.
 */
export const POST = observed('POST', ROUTE, async (request: Request, context: Context): Promise<Response> => {
  const denied = requireAdsAdmin(request);
  if (denied !== null) return denied;
  return handleAdminAdsCreate(request, (await context.params).entity);
});
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('POST'));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('POST'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('POST'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('POST'));
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('POST'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('POST'));
