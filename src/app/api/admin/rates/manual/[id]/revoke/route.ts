/** Author: Roberto Martin — www.getconnection.us */
import { requireAdmin } from '../../../../../../../server/admin/guard';
import { adminRatesMethodNotAllowed, handleAdminManualRateRevoke } from '../../../../../../../server/admin/rates-service';
import { observed } from '../../../../../../../server/log';

const ROUTE = '/api/admin/rates/manual/[id]/revoke';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Context = { readonly params: Promise<{ readonly id: string }> };

/**
 * Revoke a manual rate (ARC-ADM-3/4, ARC-RATE-11). `POST` runs behind `requireAdmin` and the ARC-SEC-8 CSRF check;
 * the SET-ONCE revocation and its audit row are one transaction. The entry is not edited or deleted. An unknown or already
 * revoked id is `404 NOT_FOUND`. Every other method answers `405` with `Allow: POST` once authenticated. The guard runs
 * before the route parameters are read.
 */
export const POST = observed('POST', ROUTE, async (request: Request, context: Context): Promise<Response> => {
  const denied = requireAdmin(request);
  if (denied !== null) return denied;
  return handleAdminManualRateRevoke(request, (await context.params).id);
});
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
