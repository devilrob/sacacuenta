/** Author: Roberto Martin — www.getconnection.us */
import { messageFor } from './logic';

/**
 * A plain HTML form, on purpose without client JavaScript: it behaves the same before hydration, after it and with scripts disabled.
 * `method="post"` is what keeps the credentials out of the address.
 */
export function LoginForm({ status }: { status?: unknown }) {
  return (
    <div className="admin-login__panel">
      <form className="admin-login__form" method="post" action="/api/admin/session" autoComplete="on">
        <label className="admin-login__label" htmlFor="admin-username">
          Usuario
        </label>
        <input className="admin-login__input" id="admin-username" name="username" type="text" autoComplete="username" required maxLength={256} />
        <label className="admin-login__label" htmlFor="admin-password">
          Contraseña
        </label>
        <input className="admin-login__input" id="admin-password" name="password" type="password" autoComplete="current-password" required maxLength={1024} />
        <button className="admin-login__button" type="submit">
          Entrar
        </button>
      </form>
      <p className="admin-login__status" role="status">
        {messageFor(status)}
      </p>
    </div>
  );
}
