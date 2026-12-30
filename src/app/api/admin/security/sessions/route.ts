/** Author: Roberto Martin — www.getconnection.us */
import { requireAdmin } from '../../../../../server/admin/guard';
import { handleCloseOtherSessions, panelMethodNotAllowed } from '../../../../../server/admin/panel-service';
import { observed } from '../../../../../server/log';

const ROUTE = '/api/admin/security/sessions';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Closes the other sessions of the Owner. Every method runs behind `requireAdmin` first; the others answer `405`. */
export const POST = observed('POST', ROUTE, async (request: Request): Promise<Response> => requireAdmin(request) ?? handleCloseOtherSessions(request));
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('POST'));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('POST'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('POST'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('POST'));
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('POST'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdmin(request) ?? panelMethodNotAllowed('POST'));
