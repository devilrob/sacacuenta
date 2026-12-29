/** Author: Roberto Martin — www.getconnection.us */
import { getDictionary, type Dictionary } from '../i18n';
import { Icon } from './icons';
import { primaryNavigation, type NavItem } from './navigation';
import { NavLink } from './NavLink';

export type NavProps = {
  items?: readonly NavItem[];
  dictionary?: Dictionary;
};

/** The navigation of a wide screen, in the header. The styles show either this one or the bottom bar, never both. */
export function HeaderNav({ items = primaryNavigation, dictionary = getDictionary() }: NavProps) {
  return (
    <nav className="header-nav" aria-label={dictionary.navigation.label}>
      {items.map((item) => (
        <NavLink key={item.href} className="header-nav__link" item={item}>
          {dictionary.navigation[item.labelKey]}
        </NavLink>
      ))}
    </nav>
  );
}

/** The navigation of a phone, always at the bottom of the screen; each target meets the touch-target token. */
export function BottomNav({ items = primaryNavigation, dictionary = getDictionary() }: NavProps) {
  return (
    <nav className="bottom-nav" aria-label={dictionary.navigation.labelMobile}>
      <ul className="bottom-nav__list">
        {items.map((item) => (
          <li key={item.href} className="bottom-nav__item">
            <NavLink className="bottom-nav__link" item={item}>
              <Icon name={item.icon} />
              {dictionary.navigationShort[item.labelKey]}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
