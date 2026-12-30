/** Author: Roberto Martin — www.getconnection.us */
import type { SecondStep } from '../../../server/config';
import { isProblem, messageFor } from './logic';

/**
 * A plain HTML form, on purpose without client JavaScript: it behaves the same before hydration, after it and with scripts disabled.
 * `method="post"` is what keeps the credentials out of the address. The code of the second step travels with them, so there is never a session half open.
 */
export function LoginForm({ status, secondStep = 'OFF' }: { status?: unknown; secondStep?: SecondStep['state'] }) {
  if (secondStep === 'MISSING') {
    return (
      <div className="notice notice--warn" role="note">
        <p className="notice__message">
          <strong>Falta configurar el segundo paso.</strong> Hasta entonces nadie puede entrar aquí. El resto del sitio funciona.
        </p>
        <p className="notice__message">Se configura en el servidor: la guía de operación explica cómo.</p>
      </div>
    );
  }
  const message = messageFor(status, secondStep);
  return (
    <>
      <div role="status">{message === '' ? null : <p className={`notice${isProblem(status) ? ' notice--bad' : ''}`}>{message}</p>}</div>
      <form className="panel" method="post" action="/api/admin/session" autoComplete="on">
        <div className="field">
          <label className="field__label" htmlFor="admin-username">
            Usuario
          </label>
          <input className="input" id="admin-username" name="username" type="text" autoComplete="username" autoCapitalize="none" required maxLength={256} />
        </div>
        <div className="field">
          <label className="field__label" htmlFor="admin-password">
            Contraseña
          </label>
          <input className="input" id="admin-password" name="password" type="password" autoComplete="current-password" required maxLength={1024} />
        </div>
        {secondStep === 'ON' ? (
          <div className="field">
            <label className="field__label" htmlFor="admin-code">
              Código de tu aplicación de autenticación
            </label>
            <input className="input" id="admin-code" name="code" type="text" inputMode="numeric" autoComplete="one-time-code" required maxLength={32} />
          </div>
        ) : null}
        <button className="button button--main button--wide" type="submit">
          Entrar
        </button>
      </form>
    </>
  );
}
