/** Author: Roberto Martin — www.getconnection.us */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import ProductDetailPage from '../../../src/app/products/[id]/page';
import { ProductDetail } from '../../../src/app/products/[id]/ProductDetail';
import { detailUrl, listUrl, loadProduct, loadProductPage, NO_FILTERS, parseListBody, type ApiProduct, type ListPage } from '../../../src/app/products/model';
import ProductsPage, { metadata } from '../../../src/app/products/page';
import { ProductList, ProductListView, type ListState } from '../../../src/app/products/ProductList';
import RootLayout from '../../../src/app/layout';
import { getDictionary } from '../../../src/i18n';

/**
 * Routes (project data-path ruling, ARC-UX-3, ARC-ID-7): server-rendered frames that carry no user data, with
 * the user's products loaded by client code from the existing `/api/products` and `/api/products/{id}`. Server
 * rendering runs no effects, so what these frames show is exactly what the server sends before any API call.
 */

const d = getDictionary();
const p = d.products;
const EMPTY_PAGE: ListPage = { products: [], nextCursor: null, total: 0, summary: null, purchaseCurrencies: [], rates: [] };
const pageOf = (products: ApiProduct[], nextCursor: string | null): ListPage => ({ ...EMPTY_PAGE, products, nextCursor, total: products.length });
const root = join(__dirname, '../../..');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Server-rendered frames', () => {
  it('/products: heading, introduction and a truthful loading state — no product data, inside one shell main', () => {
    const html = renderToStaticMarkup(createElement(RootLayout, null, ProductsPage()));
    expect((html.match(/<main[\s>]/g) ?? []).length).toBe(1);
    expect(html).toContain(`<main id="contenido" class="app-main"><section class="products"><div class="products-head"><div><h1 class="page-title">${p.title}</h1>`);
    expect(html).toContain(p.intro);
    expect(html).toContain(`<div class="ui-state ui-state--loading" role="status"><p class="ui-state__message">${p.loading}</p></div>`);
    expect(html).not.toMatch(/product-card|product-block|<data/);
    expect(html).toContain('<a class="bottom-nav__link" href="/products">');
    expect(metadata.title).toBe(`${p.title} · ${d.app.name}`);
  });

  it('/products/{id}: back link and a truthful loading state — no product data', async () => {
    const html = renderToStaticMarkup(await ProductDetailPage({ params: Promise.resolve({ id: 'abc' }) }));
    expect(html).toContain(`<a class="products__back" href="/products">${p.backToList}</a>`);
    expect(html).toContain(p.loadingOne);
    expect(html).not.toMatch(/product-block|<data|abc/);
  });

  it('the client components start in the loading state on the server (no fetch happens during server rendering)', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(renderToStaticMarkup(createElement(ProductList, { dictionary: d }))).toContain(p.loading);
    expect(renderToStaticMarkup(createElement(ProductDetail, { id: 'x', dictionary: d }))).toContain(p.loadingOne);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('routes: /products and /products/[id] exist, with /products/new and the /products/[id]/edit flows (edit, correct, delete)', () => {
    expect(existsSync(join(root, 'src/app/products/page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'src/app/products/[id]/page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'src/app/products/new/page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'src/app/products/[id]/edit/page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'src/app/products/[id]/edit/correct/page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'src/app/products/[id]/edit/delete/page.tsx'))).toBe(true);
  });
});

describe('Client loading through the existing APIs (never invented data)', () => {
  it('the list and detail loaders call only the existing API paths, same-origin, no store', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fake = async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return json({ data: [], meta: { limit: 20, nextCursor: null } });
    };
    await loadProductPage(fake, NO_FILTERS, null);
    await loadProductPage(fake, { search: ' Café & té ', show: 'IN_STOCK', currency: 'USD' }, 'c:1/2');
    await loadProduct(async (url, init) => (calls.push([url, init]), json({ data: { id: 'a', name: 'n', quantityOnHand: 1, additionalCosts: [] } })), 'a b');
    expect(calls.map(([url]) => url)).toEqual(['/api/products/overview', '/api/products/overview?q=Caf%C3%A9+%26+t%C3%A9&show=IN_STOCK&currency=USD&cursor=c%3A1%2F2', '/api/products/a%20b']);
    for (const [, init] of calls) expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' });
    expect(listUrl(NO_FILTERS, null)).toBe('/api/products/overview');
    expect(detailUrl('x')).toBe('/api/products/x');
  });

  it('empty list → empty page; next cursor kept for "load more"', async () => {
    expect(await loadProductPage(async () => json({ data: [], meta: { limit: 20, nextCursor: null } }), NO_FILTERS, null)).toEqual({ kind: 'ok', page: { ...EMPTY_PAGE, nextCursor: null } });
    const page = await loadProductPage(async () => json({ data: [], meta: { limit: 1, nextCursor: 'abc' } }), NO_FILTERS, null);
    expect(page).toEqual({ kind: 'ok', page: { ...EMPTY_PAGE, nextCursor: 'abc' } });
  });

  it.each([
    ['a 500', () => json({ error: { code: 'INTERNAL_ERROR' } }, 500)],
    ['a 503', () => json({ error: { code: 'SERVICE_UNAVAILABLE' } }, 503)],
    ['a malformed body', () => json({ data: 'nope' })],
    ['a product without its fields', () => json({ data: [{ id: 1 }] })],
    ['non-JSON', () => new Response('<html>', { status: 200 })],
  ])('%s → error state (no data, no raw message)', async (_name, make) => {
    expect(await loadProductPage(async () => make(), NO_FILTERS, null)).toEqual({ kind: 'error' });
  });

  it('a network failure → error state', async () => {
    expect(await loadProductPage(async () => Promise.reject(new Error('offline')), NO_FILTERS, null)).toEqual({ kind: 'error' });
    expect(await loadProduct(async () => Promise.reject(new Error('offline')), 'x')).toEqual({ kind: 'error' });
  });

  it('detail: 404 → not found; 500 or malformed → error; a product → ok', async () => {
    expect(await loadProduct(async () => json({ error: { code: 'NOT_FOUND' } }, 404), 'x')).toEqual({ kind: 'notFound' });
    expect(await loadProduct(async () => json({ error: {} }, 500), 'x')).toEqual({ kind: 'error' });
    expect(await loadProduct(async () => json({ data: null }), 'x')).toEqual({ kind: 'error' });
    expect((await loadProduct(async () => json({ data: { id: 'a', name: 'n', quantityOnHand: 1, additionalCosts: [] } }), 'a')).kind).toBe('ok');
  });

  it('parseListBody refuses anything that is not the list envelope', () => {
    expect(parseListBody(null)).toBeNull();
    expect(parseListBody({ data: {} })).toBeNull();
    expect(parseListBody({ data: [] })).toEqual(EMPTY_PAGE);
  });
});

