/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Dictionary } from '../../../i18n';
import { ErrorState, Loading } from '../../../ui';
import { AdditionalCosts, CurrentBlock, HistoricalBlock, RateChip } from '../../../ui/products';
import { loadProduct, toDetailView, type DetailResult } from '../model';

/**
 * The detail view of one loaded product: the historical and current blocks kept clearly apart, then the extras. It
 * adds only the contextual entry points to its forms (edit, the separate "Corregir costo original" flow, delete with
 * confirmation); they are links only, so arriving on the detail changes nothing.
 */
export function ProductDetailBody({ result, dictionary: d }: { result: Extract<DetailResult, { kind: 'ok' }>; dictionary: Dictionary }) {
  const view = toDetailView(result.product, d);
  const p = d.products;
  return (
    <article className="product-detail">
      <h1 className="product-detail__name">{view.name}</h1>
      <nav aria-label={d.productForm.actionsLabel}>
        <ul className="product-list">
          <li>
            <Link className="products__back" href={`/products/${encodeURIComponent(result.product.id)}/edit`}>
              {d.productForm.editLink}
            </Link>
          </li>
          <li>
            <Link className="products__back" href={`/products/${encodeURIComponent(result.product.id)}/edit/correct`}>
              {d.productForm.correctLink}
            </Link>
          </li>
          <li>
            <Link className="products__back" href={`/products/${encodeURIComponent(result.product.id)}/edit/delete`}>
              {d.productForm.deleteLink}
            </Link>
          </li>
        </ul>
      </nav>
      <dl className="product-facts">
        <div className="product-facts__item">
          <dt>{p.quantityLabel}</dt>
          <dd>{view.quantity}</dd>
        </div>
      </dl>
      <RateChip {...view.chip} />
      {view.historical === null ? (
        <section className="product-block product-block--historical">
          <h2 className="product-block__title">{p.historicalTitle}</h2>
          <p className="product-unavailable">{p.noValue}</p>
        </section>
      ) : (
        <HistoricalBlock
          title={p.historicalTitle}
          {...view.historical}
          labels={{ purchase: p.purchaseLabel, quantityPurchased: p.quantityPurchasedLabel, purchasedAt: p.purchasedAtLabel, snapshot: p.snapshotLabel, basis: p.historicalBasisLabel }}
          noValue={p.noValue}
        />
      )}
      {view.current === null ? (
        <section className="product-block product-block--current">
          <h2 className="product-block__title">{p.currentTitle}</h2>
          <p className="product-unavailable">{p.noValue}</p>
        </section>
      ) : (
        <CurrentBlock
          title={p.currentTitle}
          {...view.current}
          labels={{ unitCost: p.unitCostLabel, totalCost: p.totalCostLabel, price: p.priceLabel, margin: p.marginLabel, variation: p.variationLabel, ratesUsed: p.ratesUsedLabel, noRateNeeded: p.noRateNeeded }}
          unit={d.rates.unit}
          noValue={p.noValue}
        />
      )}
      <AdditionalCosts title={p.additionalCostsTitle} rows={view.additionalCosts} empty={p.noAdditionalCosts} todayLabel={p.additionalCostTodayLabel} noValue={p.noValue} />
    </article>
  );
}

/**
 * Product detail (client). The product is loaded after the page frame renders, from the existing
 * `GET /api/products/{id}` (which owns the anonymous identity, ARC-ID-7). Loading, not-found and error states are
 * truthful; nothing is invented.
 */
export function ProductDetail({ id, dictionary: d }: { id: string; dictionary: Dictionary }) {
  const [result, setResult] = useState<DetailResult | null>(null);
  /** Flipped by "retry" to run the load effect again. */
  const [attempt, setAttempt] = useState(false);

  useEffect(() => {
    let active = true;
    void loadProduct(fetch, id).then((loaded) => {
      if (active) setResult(loaded);
    });
    return () => {
      active = false;
    };
  }, [id, attempt]);

  if (result === null) return <Loading message={d.products.loadingOne} />;
  if (result.kind === 'notFound') return <ErrorState message={d.products.notFound} />;
  if (result.kind === 'error') {
    return (
      <>
        <ErrorState message={d.products.errorOne} />
        <button
          type="button"
          className="products-button"
          onClick={() => {
            setResult(null);
            setAttempt((value) => !value);
          }}
        >
          {d.products.retry}
        </button>
      </>
    );
  }
  return <ProductDetailBody result={result} dictionary={d} />;
}
