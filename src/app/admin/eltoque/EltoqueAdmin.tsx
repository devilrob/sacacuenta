'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useCallback, useEffect, useState } from 'react';
import { leaveIfSignedOut } from '../session-expired';
import { CALCULATION, KIND, SITE, STATUS_URL, actionUrl, ago, instrumentUrl, manualRateUrl, pending, postRequest, resultMessage, stateMessage, withdrawalNote, type ActionResult, type EltoqueStatus, type Message } from './logic';
import { ERROR, duration, named, value } from '../words';

const FAILED: Message = { tone: 'bad', title: 'No se pudo completar.', text: 'Inténtalo de nuevo.' };
const REFRESH_MS = 15_000;

/** Reads and changes everything through the guarded `/api/admin/eltoque/**`; an error answer shows a fixed text, never its body. */
export function EltoqueAdmin() {
  const [status, setStatus] = useState<EltoqueStatus | null>(null);
  const [now, setNow] = useState(0);
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const show = useCallback((next: EltoqueStatus): void => {
    setStatus(next);
    setNow(Date.now());
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const response = await fetch(STATUS_URL, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
        leaveIfSignedOut(response.status);
        if (response.ok) show(((await response.json()) as { data: EltoqueStatus }).data);
        else setMessage(FAILED);
      } catch {
        if (!controller.signal.aborted) setMessage(FAILED);
      }
    };
    void load();
    // Keeps ages and state current while the page is being looked at.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [show]);

  async function send<T extends { status: EltoqueStatus }>(id: string, url: string, body: Readonly<Record<string, unknown>>, done: (data: T) => Message): Promise<void> {
    setBusy(id);
    setMessage(null);
    try {
      const response = await fetch(url, postRequest(body));
      leaveIfSignedOut(response.status);
      if (!response.ok) throw new Error('refused');
      const { data } = (await response.json()) as { data: T };
      show(data.status);
      setMessage(done(data));
    } catch {
      setMessage(FAILED);
    } finally {
      setBusy(null);
    }
  }

  const act = (action: 'test' | 'sync'): Promise<void> => send<{ status: EltoqueStatus; result: ActionResult }>(action, actionUrl(action), {}, (data) => resultMessage(action, data.result, { published: data.status.summary.publishedFromProvider, simulated: data.status.simulated }));
  const setVisible = (code: string, visible: boolean): Promise<void> =>
    send(code, instrumentUrl(code), { visible }, () => ({ tone: 'ok', title: visible ? `${code} ya se muestra en el sitio.` : `${code} ya no se muestra en el sitio.`, text: visible ? '' : 'Los productos que ya la usan conservan su tasa.' }));

  if (status === null) {
    return (
      <p role="status">{message === null ? 'Cargando…' : `${message.title} ${message.text}`}</p>
    );
  }

  const { connection, summary, instruments, recentErrors, simulated } = status;
  const name = named('elTOQUE', simulated);
  /** Left from a demonstration on a server that now asks the real service. */
  const leftovers = simulated ? [] : instruments.filter((instrument) => instrument.isMock || instrument.origin === 'SIMULATION').map((instrument) => instrument.code);
  /** Stored before the origin was recorded. The next synchronization settles it. */
  const unverified = instruments.filter((instrument) => instrument.origin === 'UNKNOWN').map((instrument) => instrument.code);
  const state = stateMessage(status);
  const crypto = instruments.filter((instrument) => instrument.site === 'NOT_USABLE');
  const todo = pending(status);
  const next = connection?.nextSyncAt == null ? 'Parada' : Date.parse(connection.nextSyncAt) - now < 5000 ? 'En unos segundos' : `En ${duration((Date.parse(connection.nextSyncAt) - now) / 1000)}`;

  return (
    <>
      {simulated ? (
        <p className="eltoque__note eltoque__note--warn" role="note" data-testid="simulated">
          <strong>Simulación.</strong> Las tasas de elTOQUE en este servidor son inventadas. No vienen del servicio real y no sirven para calcular precios.
        </p>
      ) : null}
      {leftovers.length === 0 ? null : (
        <p className="eltoque__note eltoque__note--warn" role="note" data-testid="leftovers">
          <strong>Quedan datos inventados</strong> de una simulación anterior: {leftovers.join(', ')}. No vienen de elTOQUE.
        </p>
      )}
      {unverified.length === 0 ? null : (
        <p className="eltoque__note eltoque__note--warn" role="note" data-testid="unverified">
          <strong>Datos de origen sin confirmar:</strong> {unverified.join(', ')}. Se guardaron antes de anotar si eran reales o simulados. Se corrige con la próxima sincronización.
        </p>
      )}
      {connection === null ? null : (
        <div className="eltoque__actions">
          <button type="button" disabled={busy !== null} aria-busy={busy === 'test'} onClick={() => void act('test')}>
            Probar conexión
          </button>
          <button type="button" className="eltoque__main" disabled={busy !== null} aria-busy={busy === 'sync'} onClick={() => void act('sync')}>
            Actualizar ahora
          </button>
        </div>
      )}

      <div role="status" aria-live="polite">
        {busy === 'test' || busy === 'sync' ? <p className="eltoque__note">Preguntando a {name}…</p> : null}
        {message === null ? null : (
          <p className={`eltoque__note eltoque__note--${message.tone}`} data-testid="result">
            <strong>{message.title}</strong> {message.text}
          </p>
        )}
      </div>

      <p className={`eltoque__note eltoque__note--${state.tone}`} data-testid="state">
        <strong>{state.title}.</strong> {state.text}
      </p>

      <div className="eltoque__panels">
        <section>
          <h2>Conexión</h2>
          <dl>
            <div><dt>Versión de la API</dt><dd>v2</dd></div>
            <div><dt>Clave</dt><dd>{connection === null ? '—' : connection.key === 'CONFIGURED' ? 'Configurada en el servidor' : connection.key === 'INVALID' ? 'No se puede usar' : 'No configurada'}</dd></div>
            <div><dt>Última sincronización correcta</dt><dd>{ago(connection?.lastSuccessAt ?? null, now)}</dd></div>
            <div><dt>Próxima</dt><dd>{connection === null ? '—' : next}</dd></div>
            <div><dt>Se actualiza</dt><dd>{connection === null ? '—' : `Cada ${duration(connection.intervalSeconds)}`}</dd></div>
            <div><dt>Monedas con tasa</dt><dd>{`${summary.priced} de ${summary.offered}`}</dd></div>
            <div><dt>Respaldo manual en uso</dt><dd>{summary.fallbackInUse.join(', ') || 'No'}</dd></div>
          </dl>
        </section>
        <section>
          <h2>Límite de peticiones</h2>
          <dl>
            <div><dt>Límite informado</dt><dd>{connection?.quota?.limit ?? 'Sin datos'}</dd></div>
            <div><dt>Quedan</dt><dd>{connection?.quota?.remaining ?? '—'}</dd></div>
            <div><dt>Leído</dt><dd>{connection?.quota == null ? '—' : ago(connection.quota.readAt, now)}</dd></div>
          </dl>
          <p className="eltoque__muted">Son los números que envía {name} en cada respuesta.</p>
          <h2>Errores recientes</h2>
          {recentErrors.length === 0 ? (
            <p className="eltoque__muted">Ninguno.</p>
          ) : (
            <dl>
              {recentErrors.map((error) => (
                <div key={error.at}><dt>{named(ERROR[error.category ?? ''] ?? 'Error', simulated)}</dt><dd>{ago(error.at, now)}</dd></div>
              ))}
            </dl>
          )}
        </section>
      </div>

      <section>
        <h2>Por atender</h2>
        {todo.length === 0 ? (
          <p className="eltoque__muted">Nada pendiente.</p>
        ) : (
          <>
            <ul>{todo.map((item) => <li key={item}>{item}</li>)}</ul>
            <p><a href="/admin/rates">Ir a las tasas manuales</a></p>
          </>
        )}
      </section>

      {instruments.length === 0 ? null : (
        <section>
          <h2>Lo que publica {name}</h2>
          <table className="eltoque__table">
            <thead>
              <tr>
                <th scope="col">Moneda</th>
                <th scope="col">Tipo</th>
                <th scope="col">CUP por unidad</th>
                <th scope="col">Cálculo</th>
                <th scope="col">En el sitio</th>
                <th scope="col"><span className="eltoque__sr">Acciones</span></th>
              </tr>
            </thead>
            <tbody>
              {instruments.filter((instrument) => instrument.site !== 'NOT_USABLE').map((instrument) => {
                const on = instrument.site === 'SHOWN';
                const gone = instrument.site === 'NOT_PUBLISHED';
                return (
                  <tr key={instrument.code} data-code={instrument.code}>
                    <th scope="row">{instrument.code}{instrument.name === instrument.code ? null : <span className="eltoque__muted"> {instrument.name}</span>}</th>
                    <td data-label="Tipo">{KIND[instrument.kind ?? ''] ?? '—'}</td>
                    <td data-label="CUP por unidad">
                      {gone ? (instrument.cupPerUnit === null ? '—' : `— (último: ${value(instrument.cupPerUnit)})`) : value(instrument.cupPerUnit)}
                      {instrument.isMock ? <span className="eltoque__muted"> simulado</span> : null}
                    </td>
                    <td data-label="Cálculo">{gone ? '—' : (CALCULATION[instrument.calculation ?? ''] ?? 'Sin indicar')}</td>
                    <td data-label="En el sitio">{SITE[instrument.site]}{gone ? withdrawalNote(instrument.origin) : ''}{gone && instrument.hidden ? ' y oculta' : ''}{instrument.unpublishedAt === null ? null : <span className="eltoque__muted">, desde {ago(instrument.unpublishedAt, now).toLowerCase()}</span>}</td>
                    <td>
                      {gone ? <a href={manualRateUrl(instrument.code)} aria-label={`Poner tasa manual de ${instrument.code}`}>Tasa manual</a> : null}
                      {gone && !instrument.hidden ? null : (
                        <button type="button" disabled={busy !== null} aria-label={`${on ? 'Desactivar' : 'Activar'} ${instrument.code}`} onClick={() => void setVisible(instrument.code, !on)}>
                          {on ? 'Desactivar' : 'Activar'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {crypto.length === 0 ? null : <p className="eltoque__muted">También llegan {crypto.map((instrument) => instrument.code).join(', ')}. No se muestran ni se usan en los cálculos.</p>}
          {simulated ? (
            <p className="eltoque__muted">Fuente: simulación. Son valores inventados, no tasas de elTOQUE.</p>
          ) : (
            <p className="eltoque__muted">Fuente: <a href="https://eltoque.com/tasas-de-cambio-cuba" rel="noreferrer">elTOQUE</a>. Tasas referenciales del mercado informal, sin modificar.{leftovers.length === 0 ? '' : ' Lo marcado como simulado es inventado.'}</p>
          )}
        </section>
      )}

      <section>
        <h2>{connection?.key === 'CONFIGURED' ? 'Cambiar la clave' : 'Cómo configurarlo'}</h2>
        <ol>
          <li>Pide a elTOQUE una clave para esta instalación. No uses la de otra persona.</li>
          <li>Guárdala en el archivo protegido del servidor. Nunca se escribe ni se muestra en esta página.</li>
          <li>{connection?.keySource === 'env' ? 'La clave está en una variable del servidor: reinicia la aplicación para cambiarla.' : 'Pulsa «Probar conexión». No hace falta reiniciar.'}</li>
        </ol>
      </section>
    </>
  );
}
