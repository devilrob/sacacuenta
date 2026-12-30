/** Author: Roberto Martin — www.getconnection.us */
import type { IconName } from './icons';

export type NavLabelKey = 'calculator' | 'products' | 'rates';

export type NavItem = {
  href: string;
  labelKey: NavLabelKey;
  icon: IconName;
  /** Other paths, with everything below them, that belong to this item. */
  also?: readonly string[];
};

/** DOM id of the main content area (skip-link target). */
export const mainContentId = 'contenido';

export const privacyPath = '/privacy';

/** The Owner's panel: no public page links to it, and it has its own frame. */
export const panelPath = '/admin';

/** The destinations of the site. Only pages that exist; the header shows them on a wide screen and the bottom bar on a phone. */
export const primaryNavigation: readonly NavItem[] = [
  { href: '/', labelKey: 'calculator', icon: 'calculator', also: ['/calculator'] },
  { href: '/products', labelKey: 'products', icon: 'products' },
  { href: '/rates', labelKey: 'rates', icon: 'rates' },
];

/** Is `path` this item's page, or one below it? */
export function isCurrent({ href, also = [] }: Pick<NavItem, 'href' | 'also'>, path: string | null): boolean {
  if (path === null) return false;
  return path === href || [...(href === '/' ? [] : [href]), ...also].some((base) => path === base || path.startsWith(`${base}/`));
}
