/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { isCurrent, type NavItem } from './navigation';

/**
 * A navigation link that says whether its page is the current one. It is the only client component of the shell: the shell stays mounted when
 * the page changes, so only the browser knows the path. The link and its state are in the server's HTML too.
 * `prefetch` is off so that a phone on a slow or metered connection downloads only the pages it opens.
 */
export function NavLink({ item, className, children }: { item: Pick<NavItem, 'href' | 'also'>; className: string; children: ReactNode }) {
  const current = isCurrent(item, usePathname());
  return (
    <Link className={className} href={item.href} prefetch={false} aria-current={current ? 'page' : undefined}>
      {children}
    </Link>
  );
}
