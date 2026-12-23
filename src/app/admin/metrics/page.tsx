/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { MetricsView } from './MetricsView';
import './metrics.css';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Métricas de administración', robots: { index: false, follow: false } };

/**
 * `/admin/metrics`: the second `admin-shell` page. While admin is
 * disabled (credentials unset, ARC-ADM-1) the page does not exist: `404`, decided from configuration only. It cannot run the
 * admin guard (no middleware, no request-header access), so it renders NO metric: none is in its HTML, its Flight payload or its
 * props. The client component reads the aggregates only from the guarded `/api/admin/metrics` route.
 */
export default function AdminMetricsPage() {
  if (!isAdminEnabled()) notFound();
  return (
    <section className="admin-metrics">
      <h1 className="admin-metrics__title">Métricas de administración</h1>
      <MetricsView />
    </section>
  );
}
