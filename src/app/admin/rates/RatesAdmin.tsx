'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CREATE_URL, STATUS_URL, createRequest, outcomeOf, revokeRequest, revokeUrl, type RatesOutcome, type StatusView } from './logic';
import { leaveIfSignedOut } from '../session-expired';

const MESSAGES: Record<RatesOutcome, string> = {
  ok: 'Hecho.',
  unauthenticated: 'Inicia sesión de administración para ver esta información.',
  invalid: 'Los datos enviados no son válidos.',
  notFound: 'La tasa no existe o ya fue revocada.',
  error: 'No se pudo completar la solicitud. Inténtalo de nuevo.',
};

/**
 * The admin rates client: it fetches the status from `/api/admin/rates` and mutates only through `/api/admin/rates/manual`
 * and its revoke route. Nothing administrative is rendered by the server; a non-2xx answer shows a fixed message, never the
 * response body.
 */
export function RatesAdmin() {
  const [status, setStatus] = useState<StatusView | null>(null);
  const [outcome, setOutcome] = useState<RatesOutcome | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(STATUS_URL, { credentials: 'same-origin', cache: 'no-store' });
      if (response.ok) setStatus(((await response.json()) as { data: StatusView }).data);
      else {
        setStatus(null);
        leaveIfSignedOut(response.status);
        setOutcome(outcomeOf(response.status));
      }
    } catch {
      setOutcome('error');
    }
  }, []);

  useEffect(() => {
    // Initial load: the fetch runs after mount and every state update happens after an await.
    const controller = new AbortController();
    fetch(STATUS_URL, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (response.ok) setStatus(((await response.json()) as { data: StatusView }).data);
        else {
          leaveIfSignedOut(response.status);
          setOutcome(outcomeOf(response.status));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setOutcome('error');
      });
    return () => controller.abort();
  }, []);

  async function create(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    try {
      const response = await fetch(
        CREATE_URL,
        createRequest({
          code: String(data.get('code') ?? ''),
          mode: String(data.get('mode') ?? ''),
          cupPerUnit: String(data.get('cupPerUnit') ?? ''),
          reason: String(data.get('reason') ?? ''),
          expiresAt: String(data.get('expiresAt') ?? ''),
        }),
      );
      leaveIfSignedOut(response.status);
      setOutcome(outcomeOf(response.status));
      if (response.ok) {
        form.reset();
        await load();
      }
    } catch {
      setOutcome('error');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string): Promise<void> {
    setBusy(true);
    try {
      const response = await fetch(revokeUrl(id), revokeRequest());
      leaveIfSignedOut(response.status);
      setOutcome(outcomeOf(response.status));
      await load();
    } catch {
      setOutcome('error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="admin-rates__panel">
      <p className="admin-rates__status" role="status" aria-live="polite">
        {outcome === null ? '' : MESSAGES[outcome]}
      </p>
      {status !== null && (
        <>
          <p>
            Proveedor: {status.provider === null ? 'ninguno (solo tasas manuales)' : `${status.provider.id} (${status.provider.kind})`}
            {status.anyMock ? ' · datos de prueba' : ''}
          </p>
          <p>
            Último éxito: {status.health.lastSuccessAt ?? '—'} · Último fallo: {status.health.lastFailureAt ?? '—'} ({status.health.lastFailureCategory ?? '—'})
          </p>
          <table className="admin-rates__table">
            <thead>
              <tr>
                <th>Código</th>
                <th>Estado</th>
                <th>Edad (s)</th>
                <th>Fuente</th>
                <th>CUP</th>
              </tr>
            </thead>
            <tbody>
              {status.rates.map((rate) => (
                <tr key={rate.code}>
                  <td>{rate.code}</td>
                  <td>{rate.status}</td>
                  <td>{rate.ageSeconds ?? '—'}</td>
                  <td>{rate.source ?? '—'}</td>
                  <td>{rate.cupPerUnit ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2 className="admin-rates__subtitle">Tasas manuales activas</h2>
          <ul className="admin-rates__list">
            {status.manualRates.map((rate) => (
              <li key={rate.id}>
                {rate.code} · {rate.mode} · {rate.cupPerUnit} · {rate.reason}
                <button className="admin-rates__button" type="button" onClick={() => void revoke(rate.id)} disabled={busy}>
                  Revocar
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <h2 className="admin-rates__subtitle">Nueva tasa manual</h2>
      <form className="admin-rates__form" onSubmit={(event) => void create(event)}>
        <label htmlFor="rate-code">Código</label>
        <input className="admin-rates__input" id="rate-code" name="code" type="text" required maxLength={8} />
        <label htmlFor="rate-mode">Modo</label>
        <select className="admin-rates__input" id="rate-mode" name="mode" required defaultValue="OVERRIDE">
          <option value="OVERRIDE">OVERRIDE</option>
          <option value="FALLBACK">FALLBACK</option>
        </select>
        <label htmlFor="rate-value">CUP por unidad</label>
        <input className="admin-rates__input" id="rate-value" name="cupPerUnit" type="text" inputMode="decimal" required maxLength={16} />
        <label htmlFor="rate-reason">Motivo</label>
        <input className="admin-rates__input" id="rate-reason" name="reason" type="text" required maxLength={500} />
        <label htmlFor="rate-expires">Vence (opcional)</label>
        <input className="admin-rates__input" id="rate-expires" name="expiresAt" type="datetime-local" aria-describedby="rate-expires-help" />
        <p id="rate-expires-help">Si lo dejas vacío, la tasa vale hasta que la revoques, sin importar su antigüedad.</p>
        <button className="admin-rates__button" type="submit" disabled={busy}>
          Crear
        </button>
      </form>
    </div>
  );
}
