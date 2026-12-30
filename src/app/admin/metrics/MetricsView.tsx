'use client';
/** Author: Roberto Martin — www.getconnection.us */
import type { Usage } from '../../../server/metrics/service';
import { Facts, Outdated, Panel, Waiting } from '../parts';
import { usePanelData } from '../use-panel-data';
import { FEW_BROWSERS, bars, chartLabel, count, day } from './logic';

/** How much the site is used, only in totals. With few browsers the server sends no figure at all, and the screen says why. */
export function MetricsView() {
  const { data, failed, reload } = usePanelData<Usage>('/api/admin/metrics');
  if (data === null) return <Waiting failed={failed} retry={reload} />;
  if (!data.enough) {
    return (
      <Panel title="Todavía no hay cifras">
        <p data-testid="few">{FEW_BROWSERS}</p>
        <p className="admin-muted">El estado del servidor está siempre en <a href="/admin/system">Sistema</a>.</p>
      </Panel>
    );
  }
  const { browsers, products, calculations } = data;
  const days = calculations.byDay;
  return (
    <>
      <Outdated failed={failed} />
      <Facts
        facts={[
          { name: 'Navegadores que usaron «Mis productos», 30 días', value: count(browsers.active30d), more: browsers.active7d === null ? 'En 7 días: menos de 5' : `En 7 días: ${count(browsers.active7d)}` },
          { name: 'Productos guardados', value: count(products) },
          { name: 'Cálculos de productos, 30 días', value: count(calculations.total) },
        ]}
      />
      <Panel title="Cálculos por día">
        {calculations.total === 0 ? (
          <p className="admin-muted">Ninguno en los últimos 30 días.</p>
        ) : (
          <>
            <svg className="admin-bars" role="img" aria-label={chartLabel(days)} viewBox="0 0 300 100" preserveAspectRatio="none">
              {bars(days).map(({ x, y, height, title }) => (
                <rect key={x} x={x} y={y} width={8} height={height}>
                  <title>{title}</title>
                </rect>
              ))}
            </svg>
            <div className="admin-row admin-row--spread admin-muted">
              <span>{day(days[0]?.day ?? '')}</span>
              <span>{day(days[days.length - 1]?.day ?? '')}</span>
            </div>
            <details className="admin-gap">
              <summary>Ver las cifras</summary>
              <table className="admin-figures">
                <thead><tr><th scope="col">Día (UTC)</th><th scope="col">Cálculos</th></tr></thead>
                <tbody>{days.map((row) => <tr key={row.day}><th scope="row">{day(row.day)}</th><td>{count(row.value)}</td></tr>)}</tbody>
              </table>
            </details>
          </>
        )}
      </Panel>
      <p className="admin-muted">Un navegador no es una persona: quien usa dos teléfonos cuenta dos veces. Cuenta también si no guardó ningún producto. No cuentan quienes solo usan la calculadora o miran las tasas.</p>
    </>
  );
}
