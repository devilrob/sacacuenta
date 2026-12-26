/** Author: Roberto Martin — www.getconnection.us */
import { handleEltoqueAction } from '../../../../../server/admin/eltoque-service';
import { requireAdmin } from '../../../../../server/admin/guard';
import { adminRatesMethodNotAllowed } from '../../../../../server/admin/rates-service';
import { observed } from '../../../../../server/log';

const ROUTE = '/api/admin/eltoque/test';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const refuse = (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST');

/** Tests the connection with elTOQUE: one request, nothing stored. */
export const POST = observed('POST', ROUTE, async (request: Request): Promise<Response> => requireAdmin(request) ?? (await handleEltoqueAction(request, 'test')));
export const GET = observed('GET', ROUTE, refuse);
export const HEAD = observed('HEAD', ROUTE, refuse);
export const OPTIONS = observed('OPTIONS', ROUTE, refuse);
export const PUT = observed('PUT', ROUTE, refuse);
export const PATCH = observed('PATCH', ROUTE, refuse);
export const DELETE = observed('DELETE', ROUTE, refuse);
