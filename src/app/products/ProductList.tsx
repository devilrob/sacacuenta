/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Dictionary } from '../../i18n';
import { Empty, ErrorState, Loading } from '../../ui';
import { ProductCard } from '../../ui/products';
import { loadProductPage, toCardView, type ApiProduct } from './model';

export type ListState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly products: readonly ApiProduct[]; readonly nextCursor: string | null; readonly loadingMore: boolean; readonly moreFailed: boolean };

/**
 * Product list (client). The user's products are loaded after the page frame renders, from the existing
 * `GET /api/products` (which owns the anonymous identity, ARC-ID-7). Until the API answers only a truthful loading
 * state is shown; a failure is an error state; nothing is invented. Above the list is only the contextual "Añadir producto"
 * link to the create form (`/products/new`); the list itself is unchanged.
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

  return (
    <>
      <Link className="products-button" href="/products/new">
        {d.productForm.addLink}
      </Link>
      <ProductListView state={state} dictionary={d} onRetry={retry} onLoadMore={loadMore} />
    </>
  );
}

/** The list for one state: loading, error (with retry), empty, or the cards (with "load more" while a page follows). */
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
  if (state.kind === 'loading') return <Loading message={d.products.loading} />;
  if (state.kind === 'error') {
    return (
      <>
        <ErrorState message={d.products.error} />
        <button type="button" className="products-button" onClick={onRetry}>
          {d.products.retry}
        </button>
      </>
    );
  }
  if (state.products.length === 0) return <Empty message={d.products.empty} />;
  return (
    <>
      <ul className="product-list" aria-label={d.products.listLabel}>
        {state.products.map((product) => {
          const card = toCardView(product, d);
          return (
            <ProductCard
              key={card.id}
              href={card.href}
              name={card.name}
              quantity={card.quantity}
              price={card.price}
              priceValue={card.priceValue}
              chip={card.chip}
              quantityLabel={d.products.quantityLabel}
              priceLabel={d.products.priceLabel}
              noValue={d.products.noValue}
            />
          );
        })}
      </ul>
      {state.moreFailed ? <ErrorState message={d.products.error} /> : null}
      {state.nextCursor === null ? null : (
        <button type="button" className="products-button" disabled={state.loadingMore} onClick={() => onLoadMore(state)}>
          {d.products.loadMore}
        </button>
      )}
    </>
  );
}
