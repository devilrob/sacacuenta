/** Author: Roberto Martin — www.getconnection.us */
import Link from 'next/link';
import type { ReactNode } from 'react';
import { getDictionary, type Dictionary } from '../i18n';
import { BottomNav } from './BottomNav';
import { mainContentId, privacyNoticeId } from './navigation';
import { Notice } from './Notice';

export type AppShellProps = {
  children: ReactNode;
  dictionary?: Dictionary;
  /** Something every page must say before its content. */
  notice?: ReactNode;
};

/**
 * Responsive application shell (ARC-UX-1/3): header, main content area, privacy notice and bottom
 * navigation. A server component: it renders its baseline content without client JavaScript and needs no account,
 * cookie access or request data.
 */
export function AppShell({ children, dictionary = getDictionary(), notice }: AppShellProps) {
  return (
    <div className="app-shell">
      <a className="skip-link" href={`#${mainContentId}`}>
        {dictionary.app.skipToContent}
      </a>
      <header className="app-header">
        <Link className="app-header__brand" href="/">
          {dictionary.app.name}
        </Link>
      </header>
      {notice}
      <main id={mainContentId} className="app-main">
        {children}
      </main>
      <footer className="app-footer">
        <Notice id={privacyNoticeId} label={dictionary.privacy.label}>
          {dictionary.privacy.notice}
        </Notice>
      </footer>
      <BottomNav dictionary={dictionary} />
    </div>
  );
}
