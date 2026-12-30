/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import Link from 'next/link';
import { getDictionary } from '../../../../i18n';
import { productPage } from '../../new/forms';
import { UpdateQuantity } from './UpdateQuantity';
import '../../products.css';
import '../../new/forms.css';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.productStock.quantityLink} · ${dictionary.app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/** `/products/{id}/quantity`: how many there are now. The frame reads no cookie, header or session and renders no user data (ARC-ID-7). */
export default async function UpdateQuantityPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <section className="products">
      <Link className="products__back" href={productPage(id)} prefetch={false}>
        {dictionary.productForm.backToProduct}
      </Link>
      <h1 className="page-title">{dictionary.productStock.quantityLink}</h1>
      <UpdateQuantity id={id} dictionary={dictionary} />
    </section>
  );
}