describe('List states (truthful loading, error, empty and list; nothing invented)', () => {
  const view = (state: ListState) => renderToStaticMarkup(createElement(ProductListView, { state, filters: NO_FILTERS, currency: 'CUP', dictionary: d, onRetry: () => {}, onLoadMore: () => {}, onFilter: () => {}, onCurrency: () => {} }));
  const product = { id: 'a1', name: 'Frijoles', quantityOnHand: 3, additionalCosts: [] };

  it('empty: what the page is for and how to start, no list, no "load more"', () => {
    const html = view({ kind: 'ready', page: pageOf([], null), loadingMore: false, moreFailed: false });
    expect(html).toContain(`<h2 class="empty-panel__title">${p.empty}</h2>`);
    expect(html).toContain(p.emptyText);
    expect(html).not.toMatch(/<table|product-card|rates-notice/);
    expect(html).not.toContain(p.loadMore);
  });

  it('error: a safe alert and a retry button, no data', () => {
    const html = view({ kind: 'error' });
    expect(html).toContain(`<div class="ui-state ui-state--error" role="alert"><p class="ui-state__message">${p.error}</p></div>`);
    expect(html).toContain(`<button type="button" class="button">${p.retry}</button>`);
    expect(html).not.toContain('product-card');
  });

  it('loading: the status message only', () => {
    const html = view({ kind: 'loading' });
    expect(html.startsWith(`<div class="ui-state ui-state--loading" role="status"><p class="ui-state__message">${p.loading}</p></div>`)).toBe(true);
    // The grey blocks say nothing, and screen readers skip them.
    expect(html.replace(/<div class="products-skeleton" aria-hidden="true"><\/div>/g, '').replace(/^<div[^>]*><p[^>]*>[^<]*<\/p><\/div>/, '')).toBe('');
  });

  it('ready: one row per product in a labelled table; "load more" only while a next page exists; a failed page is reported', () => {
    const html = view({ kind: 'ready', page: pageOf([product, { ...product, id: 'a2', name: 'Café' }], 'next'), loadingMore: false, moreFailed: true });
    expect(html).toContain(`<table class="table" aria-label="${p.listLabel}">`);
    expect([...html.matchAll(/class="product-card__link" href="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]])).toEqual([['/products/a1', 'Frijoles'], ['/products/a2', 'Café']]);
    expect(html).toContain(`<button type="button" class="button">${p.loadMore}</button>`);
    expect(html).toContain(p.error);
    expect(html.match(/<tr class="product-card">/g)).toHaveLength(2);
    // Products without rates cannot say that the site has none.
    expect(html).not.toContain('rates-notice');
    expect(view({ kind: 'ready', page: pageOf([product], null), loadingMore: false, moreFailed: false })).not.toContain(p.loadMore);
  });
});
