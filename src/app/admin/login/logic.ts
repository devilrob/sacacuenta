/** Author: Roberto Martin — www.getconnection.us */
import type { SecondStep } from '../../../server/config';
import type { LoginStatus } from '../../../server/admin/session-form';

const MESSAGES: Record<LoginStatus, string> = {
  invalid: 'Usuario o contraseña incorrectos.',
  limited: 'Demasiados intentos. Espera antes de volver a intentarlo.',
  error: 'No se pudo completar la solicitud. Inténtalo de nuevo.',
  expired: 'Tu sesión terminó. Vuelve a entrar.',
  'signed-out': 'Sesión de administración cerrada.',
};

/** With a second step the answer does not say which of the three was wrong. */
const INVALID_WITH_CODE = 'El usuario, la contraseña o el código no son correctos. Cada código sirve una sola vez.';

/** The fixed text for a known `?status=`; an unknown value shows nothing, so an address can never put words on this page. */
export function messageFor(status: unknown, secondStep: SecondStep['state'] = 'OFF'): string {
  if (status === 'invalid' && secondStep === 'ON') return INVALID_WITH_CODE;
  return typeof status === 'string' && Object.hasOwn(MESSAGES, status) ? MESSAGES[status as LoginStatus] : '';
}

export const isProblem = (status: unknown): boolean => status === 'invalid' || status === 'limited' || status === 'error';
