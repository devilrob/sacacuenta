/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../server/admin/auth';
import { AdminFrame } from './AdminFrame';
import { OverviewView } from './OverviewView';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Resumen · Administración', robots: { index: false, follow: false } };

/** `/admin`: an `admin-shell` page. It renders no administrative data; everything comes from the guarded
 * `/api/admin/overview`. It brings its own frame: a layout here would also wrap the login page. */
export default function AdminHomePage() {
  if (!isAdminEnabled()) notFound();
  return (
    <AdminFrame>
      <section>
        <h1 className="page-title">Resumen</h1>
        <p className="page-lead">Lo que necesita tu atención y lo que ven tus visitantes.</p>
        <OverviewView />
      </section>
    </AdminFrame>
  );
}
