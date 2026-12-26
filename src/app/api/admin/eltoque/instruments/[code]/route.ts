/** Author: Roberto Martin — www.getconnection.us */
import { handleInstrumentVisibility } from '../../../../../../server/admin/eltoque-service';
import { requireAdmin } from '../../../../../../server/admin/guard';
import { adminRatesMethodNotAllowed } from '../../../../../../server/admin/rates-service';
import { observed } from '../../../../../../server/log';

const ROUTE = '/api/admin/eltoque/instruments/[code]';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const refuse = (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST');

/** Shows or hides one published currency on the public site. */
export const POST = observed('POST', ROUTE, async (request: Request, context: { params: Promise<{ code: string }> }): Promise<Response> => requireAdmin(request) ?? (await handleInstrumentVisibility(request, (await context.params).code)));
export const GET = observed('GET', ROUTE, refuse);
export const HEAD = observed('HEAD', ROUTE, refuse);
export const OPTIONS = observed('OPTIONS', ROUTE, refuse);
export const PUT = observed('PUT', ROUTE, refuse);
export const PATCH = observed('PATCH', ROUTE, refuse);
export const DELETE = observed('DELETE', ROUTE, refuse);
