/** Author: Roberto Martin — www.getconnection.us */
import Link from 'next/link';
import { getDictionary, type Dictionary } from '../i18n';
import { primaryNavigation, type NavItem } from './navigation';

export type BottomNavProps = {
  items?: readonly NavItem[];
  dictionary?: Dictionary;
};

/** Bottom navigation. Native `<a>` links via next/link, server-rendered; each target meets the touch-target token. */
export function BottomNav({ items = primaryNavigation, dictionary = getDictionary() }: BottomNavProps) {
  return (
    <nav className="bottom-nav" aria-label={dictionary.navigation.label}>
      <ul className="bottom-nav__list">
        {items.map((item) => (
          <li key={item.href} className="bottom-nav__item">
            <Link className="bottom-nav__link" href={item.href}>
              {dictionary.navigation[item.labelKey]}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
