/** Author: Roberto Martin — www.getconnection.us */
import type { EltoqueStatus } from '../../../server/admin/eltoque-service';
import type { SyncResult, SyncState } from '../../../server/rates/sync';

/** Texts and requests of the elTOQUE page. Pure, so the wording of every state is tested without a browser. */

export type { EltoqueStatus };
export type ActionResult = Omit<SyncResult, 'outcome'> & { readonly outcome: SyncResult['outcome'] | 'DISABLED' };
export type Tone = 'ok' | 'warn' | 'bad';
export interface Message {
  readonly tone: Tone;
  readonly title: string;
  readonly text: string;
}

const BASE = '/api/admin/eltoque';
export const STATUS_URL = BASE;
export const actionUrl = (action: 'test' | 'sync'): string => `${BASE}/${action}`;
export const instrumentUrl = (code: string): string => `${BASE}/instruments/${encodeURIComponent(code)}`;
export const postRequest = (body: Readonly<Record<string, unknown>> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  credentials: 'same-origin',
  body: JSON.stringify(body),
});

export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  if (seconds < 129_600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} días`;
}

export const ago = (at: string | null, now: number): string => {
  if (at === null) return 'Nunca';
  const seconds = (now - Date.parse(at)) / 1000;
  return seconds < 5 ? 'Ahora mismo' : `Hace ${duration(seconds)}`;
};

/** The published number with a decimal comma and nothing else changed. */
export const value = (cupPerUnit: string | null): string => (cupPerUnit === null ? '—' : cupPerUnit.replace('.', ','));

export const KIND: Readonly<Record<string, string>> = { CURRENCY: 'Divisa', PAYMENT_METHOD: 'Forma de pago', CRYPTO: 'Criptomoneda', OTHER: 'Tipo desconocido' };
export const CALCULATION: Readonly<Record<string, string>> = { MEDIAN: 'Mediana', EMA: 'Promedio móvil' };
export const SITE: Readonly<Record<EltoqueStatus['instruments'][number]['site'], string>> = {
  SHOWN: 'Activa',
  HIDDEN: 'Desactivada',
  NEW: 'Nueva, sin activar',
  NOT_PUBLISHED: 'No publicada',
  NOT_USABLE: 'No se usa',
};
export const ERROR: Readonly<Record<string, string>> = {
  ProviderUnavailable: 'elTOQUE no respondió.',
  ProviderTimeout: 'elTOQUE tardó demasiado en responder.',
  ProviderAuthFailed: 'Clave rechazada. Se pararon las peticiones automáticas.',
  ProviderRateLimited: 'Límite de peticiones alcanzado.',
  ProviderInvalidResponse: 'La respuesta no era válida.',
};

export function stateMessage(status: EltoqueStatus): Message {
  const { connection } = status;
  if (connection === null) return { tone: 'warn', title: 'Apagado', text: 'Este servidor no usa elTOQUE (RATE_PROVIDER). Las tasas manuales funcionan igual.' };
  const messages: Record<SyncState, Message> = {
    OK: { tone: 'ok', title: 'Conectado', text: 'La última sincronización funcionó.' },
    PENDING: { tone: 'warn', title: 'Sin sincronizar todavía', text: 'La primera sincronización empieza sola en unos segundos.' },
    NOT_CONFIGURED:
      connection.key === 'INVALID'
        ? { tone: 'bad', title: 'La clave guardada no se puede usar', text: 'El archivo no se puede leer o su contenido no tiene forma de clave. Revísalo en el servidor.' }
        : { tone: 'warn', title: 'Sin configurar', text: 'Falta la clave en el servidor.' },
    AUTH_REJECTED: { tone: 'bad', title: 'Clave rechazada', text: 'La clave venció o no es correcta. Las peticiones automáticas están paradas.' },
    RATE_LIMITED: { tone: 'warn', title: 'En espera', text: 'elTOQUE pidió esperar. Las tasas guardadas se siguen usando.' },
    NO_CONNECTION: { tone: 'bad', title: 'Sin respuesta', text: `elTOQUE no responde. Seguimos intentando cada ${duration(connection.intervalSeconds)}.` },
    INVALID_RESPONSE: { tone: 'bad', title: 'Respuesta no válida', text: 'elTOQUE respondió algo que no se puede usar. Las tasas guardadas no cambiaron.' },
    CLOCK_SKEW: { tone: 'bad', title: 'Revisa el reloj del servidor', text: 'La respuesta de elTOQUE tiene una hora futura para este servidor. No se guardó.' },
  };
  return messages[connection.state];
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

export function resultMessage(action: 'test' | 'sync', result: ActionResult): Message {
  const wait = duration(result.retryInSeconds ?? 60);
  switch (result.outcome) {
    case 'OK': {
      const rejected = (result.rejected ?? 0) === 0 ? '' : ` ${plural(result.rejected ?? 0, 'dato llegó dañado y se ignoró', 'datos llegaron dañados y se ignoraron')}.`;
      const tone = rejected === '' ? 'ok' : 'warn';
      if (action === 'test') return { tone, title: 'Conexión correcta.', text: `elTOQUE aceptó la clave y envió ${plural(result.rates ?? 0, 'tasa', 'tasas')}. Las publicadas no cambiaron.${rejected}` };
      const { changes = [], discovered = [], unpublished = [] } = result.applied ?? {};
      const news = [
        ...changes.map((change) => `${change.code}: ${value(change.from)} → ${value(change.to)}`),
        ...(discovered.length > 0 ? [`Aparecen por primera vez: ${discovered.join(', ')}`] : []),
        ...(unpublished.length > 0 ? [`Ya no se publican: ${unpublished.join(', ')}`] : []),
      ];
      return { tone, title: `${plural(result.rates ?? 0, 'tasa al día', 'tasas al día')}.`, text: `${news.length === 0 ? 'Sin cambios.' : `${news.join('. ')}.`}${rejected}` };
    }
    case 'NOT_CONFIGURED':
      return { tone: 'warn', title: 'Falta la clave.', text: 'Guárdala en el servidor y prueba otra vez.' };
    case 'AUTH_REJECTED':
      return { tone: 'bad', title: 'Clave rechazada.', text: 'Pide una nueva y cámbiala en el servidor. Mientras tanto, puedes poner tasas a mano.' };
    case 'RATE_LIMITED':
      return { tone: 'warn', title: 'Límite alcanzado.', text: `Prueba otra vez en ${wait}.` };
    case 'NO_CONNECTION':
      return { tone: 'bad', title: 'Sin conexión.', text: 'elTOQUE no respondió. No es un problema de tu clave.' };
    case 'INVALID_RESPONSE':
      return { tone: 'bad', title: 'Respuesta no válida.', text: 'elTOQUE respondió algo que no se puede usar. No se cambió nada.' };
    case 'CLOCK_SKEW':
      return { tone: 'bad', title: 'Revisa el reloj del servidor.', text: 'La respuesta tiene una hora futura para este servidor. No se cambió nada.' };
    case 'WAIT':
      return { tone: 'warn', title: 'Espera un momento.', text: `Acabas de hacerlo. Puedes repetirlo en ${wait}.` };
    case 'DISABLED':
      return { tone: 'warn', title: 'elTOQUE está apagado.', text: 'Este servidor no usa elTOQUE (RATE_PROVIDER).' };
  }
}

/** What needs the owner's attention, most urgent first. */
export function pending(status: EltoqueStatus): readonly string[] {
  const { summary, instruments } = status;
  const list = (codes: readonly string[]): string => codes.join(', ');
  return [
    ...(summary.withoutRate.length > 0 ? [`Sin tasa: ${list(summary.withoutRate)}. Puedes poner una a mano.`] : []),
    ...(summary.fallbackInUse.length > 0 ? [`Usan tu tasa manual de respaldo: ${list(summary.fallbackInUse)}.`] : []),
    ...(summary.stale.length > 0 ? [`Con datos desactualizados de elTOQUE: ${list(summary.stale)}.`] : []),
    ...instruments.filter((instrument) => instrument.site === 'NEW').map((instrument) => `elTOQUE publica una moneda nueva: ${instrument.code}, ${instrument.name}. No es pública todavía.`),
    ...(summary.oldManualRates.length > 0 ? [`Tasas manuales puestas hace más de 30 días: ${list(summary.oldManualRates)}. Siguen en uso; comprueba si todavía valen.`] : []),
  ];
}
