/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProductDetailBody } from '../../../src/app/products/[id]/ProductDetail';
import { parseDetailBody, toCurrentView, toHistoricalView, type ApiCurrent, type ApiHistorical, type ApiProduct } from '../../../src/app/products/model';
import { getDictionary } from '../../../src/i18n';
import { installMigratedTemplate } from '../../identity/support';
import { SwitchableProvider, mockProvider, productBody, rig } from './support';

/**
 * Canonical attribution in product detail: exactly
 * `Fuente: elTOQUE · Tasas referenciales`, only `elTOQUE` linked to https://eltoque.com/tasas-de-cambio-cuba, beside the
 * CURRENT rates whose recorded source is `eltoque` (kept while STALE or EXPIRED) and beside a recorded acquisition snapshot
 * ONLY when that snapshot records `eltoque`. Never for mock, manual or a user-typed snapshot, and never
 * because the product also has provider rates elsewhere in the page: each block attributes the data it shows.
 */

installMigratedTemplate();
const d = getDictionary();
const p = d.products;
const HOUR = 3_600_000;
const CANONICAL_TEXT = 'Fuente: elTOQUE · Tasas referenciales';
const CANONICAL_URL = 'https://eltoque.com/tasas-de-cambio-cuba';
const LINK = `Fuente: <a href="${CANONICAL_URL}" rel="noreferrer">elTOQUE</a> · Tasas referenciales`;
const text = (markup: string) => markup.replace(/<[^>]*>/g, '');

const renderDetail = (product: ApiProduct) => renderToStaticMarkup(createElement(ProductDetailBody, { result: { kind: 'ok', product }, dictionary: d }));
const block = (html: string, title: string) => {
  const start = html.indexOf(`<h2 class="section-title">${title}</h2>`);
  expect(start, title).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</section>', start));
};
const detailOf = async (response: Response): Promise<ApiProduct> => {
  expect(response.status).toBe(200);
  const product = parseDetailBody(await response.json());
  expect(product).not.toBeNull();
  return product!;
};

/** An API-shaped product whose historical snapshot and current rate carry the given recorded sources. */
function product(snapshot: ApiHistorical['rateSnapshot'], rate: { source: string | null; isMock?: boolean; status?: 'FRESH' | 'STALE' | 'EXPIRED' | 'UNAVAILABLE'; isFallback?: boolean }): ApiProduct {
  const status = rate.status ?? 'FRESH';
  const current: ApiCurrent = {
    status: status === 'EXPIRED' ? 'RATES_EXPIRED' : status === 'UNAVAILABLE' ? 'RATES_UNAVAILABLE' : 'OK',
    rateStatus: status,
    rates: [{ code: 'USD', cupPerUnit: status === 'UNAVAILABLE' ? null : '710.00', status, ageSeconds: status === 'UNAVAILABLE' ? null : 120, source: rate.source, isMock: rate.isMock ?? false, isFallback: rate.isFallback ?? false }],
    comparison: { status: 'UNAVAILABLE' },
  };
  return {
    id: 'b8d7c1a2-4f6e-4a3b-9c2d-1e0f9a8b7c6d',
    name: 'Aceite',
    quantityOnHand: 12,
    additionalCosts: [],
    valuation: {
      historical: { purchaseAmount: '50', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 3, purchasedAt: '2030-01-10', rateSnapshot: snapshot, purchase: 1, revision: 1, corrected: false, historicalBasisCup: '103500' },
      current,
    },
  };
}
const valued = (...args: Parameters<typeof product>) => ({ valuation: product(...args).valuation! });
const snap = (source: string, isMock = false): ApiHistorical['rateSnapshot'] => ({ cupPerUnit: '690.00', source, isMock });

