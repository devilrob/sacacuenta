/** Author: Roberto Martin — www.getconnection.us */
import { methodNotAllowed, ready } from '../../server/ops';
import { observedOperational } from '../../server/log';

const ROUTE = '/ready';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = observedOperational('GET', ROUTE, ready);
// Every other method is 405 (Next would otherwise derive HEAD from GET and answer OPTIONS itself).
export const HEAD = observedOperational('HEAD', ROUTE, methodNotAllowed);
export const OPTIONS = observedOperational('OPTIONS', ROUTE, methodNotAllowed);
export const POST = observedOperational('POST', ROUTE, methodNotAllowed);
export const PUT = observedOperational('PUT', ROUTE, methodNotAllowed);
export const PATCH = observedOperational('PATCH', ROUTE, methodNotAllowed);
export const DELETE = observedOperational('DELETE', ROUTE, methodNotAllowed);
