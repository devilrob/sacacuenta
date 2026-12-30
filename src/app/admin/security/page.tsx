/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { SecurityView } from './SecurityView';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Seguridad · Administración', robots: { index: false, follow: false } };

/** `/admin/security`: an `admin-shell` page. It renders no administrative data; everything comes from the guarded `/api/admin/security`. */
export default function AdminSecurityPage() {
  if (!isAdminEnabled()) notFound();
  return (
    <section>
      <h1 className="page-title">Seguridad</h1>
      <p className="page-lead">Quién ha entrado aquí y qué se ha cambiado.</p>
      <SecurityView />
    </section>
  );
}
