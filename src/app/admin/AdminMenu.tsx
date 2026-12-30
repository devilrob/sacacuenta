'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { PANEL_MENU } from './navigation';

const MENU_ID = 'menu-administracion';

/**
 * The menu: always in view on a wide screen, behind a button on a phone. Without scripts the button is a link that opens it (`:target`), so that
 * signing out never depends on them. The links are plain ones: each is a full request, so the session is checked every time.
 */
export function AdminMenu() {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  return (
    <>
      <noscript>
        <a className="button admin-header__menu" href={`#${MENU_ID}`}>
          Menú
        </a>
      </noscript>
      <button className="button admin-header__menu admin-header__menu--script" type="button" aria-expanded={open} aria-controls={MENU_ID} onClick={() => setOpen(!open)}>
        {open ? 'Cerrar' : 'Menú'}
      </button>
      <nav id={MENU_ID} className={`admin-menu${open ? ' admin-menu--open' : ''}`} aria-label="Administración">
        {PANEL_MENU.map(([href, label]) => (
          <a key={href} className="admin-menu__item" href={href} aria-current={path === href ? 'page' : undefined}>
            {label}
          </a>
        ))}
        <hr className="admin-menu__line" />
        <a className="admin-menu__item" href="/">
          Ver el sitio
        </a>
        <form method="post" action="/api/admin/session">
          <input type="hidden" name="intent" value="logout" />
          <button className="admin-menu__item" type="submit">
            Cerrar sesión
          </button>
        </form>
      </nav>
    </>
  );
}
