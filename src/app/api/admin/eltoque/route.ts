/** Author: Roberto Martin — www.getconnection.us */
import { handleEltoqueStatus } from '../../../../server/admin/eltoque-service';
import { requireAdmin } from '../../../../server/admin/guard';
import { adminRatesMethodNotAllowed } from '../../../../server/admin/rates-service';
import { observed } from '../../../../server/log';

const ROUTE = '/api/admin/eltoque';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const refuse = (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('GET');

/** The elTOQUE status of the owner's dashboard: local data only, never the key. */
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdmin(request) ?? handleEltoqueStatus());
export const HEAD = observed('HEAD', ROUTE, refuse);
export const OPTIONS = observed('OPTIONS', ROUTE, refuse);
export const POST = observed('POST', ROUTE, refuse);
export const PUT = observed('PUT', ROUTE, refuse);
export const PATCH = observed('PATCH', ROUTE, refuse);
export const DELETE = observed('DELETE', ROUTE, refuse);
