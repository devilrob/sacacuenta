/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import Link from 'next/link';
import { getDictionary } from '../../../i18n';
import { offeredCurrencies } from '../../../server/rates/currencies';
import { loadPublicRates } from '../../public-rates';
import { CreateProduct } from './CreateProduct';
import '../products.css';
import './forms.css';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.productForm.createTitle} · ${dictionary.app.name}` };

// a page that carries the per-response CSP nonce is rendered per request; prerendered HTML cannot carry a nonce.
export const dynamic = 'force-dynamic';

/**
 * `/products/new` (a static segment, so it no longer falls through to `/products/[id]`): the server-rendered
 * frame (back link, heading, introduction) and the create form. The frame reads no cookie, header or session and
 * creates no user; the product is created only by the form's `POST /api/products` (ARC-ID-7, project data-path ruling).
 * The currency choices are the registry codes; the rates of the site are for a purchase that changes its currency or date.
 */
export default async function NewProductPage() {
  const currencies = offeredCurrencies();
  const { rates, retrievedAt } = await loadPublicRates();
  return (
    <section className="products">
      <Link className="products__back" href="/products" prefetch={false}>
        {dictionary.products.backToList}
      </Link>
      <h1 className="page-title">{dictionary.productForm.createTitle}</h1>
      <p className="page-lead">{dictionary.productForm.createIntro}</p>
      <CreateProduct currencies={currencies} siteRates={{ rates, retrievedAt }} dictionary={dictionary} />
    </section>
  );
}
