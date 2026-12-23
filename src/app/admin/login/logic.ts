/** Author: Roberto Martin — www.getconnection.us */

/**
 * Pure request/response mapping for the `/admin/login` form. Requests are same-origin JSON (ARC-SEC-8: the
 * browser adds `Origin`/`Sec-Fetch-Site`; the body is `application/json`); the admin cookie is set and cleared by the server
 * only (HttpOnly), so nothing here reads or writes it.
 */

export type LoginOutcome = 'signedIn' | 'signedOut' | 'invalid' | 'limited' | 'error';

export function loginRequest(username: string, password: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    credentials: 'same-origin',
    cache: 'no-store',
  };
}

export function logoutRequest(): RequestInit {
  return { method: 'DELETE', credentials: 'same-origin', cache: 'no-store' };
}

/** Maps a status to what the operator is told; `401` never says which of username or password was wrong. */
export function outcomeOf(action: 'login' | 'logout', status: number): LoginOutcome {
  if (action === 'login' && status === 201) return 'signedIn';
  if (action === 'logout' && status === 200) return 'signedOut';
  if (status === 401) return 'invalid';
  if (status === 429) return 'limited';
  return 'error';
}
