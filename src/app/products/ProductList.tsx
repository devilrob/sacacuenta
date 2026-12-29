/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Dictionary } from '../../i18n';
import { EmptyPanel, ErrorState, Loading } from '../../ui';
import { ProductRow } from '../../ui/products';
import { RateNotices } from '../../ui/rates/RateParts';
import { loadProductPage, ratesOf, toCardView, type ApiProduct } from './model';

export type ListState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly products: readonly ApiProduct[]; readonly nextCursor: string | null; readonly loadingMore: boolean; readonly moreFailed: boolean };

/**
 * Product list (client). The user's products are loaded after the page frame renders, from the existing
 * `GET /api/products` (which owns the anonymous identity, ARC-ID-7). Until the API answers only a truthful loading
 * state is shown; a failure is an error state; nothing is invented.
 */
export function ProductList({ dictionary: d }: { dictionary: Dictionary }) {
  const [state, setState] = useState<ListState>({ kind: 'loading' });
  /** Flipped by "retry" to run the load effect again. */
  const [attempt, setAttempt] = useState(false);

  useEffect(() => {
    let active = true;
    void loadProductPage(fetch, null).then((result) => {
      if (!active) return;
      setState(result.kind === 'ok' ? { kind: 'ready', products: result.page.products, nextCursor: result.page.nextCursor, loadingMore: false, moreFailed: false } : { kind: 'error' });
    });
    return () => {
      active = false;
    };
  }, [attempt]);

  const retry = () => {
    setState({ kind: 'loading' });
    setAttempt((value) => !value);
  };

  const loadMore = (current: Extract<ListState, { kind: 'ready' }>) => {
    setState({ ...current, loadingMore: true, moreFailed: false });
    void loadProductPage(fetch, current.nextCursor).then((result) =>
      setState(
        result.kind === 'ok'
          ? { kind: 'ready', products: [...current.products, ...result.page.products], nextCursor: result.page.nextCursor, loadingMore: false, moreFailed: false }
          : { ...current, loadingMore: false, moreFailed: true },
      ),
    );
  };

  const isEmpty = state.kind === 'ready' && state.products.length === 0;
  return (
    <>
      <div className="products-head">
        <div>
          <h1 className="page-title">{d.products.title}</h1>
          <p className="page-lead">{d.products.intro}</p>
        </div>
        {/* The empty list has the same link in its middle. */}
        {isEmpty ? null : (
          <Link className="button button--main" href="/products/new" prefetch={false}>
            {d.productForm.addLink}
          </Link>
        )}
      </div>
      <ProductListView state={state} dictionary={d} onRetry={retry} onLoadMore={loadMore} />
    </>
  );
}

/** The list for one state: loading, error (with retry), empty, or the products (with "load more" while a page follows). */
export function ProductListView({
  state,
  dictionary: d,
  onRetry,
  onLoadMore,
}: {
  state: ListState;
  dictionary: Dictionary;
  onRetry: () => void;
  onLoadMore: (state: Extract<ListState, { kind: 'ready' }>) => void;
}) {
  if (state.kind === 'loading') {
    return (
      <>
        <Loading message={d.products.loading} />
        <div className="products-skeleton" aria-hidden="true" />
        <div className="products-skeleton" aria-hidden="true" />
      </>
    );
  }
  if (state.kind === 'error') {
    return (
      <>
        <ErrorState message={d.products.error} />
        <button type="button" className="button" onClick={onRetry}>
          {d.products.retry}
        </button>
      </>
    );
  }
  const p = d.products;
  if (state.products.length === 0) return <EmptyPanel icon="products" title={p.empty} text={p.emptyText} href="/products/new" action={d.productForm.addLink} />;
  return (
    <>
      <RateNotices rates={ratesOf(state.products)} partial dictionary={d} />
      <div className="table-box">
        <table className="table" aria-label={p.listLabel}>
          <thead>
            <tr>
              <th scope="col">{p.nameLabel}</th>
              <th scope="col" className="table__number">
                {p.quantityLabel}
              </th>
              <th scope="col" className="table__number">
                {p.costTodayLabel}
              </th>
              <th scope="col" className="table__number">
                {p.priceLabel}
              </th>
              <th scope="col">{p.changeLabel}</th>
            </tr>
          </thead>
          <tbody>
            {state.products.map((product) => {
              const { id, ...card } = toCardView(product, d);
              return <ProductRow key={id} {...card} labels={{ quantity: p.quantityLabel, cost: p.costTodayLabel, price: p.priceLabel, change: p.changeLabel }} noValue={p.noValue} />;
            })}
          </tbody>
        </table>
      </div>
      {state.moreFailed ? <ErrorState message={d.products.error} /> : null}
      {state.nextCursor === null ? null : (
        <button type="button" className="button" disabled={state.loadingMore} onClick={() => onLoadMore(state)}>
          {d.products.loadMore}
        </button>
      )}
      <p className="products-note">{p.onlyHere}</p>
    </>
  );
}
