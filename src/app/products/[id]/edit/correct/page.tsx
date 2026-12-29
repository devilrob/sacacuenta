/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import Link from 'next/link';
import { getDictionary } from '../../../../../i18n';
import { offeredCurrencies } from '../../../../../server/rates/currencies';
import { loadPublicRates } from '../../../../public-rates';
import { productPage } from '../../../new/forms';
import { CorrectProduct } from './CorrectProduct';
import '../../../products.css';
import '../../../new/forms.css';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.productForm.correctTitle} · ${dictionary.app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/**
 * `/products/{id}/edit/correct`: the separate "Corregir costo original" flow. Server-rendered frame (back
 * link, heading) and the correction form, which loads and corrects the product through the existing product API. The
 * frame reads no cookie, header or session and renders no user data (ARC-ID-7, project data-path ruling).
 */
export default async function CorrectProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const currencies = offeredCurrencies('all');
  const { rates, retrievedAt } = await loadPublicRates();
  return (
    <section className="products">
      <Link className="products__back" href={productPage(id)} prefetch={false}>
        {dictionary.productForm.backToProduct}
      </Link>
      <h1 className="page-title">{dictionary.productForm.correctTitle}</h1>
      <CorrectProduct id={id} currencies={currencies} siteRates={{ rates, retrievedAt }} dictionary={dictionary} />
    </section>
  );
}
