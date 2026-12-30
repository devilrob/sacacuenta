/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { RatesAdmin } from './RatesAdmin';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Tasas · Administración', robots: { index: false, follow: false } };

/** `/admin/rates`: an `admin-shell` page. It renders no administrative data; everything comes from the guarded `/api/admin/rates/**`. */
export default function AdminRatesPage() {
  if (!isAdminEnabled()) notFound();
  return (
    <section>
      <h1 className="page-title">Tasas</h1>
      <p className="page-lead">Una moneda sin tasa no sirve para calcular. Una tasa manual vale hasta que la quites o hasta la fecha que elijas.</p>
      <RatesAdmin />
    </section>
  );
}
