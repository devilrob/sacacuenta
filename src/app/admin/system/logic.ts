/** Author: Roberto Martin — www.getconnection.us */
import type { SystemStatus } from '../../../server/admin/panel-service';
import { whenText } from '../activity';
import type { Tone } from '../eltoque/logic';
import { duration } from '../words';

/** What Sistema says, and what Resumen warns about it. Pure. */

export type { SystemStatus };

/** Below this the server is about to be unable to store anything. */
const LOW_SPACE_BYTES = 1_000_000_000;

export function bytes(count: number | null): string {
  if (count === null) return 'No se pudo medir';
  const [amount, unit] = count >= 1e9 ? [count / 1e9, 'GB'] : count >= 1e6 ? [count / 1e6, 'MB'] : [count / 1e3, 'kB'];
  return `${amount.toLocaleString('es', { maximumFractionDigits: amount < 10 ? 1 : 0 })} ${unit}`;
}

export interface BackupText {
  readonly tone: Tone;
  readonly title: string;
  readonly text: string;
}

/** The three states are told apart: verified, failed, and not known. "Not known" never says that there are no backups. */
export function backupText({ state, verifiedAt, failedAt, overdue }: SystemStatus['backup']): BackupText {
  const last = verifiedAt === null ? 'No consta ninguna copia comprobada.' : `La última copia comprobada es del ${whenText(verifiedAt)}.`;
  if (state === 'FAILED') return { tone: 'bad', title: 'La última copia falló', text: `Falló el ${whenText(failedAt as string)}. ${last} Revísalo en el servidor.` };
  if (state === 'UNKNOWN') return { tone: 'warn', title: 'Sin datos de copias', text: 'El servidor todavía no ha dejado constancia de ninguna copia, buena o fallida. No significa que no existan.' };
  if (overdue) return { tone: 'warn', title: 'Copia atrasada', text: `${last} Hace más de 48 horas.` };
  return { tone: 'ok', title: 'Copia comprobada', text: last };
}

/** What is wrong with the installation now, most urgent first. */
export function systemWarnings({ checks, storage, backup }: Pick<SystemStatus, 'checks' | 'storage' | 'backup'>): readonly { readonly tone: 'warn' | 'bad'; readonly text: string }[] {
  const copies = backupText(backup);
  return [
    ...(checks.dataDir ? [] : [{ tone: 'bad' as const, text: 'La aplicación no puede escribir en su carpeta de datos.' }]),
    ...(checks.database ? [] : [{ tone: 'bad' as const, text: 'La base de datos no responde bien.' }]),
    ...(checks.migrations ? [] : [{ tone: 'bad' as const, text: 'La estructura de datos no está al día.' }]),
    ...(storage.freeBytes !== null && storage.freeBytes < LOW_SPACE_BYTES ? [{ tone: 'bad' as const, text: `Queda poco espacio en el disco: ${bytes(storage.freeBytes)}.` }] : []),
    ...(copies.tone === 'ok' ? [] : [{ tone: copies.tone, text: `${copies.title}. ${copies.text}` }]),
  ];
}

export const intervalText = (seconds: number | null): string => (seconds === null ? 'No usa elTOQUE' : `Cada ${duration(seconds)}`);
