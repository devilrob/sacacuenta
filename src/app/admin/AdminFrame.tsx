/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode } from 'react';
import { requireAdminPage } from '../../server/admin/page-session';
import { ReloadOnRestore } from './ReloadOnRestore';
import './admin.css';

/** The signed-in admin area: checks the session, then shows the links and a sign-out form that needs no JavaScript. */
export async function AdminFrame({ children }: { children: ReactNode }) {
  await requireAdminPage();
  return (
    <>
      <ReloadOnRestore />
      <div className="admin-bar">
        <nav aria-label="Administración">
          {/* Plain links: each one is a full request, so the session is checked every time. */}
          <a href="/admin/rates">Tasas</a>
          <a href="/admin/eltoque">elTOQUE</a>
          <a href="/admin/ads">Publicidad</a>
          <a href="/admin/metrics">Métricas</a>
        </nav>
        <form method="post" action="/api/admin/session">
          <input type="hidden" name="intent" value="logout" />
          <button type="submit">Cerrar sesión</button>
        </form>
      </div>
      {children}
    </>
  );
}
