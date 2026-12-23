/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { RatesAdmin } from './RatesAdmin';
import './rates.css';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Tasas de administración', robots: { index: false, follow: false } };

/**
 * `/admin/rates`: the ONE `admin-shell` page. While admin is disabled
 * (credentials unset, ARC-ADM-1) the page does not exist: `404`, decided from configuration only. It cannot run the admin
 * guard (no middleware, no request-header access), so it renders NO administrative data: no provider state, manual rate, health row,
 * secret or session-derived value is in its HTML, its Flight payload or its props. The client component reads and changes
 * everything only through the guarded `/api/admin/rates/**` routes.
 */
export default function AdminRatesPage() {
  if (!isAdminEnabled()) notFound();
  return (
    <section className="admin-rates">
      <h1 className="admin-rates__title">Tasas de administración</h1>
      <RatesAdmin />
    </section>
  );
}
