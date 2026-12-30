/** Author: Roberto Martin — www.getconnection.us */
import type { EltoqueStatus } from '../../../server/admin/eltoque-service';
import type { SyncResult, SyncState } from '../../../server/rates/sync';
import { attributed, duration, named, originNote, value } from '../words';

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
export const manualRateUrl = (code: string): string => `/admin/rates?code=${encodeURIComponent(code)}`;
export const instrumentUrl = (code: string): string => `${BASE}/instruments/${encodeURIComponent(code)}`;

export const ago = (at: string | null, now: number): string => {
  if (at === null) return 'Nunca';
  const seconds = (now - Date.parse(at)) / 1000;
  return seconds < 5 ? 'Ahora mismo' : `Hace ${duration(seconds)}`;
};

export const KIND: Readonly<Record<string, string>> = { CURRENCY: 'Divisa', PAYMENT_METHOD: 'Forma de pago', CRYPTO: 'Criptomoneda', OTHER: 'Tipo desconocido' };
export const CALCULATION: Readonly<Record<string, string>> = { MEDIAN: 'Mediana', EMA: 'Promedio móvil' };
export const SITE: Readonly<Record<EltoqueStatus['instruments'][number]['site'], string>> = {
  SHOWN: 'Activa',
  HIDDEN: 'Desactivada',
  NEW: 'Nueva, sin activar',
  NOT_PUBLISHED: 'No publicada',
  REJECTED: 'Dato descartado',
  UNKNOWN: 'Publicación sin confirmar',
  NOT_USABLE: 'No se usa',
};

type Instrument = EltoqueStatus['instruments'][number];

/** Who says that it is not published, when that is not the real service. */
export const withdrawalNote = originNote;

/** Has it no automatic value now? */
export const isWithoutValue = ({ site }: Pick<Instrument, 'site'>): boolean => site === 'NOT_PUBLISHED' || site === 'REJECTED' || site === 'UNKNOWN';

/** The state of one currency on the site: what is known about it, who said it and since when. */
export function siteText(instrument: Instrument, simulated: boolean, now: number): string {
  const { site, origin, rejection, unpublishedAt } = instrument;
  const since = (at: string | null): string => (at === null ? '' : `, ${ago(at, now).toLowerCase()}`);
  const hidden = isWithoutValue(instrument) && instrument.hidden ? ' y oculta' : '';
  if (site === 'REJECTED') return `${SITE.REJECTED}${originNote(origin, simulated)}${hidden}${since(rejection?.at ?? null)}. Llegó dañado o repetido`;
  if (site === 'NOT_PUBLISHED') return `${SITE.NOT_PUBLISHED}${originNote(origin, simulated)}${hidden}${unpublishedAt === null ? '' : `, desde ${ago(unpublishedAt, now).toLowerCase()}`}`;
  // It keeps an earlier value.
  return `${SITE[site]}${hidden}${rejection === null ? '' : `. Su último dato${originNote(rejection.origin, simulated)} llegó dañado o repetido y se descartó${since(rejection.at)}`}`;
}

/** Whose values the table shows, by the origin of each. */
export function sourceSummary(instruments: readonly Pick<Instrument, 'site' | 'valueOrigin'>[]): { readonly real: boolean; readonly text: string } {
  const origins = new Set(instruments.filter((instrument) => !isWithoutValue(instrument)).map((instrument) => instrument.valueOrigin));
  const real = origins.has('PROVIDER');
  const simulated = origins.has('SIMULATION');
  const text = [
    ...(simulated ? [real || origins.has('UNKNOWN') ? 'Lo marcado como simulado es inventado, no de elTOQUE.' : 'Fuente: simulación. Son valores inventados, no tasas de elTOQUE.'] : []),
    ...(origins.has('UNKNOWN') ? ['De lo marcado como sin confirmar no consta si es real o de una simulación.'] : []),
  ].join(' ');
  return { real, text };
}

