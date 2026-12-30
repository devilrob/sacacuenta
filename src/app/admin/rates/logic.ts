/** Author: Roberto Martin — www.getconnection.us */
import { normalizeDecimalText } from '../../calculator/logic';
import { havanaInstant } from '../../../i18n/havana-date';
import { PROVIDER, SOURCE, errorText, named, originNote, value } from '../words';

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
  /** What each currency with a manual rate would show without the ones of that mode. */
  readonly afterRemoval: readonly { readonly code: string; readonly mode: string; readonly status: string; readonly cupPerUnit: string | null; readonly source: string | null; readonly isMock: boolean; readonly isFallback: boolean }[];
  readonly anyMock: boolean;
}

export type ManualRate = StatusView['manualRates'][number];
export type Mode = 'OVERRIDE' | 'FALLBACK';

export type RatesOutcome = 'ok' | 'unauthenticated' | 'invalid' | 'notFound' | 'error';

/** Maps an HTTP status to the message key shown to the operator; a failed call never renders a body as data. */
export function outcomeOf(status: number): RatesOutcome {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401) return 'unauthenticated';
  if (status === 400) return 'invalid';
  if (status === 404) return 'notFound';
  return 'error';
}

export interface RateForm {
  readonly cupPerUnit: string;
  readonly mode: Mode;
  /** Date and time as those of Cuba (`2026-12-26T16:32`), or empty. */
  readonly until: string;
  readonly reason: string;
}

export type RateProblem = 'value' | 'until' | 'reason';
export const PROBLEM: Readonly<Record<RateProblem, string>> = {
  value: 'Escribe un número mayor que cero, por ejemplo 512,50.',
  until: 'Escribe una fecha y una hora que no hayan pasado.',
  reason: 'Escribe el motivo.',
};

/** The request for a manual rate, or what is wrong in the form. The server checks everything again. */
export function rateRequest(code: string, form: RateForm, replaces: readonly string[], now: number): { readonly body: Readonly<Record<string, unknown>> } | { readonly problem: RateProblem } {
  const cupPerUnit = normalizeDecimalText(form.cupPerUnit.trim());
  if (!/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/.test(cupPerUnit) || !/[1-9]/.test(cupPerUnit)) return { problem: 'value' };
  const expiresAt = form.until === '' ? null : havanaInstant(form.until);
  if (form.until !== '' && (expiresAt === null || Date.parse(expiresAt) <= now)) return { problem: 'until' };
  if (form.reason.trim() === '') return { problem: 'reason' };
  return { body: { code, mode: form.mode, cupPerUnit, reason: form.reason.trim(), expiresAt, ...(replaces.length === 0 ? {} : { replaces }) } };
}

/** The manual rate of a currency that applies in each mode, the newest one, and every id behind it: older ones would come back when it goes. */
export function manualOf(rates: readonly ManualRate[], code: string, mode: Mode): { readonly rate: ManualRate; readonly ids: readonly string[] } | null {
  const same = rates.filter((rate) => rate.code === code && rate.mode === mode);
  return same.length === 0 ? null : { rate: same[0] as ManualRate, ids: same.map((rate) => rate.id) };
}

/** What the public site will do when the manual rate of that mode is gone, as the server computed it. */
export function removalText({ afterRemoval, rates }: Pick<StatusView, 'afterRemoval' | 'rates'>, code: string, mode: Mode): string {
  const next = afterRemoval.find((rate) => rate.code === code && rate.mode === mode);
  const current = rates.find((rate) => rate.code === code);
  if (next === undefined) return 'El sitio usará la tasa que quede para esta moneda.';
  if (next.cupPerUnit === null) return `${code} se quedará sin tasa y dejará de mostrarse en el sitio.`;
  if (current !== undefined && current.source === next.source && current.cupPerUnit === next.cupPerUnit) return `El sitio seguirá usando la misma tasa: ${value(next.cupPerUnit)} CUP. Te quedas sin ${mode === 'FALLBACK' ? 'respaldo' : 'esta tasa'}.`;
  const origin = next.source === 'manual' ? 'tu tasa de respaldo' : next.isMock ? 'una tasa simulada' : `${next.isFallback ? 'el último dato conocido' : 'la tasa'} de ${SOURCE[next.source ?? ''] ?? 'otra fuente'}`;
  return `El sitio pasará a usar ${origin}: ${value(next.cupPerUnit)} CUP.${next.status === 'EXPIRED' ? ' Está vencida, así que no sirve para calcular precios.' : ''}`;
}

/** How a rate stands, in one word; the rest is said beside it. */
export function stateTag(rate: Pick<RateRow, 'status' | 'eligible' | 'freshness'>): { readonly tone: 'ok' | 'warn' | 'bad'; readonly text: string } {
  const text = validityLabel(rate);
  return { tone: !rate.eligible || rate.status === 'UNAVAILABLE' || rate.status === 'EXPIRED' ? 'bad' : rate.freshness === 'FRESH' ? 'ok' : 'warn', text };
}

/** Words for what the API reports as codes. Each fact of a rate has its own column: how recent, whether it may be used, where it comes from, backup or not. */
type RateRow = StatusView['rates'][number];

export const MODE: Readonly<Record<string, string>> = { OVERRIDE: 'Siempre', FALLBACK: 'Solo como respaldo' };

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
