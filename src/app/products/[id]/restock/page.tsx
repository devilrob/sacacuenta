/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import Link from 'next/link';
import { getDictionary } from '../../../../i18n';
import { offeredCurrencies } from '../../../../server/rates/currencies';
import { loadPublicRates } from '../../../public-rates';
import { productPage } from '../../new/forms';
import { Restock } from './Restock';
import '../../products.css';
import '../../new/forms.css';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.productStock.addLink} · ${dictionary.app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/** `/products/{id}/restock`: another purchase of a product. The frame reads no cookie, header or session and renders no user data (ARC-ID-7). */
export default async function RestockPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { rates, retrievedAt } = await loadPublicRates();
  return (
    <section className="products">
      <Link className="products__back" href={productPage(id)} prefetch={false}>
        {dictionary.productForm.backToProduct}
      </Link>
      <h1 className="page-title">{dictionary.productStock.addLink}</h1>
      <Restock id={id} currencies={offeredCurrencies()} siteRates={{ rates, retrievedAt }} dictionary={dictionary} />
    </section>
  );
}
