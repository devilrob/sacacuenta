'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useState, type FormEvent } from 'react';
import { loginRequest, logoutRequest, outcomeOf, type LoginOutcome } from './logic';

const MESSAGES: Record<LoginOutcome, string> = {
  signedIn: 'Sesión de administración iniciada.',
  signedOut: 'Sesión de administración cerrada.',
  invalid: 'Usuario o contraseña incorrectos.',
  limited: 'Demasiados intentos. Espera antes de volver a intentarlo.',
  error: 'No se pudo completar la solicitud. Inténtalo de nuevo.',
};

/** The login/logout form. Credentials are sent once as JSON and never stored, logged or echoed by the page. */
export function LoginForm() {
  const [outcome, setOutcome] = useState<LoginOutcome | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    try {
      const response = await fetch('/api/admin/session', loginRequest(String(data.get('username') ?? ''), String(data.get('password') ?? '')));
      setOutcome(outcomeOf('login', response.status));
    } catch {
      setOutcome('error');
    } finally {
      form.reset();
      setBusy(false);
    }
  }

  async function signOut(): Promise<void> {
    setBusy(true);
    try {
      const response = await fetch('/api/admin/session', logoutRequest());
      setOutcome(outcomeOf('logout', response.status));
    } catch {
      setOutcome('error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="admin-login__panel">
      <form className="admin-login__form" onSubmit={submit} autoComplete="on">
        <label className="admin-login__label" htmlFor="admin-username">
          Usuario
        </label>
        <input className="admin-login__input" id="admin-username" name="username" type="text" autoComplete="username" required maxLength={256} />
        <label className="admin-login__label" htmlFor="admin-password">
          Contraseña
        </label>
        <input className="admin-login__input" id="admin-password" name="password" type="password" autoComplete="current-password" required maxLength={1024} />
        <button className="admin-login__button" type="submit" disabled={busy}>
          Entrar
        </button>
      </form>
      <button className="admin-login__button admin-login__button--secondary" type="button" onClick={signOut} disabled={busy}>
        Cerrar sesión
      </button>
      <p className="admin-login__status" role="status" aria-live="polite">
        {outcome === null ? '' : MESSAGES[outcome]}
      </p>
    </div>
  );
}
