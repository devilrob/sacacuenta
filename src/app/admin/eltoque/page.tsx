/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { isSimulatedServer } from '../../../server/rates/simulation';
import { EltoqueAdmin } from './EltoqueAdmin';
import './eltoque.css';

// Evaluated per request: whether admin exists is a runtime setting, never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'elTOQUE · Administración', robots: { index: false, follow: false } };

/** `/admin/eltoque`: an `admin-shell` page. It renders no administrative data; everything comes from the guarded `/api/admin/eltoque/**`. */
export default function AdminEltoquePage() {
  if (!isAdminEnabled()) notFound();
  return (
    <section className="eltoque">
      <h1>elTOQUE</h1>
      <p className="eltoque__muted">{isSimulatedServer() ? 'Demostración con un elTOQUE simulado: nada de esta página viene del servicio real.' : 'Trae las tasas del mercado informal automáticamente.'}</p>
      <EltoqueAdmin />
    </section>
  );
}
