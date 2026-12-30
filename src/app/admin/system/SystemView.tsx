'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { whenText } from '../activity';
import { List, Outdated, Panel, Waiting } from '../parts';
import { usePanelData } from '../use-panel-data';
import { duration } from '../words';
import { backupText, bytes, intervalText, type SystemStatus } from './logic';

/** The image says which version it is; a build made by hand may not. */
const known = (text: string): string => (text === 'unknown' ? 'Sin indicar' : text);

export function SystemView() {
  const { data, failed, reload } = usePanelData<SystemStatus>('/api/admin/system', 60_000);
  if (data === null) return <Waiting failed={failed} retry={reload} />;
  const { application, checks, storage, backup, updates30d, settings } = data;
  const copies = backupText(backup);
  return (
    <>
      <Outdated failed={failed} />
      <div className="admin-two">
        <Panel title="Aplicación">
          <List
            rows={[
              ['Versión', known(application.version)],
              ['Compilación', known(application.commit).slice(0, 12)],
              ['Encendida desde hace', duration(application.uptimeSeconds)],
              ['Carpeta de datos', checks.dataDir ? 'Correcta' : 'No se puede escribir'],
              ['Base de datos', checks.database ? 'Correcta' : 'Con fallos'],
              ['Estructura de datos', checks.migrations ? 'Al día' : 'Sin actualizar'],
            ]}
          />
        </Panel>
        <Panel title="Copias de seguridad">
          <p className={`notice notice--${copies.tone}`} data-testid="backup" data-state={backup.state}>
            <strong>{copies.title}.</strong> {copies.text}
          </p>
          <List rows={[['Última copia comprobada', backup.verifiedAt === null ? 'Sin datos' : whenText(backup.verifiedAt)], ['Tamaño', backup.bytes === null ? '—' : bytes(backup.bytes)]]} />
          <p className="admin-muted">Las copias se hacen y se restauran en el servidor. Aquí solo ves si están al día.</p>
        </Panel>
        <Panel title="Almacenamiento y actualizaciones">
          <List
            rows={[
              ['Tamaño de la base de datos', bytes(storage.databaseBytes)],
              ['Espacio libre', bytes(storage.freeBytes)],
              ['Actualizaciones de tasas correctas, 30 días', updates30d.ok],
              ['Actualizaciones de tasas fallidas, 30 días', updates30d.failed],
            ]}
          />
        </Panel>
        <Panel title="Configuración">
          <List
            rows={[
              ['Una tasa es reciente hasta', duration(settings.freshMaxAgeSeconds)],
              ['Una tasa automática vale hasta', duration(settings.staleMaxAgeSeconds)],
              ['Actualización de elTOQUE', intervalText(settings.syncIntervalSeconds)],
              ['Publicidad', settings.adsEnabled ? 'Encendida' : 'Apagada'],
            ]}
          />
          <p className="admin-muted">Se cambia en el servidor.</p>
        </Panel>
      </div>
    </>
  );
}
