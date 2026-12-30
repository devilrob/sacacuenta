/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode } from 'react';
import { requireAdminPage } from '../../server/admin/page-session';
import { Logo } from '../../ui/icons';
import { mainContentId } from '../../ui/navigation';
import { AdminMenu } from './AdminMenu';
import { ReloadOnRestore } from './ReloadOnRestore';
import { PANEL_HOME } from './navigation';
import './admin.css';

/** The header of the panel, with the menu or, before signing in, without it. */
export function AdminHeader({ children }: { children?: ReactNode }) {
  return (
    <header className="app-header admin-header">
      <a className="app-header__brand" href={children === undefined ? '/' : PANEL_HOME}>
        <Logo />
        <span>
          SacaCuenta <small className="admin-header__area">Administración</small>
        </span>
      </a>
      {children}
    </header>
  );
}

/** The signed-in panel: checks the session before anything is drawn, then shows the menu and the screen. */
export async function AdminFrame({ children }: { children: ReactNode }) {
  await requireAdminPage();
  return (
    <>
      <ReloadOnRestore />
      <AdminHeader>
        <AdminMenu />
      </AdminHeader>
      <main id={mainContentId} className="app-main admin-main">
        {children}
      </main>
    </>
  );
}
