/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProductDetailBody } from '../../../src/app/products/[id]/ProductDetail';
import { parseDetailBody, parseListBody, toCardView, toDetailView, type ApiProduct, formatCup } from '../../../src/app/products/model';
import { getDictionary } from '../../../src/i18n';
import { ProductRow } from '../../../src/ui/products';
import { installMigratedTemplate } from '../../identity/support';
import { SwitchableProvider, mockProvider, productBody, rig } from './support';

/**
 * "component tests over API-shaped fixtures for: normal, no-snapshot, stale rate, unavailable rate,
 * mock rate; historical block renders from historical fields only". Every fixture here is a REAL response of the
 * accepted product APIs (handler + valuation, see ./support), parsed by the model and rendered
 * by the components. ARC-COST-1/5 (unavailable ≠ 0), ARC-UX-2 (rate state visible with every price).
 */

installMigratedTemplate();
const d = getDictionary();
const p = d.products;
const HOUR = 3_600_000;

const detailOf = async (response: Response): Promise<ApiProduct> => {
  expect(response.status).toBe(200);
  const product = parseDetailBody(await response.json());
  expect(product).not.toBeNull();
  return product!;
};
const renderDetail = (product: ApiProduct) => renderToStaticMarkup(createElement(ProductDetailBody, { result: { kind: 'ok', product }, dictionary: d }));
const renderCard = (product: ApiProduct) => {
  const card = toCardView(product, d);
  return renderToStaticMarkup(createElement('table', null, createElement('tbody', null, createElement(ProductRow, { ...card, labels: LABELS, noValue: p.noValue }))));
};
const LABELS = { quantity: p.quantityLabel, cost: p.costTodayLabel, price: p.priceLabel, change: p.changeLabel };
/** The text of one cell of the row, by its label. */
const cell = (html: string, label: string) => new RegExp(`<span class="table__label">${label}</span>([\\s\\S]*?)</td>`).exec(html)?.[1]?.replace(/<[^>]*>/g, '');
/** The three figures at the top of the detail. */
const summary = (html: string) => [...(/<dl class="product-summary">[\s\S]*?<\/dl>/.exec(html)?.[0] ?? '').matchAll(/<dt>([^<]+)<\/dt><dd class="number">([\s\S]*?)<\/dd>/g)].map((m) => [m[1], m[2]!.replace(/<[^>]*>/g, '')]);
/** The markup of one detail block, by its title. */
const block = (html: string, title: string) => {
  const start = html.indexOf(`<h2 class="section-title">${title}</h2>`);
  expect(start, title).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</section>', start));
};
const chips = (html: string) => [...html.matchAll(/<span class="tag tag--[a-z]+(?: product-chip--([a-z]+))?"(?: data-status="([A-Z]+)")?>([^<]+)<\/span>/g)].filter((m) => m[1] ?? m[2]).map((m) => [m[1] ?? m[2], m[3]]);

describe('Over real API responses: normal product (FRESH, provider rates, snapshot, extras)', () => {
  it('card: name, quantity, current suggested price and, being recent, no remark about its rates; detail: separated historical/current blocks and extras', async () => {
    const r = rig('products-normal', new SwitchableProvider());
    const created = await r.create(productBody({ additionalCosts: [{ label: 'Flete', amount: '10', currency: 'EUR', basis: 'PER_LOT' }] }));
    const list = parseListBody(await r.list());
    expect(list).toMatchObject({ products: [expect.objectContaining({ id: created.id, name: 'Arroz', quantityOnHand: 5 })], nextCursor: null });
    const product = list!.products[0]!;
    const { historical, current } = product.valuation!;
    expect(current.status).toBe('OK');
    expect(current.rateStatus).toBe('FRESH');

    const card = renderCard(product);
    expect(card).toContain(`<a class="product-card__link" href="/products/${created.id}">Arroz</a>`);
    expect(cell(card, p.quantityLabel)).toBe('5');
    expect(cell(card, p.costTodayLabel)).toBe(formatCup(current.unitCostCup!, d.rates.unit));
    expect(cell(card, p.changeLabel)).toBe('Subió 1 %');
    expect(card).toContain(`<data value="${current.suggestedPrice!.price}">`);
    expect(chips(card)).toEqual([]);

    const html = renderDetail(await detailOf(await r.get(created.id)));
    const hist = block(html, p.historicalTitle);
    expect(hist).toContain(`100 USD ${d.productBasis.PER_LOT}`);
    // the recorded, user-typed snapshot (API source "user"), not today's 710 — and not attributed to a provider
    expect(product.valuation!.historical.rateSnapshot).toEqual({ cupPerUnit: '700.00', source: 'user', isMock: false });
    expect(hist).toContain(`<dt>${p.snapshotLabel}</dt><dd>700 ${d.rates.unit} · ${p.snapshotRecorded}</dd>`);
    expect(hist).not.toContain(d.rateSource.provider);
    expect(hist).toContain(`<data value="${historical.historicalBasisCup}">`);
    expect(historical.historicalBasisCup).toBe('70000');
    expect(hist).not.toContain('710');
    const cur = block(html, p.currentTitle);
    expect(summary(html)).toEqual([
      [p.sellAt, formatCup(current.suggestedPrice!.price, d.rates.unit)],
      [p.replaceCost, formatCup(current.unitCostCup!, d.rates.unit)],
      [p.unitProfit, formatCup(current.suggestedPrice!.marginCup, d.rates.unit)],
    ]);
    expect(html).toContain(`<data value="${current.suggestedPrice!.price}">`);
    expect(cur).toContain('1 USD = 710 CUP.');
    expect(cur).toContain('Subió 1 %');
    expect(cur).toContain(`+1.000 ${d.rates.unit}`);
    const recent = ['FRESH', `${d.rateStatus.FRESH}, ${d.rates.ageJustNow}`];
    expect(chips(cur)).toEqual([recent, recent]); // USD and, for the extra, EUR
    const extras = block(html, p.additionalCostsTitle);
    expect(extras).toContain('<span class="product-extras__label">Flete</span>');
    expect(extras).toContain(`10 EUR ${d.productBasis.PER_LOT}`);
    expect(extras).toContain(`8.100 ${d.rates.unit}`);
  });
});

