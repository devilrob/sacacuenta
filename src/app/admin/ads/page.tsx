/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { adsEnabled, runtimeAdsConfig } from '../../../server/ads/flag';
import { AdsAdmin } from './AdsAdmin';
import './ads.css';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Publicidad de administración', robots: { index: false, follow: false } };

/**
 * `/admin/ads`: an `admin-shell` page. While admin is disabled
 * (credentials unset, ARC-ADM-1) or advertising is off, the page does not exist: `404`, decided from configuration only. It cannot run the admin guard
 * (no middleware, no request-header access), so it renders NO administrative data: no advertiser, campaign, creative, slot,
 * report, switch state or session-derived value is in its HTML, its Flight payload or its props. The client component reads and
 * changes everything only through the guarded `/api/admin/ads/**` routes.
 */
export default function AdminAdsPage() {
  if (!isAdminEnabled() || !adsEnabled(runtimeAdsConfig())) notFound();
  return (
    <section className="admin-ads">
      <h1 className="admin-ads__title">Publicidad de administración</h1>
      <AdsAdmin />
    </section>
  );
}
