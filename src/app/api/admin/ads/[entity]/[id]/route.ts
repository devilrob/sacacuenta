/** Author: Roberto Martin — www.getconnection.us */
import { adminAdsMethodNotAllowed, handleAdminAdsUpdate } from '../../../../../../server/admin/ads-service';
import { requireAdsAdmin } from '../../../../../../server/admin/guard';
import { observed } from '../../../../../../server/log';

const ROUTE = '/api/admin/ads/[entity]/[id]';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Context = { readonly params: Promise<{ readonly entity: string; readonly id: string }> };

/**
 * Change an advertiser, slot, campaign or creative (ARC-ADM-3/4). `PATCH` runs behind `requireAdmin` and
 * the ARC-SEC-8 CSRF check; it accepts only the MUTABLE fields of the entity (ARC-ENT-12) and refuses every other key; the
 * change and its audit row are one transaction. Deactivating is a change of `active` (campaign: `status` `PAUSED`), never a delete.
 * An unknown entity or id is `404`. Every other method answers `405` with `Allow: PATCH` once authenticated: there is no `DELETE`
 * of an ad entity. The guard runs before the route parameters are read.
 */
export const PATCH = observed('PATCH', ROUTE, async (request: Request, context: Context): Promise<Response> => {
  const denied = requireAdsAdmin(request);
  if (denied !== null) return denied;
  const { entity, id } = await context.params;
  return handleAdminAdsUpdate(request, entity, id);
});
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('PATCH'));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('PATCH'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('PATCH'));
export const POST = observed('POST', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('PATCH'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('PATCH'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdsAdmin(request) ?? adminAdsMethodNotAllowed('PATCH'));
