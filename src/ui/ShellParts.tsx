/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { mainContentId, panelPath } from './navigation';

/**
 * The Owner's panel has its own header, menu and main area, so the public ones are not drawn there. Which one a page has is decided by its
 * address alone, the same on the server and in the browser; it says nothing about who is signed in.
 */
const inPanel = (path: string | null): boolean => path === panelPath || (path?.startsWith(`${panelPath}/`) ?? false);

/** A piece of the public frame. */
export function PublicOnly({ children }: { children: ReactNode }) {
  return inPanel(usePathname()) ? null : children;
}

const Main = ({ children }: { children: ReactNode }) => (
  <main id={mainContentId} className="app-main">
    {children}
  </main>
);

/** The main area of a public page. The panel brings its own. */
export function PublicMain({ children }: { children: ReactNode }) {
  return inPanel(usePathname()) ? children : <Main>{children}</Main>;
}

/** For a page that can appear at any address (the 404): the main area where `PublicMain` leaves it out. */
export function PanelMain({ children }: { children: ReactNode }) {
  return inPanel(usePathname()) ? <Main>{children}</Main> : children;
}
