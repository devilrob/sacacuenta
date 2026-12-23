/** Author: Roberto Martin — www.getconnection.us */

/** The admin rates API (all guarded server-side; the page itself carries no data). */
export const STATUS_URL = '/api/admin/rates';
export const CREATE_URL = '/api/admin/rates/manual';
export const revokeUrl = (id: string): string => `/api/admin/rates/manual/${encodeURIComponent(id)}/revoke`;

export interface StatusView {
  readonly provider: { readonly id: string; readonly kind: string } | null;
  readonly rates: readonly { readonly code: string; readonly status: string; readonly ageSeconds: number | null; readonly source: string | null; readonly cupPerUnit: string | null }[];
  readonly health: { readonly lastSuccessAt: string | null; readonly lastFailureAt: string | null; readonly lastFailureCategory: string | null };
  readonly manualRates: readonly { readonly id: string; readonly code: string; readonly mode: string; readonly cupPerUnit: string; readonly reason: string; readonly expiresAt: string | null }[];
  readonly anyMock: boolean;
}

export type RatesOutcome = 'ok' | 'unauthenticated' | 'invalid' | 'notFound' | 'error';

/** Maps an HTTP status to the message key shown to the operator; a failed call never renders a body as data. */
export function outcomeOf(status: number): RatesOutcome {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401) return 'unauthenticated';
  if (status === 400) return 'invalid';
  if (status === 404) return 'notFound';
  return 'error';
}

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

export function createRequest(values: { code: string; mode: string; cupPerUnit: string; reason: string; expiresAt: string }): RequestInit {
  const body: Record<string, string | null> = { code: values.code, mode: values.mode, cupPerUnit: values.cupPerUnit, reason: values.reason };
  if (values.expiresAt !== '') body['expiresAt'] = new Date(values.expiresAt).toISOString();
  return { method: 'POST', headers: JSON_HEADERS, credentials: 'same-origin', body: JSON.stringify(body) };
}

export const revokeRequest = (): RequestInit => ({ method: 'POST', headers: JSON_HEADERS, credentials: 'same-origin', body: '{}' });