describe('Over real API responses: no acquisition snapshot (ARC-COST-5)', () => {
  it('the snapshot and the historical CUP basis read "no disponible" and the variation is unavailable — never 0', async () => {
    const r = rig('products-no-snapshot', new SwitchableProvider());
    const created = await r.create(productBody({}, { rateSnapshot: null }));
    const product = await detailOf(await r.get(created.id));
    expect(product.valuation!.historical).toMatchObject({ rateSnapshot: null, historicalBasisCup: null });
    expect(product.valuation!.current.comparison).toEqual({ status: 'UNAVAILABLE' });
    const html = renderDetail(product);
    const hist = block(html, p.historicalTitle);
    expect(hist).toContain(`<dt>${p.snapshotLabel}</dt><dd><span class="product-unavailable">${p.noValue}</span></dd>`);
    expect(hist).toContain(`<dt>${p.historicalBasisLabel}</dt><dd><span class="product-unavailable">${p.noValue}</span></dd>`);
    expect(block(html, p.currentTitle)).toContain(`<dt>${p.variationLabel}</dt><dd><span>${p.changeUnknown}</span></dd>`);
    expect(html).not.toMatch(/>0,00|>0 |value="0"/);
  });
});

describe('Over real API responses: stale and expired rates (ARC-RATE-4)', () => {
  it('provider down: last-known data is STALE fallback — price shown, chip STALE plus fallback, never fresh', async () => {
    const provider = new SwitchableProvider();
    const r = rig('products-stale', provider);
    const created = await r.create(productBody());
    await r.list(); // a successful refresh stores the last-known rates
    provider.failing = true;
    r.clock.set(r.clock.now().getTime() + 301_000);
    const product = await detailOf(await r.get(created.id));
    expect(product.valuation!.current).toMatchObject({ status: 'OK', rateStatus: 'STALE' });
    const card = renderCard(product);
    expect(chips(card)).toEqual([['STALE', d.rateStatus.STALE], ['fallback', p.fallback]]);
    expect(card).not.toMatch(/FRESH|tag--ok/);
    const cur = block(renderDetail(product), p.currentTitle);
    expect(cur).toContain(`<span class="tag tag--warn" data-status="STALE">${d.rateStatus.STALE}, hace 5 min</span>`);
    expect(cur).toContain(d.rates.fallback);
  });

  it('older than the stale window: EXPIRED — no current figures, an explanation naming the code, historical block intact', async () => {
    const provider = new SwitchableProvider();
    const r = rig('products-expired', provider);
    const created = await r.create(productBody());
    await r.list();
    provider.failing = true;
    r.clock.set(r.clock.now().getTime() + 49 * HOUR);
    const product = await detailOf(await r.get(created.id));
    expect(product.valuation!.current).toMatchObject({ status: 'RATES_EXPIRED', rateStatus: 'EXPIRED' });
    expect(cell(renderCard(product), p.priceLabel)).toBe(p.noValue);
    expect(cell(renderCard(product), p.costTodayLabel)).toBe(p.rateExpired.replace('{0}', 'USD'));
    const html = renderDetail(product);
    const cur = block(html, p.currentTitle);
    expect(cur).toContain(p.statusExpired.replace('{0}', 'USD'));
    expect(cur).not.toMatch(/<data/);
    expect(summary(html).map(([, value]) => value)).toEqual([p.noValue, p.noValue, p.noValue]);
    expect(block(html, p.historicalTitle)).toContain('<data value="70000">');
  });
});

