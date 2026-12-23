/** Author: Roberto Martin — www.getconnection.us */
import type { Dictionary } from '../i18n';

export type NavLabelKey = Exclude<keyof Dictionary['navigation'], 'label'>;

export type NavItem = {
  href: string;
  labelKey: NavLabelKey;
};

/** DOM id of the privacy notice in the shell; the second destination is an in-page anchor to it. */
export const privacyNoticeId = 'aviso-privacidad';

/** DOM id of the main content area (skip-link target). */
export const mainContentId = 'contenido';

/**
 * Bottom-navigation destinations. Only destinations that exist today are listed: the home route, the quick
 * calculator, the product list
 * and the shell's own privacy notice, so no link points at a missing page.
 */
export const primaryNavigation: readonly NavItem[] = [
  { href: '/', labelKey: 'home' },
  { href: '/calculator', labelKey: 'calculator' },
  { href: '/products', labelKey: 'products' },
  { href: `#${privacyNoticeId}`, labelKey: 'privacy' },
];
