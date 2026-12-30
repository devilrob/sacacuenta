'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useState } from 'react';
import type { LogEntry, SecurityStatus } from '../../../server/admin/panel-service';
import { activityText, whenText } from '../activity';
import { ago } from '../eltoque/logic';
import { List, Outdated, Panel, Waiting } from '../parts';
import { read, sendChange, usePanelData } from '../use-panel-data';

const URL = '/api/admin/security';

export function SecurityView() {
  const { data, readAt, failed, show, reload } = usePanelData<SecurityStatus>(URL);
  /** The pages of the log after the first one. */
  const [older, setOlder] = useState<{ readonly entries: readonly LogEntry[]; readonly before: number | null } | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  if (data === null) return <Waiting failed={failed} retry={reload} />;

  const { sessions, log } = data;
  const others = sessions.filter((session) => !session.current).length;
  const before = older === null ? log.before : older.before;

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setMessage('');
    try {
      await work();
    } catch {
      setMessage('No se pudo completar. Inténtalo de nuevo.');
    } finally {
      setBusy(false);
    }
  }
  const closeOthers = () =>
    run(async () => {
      const { closed, security } = await sendChange<{ closed: number; security: SecurityStatus }>(`${URL}/sessions`);
      setOlder(null);
      show(security);
      setMessage(closed === 1 ? 'Se cerró la otra sesión.' : `Se cerraron ${closed} sesiones.`);
    });
  const more = () =>
    run(async () => {
      const page = (await read<SecurityStatus>(`${URL}?before=${before}`)).log;
      setOlder({ entries: [...(older?.entries ?? []), ...page.entries], before: page.before });
    });

  return (
    <>
      <Outdated failed={failed} />
      <div role="status">{message === '' ? null : <p className="notice">{message}</p>}</div>
      <div className="admin-two">
        <Panel title="Entrada">
          <List
            rows={[
              ['Segundo paso', data.secondStep ? 'Activado' : 'Desactivado'],
              ['Instalación', data.access === 'private' ? 'Privada' : 'En Internet'],
              ['Intentos fallidos, 24 horas', data.failedLogins24h],
            ]}
          />
          {data.secondStep ? null : <p className="admin-muted">Con el segundo paso, la contraseña sola no basta. Se activa en el servidor: la guía de operación explica cómo.</p>}
        </Panel>
        <Panel title="Sesiones abiertas">
          <List rows={sessions.map((session) => [session.current ? 'Esta sesión' : `Abierta el ${whenText(session.startedAt)}`, session.current ? `Desde el ${whenText(session.startedAt)}` : `Último uso: ${ago(session.lastSeenAt, readAt).toLowerCase()}`])} />
          <p className="admin-muted">Se cierran solas a los 15 minutos sin uso, a las 4 horas y al reiniciar la aplicación.</p>
          {others === 0 ? null : (
            <button className="button admin-gap" type="button" disabled={busy} onClick={() => void closeOthers()}>
              Cerrar las otras sesiones
            </button>
          )}
        </Panel>
      </div>
      <div className="admin-gap">
        <Panel title="Historial">
          <List log rows={[...log.entries, ...(older?.entries ?? [])].map((entry) => [activityText(entry), whenText(entry.at)])} />
          <p className="admin-muted">Hora de La Habana. No se puede cambiar ni borrar desde aquí.</p>
          {before === null ? null : (
            <button className="button admin-gap" type="button" disabled={busy} onClick={() => void more()}>
              Ver anteriores
            </button>
          )}
        </Panel>
      </div>
    </>
  );
}
