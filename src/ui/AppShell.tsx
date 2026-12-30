/** Author: Roberto Martin — www.getconnection.us */
import Link from 'next/link';
import type { ReactNode } from 'react';
import { getDictionary, type Dictionary } from '../i18n';
import { BottomNav, HeaderNav } from './BottomNav';
import { Logo } from './icons';
import { mainContentId, privacyPath } from './navigation';
import { PublicMain, PublicOnly } from './ShellParts';

export type AppShellProps = {
  children: ReactNode;
  dictionary?: Dictionary;
  /** Something every page must say before its content. */
  notice?: ReactNode;
};

/**
 * Responsive application shell (ARC-UX-1/3): header, main content area, footer and the bottom navigation of a phone. A server component:
 * it renders its baseline content without client JavaScript and needs no account, cookie access or request data.
 */
export function AppShell({ children, dictionary = getDictionary(), notice }: AppShellProps) {
  return (
    <div className="app-shell">
      <a className="skip-link" href={`#${mainContentId}`}>
        {dictionary.app.skipToContent}
      </a>
      <PublicOnly>
        <header className="app-header">
          <Link className="app-header__brand" href="/" prefetch={false}>
            <Logo />
            {dictionary.app.name}
          </Link>
          <HeaderNav dictionary={dictionary} />
        </header>
      </PublicOnly>
      {notice}
      <PublicMain>{children}</PublicMain>
      <PublicOnly>
        <footer className="app-footer">
          <Link className="app-footer__link" href={privacyPath} prefetch={false}>
            {dictionary.navigation.privacy}
          </Link>
        </footer>
        <BottomNav dictionary={dictionary} />
      </PublicOnly>
    </div>
  );
}
