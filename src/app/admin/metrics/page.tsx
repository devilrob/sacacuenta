/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { MetricsView } from './MetricsView';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Métricas · Administración', robots: { index: false, follow: false } };

/** `/admin/metrics`: an `admin-shell` page. It renders no administrative data; everything comes from the guarded `/api/admin/metrics`. */
export default function AdminMetricsPage() {
  if (!isAdminEnabled()) notFound();
  return (
    <section>
      <h1 className="page-title">Métricas</h1>
      <p className="page-lead">Totales anónimos. No identifican a nadie.</p>
      <MetricsView />
    </section>
  );
}
