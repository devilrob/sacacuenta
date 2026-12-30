/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { getDictionary } from '../../i18n';

const { app, privacy } = getDictionary();

export const metadata: Metadata = { title: `${privacy.title} · ${app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

export default function PrivacyPage() {
  return (
    <section>
      <h1 className="page-title">{privacy.title}</h1>
      <div className="panel panel--text">
        <p>{privacy.notice}</p>
        <p>{privacy.products}</p>
        <p>{privacy.preference}</p>
      </div>
    </section>
  );
}
