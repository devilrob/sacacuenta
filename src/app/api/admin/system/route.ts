/** Author: Roberto Martin — www.getconnection.us */
import { requireAdmin } from '../../../../server/admin/guard';
import { handleSystem, panelMethodNotAllowed } from '../../../../server/admin/panel-service';
import { observed } from '../../../../server/log';

const ROUTE = '/api/admin/system';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** The state of the installation. Read-only. Every method runs behind `requireAdmin` first; the others answer `405`. */
export const GET = observed('GET', ROUTE, async (request: Request): Promise<Response> => requireAdmin(request) ?? handleSystem());
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('GET'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('GET'));
export const POST = observed('POST', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('GET'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('GET'));
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('GET'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('GET'));
