/** Author: Roberto Martin — www.getconnection.us */

/**
 * Shared response helpers for the operational endpoints (ARC-API-1, ARC-OBS-3). They keep the minimal
 * bodies of `/health` and `/version` are exempt from the ARC-API-2 envelope and request id (including their 405).
 * Nothing here reads configuration, sets a cookie or touches identity (ARC-ID-7).
 */
const NO_STORE = 'no-store';

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': NO_STORE },
  });
}

/** Every method other than GET (HEAD and OPTIONS included) answers 405 with `Allow: GET`, an empty body and no-store. */
export function methodNotAllowed(): Response {
  return new Response(null, { status: 405, headers: { Allow: 'GET', 'Cache-Control': NO_STORE } });
}
