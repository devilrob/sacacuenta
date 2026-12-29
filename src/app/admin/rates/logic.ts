/** Author: Roberto Martin — www.getconnection.us */
import { PROVIDER, SOURCE, errorText, named, originNote } from '../words';

/** The admin rates API (all guarded server-side; the page itself carries no data). */
export const STATUS_URL = '/api/admin/rates';
export const CREATE_URL = '/api/admin/rates/manual';
export const revokeUrl = (id: string): string => `/api/admin/rates/manual/${encodeURIComponent(id)}/revoke`;

export interface StatusView {
  readonly provider: { readonly id: string; readonly kind: string; readonly simulated?: boolean } | null;
  readonly rates: readonly {
    readonly code: string;
    readonly status: string;
    readonly ageSeconds: number | null;
    readonly freshness: 'FRESH' | 'STALE' | null;
    readonly source: string | null;
    readonly cupPerUnit: string | null;
    readonly isMock: boolean;
    readonly isFallback: boolean;
    readonly eligible: boolean;
  }[];
  readonly health: {
    readonly lastSuccessAt: string | null;
    readonly lastSuccessOrigin: 'PROVIDER' | 'SIMULATION' | 'UNKNOWN' | null;
    readonly lastFailureAt: string | null;
    readonly lastFailureCategory: string | null;
    readonly lastFailureOrigin: 'PROVIDER' | 'SIMULATION' | 'UNKNOWN' | null;
  };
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

/** Words for what the API reports as codes. Each fact of a rate has its own column: how recent, whether it may be used, where it comes from, backup or not. */
type RateRow = StatusView['rates'][number];

export const MODE: Readonly<Record<string, string>> = { OVERRIDE: 'Prioritaria', FALLBACK: 'Respaldo' };

export const freshnessLabel = ({ freshness }: Pick<RateRow, 'freshness'>): string => (freshness === null ? '—' : freshness === 'FRESH' ? 'Reciente' : 'No reciente');

export function validityLabel({ status, eligible }: Pick<RateRow, 'status' | 'eligible'>): string {
  if (!eligible) return 'No se usa: el proveedor ya no la publica como moneda';
  return status === 'UNAVAILABLE' ? 'Sin tasa' : status === 'EXPIRED' ? 'Vencida' : 'Vigente';
}

export function originLabel({ source, isMock }: Pick<RateRow, 'source' | 'isMock'>): string {
  if (source === null) return '—';
  return isMock ? 'Datos simulados' : (SOURCE[source] ?? 'Otra');
}

export const fallbackLabel = ({ isFallback, source }: Pick<RateRow, 'isFallback' | 'source'>): string => (!isFallback ? 'No' : source === 'manual' ? 'Respaldo manual' : 'Último dato conocido');

export const providerLabel = (provider: StatusView['provider']): string => (provider === null ? 'ninguno (solo tasas manuales)' : named(PROVIDER[provider.kind] ?? 'otro', provider.simulated === true));

/** The last success and the last failure, each with its own origin. `when` writes a time. */
export function healthText({ health, provider }: Pick<StatusView, 'health' | 'provider'>, when: (at: string | null) => string): string {
  const simulated = provider?.simulated === true;
  const failure = health.lastFailureCategory === null ? '' : ` (${errorText(health.lastFailureCategory, health.lastFailureOrigin ?? 'UNKNOWN', simulated)})`;
  return `Última respuesta correcta: ${when(health.lastSuccessAt)}${originNote(health.lastSuccessOrigin, simulated)} · Último fallo: ${when(health.lastFailureAt)}${failure} · Hora de La Habana`;
}

/** What is invented: the configured source, or only the rates marked in the table, which may be left from an earlier simulation. */
export const simulationText = ({ anyMock, provider }: Pick<StatusView, 'anyMock' | 'provider'>): string =>
  provider?.simulated === true ? ' · simulación: lo que envía es inventado' : anyMock ? ' · hay datos simulados: son inventados los que la tabla marca así' : '';

/** The currency a link asks to preselect (`?code=MLC`), only if a manual rate can be created for it. */
export function requestedCode(search: string, rates: readonly Pick<RateRow, 'code' | 'eligible'>[]): string | null {
  const code = new URLSearchParams(search).get('code');
  return rates.some((rate) => rate.eligible && rate.code === code) ? code : null;
}
