/** Author: Roberto Martin — www.getconnection.us */
import { handleAdminLogin, handleAdminLogout, readAdminBody, type AdminAuthOptions } from './auth';

/**
 * The browser side of `POST /api/admin/session`: plain HTML forms (`application/x-www-form-urlencoded`), so sign-in and sign-out are one
 * code path with or without JavaScript and before hydration, and a credential only ever travels in a request body.
 *
 * It decides nothing about security. It turns the form into the JSON request of the existing handlers, which keep the origin check, the
 * attempt limits, the verification, the audit rows, the revocation and the cookie, and turns their answer into a `303` to a fixed local
 * address. No submitted value is ever part of an address or a log line.
 */

export const ADMIN_HOME = '/admin';
export const ADMIN_LOGIN = '/admin/login';

/** What the login page can be told, as `?status=`; anything else in the address is ignored. */
export type LoginStatus = 'invalid' | 'limited' | 'error' | 'expired' | 'signed-out';

export function isFormPost(request: Request): boolean {
  return (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded';
}

function seeOther(location: string, from?: Response): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  const requestId = from?.headers.get('x-request-id');
  if (requestId) headers.set('X-Request-Id', requestId);
  for (const cookie of from?.headers.getSetCookie() ?? []) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
}

const toLogin = (status: LoginStatus, from?: Response): Response => seeOther(`${ADMIN_LOGIN}?status=${status}`, from);

/** The same request (address, origin, cookies, client address) with a JSON body. */
function asJson(request: Request, method: 'POST' | 'DELETE', body: unknown): Request {
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  headers.set('content-type', 'application/json');
  return new Request(request.url, { method, headers, body: JSON.stringify(body) });
}

export async function handleAdminSessionForm(request: Request, options: AdminAuthOptions = {}): Promise<Response> {
  const body = await readAdminBody(request);
  if (!body.ok) return toLogin('error');
  const form = new URLSearchParams(body.text);

  if (form.get('intent') === 'logout') {
    const response = await handleAdminLogout(asJson(request, 'DELETE', {}), options);
    if (response.status === 404) return response; // admin is disabled: nothing exists here
    // 401: there was no live session to end, so the person is signed out either way.
    return toLogin(response.status === 200 || response.status === 401 ? 'signed-out' : 'error', response);
  }

  const response = await handleAdminLogin(asJson(request, 'POST', { username: form.get('username') ?? '', password: form.get('password') ?? '', code: form.get('code') ?? '' }), options);
  if (response.status === 404) return response;
  if (response.status === 201) return seeOther(ADMIN_HOME, response);
  // 400 is an empty or oversized field: to the person it is the same answer as a wrong one.
  return toLogin(response.status === 401 || response.status === 400 ? 'invalid' : response.status === 429 ? 'limited' : 'error', response);
}