export function stateMessage(status: EltoqueStatus): Message {
  const { connection } = status;
  if (connection === null) return { tone: 'warn', title: 'Apagado', text: 'Este servidor no usa elTOQUE (RATE_PROVIDER). Las tasas manuales funcionan igual.' };
  const messages: Record<SyncState, Message> = {
    OK: { tone: 'ok', title: 'Conectado', text: 'elTOQUE respondió bien la última vez. La antigüedad de cada tasa se ve en el sitio.' },
    PENDING: { tone: 'warn', title: 'Pendiente de sincronizar', text: 'La sincronización empieza sola en unos segundos.' },
    INTERRUPTED: { tone: 'bad', title: 'Sincronización sin terminar', text: 'La última se interrumpió o no se pudo guardar. Las tasas guardadas se usan solo como último dato conocido. Se intentará otra vez sola.' },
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
  const message = messages[connection.state];
  return { ...message, title: attributed(message.title, connection.stateOrigin), text: attributed(message.text, connection.stateOrigin) };
}

const inSimulation = (message: Message, simulated: boolean): Message => ({ ...message, title: named(message.title, simulated), text: named(message.text, simulated) });

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** `site` is the state of the whole site after the action; it is never mixed with the counts of the answer. */
export function resultMessage(action: 'test' | 'sync', result: ActionResult, site: { readonly published: number; readonly simulated: boolean }): Message {
  const message = inSimulation(outcomeMessage(action, result, site.published), site.simulated);
  return result.recorded ? message : { ...message, tone: 'bad', text: `${message.text} Además, el servidor no pudo guardar este resultado: revisa el disco y la base de datos.` };
}

function outcomeMessage(action: 'test' | 'sync', result: ActionResult, published: number): Message {
  const wait = duration(result.retryInSeconds ?? 60);
  switch (result.outcome) {
    case 'OK': {
      const repeated = result.repeated ?? 0;
      const damaged = (result.rejected ?? 0) - repeated;
      const rejected = [
        damaged === 0 ? '' : ` ${plural(damaged, 'dato llegó dañado y se ignoró', 'datos llegaron dañados y se ignoraron')}.`,
        repeated === 0 ? '' : ` ${repeated} datos llegaron con la moneda repetida y se descartaron todos.`,
      ].join('');
      const tone = rejected === '' ? 'ok' : 'warn';
      const accepted = result.rates ?? 0;
      const counts = `En esta respuesta: ${plural(result.received ?? 0, 'dato recibido', 'datos recibidos')}, ${plural(accepted, 'tasa aceptada', 'tasas aceptadas')}.`;
      if (action === 'test') return { tone, title: 'Conexión correcta.', text: `elTOQUE aceptó la clave. ${counts}${rejected} Es una prueba: no se guardó ni se publicó nada.` };
      const { changes = [], discovered = [], unpublished = [] } = result.applied ?? {};
      const news = [
        ...changes.map((change) => `${change.code}: ${value(change.from)} → ${value(change.to)}`),
        ...(discovered.length > 0 ? [`Aparecen por primera vez: ${discovered.join(', ')}`] : []),
        ...(unpublished.length > 0 ? [`Ya no se publican: ${unpublished.join(', ')}`] : []),
      ];
      const total = published === 0 ? 'Ahora el sitio no muestra ninguna tasa vigente de elTOQUE: están vencidas, ocultas, sin activar o manda una tasa manual.' : `En total, el sitio muestra ahora ${plural(published, 'tasa vigente', 'tasas vigentes')} de elTOQUE, de esta respuesta o de anteriores.`;
      return {
        tone: published === 0 ? 'warn' : tone,
        title: 'Sincronización terminada.',
        text: `${counts}${rejected} ${news.length === 0 ? 'Ningún valor cambió.' : `${news.join('. ')}.`} ${total}`,
      };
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

export interface PendingItem {
  readonly text: string;
  /** Where it is solved. */
  readonly screen: 'rates' | 'eltoque';
}

/** What needs the owner's attention about the rates, most urgent first. */
export function pendingItems(status: EltoqueStatus): readonly PendingItem[] {
  const { summary, instruments, simulated } = status;
  const list = (codes: readonly string[]): string => codes.join(', ');
  const rates = (codes: readonly string[], text: string): readonly PendingItem[] => (codes.length === 0 ? [] : [{ text, screen: 'rates' }]);
  return [
    ...rates(summary.withoutRate, `Sin tasa: ${list(summary.withoutRate)}. Puedes poner una a mano.`),
    ...rates(summary.fallbackInUse, `Usan tu tasa manual de respaldo: ${list(summary.fallbackInUse)}.`),
    ...rates(summary.stale, `${named('Con datos desactualizados de elTOQUE', simulated)}: ${list(summary.stale)}.`),
    // Named by who announced it, which may not be what is configured now.
    ...instruments
      .filter((instrument) => instrument.site === 'NEW')
      .map((instrument): PendingItem => ({ text: `${attributed('elTOQUE publica una moneda nueva', instrument.origin)}: ${instrument.code}, ${instrument.name}. No es pública todavía.`, screen: 'eltoque' })),
    ...rates(summary.oldManualRates, `Tasas manuales puestas hace más de 30 días: ${list(summary.oldManualRates)}. Siguen en uso; comprueba si todavía valen.`),
  ];
}

export const pending = (status: EltoqueStatus): readonly string[] => pendingItems(status).map((item) => item.text);
