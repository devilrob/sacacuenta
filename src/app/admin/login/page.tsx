/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAdminEnabled } from '../../../server/admin/auth';
import { LoginForm } from './LoginForm';
import './login.css';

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
      <h1 className="admin-login__title">Acceso de administración</h1>
      <LoginForm status={status} />
    </section>
  );
}
