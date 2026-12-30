/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { describe, expect, it, vi } from 'vitest';
import CorrectProductPage, { metadata as correctMetadata } from '../../../../src/app/products/[id]/edit/correct/page';
import DeleteProductPage, { metadata as deleteMetadata } from '../../../../src/app/products/[id]/edit/delete/page';
import EditProductPage, { metadata as editMetadata } from '../../../../src/app/products/[id]/edit/page';
import { ProductDetailBody } from '../../../../src/app/products/[id]/ProductDetail';
import { parseDetailBody, NO_FILTERS, parseListBody } from '../../../../src/app/products/model';
import NewProductPage, { metadata as newMetadata } from '../../../../src/app/products/new/page';
import { ProductList, ProductListView } from '../../../../src/app/products/ProductList';
import RootLayout from '../../../../src/app/layout';
import { getDictionary } from '../../../../src/i18n';
import { primaryNavigation } from '../../../../src/ui';
import { installMigratedTemplate } from '../../../identity/support';
import { apiRig } from './support';

/**
 * Routes and entry points. `/products/new` is a static segment (it takes precedence over `/products/[id]`);
 * the edit, correction and delete flows live under `/products/{id}/edit`. Frames are server-rendered, carry no user
 * data and read no session (ARC-ID-7). The forms are reachable contextually — "Añadir producto" on the list, "Editar",
 * "Corregir costo original" and "Eliminar" on the detail — and the global navigation is unchanged (project decision).
 */

installMigratedTemplate();
const d = getDictionary();
const f = d.productForm;
const root = join(__dirname, '../../../..');

/** The client forms read the App Router (for the post-success redirect); server rendering here gets an inert one. */
const router = { back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() } as unknown as AppRouterInstance;
const inRouter = (node: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router }, node));

describe('Contextual entry points (no global navigation entry)', () => {
  it('/products: the "Añadir producto" link to /products/new is part of the list in every state (server-rendered too)', () => {
    const html = renderToStaticMarkup(createElement(ProductList, { dictionary: d }));
    expect(html).toContain(`<a class="button button--main" href="/products/new">${f.addLink}</a>`);
    expect(html).toContain(
      `<div class="ui-state ui-state--loading" role="status"><p class="ui-state__message">${d.products.loading}</p></div>`,
    );
    // The list states themselves are unchanged (the view has no link of its own).
    const view = (state: Parameters<typeof ProductListView>[0]['state']) => renderToStaticMarkup(createElement(ProductListView, { state, filters: NO_FILTERS, currency: 'CUP', dictionary: d, onRetry: () => {}, onLoadMore: () => {}, onFilter: () => {}, onCurrency: () => {} }));
    expect(view({ kind: 'loading' })).not.toContain('/products/new');
    // An empty list has it in its middle instead, once.
    expect(view({ kind: 'ready', page: parseListBody({ data: [] })!, loadingMore: false, moreFailed: false }).match(/\/products\/new/g)).toHaveLength(1);
  });

  it('the detail offers Editar, Corregir costo original and Eliminar, as links (visiting the detail changes nothing)', async () => {
    const rig = apiRig('p06t05-entry-detail');
    const created = await rig.fetch('/api/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Arroz', quantityOnHand: 1, marginPercent: '10', acquisition: { purchaseAmount: '5', purchaseCurrency: 'CUP', amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2030-01-10' } }),
    });
    const product = parseDetailBody(await created.json())!;
    const html = renderToStaticMarkup(createElement(ProductDetailBody, { result: { kind: 'ok', product }, dictionary: d }));
    const id = product.id;
    expect(html).toContain(
      `<nav class="product-actions" aria-label="${f.actionsLabel}">` +
        `<a class="button" href="/products/${id}/edit">${f.editLink}</a>` +
        `<a class="button" href="/products/${id}/edit/correct">${f.correctLink}</a>` +
        `<a class="button button--danger" href="/products/${id}/edit/delete">${f.deleteLink}</a></nav>`,
    );
    // What a merchant does every day comes first, before the figures.
    expect(html.indexOf(`<a class="button button--main" href="/products/${id}/restock">${d.productStock.addLink}</a><a class="button" href="/products/${id}/quantity">${d.productStock.quantityLink}</a>`)).toBeGreaterThan(0);
    expect(html.indexOf('/restock')).toBeLessThan(html.indexOf('product-summary'));
    expect(html).not.toContain('product-history'); // one purchase is already on the page
    expect(html).not.toMatch(/<form|<button/);
  });

  it('the global/bottom navigation has no "Añadir" destination', async () => {
    expect(primaryNavigation.map((item) => item.href)).toEqual(['/', '/products', '/rates']);
    const shell = inRouter(createElement(RootLayout, null, await NewProductPage()));
    expect(shell.match(/<a class="bottom-nav__link" href="[^"]*">/g)).toEqual(['<a class="bottom-nav__link" href="/">', '<a class="bottom-nav__link" href="/products">', '<a class="bottom-nav__link" href="/rates">']);
  });
});

describe('Server-rendered frames (no user data, no session, no request during server rendering)', () => {
  it('/products/new: back link, one h1, the create form — inside exactly one shell main', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const html = inRouter(createElement(RootLayout, null, await NewProductPage()));
    expect((html.match(/<main[\s>]/g) ?? []).length).toBe(1);
    expect((html.match(/<h1[\s>]/g) ?? []).length).toBe(1);
    expect(html).toContain(`<section class="products"><a class="products__back" href="/products">${d.products.backToList}</a><h1 class="page-title">${f.createTitle}</h1>`);
    expect(html).toContain(`<form class="product-form" aria-label="${f.createTitle}" noValidate="">`);
    expect(newMetadata.title).toBe(`${f.createTitle} · ${d.app.name}`);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it.each([
    ['edit', EditProductPage, f.editTitle, editMetadata],
    ['correct', CorrectProductPage, f.correctTitle, correctMetadata],
    ['delete', DeleteProductPage, f.deleteTitle, deleteMetadata],
  ] as const)('/products/{id}/edit (%s): back link to the product, one h1 and a truthful loading state — no form before the product loads', async (_, Page, title, metadata) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const html = inRouter(createElement(RootLayout, null, await Page({ params: Promise.resolve({ id: 'abc' }) })));
    expect((html.match(/<main[\s>]/g) ?? []).length).toBe(1);
    expect((html.match(/<h1[\s>]/g) ?? []).length).toBe(1);
    expect(html).toContain(`<a class="products__back" href="/products/abc">${f.backToProduct}</a><h1 class="page-title">${title}</h1>`);
    expect(html).toContain(`<div class="ui-state ui-state--loading" role="status"><p class="ui-state__message">${d.products.loadingOne}</p></div>`);
    expect(html).not.toMatch(/<form|<input|product-block/);
    expect(metadata.title).toBe(`${title} · ${d.app.name}`);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('client components redirect only through the submission success callback (no optimistic navigation)', () => {
    for (const file of ['new/CreateProduct.tsx', '[id]/edit/EditProduct.tsx', '[id]/edit/correct/CorrectProduct.tsx', '[id]/edit/delete/DeleteProduct.tsx']) {
      const source = readFileSync(join(root, 'src/app/products', file), 'utf8');
      const pushes = source.match(/router\.(push|replace)\(/g) ?? [];
      expect(pushes, file).toHaveLength(1);
      expect(source, file).toMatch(/useState\(\(\) => createSubmission\(fetch, dispatch, \([^)]*\) => router\.push\(/);
      expect(source, file).not.toMatch(/location\.|window\.|dispatch\(\{ type: 'result'/);
    }
  });
});
