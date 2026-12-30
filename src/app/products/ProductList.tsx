/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Dictionary } from '../../i18n';
import { EmptyPanel, ErrorState, Loading } from '../../ui';
import { ProductRow } from '../../ui/products';
import { RateNotices } from '../../ui/rates/RateParts';
import { chooseDisplayCurrency, useDisplayCurrency } from '../display-currency';
import { displayCurrency, exportUrl, loadProductPage, NO_FILTERS, ratesOf, toCardView, type ApiProduct, type DisplayCurrency, type Filters, type ListPage } from './model';
import { ProductTools, Totals } from './ProductTools';

export type ListState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly page: ListPage; readonly loadingMore: boolean; readonly moreFailed: boolean };

/** Long enough not to ask on every letter. */
const TYPING_MS = 250;

/**
 * Product list (client). The user's products are loaded after the page frame renders, from `GET /api/products/overview` (which owns the anonymous
 * identity, ARC-ID-7), which also searches, filters and adds up. Until the API answers only a truthful loading state is shown; a failure is an error
 * state; nothing is invented. While a new search is on its way the previous list stays, and an answer that arrives late is ignored.
 */
export function ProductList({ dictionary: d }: { dictionary: Dictionary }) {
  const [state, setState] = useState<ListState>({ kind: 'loading' });
  /** What to ask for; a new object asks again. */
  const [request, setRequest] = useState({ filters: NO_FILTERS, wait: 0 });
  const code = useDisplayCurrency();

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      void loadProductPage(fetch, request.filters, null).then((result) => {
        if (active) setState(result.kind === 'ok' ? { kind: 'ready', page: result.page, loadingMore: false, moreFailed: false } : { kind: 'error' });
      });
    }, request.wait);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [request]);

  const retry = () => {
    setState({ kind: 'loading' });
    setRequest({ ...request, wait: 0 });
  };

  const loadMore = (current: Ready) => {
    const waiting: Ready = { ...current, loadingMore: true, moreFailed: false };
    setState(waiting);
    void loadProductPage(fetch, request.filters, current.page.nextCursor).then((result) =>
      setState((now) => {
        if (now !== waiting) return now; // another search has answered in between
        return result.kind === 'ok'
          ? { kind: 'ready', page: { ...result.page, products: [...current.page.products, ...result.page.products] }, loadingMore: false, moreFailed: false }
          : { ...current, loadingMore: false, moreFailed: true };
      }),
    );
  };

  const isEmpty = state.kind === 'ready' && state.page.total === 0;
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
      <ProductListView
        state={state}
        filters={request.filters}
        currency={code}
        dictionary={d}
        onRetry={retry}
        onLoadMore={loadMore}
        onFilter={(filters) => setRequest({ filters, wait: filters.search === request.filters.search ? 0 : TYPING_MS })}
        onCurrency={chooseDisplayCurrency}
      />
    </>
  );
}

type Ready = Extract<ListState, { kind: 'ready' }>;

export type ProductListViewProps = {
  state: ListState;
  filters: Filters;
  /** The code the reader wants the prices in. */
  currency: string;
  dictionary: Dictionary;
  onRetry: () => void;
  onLoadMore: (state: Ready) => void;
  onFilter: (filters: Filters) => void;
  onCurrency: (code: string) => void;
};

/** The list for one state: loading, error (with retry), empty, or the totals, the filters and the products (with "load more" while a page follows). */
export function ProductListView({ state, filters, currency, dictionary: d, onRetry, onLoadMore, onFilter, onCurrency }: ProductListViewProps) {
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
  const { page } = state;
  if (page.total === 0) {
    return (
      <>
        <EmptyPanel icon="products" title={p.empty} text={p.emptyText} href="/products/new" action={d.productForm.addLink} />
        <div className="product-actions products-files">
          <BackupLink dictionary={d} />
        </div>
      </>
    );
  }
  const display = displayCurrency(currency, page.rates, d);
  return (
    <>
      <RateNotices rates={ratesOf(page.products)} partial dictionary={d} />
      <Totals page={page} display={display} dictionary={d} />
      <ProductTools page={page} filters={filters} display={display} onFilter={onFilter} onDisplay={onCurrency} dictionary={d} />
      {page.products.length === 0 ? <NoneFound filters={filters} onFilter={onFilter} dictionary={d} /> : <Table products={page.products} display={display} dictionary={d} />}
      {state.moreFailed ? <ErrorState message={d.products.error} /> : null}
      {page.nextCursor === null ? null : (
        <button type="button" className="button" disabled={state.loadingMore} onClick={() => onLoadMore(state)}>
          {d.products.loadMore}
        </button>
      )}
      <div className="product-actions products-files">
        <a className="button" href={exportUrl(currency)} download>
          {p.exportCsv}
        </a>
        <BackupLink dictionary={d} />
      </div>
      <p className="products-note">{p.onlyHere}</p>
    </>
  );
}

function Table({ products, display, dictionary: d }: { products: readonly ApiProduct[]; display: DisplayCurrency; dictionary: Dictionary }) {
  const p = d.products;
  return (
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
          {products.map((product) => {
            const { id, ...card } = toCardView(product, d, display);
            return <ProductRow key={id} {...card} labels={{ quantity: p.quantityLabel, cost: p.costTodayLabel, price: p.priceLabel, change: p.changeLabel }} noValue={p.noValue} />;
          })}
        </tbody>
      </table>
    </div>
  );
}

function NoneFound({ filters, onFilter, dictionary: d }: { filters: Filters; onFilter: (filters: Filters) => void; dictionary: Dictionary }) {
  const p = d.products;
  const onlySearch = filters.show === 'ALL' && filters.currency === '';
  return (
    <div className="panel empty-panel">
      <p>{onlySearch ? p.noneFound : p.noneMatches}</p>
      <button type="button" className="button" onClick={() => onFilter(NO_FILTERS)}>
        {p.clearFilters}
      </button>
    </div>
  );
}

function BackupLink({ dictionary: d }: { dictionary: Dictionary }) {
  return (
    <Link className="button" href="/products/backup" prefetch={false}>
      {d.products.backupLink}
    </Link>
  );
}
