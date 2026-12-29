'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { havanaDate } from '../../../i18n/havana-date';
import { ERROR, duration, named, value } from '../words';
import { CREATE_URL, MODE, STATUS_URL, createRequest, fallbackLabel, freshnessLabel, originLabel, outcomeOf, providerLabel, requestedCode, revokeRequest, revokeUrl, validityLabel, type RatesOutcome, type StatusView } from './logic';
import { leaveIfSignedOut } from '../session-expired';

const MESSAGES: Record<RatesOutcome, string> = {
  ok: 'Hecho.',
  unauthenticated: 'Inicia sesión de administración para ver esta información.',
  invalid: 'Los datos enviados no son válidos.',
  notFound: 'La tasa no existe o ya fue revocada.',
  error: 'No se pudo completar la solicitud. Inténtalo de nuevo.',
};

const when = (instant: string | null): string => {
  if (instant === null) return 'nunca';
  const { date, time } = havanaDate(instant);
  return `${date}, ${time}`;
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
  const codeInput = useRef<HTMLInputElement>(null);
  const valueInput = useRef<HTMLInputElement>(null);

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
        if (response.ok) {
          const { data } = (await response.json()) as { data: StatusView };
          setStatus(data);
          // Opened from a link of one currency: it is already written, and the next thing to write is its value.
          const code = requestedCode(window.location.search, data.rates);
          if (code !== null && codeInput.current?.value === '') {
            codeInput.current.value = code;
            requestAnimationFrame(() => valueInput.current?.focus());
          }
        } else {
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
            Proveedor: {providerLabel(status.provider)}
            {status.anyMock || status.provider?.simulated ? ' · datos simulados: las tasas automáticas son inventadas' : ''}
          </p>
          <p>
            Última respuesta correcta: {when(status.health.lastSuccessAt)} · Último fallo: {when(status.health.lastFailureAt)}
            {status.health.lastFailureCategory === null ? '' : ` (${named(ERROR[status.health.lastFailureCategory] ?? 'Error', status.provider?.simulated === true)})`} · Hora de La Habana
          </p>
          <table className="admin-rates__table">
            <thead>
              <tr>
                <th scope="col">Moneda</th>
                <th scope="col">CUP por unidad</th>
                <th scope="col">Antigüedad</th>
                <th scope="col">Actualidad</th>
                <th scope="col">Validez</th>
                <th scope="col">Origen</th>
                <th scope="col">Respaldo</th>
              </tr>
            </thead>
            <tbody>
              {status.rates.map((rate) => (
                <tr key={rate.code} data-code={rate.code}>
                  <th scope="row">{rate.code}</th>
                  <td data-label="CUP por unidad">{value(rate.cupPerUnit)}</td>
                  <td data-label="Antigüedad">{rate.ageSeconds === null ? '—' : duration(rate.ageSeconds)}</td>
                  <td data-label="Actualidad">{freshnessLabel(rate)}</td>
                  <td data-label="Validez">{validityLabel(rate)}</td>
                  <td data-label="Origen">{originLabel(rate)}</td>
                  <td data-label="Respaldo">{fallbackLabel(rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2 className="admin-rates__subtitle">Tasas manuales activas</h2>
          <ul className="admin-rates__list">
            {status.manualRates.map((rate) => (
              <li key={rate.id}>
                {rate.code} · {MODE[rate.mode] ?? rate.mode} · {rate.cupPerUnit} · {rate.reason}
                {rate.expiresAt === null ? ' · sin fecha de fin' : ` · hasta ${when(rate.expiresAt)}`}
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
        <input ref={codeInput} className="admin-rates__input" id="rate-code" name="code" type="text" required maxLength={8} />
        <label htmlFor="rate-mode">Modo</label>
        <select className="admin-rates__input" id="rate-mode" name="mode" required defaultValue="OVERRIDE">
          <option value="OVERRIDE">Prioritaria: se usa siempre</option>
          <option value="FALLBACK">Respaldo: si la automática falta o falla</option>
        </select>
        <label htmlFor="rate-value">CUP por unidad</label>
        <input ref={valueInput} className="admin-rates__input" id="rate-value" name="cupPerUnit" type="text" inputMode="decimal" required maxLength={16} />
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
