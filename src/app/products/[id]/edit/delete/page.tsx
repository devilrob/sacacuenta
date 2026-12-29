/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import Link from 'next/link';
import { getDictionary } from '../../../../../i18n';
import { productPage } from '../../../new/forms';
import { DeleteProduct } from './DeleteProduct';
import '../../../products.css';
import '../../../new/forms.css';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.productForm.deleteTitle} · ${dictionary.app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/**
 * `/products/{id}/edit/delete`: the server-rendered frame (back link, heading) and the delete confirmation.
 * Visiting it deletes nothing and creates no user; the frame reads no cookie, header or session (ARC-ID-7).
 */
export default async function DeleteProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <section className="products">
      <Link className="products__back" href={productPage(id)} prefetch={false}>
        {dictionary.productForm.backToProduct}
      </Link>
      <h1 className="page-title">{dictionary.productForm.deleteTitle}</h1>
      <DeleteProduct id={id} dictionary={dictionary} />
    </section>
  );
}