describe('Over real API responses: unavailable rates (ARC-COST-5)', () => {
  it('no provider and no history: RATES_UNAVAILABLE — "no disponible" price, UNAVAILABLE chip and explanation, no numbers', async () => {
    const r = rig('products-unavailable', null);
    const created = await r.create(productBody());
    const product = await detailOf(await r.get(created.id));
    expect(product.valuation!.current).toMatchObject({ status: 'RATES_UNAVAILABLE', rateStatus: 'UNAVAILABLE' });
    const card = renderCard(product);
    expect(cell(card, p.priceLabel)).toBe(p.noValue);
    expect(cell(card, p.costTodayLabel)).toBe(p.rateMissing.replace('{0}', 'USD'));
    expect(chips(card)).toEqual([['UNAVAILABLE', d.rateStatus.UNAVAILABLE]]);
    const html = renderDetail(product);
    const cur = block(html, p.currentTitle);
    expect(cur).toContain(p.statusUnavailable.replace('{0}', 'USD'));
    for (const label of [p.totalCostLabel, p.marginLabel, p.variationLabel]) {
      expect(cur).toContain(`<dt>${label}</dt><dd><span class="product-unavailable">${p.noValue}</span></dd>`);
    }
    expect(cur).not.toMatch(/<data|>0,00/);
    expect(summary(html).map(([, value]) => value)).toEqual([p.noValue, p.noValue, p.noValue]);
    expect(block(html, p.historicalTitle)).toContain('<data value="70000">'); // history survives unavailable current rates
  });
});

describe('Over real API responses: mock rates (ARC-RATE-5)', () => {
  it('mock data is labelled on the card and on every rate used', async () => {
    const r = rig('products-mock', mockProvider());
    const created = await r.create(productBody());
    const product = await detailOf(await r.get(created.id));
    expect(product.valuation!.current.rates).toEqual([expect.objectContaining({ code: 'USD', isMock: true })]);
    expect(chips(renderCard(product))).toEqual([['FRESH', d.rateStatus.FRESH], ['mock', p.mock]]);
    expect(block(renderDetail(product), p.currentTitle)).toContain(d.rateSource.mock);
  });
});

describe('Over real API responses: all-CUP product, empty list, missing product', () => {
  it('an all-CUP product needs no rate: no remark, no rates used, and a historical basis equal to the purchase', async () => {
    const r = rig('products-cup', null);
    const created = await r.create(productBody({}, { purchaseAmount: '500', purchaseCurrency: 'CUP', rateSnapshot: undefined }));
    const product = await detailOf(await r.get(created.id));
    expect(chips(renderCard(product))).toEqual([]);
    expect(cell(renderCard(product), p.changeLabel)).toBe(p.changeNone);
    const html = renderDetail(product);
    expect(block(html, p.currentTitle)).toContain(p.noRateNeeded);
    expect(block(html, p.historicalTitle)).toContain('<data value="500">');
  });

  it('a user with no products: the real list body is empty', async () => {
    const r = rig('products-empty', null);
    expect(parseListBody(await r.list())).toMatchObject({ products: [], nextCursor: null, total: 0 });
  });

  it('a missing product is the API 404 (ARC-API-10), which the detail loader turns into "not found"', async () => {
    const r = rig('products-missing', null);
    await r.list();
    const response = await r.get('00000000-0000-4000-8000-000000000000');
    expect(response.status).toBe(404);
    expect(parseDetailBody(await response.json())).toBeNull();
  });
});

describe('Historical block reads historical fields only (ARC-COST-1)', () => {
  it('changing every current field and the raw acquisition leaves the historical view identical; changing historical changes it', async () => {
    const r = rig('products-historical-only', new SwitchableProvider());
    const created = await r.create(productBody());
    const product = await detailOf(await r.get(created.id));
    const before = toDetailView(product, d).historical;
    const scrambled = {
      ...product,
      acquisition: { purchaseAmount: '999', purchaseCurrency: 'EUR', rateSnapshot: { cupPerUnit: '1.00', source: 'x', isMock: true } },
      valuation: {
        historical: product.valuation!.historical,
        current: { ...product.valuation!.current, rates: [{ code: 'USD', cupPerUnit: '1.00', status: 'STALE' as const, ageSeconds: 7200, source: 'x', isMock: true, isFallback: true }], unitCostCup: '1', totalCostCup: '1' },
      },
    } as ApiProduct;
    expect(toDetailView(scrambled, d).historical).toEqual(before);
    const edited = { ...product, valuation: { ...product.valuation!, historical: { ...product.valuation!.historical, historicalBasisCup: '12345' } } };
    expect(toDetailView(edited, d).historical).not.toEqual(before);
  });
});
