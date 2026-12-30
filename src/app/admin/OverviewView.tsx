'use client';
/** Author: Roberto Martin — www.getconnection.us */
import type { Overview } from '../../server/admin/panel-service';
import { activityText, whenText } from './activity';
import { facts, warnings } from './overview';
import { Facts, List, Outdated, Panel, Waiting } from './parts';
import { usePanelData } from './use-panel-data';

export function OverviewView() {
  const { data, readAt, failed, reload } = usePanelData<Overview>('/api/admin/overview', 60_000);
  if (data === null) return <Waiting failed={failed} retry={reload} />;
  const todo = warnings(data);
  return (
    <>
      <Outdated failed={failed} />
      <Facts facts={facts(data, readAt)} />
      <div className="admin-two">
        <Panel title="Por atender">
          {todo.length === 0 ? (
            <p className="admin-muted">Nada pendiente.</p>
          ) : (
            todo.map((item) => (
              <div key={item.text} className={`notice notice--${item.tone}`} data-testid="warning">
                <p className="notice__message">{item.text}</p>
                <a className="button admin-gap" href={item.href}>{item.action}</a>
              </div>
            ))
          )}
        </Panel>
        <Panel title="Actividad reciente">
          <List log rows={data.recent.map((entry) => [activityText(entry), whenText(entry.at)])} />
          <p className="admin-muted"><a href="/admin/security">Ver todo el historial</a></p>
        </Panel>
      </div>
    </>
  );
}
