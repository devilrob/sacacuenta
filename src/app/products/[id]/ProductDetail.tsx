/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Dictionary } from '../../../i18n';
import { ErrorState, Loading } from '../../../ui';
import { AdditionalCosts, CurrentBlock, HistoricalBlock, ProductSummary, RateChip } from '../../../ui/products';
import { EquivalentPrices } from '../../equivalents/EquivalentPrices';
import { PurchaseHistory } from './PurchaseHistory';
import { loadProduct, toDetailView, type DetailResult } from '../model';

/**
 * The detail view of one loaded product: the historical and current blocks kept clearly apart, then the extras. It
 * adds only the contextual entry points to its forms (at the top, buying more and the quantity, which are used every day; at the end, edit, the separate
 * "Corregir costo original" flow and delete with confirmation); they are links only, so arriving on the detail changes nothing.
 */
export function ProductDetailBody({ result, dictionary: d }: { result: Extract<DetailResult, { kind: 'ok' }>; dictionary: Dictionary }) {
  const view = toDetailView(result.product, d);
  const [equivalentsOpen, setEquivalentsOpen] = useState(false);
  const p = d.products;
  const base = `/products/${encodeURIComponent(result.product.id)}`;
  const current = view.current;
  const purchases = result.product.valuation?.historical.purchase ?? 1;
  return (
    <article className="product-detail">
      <div className="products-head">
        <div>
          <h1 className="page-title product-detail__name">{view.name}</h1>
          <p className="page-lead">{p.onHand.replace('{0}', view.quantity)}</p>
        </div>
        <div className="product-actions">
          <Link className="button button--main" href={`${base}/restock`} prefetch={false}>
            {d.productStock.addLink}
          </Link>
          <Link className="button" href={`${base}/quantity`} prefetch={false}>
            {d.productStock.quantityLink}
          </Link>
        </div>
      </div>
      <ProductSummary
        facts={[
          { label: p.sellAt, text: current?.price ?? null, value: current?.priceValue },
          { label: p.replaceCost, text: current?.unitCost ?? null },
          { label: p.unitProfit, text: current?.profit ?? null },
        ]}
        noValue={p.noValue}
      />
      <RateChip {...view.chip} />
      {current === null || current.priceValue === null ? null : (
        <div className="panel product-equivalents">
          <EquivalentPrices price={current.priceValue} rates={result.rates ?? []} open={equivalentsOpen} onToggle={setEquivalentsOpen} dictionary={d} />
        </div>
      )}
      <div className="product-blocks">
      {view.historical === null ? (
        <section className="panel product-block product-block--historical">
          <h2 className="section-title">{p.historicalTitle}</h2>
          <p className="product-unavailable">{p.noValue}</p>
        </section>
      ) : (
        <HistoricalBlock
          title={purchases > 1 ? d.productStock.lastPurchase : p.historicalTitle}
          {...view.historical}
          labels={{ purchase: p.purchaseLabel, quantityPurchased: p.quantityPurchasedLabel, purchasedAt: p.purchasedAtLabel, snapshot: p.snapshotLabel, basis: p.historicalBasisLabel }}
          noValue={p.noValue}
        />
      )}
      {current === null ? (
        <section className="panel product-block product-block--current">
          <h2 className="section-title">{p.currentTitle}</h2>
          <p className="product-unavailable">{p.noValue}</p>
        </section>
      ) : (
        <CurrentBlock
          title={p.currentTitle}
          message={current.message}
          totalCost={current.totalCost}
          margin={current.margin}
          variation={current.variation}
          change={current.change}
          rates={current.rates}
          labels={{ totalCost: p.totalCostLabel, margin: p.marginLabel, variation: p.variationLabel, ratesUsed: p.ratesUsedLabel, noRateNeeded: p.noRateNeeded }}
          rateLine={d.calculator.rateLine}
          noValue={p.noValue}
        />
      )}
      </div>
      {purchases > 1 ? <PurchaseHistory id={result.product.id} count={purchases} dictionary={d} /> : null}
      <AdditionalCosts title={p.additionalCostsTitle} rows={view.additionalCosts} empty={p.noAdditionalCosts} todayLabel={p.additionalCostTodayLabel} noValue={p.noValue} />
      <nav className="product-actions" aria-label={d.productForm.actionsLabel}>
        <Link className="button" href={`${base}/edit`} prefetch={false}>
          {d.productForm.editLink}
        </Link>
        <Link className="button" href={`${base}/edit/correct`} prefetch={false}>
          {d.productForm.correctLink}
        </Link>
        <Link className="button button--danger" href={`${base}/edit/delete`} prefetch={false}>
          {d.productForm.deleteLink}
        </Link>
      </nav>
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
          className="button"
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
