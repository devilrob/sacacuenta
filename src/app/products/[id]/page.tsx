/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import Link from 'next/link';
import { getDictionary } from '../../../i18n';
import { ProductDetail } from './ProductDetail';
import '../products.css';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.products.title} · ${dictionary.app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/**
 * `/products/{id}`: the server-rendered frame (back link, truthful loading state). The product is loaded by the
 * client detail from the existing `/api/products/{id}` (project data-path ruling); this page reads no cookie, header or
 * session and renders no user data on the server (ARC-ID-7, ARC-UX-3).
 */
export default async function ProductDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <section className="products">
      <Link className="products__back" href="/products" prefetch={false}>
        {dictionary.products.backToList}
      </Link>
      <ProductDetail id={id} dictionary={dictionary} />
    </section>
  );
}
