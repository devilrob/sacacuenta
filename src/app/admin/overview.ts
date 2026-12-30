/** Author: Roberto Martin — www.getconnection.us */
import type { Overview } from '../../server/admin/panel-service';
import { ago, pendingItems, stateMessage } from './eltoque/logic';
import { count } from './metrics/logic';
import { backupText, systemWarnings } from './system/logic';

/** What Resumen says. Every warning comes from the same function as the screen it leads to, so the two cannot disagree. Pure. */

/** From here on it is no longer somebody who mistyped a password. */
export const MANY_FAILED_LOGINS = 5;

export interface Warning {
  readonly tone: 'warn' | 'bad';
  readonly text: string;
  readonly href: string;
  readonly action: string;
}

export function warnings({ eltoque, system, failedLogins24h }: Overview): readonly Warning[] {
  const state = stateMessage(eltoque);
  // `connection` is null when the server does not use elTOQUE, and a synchronization about to start solves itself: neither needs anybody.
  const waiting = eltoque.connection === null || eltoque.connection.state === 'PENDING' || state.tone === 'ok';
  return [
    ...systemWarnings(system).map((item): Warning => ({ ...item, href: '/admin/system', action: 'Ver Sistema' })),
    ...(waiting ? [] : [{ tone: state.tone as 'warn' | 'bad', text: `elTOQUE: ${state.title.charAt(0).toLowerCase()}${state.title.slice(1)}. ${state.text}`, href: '/admin/eltoque', action: 'Revisar elTOQUE' }]),
    ...pendingItems(eltoque).map((item): Warning => ({ tone: 'warn', text: item.text, ...(item.screen === 'rates' ? { href: '/admin/rates', action: 'Ver Tasas' } : { href: '/admin/eltoque', action: 'Decidir' }) })),
    ...(failedLogins24h < MANY_FAILED_LOGINS ? [] : [{ tone: 'warn' as const, text: `${count(failedLogins24h)} intentos de entrar fallidos en 24 horas.`, href: '/admin/security', action: 'Ver Seguridad' }]),
  ];
}

export function facts({ eltoque, system, usage }: Overview, now: number): readonly { readonly name: string; readonly value: string; readonly more: string }[] {
  const { connection, summary } = eltoque;
  const copies = backupText(system.backup);
  const healthy = systemWarnings({ ...system, backup: { state: 'VERIFIED', verifiedAt: null, bytes: null, failedAt: null, overdue: false } }).length === 0;
  return [
    { name: eltoque.simulated ? 'elTOQUE simulado' : 'elTOQUE', value: stateMessage(eltoque).title, more: connection === null ? 'Solo tasas manuales' : `Última sincronización: ${ago(connection.lastSuccessAt, now).toLowerCase()}` },
    { name: 'Monedas con tasa', value: `${summary.priced} de ${summary.offered}`, more: summary.fallbackInUse.length === 0 ? 'Respaldo sin usar' : `Respaldo en uso: ${summary.fallbackInUse.join(', ')}` },
    { name: 'Sistema', value: healthy ? 'Correcto' : 'Con problemas', more: copies.title },
    usage.enough
      ? { name: 'Uso de «Mis productos», 30 días', value: `${count(usage.browsers.active30d)} navegadores`, more: `${count(usage.calculations.total)} cálculos de productos` }
      : { name: 'Uso de «Mis productos», 30 días', value: 'Sin cifras', more: 'Menos de 5 navegadores' },
  ];
}
