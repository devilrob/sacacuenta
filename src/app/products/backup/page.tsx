/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import Link from 'next/link';
import { getDictionary } from '../../../i18n';
import { BACKUP_URL } from './model';
import { OpenBackup } from './OpenBackup';
import '../products.css';
import '../new/forms.css';
import './backup.css';

const dictionary = getDictionary();
const { app, backup, products } = dictionary;

export const metadata: Metadata = { title: `${backup.title} · ${app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/** `/products/backup`: keep a copy of the products in a file, and open one. Visiting it changes nothing, reads no cookie and creates no user (ARC-ID-7). */
export default function BackupPage() {
  return (
    <section className="products">
      <Link className="products__back" href="/products" prefetch={false}>
        {products.backToList}
      </Link>
      <h1 className="page-title">{backup.title}</h1>
      <p className="page-lead">{backup.intro}</p>
      <div className="backup-panels">
        <section className="panel backup-panel">
          <h2 className="section-title">{backup.saveTitle}</h2>
          <p>{backup.saveText}</p>
          <a className="button" href={BACKUP_URL} download>
            {backup.download}
          </a>
        </section>
        <OpenBackup dictionary={dictionary} />
      </div>
    </section>
  );
}
