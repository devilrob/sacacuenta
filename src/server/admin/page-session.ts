/** Author: Roberto Martin — www.getconnection.us */
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { findAdminSession, isAdminEnabled } from './auth';
import { ADMIN_HOME, ADMIN_LOGIN } from './session-form';

/**
 * Page-level admin check, used by the layouts of the admin pages. It is for navigation: a signed-out visitor is sent to login before
 * anything is rendered. The data stays protected where it always was, by `requireAdmin` on every `/api/admin` route.
 * `src/proxy.ts` has already replaced `X-Forwarded-Proto` with a trustworthy `http` or `https`, which selects the cookie name.
 */
async function hasSession(): Promise<boolean> {
  const incoming = await headers();
  const scheme = incoming.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  return findAdminSession(new Request(`${scheme}://admin.invalid/`, { headers: { cookie: incoming.get('cookie') ?? '' } })) !== null;
}

export async function requireAdminPage(): Promise<void> {
  if (!isAdminEnabled()) notFound();
  if (!(await hasSession())) redirect(ADMIN_LOGIN);
}

export async function redirectSignedInAdmin(): Promise<void> {
  if (isAdminEnabled() && (await hasSession())) redirect(ADMIN_HOME);
}