describe('Product detail: the recorded acquisition snapshot', () => {
  it('a snapshot that RECORDS eltoque: value, then the exact attribution with the one link, in the snapshot fact', () => {
    const view = toHistoricalView(product(snap('eltoque'), { source: null, status: 'UNAVAILABLE' }).valuation!.historical, d);
    expect(view.snapshot).toBe(`690 ${d.rates.unit}`);
    expect(view.snapshotAttribution).toEqual({ before: 'Fuente: ', name: 'elTOQUE', url: CANONICAL_URL, after: ' · Tasas referenciales' });
    const hist = block(renderDetail(product(snap('eltoque'), { source: null, status: 'UNAVAILABLE' })), p.historicalTitle);
    expect(hist).toContain(`<dt>${p.snapshotLabel}</dt><dd>690 ${d.rates.unit} <span class="product-attribution">${LINK}</span></dd>`);
    expect(text(hist)).toContain(CANONICAL_TEXT);
    expect(hist.match(/<a /g)).toHaveLength(1);
    expect(hist.match(/<a [^>]*>([^<]*)<\/a>/)?.[1]).toBe('elTOQUE');
  });

  it('says when its source dated a verified rate, in Havana time', () => {
    const dated = (source: string) => toHistoricalView(product({ ...snap(source)!, observedAt: '2030-01-10T15:30:00.000Z' }, { source: null, status: 'UNAVAILABLE' }).valuation!.historical, d);
    expect(dated('eltoque')).toMatchObject({ snapshot: '690 CUP · 10/01/2030, 10:30 (hora de La Habana)', snapshotAttribution: { name: 'elTOQUE' } });
    expect(dated('manual').snapshot).toBe('690 CUP · 10/01/2030, 10:30 (hora de La Habana) · Tasa manual');
  });

  it.each([
    ['user (P06T04-B-001)', snap('user'), p.snapshotRecorded],
    ['the reader\'s own', snap('personal'), d.rateSource.user],
    ['manual', snap('manual'), d.rateSource.manual],
    ['mock', snap('mock', true), d.rateSource.mock],
    ['another source', snap('something-new'), p.snapshotRecorded],
    ['eltoque flagged mock', snap('eltoque', true), d.rateSource.mock],
    ['an inherited object key', snap('constructor'), p.snapshotRecorded],
    ['no snapshot', null, null],
  ] as const)('is not attributed: %s', (_name, snapshot, label) => {
    const view = toHistoricalView(product(snapshot, { source: null, status: 'UNAVAILABLE' }).valuation!.historical, d);
    expect(view.snapshotAttribution).toBeNull();
    const hist = block(renderDetail(product(snapshot, { source: null, status: 'UNAVAILABLE' })), p.historicalTitle);
    expect(hist).not.toContain('elTOQUE');
    expect(hist).not.toContain('Tasas referenciales');
    expect(hist).not.toContain('<a ');
    if (snapshot !== null) expect(hist).toContain(`690 ${d.rates.unit}`); // the value is always shown
    if (label !== null) expect(hist).toContain(label);
  });

  it('regression a user-typed snapshot is never presented as provider data, even beside provider rates', () => {
    const html = renderDetail(product(snap('user'), { source: 'eltoque' }));
    const hist = block(html, p.historicalTitle);
    expect(hist).not.toMatch(/elTOQUE|Fuente|proveedor|Tasas referenciales/);
    expect(hist).toContain(`<dt>${p.snapshotLabel}</dt><dd>690 ${d.rates.unit} · ${p.snapshotRecorded}</dd>`);
    expect(block(html, p.currentTitle)).toContain(LINK); // the current rate IS from the provider, in its own block
  });
});

