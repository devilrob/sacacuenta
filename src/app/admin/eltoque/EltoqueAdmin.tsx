'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useState } from 'react';
import { List, Outdated, Panel, Waiting } from '../parts';
import { sendChange, usePanelData } from '../use-panel-data';
import { CALCULATION, KIND, STATUS_URL, actionUrl, ago, instrumentUrl, isWithoutValue, manualRateUrl, pending, resultMessage, siteText, sourceSummary, stateMessage, type ActionResult, type EltoqueStatus, type Message } from './logic';
import { duration, errorText, named, originNote, value } from '../words';

const FAILED: Message = { tone: 'bad', title: 'No se pudo completar.', text: 'Inténtalo de nuevo.' };
const REFRESH_MS = 15_000;

/** Reads and changes everything through the guarded `/api/admin/eltoque/**`; an error answer shows a fixed text, never its body. */
export function EltoqueAdmin() {
  // Read again now and then, so that ages and state stay current while the page is being looked at.
  const { data: status, readAt: now, failed, show, reload } = usePanelData<EltoqueStatus>(STATUS_URL, REFRESH_MS);
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function send<T extends { status: EltoqueStatus }>(id: string, url: string, body: Readonly<Record<string, unknown>>, done: (data: T) => Message): Promise<void> {
    setBusy(id);
    setMessage(null);
    try {
      const data = await sendChange<T>(url, body);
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

  if (status === null) return <Waiting failed={failed} retry={reload} />;

  const { connection, summary, instruments, recentErrors, simulated } = status;
  const name = named('elTOQUE', simulated);
  /** Left from a demonstration on a server that now asks the real service. */
  const leftovers = simulated ? [] : instruments.filter((instrument) => instrument.isMock || instrument.origin === 'SIMULATION').map((instrument) => instrument.code);
  /** Stored before the origin was recorded. The next complete synchronization settles it. */
  const unverified = instruments.filter((instrument) => instrument.origin === 'UNKNOWN' && instrument.site !== 'UNKNOWN').map((instrument) => instrument.code);
  const state = stateMessage(status);
  const source = sourceSummary(instruments);
  const crypto = instruments.filter((instrument) => instrument.site === 'NOT_USABLE');
  const todo = pending(status);
  const next = connection?.nextSyncAt == null ? 'Parada' : Date.parse(connection.nextSyncAt) - now < 5000 ? 'En unos segundos' : `En ${duration((Date.parse(connection.nextSyncAt) - now) / 1000)}`;

  return (
    <>
      <Outdated failed={failed} />
      {simulated ? (
        <p className="notice notice--warn" role="note" data-testid="simulated">
          <strong>Simulación.</strong> Las tasas de elTOQUE en este servidor son inventadas. No vienen del servicio real y no sirven para calcular precios.
        </p>
      ) : null}
      {leftovers.length === 0 ? null : (
        <p className="notice notice--warn" role="note" data-testid="leftovers">
          <strong>Quedan datos de una simulación anterior:</strong> {leftovers.join(', ')}. Lo que la tabla marca como simulado no viene de elTOQUE.
        </p>
      )}
      {unverified.length === 0 ? null : (
        <p className="notice notice--warn" role="note" data-testid="unverified">
          <strong>Datos de origen sin confirmar:</strong> {unverified.join(', ')}. Se guardaron antes de anotar si eran reales o simulados. Se corrige con la próxima sincronización completa.
        </p>
      )}
      {connection === null ? null : (
        <div className="admin-row admin-row--actions">
          <button className="button" type="button" disabled={busy !== null} aria-busy={busy === 'test'} onClick={() => void act('test')}>
            Probar conexión
          </button>
          <button type="button" className="button button--main" disabled={busy !== null} aria-busy={busy === 'sync'} onClick={() => void act('sync')}>
            Actualizar ahora
          </button>
        </div>
      )}

      <div role="status" aria-live="polite">
        {busy === 'test' || busy === 'sync' ? <p className="notice">Preguntando a {name}…</p> : null}
        {message === null ? null : (
          <p className={`notice notice--${message.tone}`} data-testid="result">
            <strong>{message.title}</strong> {message.text}
          </p>
        )}
      </div>

      <p className={`notice notice--${state.tone}`} data-testid="state">
        <strong>{state.title}.</strong> {state.text}
      </p>

      <div className="admin-two">
        <Panel title="Conexión">
          <List
            rows={[
              ['Versión de la API', 'v2'],
              ['Clave', connection === null ? '—' : connection.key === 'CONFIGURED' ? 'Configurada en el servidor' : connection.key === 'INVALID' ? 'No se puede usar' : 'No configurada'],
              ['Última sincronización correcta', `${ago(connection?.lastSuccessAt ?? null, now)}${originNote(connection?.lastSuccessOrigin ?? null, simulated)}`],
              ['Próxima', connection === null ? '—' : next],
              ['Se actualiza', connection === null ? '—' : `Cada ${duration(connection.intervalSeconds)}`],
              ['Monedas con tasa', `${summary.priced} de ${summary.offered}`],
              ['Respaldo manual en uso', summary.fallbackInUse.join(', ') || 'No'],
            ]}
          />
        </Panel>
        <Panel title="Límite de peticiones">
          <List
            rows={[
              ['Límite informado', connection?.quota?.limit ?? 'Sin datos'],
              ['Quedan', connection?.quota?.remaining ?? '—'],
              ['Leído', connection?.quota == null ? '—' : ago(connection.quota.readAt, now)],
            ]}
          />
          <p className="admin-muted">Son los números que envía {name} en cada respuesta.</p>
        </Panel>
        <Panel title="Por atender">
          {todo.length === 0 ? (
            <p className="admin-muted">Nada pendiente.</p>
          ) : (
            <>
              <ul className="admin-todo">{todo.map((item) => <li key={item}>{item}</li>)}</ul>
              <a className="button" href="/admin/rates">Ir a las tasas</a>
            </>
          )}
        </Panel>
        <Panel title="Errores recientes">
          {recentErrors.length === 0 ? <p className="admin-muted">Ninguno.</p> : <List log rows={recentErrors.map((error) => [errorText(error.category, error.origin, simulated), ago(error.at, now)])} />}
        </Panel>
      </div>

      {instruments.length === 0 ? null : (
        <section className="admin-gap">
          <h2 className="section-title">Monedas y formas de pago</h2>
          <div className="table-box">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Moneda</th>
                <th scope="col">Tipo</th>
                <th scope="col" className="table__number">CUP por unidad</th>
                <th scope="col">Cálculo</th>
                <th scope="col">En el sitio</th>
                <th scope="col"><span className="visually-hidden">Acciones</span></th>
              </tr>
            </thead>
            <tbody>
              {instruments.filter((instrument) => instrument.site !== 'NOT_USABLE').map((instrument) => {
                const on = instrument.site === 'SHOWN';
                const gone = isWithoutValue(instrument);
                return (
                  <tr key={instrument.code} data-code={instrument.code}>
                    <th scope="row"><strong>{instrument.code}</strong>{instrument.name === instrument.code ? null : <span className="admin-name"> {instrument.name}</span>}</th>
                    <td><span className="table__label">Tipo</span><span className="table__value">{KIND[instrument.kind ?? ''] ?? '—'}</span></td>
                    <td className="table__number">
                      <span className="table__label">CUP por unidad</span>
                      <span className="table__value">
                      {gone ? (instrument.cupPerUnit === null ? '—' : `— (último: ${value(instrument.cupPerUnit)})`) : value(instrument.cupPerUnit)}
                      {instrument.valueOrigin === null || originNote(instrument.valueOrigin, simulated) === '' ? null : <span className="admin-name">{originNote(instrument.valueOrigin, simulated)}</span>}
                      </span>
                    </td>
                    <td><span className="table__label">Cálculo</span><span className="table__value">{gone ? '—' : (CALCULATION[instrument.calculation ?? ''] ?? 'Sin indicar')}</span></td>
                    <td><span className="table__label">En el sitio</span><span className="table__value">{siteText(instrument, simulated, now)}</span></td>
                    <td>
                      <span className="admin-actions">
                      {gone ? <a className="button" href={manualRateUrl(instrument.code)} aria-label={`Poner tasa manual de ${instrument.code}`}>Tasa manual</a> : null}
                      {gone && !instrument.hidden ? null : (
                        <button className="button" type="button" disabled={busy !== null} aria-label={`${on ? 'Desactivar' : 'Activar'} ${instrument.code}`} onClick={() => void setVisible(instrument.code, !on)}>
                          {on ? 'Desactivar' : 'Activar'}
                        </button>
                      )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          {crypto.length === 0 ? null : <p className="admin-muted">También llegan {crypto.map((instrument) => instrument.code).join(', ')}. No se muestran ni se usan en los cálculos.</p>}
          {source.real ? <p className="admin-muted">Fuente: <a href="https://eltoque.com/tasas-de-cambio-cuba" rel="noreferrer">elTOQUE</a>. Tasas referenciales del mercado informal, sin modificar.</p> : null}
          {source.text === '' ? null : <p className="admin-muted">{source.text}</p>}
        </section>
      )}

      <section className="panel admin-gap">
        <h2 className="section-title">{connection?.key === 'CONFIGURED' ? 'Cambiar la clave' : 'Cómo configurarlo'}</h2>
        <ol className="admin-todo">
          <li>Pide a elTOQUE una clave para esta instalación. No uses la de otra persona.</li>
          <li>Guárdala en el archivo protegido del servidor. Nunca se escribe ni se muestra en esta página.</li>
          <li>{connection?.keySource === 'env' ? 'La clave está en una variable del servidor: reinicia la aplicación para cambiarla.' : 'Pulsa «Probar conexión». No hace falta reiniciar.'}</li>
        </ol>
      </section>
    </>
  );
}
