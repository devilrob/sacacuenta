/** Author: Roberto Martin — www.getconnection.us */
import type { LoginStatus } from '../../../server/admin/session-form';

const MESSAGES: Record<LoginStatus, string> = {
  invalid: 'Usuario o contraseña incorrectos.',
  limited: 'Demasiados intentos. Espera antes de volver a intentarlo.',
  error: 'No se pudo completar la solicitud. Inténtalo de nuevo.',
  expired: 'Tu sesión terminó. Vuelve a entrar.',
  'signed-out': 'Sesión de administración cerrada.',
};

/** The fixed text for a known `?status=`; an unknown value shows nothing, so an address can never put words on this page. */
export function messageFor(status: unknown): string {
  return typeof status === 'string' && Object.hasOwn(MESSAGES, status) ? MESSAGES[status as LoginStatus] : '';
}
