/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { getDictionary } from '../../i18n';
import { ProductList } from './ProductList';
import './products.css';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.products.title} · ${dictionary.app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/**
 * `/products`: the server-rendered frame (heading, introduction, truthful loading state). The user's products
 * are loaded by the client list from the existing `/api/products` (project data-path ruling); this page reads no cookie,
 * header or session and renders no user data on the server (ARC-ID-7, ARC-UX-3).
 */
export default function ProductsPage() {
  return (
    <section className="products">
      <h1 className="products__title">{dictionary.products.title}</h1>
      <p className="products__intro">{dictionary.products.intro}</p>
      <ProductList dictionary={dictionary} />
    </section>
  );
}
