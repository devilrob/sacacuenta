'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useEffect, useState } from 'react';
import { leaveIfSignedOut } from '../session-expired';

/** The only URL this page reads (guarded server-side; the page itself carries no data). */
const METRICS_URL = '/api/admin/metrics';

interface MetricsDocument {
  readonly users: { readonly total: number; readonly active7d: number; readonly active30d: number };
  readonly products: { readonly active: number };
  readonly counters: {
    readonly totals: { readonly valuationsServed: number; readonly rateRefreshSuccess: number; readonly rateRefreshFailure: number };
    readonly last30Days: readonly { readonly day: string; readonly valuationsServed: number; readonly rateRefreshSuccess: number; readonly rateRefreshFailure: number }[];
  };
  readonly database: { readonly sizeBytes: number };
  readonly runtime: { readonly version: string; readonly uptimeSeconds: number };
  readonly readiness: { readonly database: boolean; readonly migrations: boolean };
}

const MESSAGES = {
  unauthenticated: 'Inicia sesión de administración para ver esta información.',
  error: 'No se pudieron cargar las métricas. Inténtalo de nuevo.',
} as const;

const yesNo = (ok: boolean): string => (ok ? 'Correcto' : 'Con fallos');

/**
 * The admin metrics client: it fetches the aggregates from `/api/admin/metrics` and only displays them. A non-2xx answer shows a
 * fixed message, never the response body.
 */
export function MetricsView() {
  const [metrics, setMetrics] = useState<MetricsDocument | null>(null);
  const [message, setMessage] = useState<string>('');

  useEffect(() => {
    // Initial load: the fetch runs after mount and every state update happens after an await.
    const controller = new AbortController();
    fetch(METRICS_URL, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (response.ok) setMetrics(((await response.json()) as { data: MetricsDocument }).data);
        else {
          leaveIfSignedOut(response.status);
          setMessage(response.status === 401 ? MESSAGES.unauthenticated : MESSAGES.error);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage(MESSAGES.error);
      });
    return () => controller.abort();
  }, []);

  return (
    <div className="admin-metrics__panel">
      <p className="admin-metrics__status" role="status" aria-live="polite">
        {message}
      </p>
      {metrics !== null && (
        <>
          <dl className="admin-metrics__list">
            <dt>Usuarios anónimos (total)</dt>
            <dd>{metrics.users.total}</dd>
            <dt>Activos 7 días</dt>
            <dd>{metrics.users.active7d}</dd>
            <dt>Activos 30 días</dt>
            <dd>{metrics.users.active30d}</dd>
            <dt>Productos activos</dt>
            <dd>{metrics.products.active}</dd>
            <dt>Valoraciones servidas</dt>
            <dd>{metrics.counters.totals.valuationsServed}</dd>
            <dt>Actualizaciones de tasas correctas</dt>
            <dd>{metrics.counters.totals.rateRefreshSuccess}</dd>
            <dt>Actualizaciones de tasas fallidas</dt>
            <dd>{metrics.counters.totals.rateRefreshFailure}</dd>
            <dt>Tamaño de la base de datos (bytes)</dt>
            <dd>{metrics.database.sizeBytes}</dd>
            <dt>Versión</dt>
            <dd>{metrics.runtime.version}</dd>
            <dt>Tiempo activo (s)</dt>
            <dd>{metrics.runtime.uptimeSeconds}</dd>
            <dt>Base de datos</dt>
            <dd>{yesNo(metrics.readiness.database)}</dd>
            <dt>Migraciones</dt>
            <dd>{yesNo(metrics.readiness.migrations)}</dd>
          </dl>
          <h2 className="admin-metrics__subtitle">Últimos 30 días (UTC)</h2>
          <table className="admin-metrics__table">
            <thead>
              <tr>
                <th>Día</th>
                <th>Valoraciones</th>
                <th>Tasas correctas</th>
                <th>Tasas fallidas</th>
              </tr>
            </thead>
            <tbody>
              {metrics.counters.last30Days.map((row) => (
                <tr key={row.day}>
                  <td>{row.day}</td>
                  <td>{row.valuationsServed}</td>
                  <td>{row.rateRefreshSuccess}</td>
                  <td>{row.rateRefreshFailure}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}