describe('Product detail: current rates', () => {
  it.each([
    ['FRESH', { status: 'FRESH' as const }],
    ['STALE (fallback)', { status: 'STALE' as const, isFallback: true }],
    ['EXPIRED', { status: 'EXPIRED' as const, isFallback: true }],
  ])('eltoque %s rate: attributed, with its state, no generic provider note', (_name, rate) => {
    const view = toCurrentView(valued(snap('user'), { source: 'eltoque', ...rate }), d);
    expect(view.rates[0]?.attribution).toEqual({ before: 'Fuente: ', name: 'elTOQUE', url: CANONICAL_URL, after: ' · Tasas referenciales' });
    expect(view.rates[0]?.notes).not.toContain(d.rateSource.provider);
    const cur = block(renderDetail(product(snap('user'), { source: 'eltoque', ...rate })), p.currentTitle);
    expect(cur).toContain(`<span class="product-attribution">${LINK}</span>`);
    expect(cur).toContain(`data-status="${rate.status}">${d.rateStatus[rate.status]}, hace 2 min</span>`);
    expect(cur.match(/<a /g)).toHaveLength(1);
    expect(cur).not.toContain(d.rateSource.provider);
  });

  it.each([
    ['mock', { source: 'mock', isMock: true }, d.rateSource.mock],
    ['manual', { source: 'manual' }, d.rateSource.manual],
    ['user', { source: 'user' }, d.rateSource.user],
    ['another provider', { source: 'provider-x' }, d.rateSource.provider],
    ['eltoque flagged mock', { source: 'eltoque', isMock: true }, d.rateSource.mock],
    ['no source (UNAVAILABLE)', { source: null, status: 'UNAVAILABLE' as const }, null],
  ])('is not attributed: %s', (_name, rate, label) => {
    const view = toCurrentView(valued(snap('user'), rate), d);
    expect(view.rates[0]?.attribution).toBeNull();
    const cur = block(renderDetail(product(snap('user'), rate)), p.currentTitle);
    expect(cur).not.toContain('elTOQUE');
    expect(cur).not.toContain('Tasas referenciales');
    expect(cur).not.toContain('<a ');
    if (label !== null) expect(cur).toContain(label);
  });

  it('a product with a recorded eltoque snapshot and a MANUAL current rate attributes only the snapshot (not the manual rate)', () => {
    const html = renderDetail(product(snap('eltoque'), { source: 'manual' }));
    expect(block(html, p.historicalTitle)).toContain(LINK);
    const cur = block(html, p.currentTitle);
    expect(cur).not.toContain('elTOQUE');
    expect(cur).toContain(d.rateSource.manual);
  });
});

describe('Product detail over REAL API responses (accepted P05 handlers + rate service)', () => {
  it('provider rates (source eltoque) with a user-typed snapshot: current attributed, historical not; STALE keeps it; EXPIRED keeps it', async () => {
    const provider = new SwitchableProvider();
    const r = rig('products-attribution', provider);
    const created = await r.create(productBody());
    await r.list();

    const fresh = await detailOf(await r.get(created.id));
    expect(fresh.valuation!.current.rates[0]).toMatchObject({ source: 'eltoque', isMock: false, status: 'FRESH' });
    expect(fresh.valuation!.historical.rateSnapshot).toEqual({ cupPerUnit: '700.00', source: 'user', isMock: false });
    let html = renderDetail(fresh);
    expect(block(html, p.currentTitle)).toContain(LINK);
    expect(block(html, p.historicalTitle)).not.toMatch(/elTOQUE|Fuente/);

    provider.failing = true;
    r.clock.set(r.clock.now().getTime() + 301_000);
    const stale = await detailOf(await r.get(created.id));
    expect(stale.valuation!.current).toMatchObject({ status: 'OK', rateStatus: 'STALE' });
    html = renderDetail(stale);
    expect(block(html, p.currentTitle)).toContain(LINK);
    expect(block(html, p.currentTitle)).toContain(`data-status="STALE">${d.rateStatus.STALE}, `);
    expect(block(html, p.historicalTitle)).not.toMatch(/elTOQUE|Fuente/);

    r.clock.set(r.clock.now().getTime() + 49 * HOUR);
    const expired = await detailOf(await r.get(created.id));
    expect(expired.valuation!.current).toMatchObject({ status: 'RATES_EXPIRED', rateStatus: 'EXPIRED' });
    html = renderDetail(expired);
    expect(block(html, p.currentTitle)).toContain(LINK);
    expect(block(html, p.currentTitle)).toContain(`data-status="EXPIRED">${d.rateStatus.EXPIRED}, `);
    expect(block(html, p.historicalTitle)).not.toMatch(/elTOQUE|Fuente/);
  });

  it('mock provider (source mock): no attribution anywhere in the detail', async () => {
    const r = rig('products-attribution-mock', mockProvider());
    const created = await r.create(productBody());
    const product = await detailOf(await r.get(created.id));
    expect(product.valuation!.current.rates[0]).toMatchObject({ source: 'mock', isMock: true });
    const html = renderDetail(product);
    expect(html).not.toContain('elTOQUE');
    expect(html).not.toContain('Tasas referenciales');
    expect(html).not.toContain(CANONICAL_URL);
  });
});
