/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { readAdminCredentials } from '../../../server/config';
import { LoginForm } from './LoginForm';

// Evaluated per request: whether admin exists is a runtime setting (ARC-ADM-1), never a build-time snapshot.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Acceso de administración', robots: { index: false, follow: false } };

/**
 * `/admin/login`: the single-operator login form. While admin is disabled (credentials unset, ARC-ADM-1) the page
 * does not exist: `404`. The page reads no request header and no stored credential; the form posts only to
 * `/api/admin/session` (same origin, ARC-SEC-8), and the admin session travels only in its HttpOnly cookie.
 */
export default async function AdminLoginPage({ searchParams }: { searchParams: Promise<Record<string, unknown>> }) {
  if (!isAdminEnabled()) notFound();
  const { status } = await searchParams;
  return (
    <section className="admin-login">
      <h1 className="page-title">Administración</h1>
      <p className="page-lead">Entra para poner tasas y revisar el sistema.</p>
      <LoginForm status={status} secondStep={readAdminCredentials()?.secondStep.state} />
      <p className="admin-muted">Solo para quien es dueño de esta instalación.</p>
      <p>
        <a href="/">Volver al sitio</a>
      </p>
    </section>
  );
}
