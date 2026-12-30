/** Author: Roberto Martin — www.getconnection.us */
import type { LogEntry } from '../../server/admin/panel-service';
import { havanaDate } from '../../i18n/havana-date';
import { value } from './words';

/** How the log of the panel is told. Pure. */

const TEXT: Readonly<Record<string, string>> = {
  login: 'Inicio de sesión',
  login_failed: 'Intento de entrar fallido',
  logout: 'Cierre de sesión',
  sessions_close_others: 'Cerraste las otras sesiones',
  sessions_close_all: 'Sesiones cerradas al reiniciar o cambiar el acceso',
  rates_sync: 'Actualización de elTOQUE a mano',
  rates_sync_join: 'Actualización de elTOQUE a mano, unida a la automática',
};

export function activityText({ action, code, cupPerUnit, mode }: Omit<LogEntry, 'at' | 'position'>): string {
  const what = `${mode === 'FALLBACK' ? 'Respaldo' : 'Tasa manual'}${code === null ? '' : ` de ${code}`}${cupPerUnit === null ? '' : `: ${value(cupPerUnit)} CUP`}`;
  if (action === 'manual_rate_create') return what;
  if (action === 'manual_rate_revoke') return `${what}, quitad${mode === 'FALLBACK' ? 'o' : 'a'}`;
  if (action === 'instrument_show') return `${code ?? 'Una moneda'} se muestra en el sitio`;
  if (action === 'instrument_hide') return `${code ?? 'Una moneda'} dejó de mostrarse en el sitio`;
  // Advertising is off, but an installation may have entries from before.
  return Object.hasOwn(TEXT, action) ? (TEXT[action] as string) : /^(advertiser|ad_slot|campaign|creative)_/.test(action) ? 'Cambio de publicidad' : 'Otro cambio';
}

export const whenText = (at: string): string => {
  const { date, time } = havanaDate(at);
  return `${date}, ${time}`;
};
