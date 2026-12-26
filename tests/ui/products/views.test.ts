/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProductDetailBody } from '../../../src/app/products/[id]/ProductDetail';
import { formatCup, toAdditionalCostViews, toCardView, toCurrentView, toHistoricalView, type ApiProduct } from '../../../src/app/products/model';
import { getDictionary } from '../../../src/i18n';
import { AdditionalCosts, CurrentBlock, HistoricalBlock, ProductCard, RateChip } from '../../../src/ui/products';

/**
 * Presentation (ARC-COST-1/5, ARC-UX-2, ARC-NUM-10) over an API-shaped fixture (the representation
 * and valuation, keys as the API emits them): empty/unavailable values, labels from the dictionary, the
 * prescribed block titles and the display format.
 */

const d = getDictionary();
const p = d.products;
const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);

const PRODUCT: ApiProduct = {
  id: 'b8d7c1a2-4f6e-4a3b-9c2d-1e0f9a8b7c6d',
  name: 'Aceite',
  quantityOnHand: 12,
  additionalCosts: [
    { id: 'e1', label: 'Envío', amount: '3.5', currency: 'USD', basis: 'PER_UNIT', removedAt: null },
    { id: 'e2', label: 'Antiguo', amount: '9', currency: 'CUP', basis: 'PER_LOT', removedAt: '2030-01-11T00:00:00.000Z' },
  ],
  valuation: {
    historical: {
      purchaseAmount: '50',
      purchaseCurrency: 'USD',
      amountBasis: 'PER_UNIT',
      quantityPurchased: 3,
      purchasedAt: '2030-01-10',
      rateSnapshot: { cupPerUnit: '690.00', source: 'user', isMock: false },
      version: 2,
      corrected: true,
      historicalBasisCup: '103500',
    },
    current: {
      status: 'OK',
      rateStatus: 'FRESH',
      rates: [{ code: 'USD', cupPerUnit: '710.00', status: 'FRESH', ageSeconds: 7200, source: 'provider-x', isMock: false, isFallback: false }],
      unitCostCup: '37985',
      totalCostCup: '113955',
      breakdown: [
        { kind: 'PURCHASE', basis: 'PER_UNIT', amount: { amount: '50', currency: 'USD' }, nativeTotal: { amount: '150', currency: 'USD' }, totalCup: '106500' },
        { kind: 'ADDITIONAL', label: 'Envío', basis: 'PER_UNIT', amount: { amount: '3.5', currency: 'USD' }, nativeTotal: { amount: '10.5', currency: 'USD' }, totalCup: '7455' },
      ],
      suggestedPrice: { rawPrice: '49380.5', price: '49381', marginCup: '11396', effectiveMarginPercent: '30.0013' },
      comparison: { status: 'OK', deltaCup: '3000', deltaPercent: '2.8986' },
    },
  },
};

describe('Card (Deliverables: name, quantity, current suggested price, rate-state chip)', () => {
  it('shows every card field; the price keeps its machine value', () => {
    const card = toCardView(PRODUCT, d);
    expect(card).toMatchObject({ href: `/products/${PRODUCT.id}`, name: 'Aceite', quantity: '12', price: '49.381,00 CUP', priceValue: '49381' });
    const html = render(createElement('ul', null, createElement(ProductCard, { ...card, quantityLabel: p.quantityLabel, priceLabel: p.priceLabel, noValue: p.noValue })));
    expect(html).toContain('<h2 class="product-card__name"><a class="product-card__link" href="/products/b8d7c1a2-4f6e-4a3b-9c2d-1e0f9a8b7c6d">Aceite</a></h2>');
    expect(html).toContain(`<dt>${p.priceLabel}</dt><dd><data value="49381">49.381,00 CUP</data></dd>`);
    expect(html).toContain(`<span class="product-chip product-chip--fresh">${d.rateStatus.FRESH}</span>`);
  });

  it('no valuation (unexpected) → price and chip unavailable, never zero', () => {
    const card = toCardView({ ...PRODUCT, valuation: undefined }, d);
    expect(card).toMatchObject({ price: null, priceValue: null, chip: { status: null, label: p.noValue } });
    const html = render(createElement('ul', null, createElement(ProductCard, { ...card, quantityLabel: p.quantityLabel, priceLabel: p.priceLabel, noValue: p.noValue })));
    expect(html).toContain(`<dd><span class="product-unavailable">${p.noValue}</span></dd>`);
    expect(html).not.toMatch(/<data|0,00/);
  });

  it('each chip state is text: STALE, EXPIRED, UNAVAILABLE, mock and fallback markers', () => {
    for (const status of ['FRESH', 'STALE', 'EXPIRED', 'UNAVAILABLE'] as const) {
      expect(render(createElement(RateChip, { status, label: d.rateStatus[status], mock: null, fallback: null }))).toContain(
        `<span class="product-chip product-chip--${status.toLowerCase()}">${d.rateStatus[status]}</span>`,
      );
    }
    const both = render(createElement(RateChip, { status: 'STALE', label: d.rateStatus.STALE, mock: p.mock, fallback: p.fallback }));
    expect(both).toContain(`<span class="product-chip product-chip--mock">${p.mock}</span>`);
    expect(both).toContain(`<span class="product-chip product-chip--fallback">${p.fallback}</span>`);
  });
});

describe('Detail (Deliverables: two separated blocks with the prescribed titles, snapshot, variation, extras)', () => {
  const html = render(createElement(ProductDetailBody, { result: { kind: 'ok', product: PRODUCT }, dictionary: d }));

  it('the product name is the page heading; the blocks carry exactly the prescribed titles, historical first', () => {
    expect(p.historicalTitle).toBe('Costo original (histórico)');
    expect(p.currentTitle).toBe('Costo de reposición actual');
    expect(p.noValue).toBe('no disponible');
    expect(html).toContain('<h1 class="product-detail__name">Aceite</h1>');
    const hist = html.indexOf(`<section class="product-block product-block--historical"><h2 class="product-block__title">${p.historicalTitle}</h2>`);
    const cur = html.indexOf(`<section class="product-block product-block--current"><h2 class="product-block__title">${p.currentTitle}</h2>`);
    expect(hist).toBeGreaterThan(-1);
    expect(cur).toBeGreaterThan(hist);
  });

  it('historical block: purchase as recorded, quantity, date, snapshot, basis and the correction note', () => {
    const view = toHistoricalView(PRODUCT.valuation!.historical, d);
    expect(view).toEqual({
      purchase: `50 USD ${d.productBasis.PER_UNIT}`,
      quantityPurchased: '3',
      purchasedAt: '10 ene 2030',
      snapshot: '690.00 CUP', // source `user`: the typed value with no provenance claim
      snapshotAttribution: null, // The canonical attribution only for a recorded `eltoque` snapshot
      basis: '103.500,00 CUP',
      basisValue: '103500',
      corrected: p.correctedNote.replace('{0}', '2'),
    });
  });

  it('current block: today\'s figures from the API, variation signed, rates with status and source', () => {
    const view = toCurrentView(PRODUCT.valuation!.current, d);
    expect(view).toMatchObject({
      message: null,
      unitCost: '37.985,00 CUP',
      totalCost: '113.955,00 CUP',
      price: '49.381,00 CUP',
      margin: '11.396,00 CUP (30 %)',
      variation: '+3000,00 CUP (+2,9 %)',
      rates: [{ code: 'USD', value: '710.00', status: 'FRESH', statusLabel: d.rateStatus.FRESH, notes: [d.rateSource.provider, d.rates.ageHours.replace('{0}', '2')] }],
    });
  });

  it('additional costs: only active ones, as entered, with today\'s CUP from the current breakdown', () => {
    expect(toAdditionalCostViews(PRODUCT, d)).toEqual([{ id: 'e1', label: 'Envío', amount: `3.5 USD ${d.productBasis.PER_UNIT}`, todayCup: '7455,00 CUP' }]);
    const html2 = render(createElement(AdditionalCosts, { title: p.additionalCostsTitle, rows: [], empty: p.noAdditionalCosts, todayLabel: p.additionalCostTodayLabel, noValue: p.noValue }));
    expect(html2).toContain(p.noAdditionalCosts);
    expect(html).not.toContain('Antiguo');
  });

  it('without current figures the extras keep their entered amounts and show today as "no disponible"', () => {
    const expired = { ...PRODUCT, valuation: { ...PRODUCT.valuation!, current: { status: 'RATES_EXPIRED' as const, rateStatus: 'EXPIRED' as const, rates: [{ code: 'USD', cupPerUnit: '710.00', status: 'EXPIRED' as const, ageSeconds: 7200, source: 'x', isMock: false, isFallback: true }], comparison: { status: 'UNAVAILABLE' as const } } } };
    expect(toAdditionalCostViews(expired, d)).toEqual([{ id: 'e1', label: 'Envío', amount: `3.5 USD ${d.productBasis.PER_UNIT}`, todayCup: null }]);
    const cur = toCurrentView(expired.valuation.current, d);
    expect(cur).toMatchObject({ message: p.statusExpired.replace('{0}', 'USD'), unitCost: null, totalCost: null, price: null, margin: null, variation: null });
    expect(toCurrentView({ ...expired.valuation.current, status: 'PRICE_NOT_POSITIVE' }, d).message).toBe(p.statusPriceNotPositive);
  });

  it('presentational blocks render unavailable values as "no disponible", never 0', () => {
    const current = render(
      createElement(CurrentBlock, {
        title: p.currentTitle,
        message: null,
        unitCost: null,
        totalCost: null,
        price: null,
        priceValue: null,
        margin: null,
        variation: null,
        rates: [],
        labels: { unitCost: p.unitCostLabel, totalCost: p.totalCostLabel, price: p.priceLabel, margin: p.marginLabel, variation: p.variationLabel, ratesUsed: p.ratesUsedLabel, noRateNeeded: p.noRateNeeded },
        unit: 'CUP',
        noValue: p.noValue,
      }),
    );
    expect((current.match(new RegExp(`<span class="product-unavailable">${p.noValue}</span>`, 'g')) ?? []).length).toBe(5);
    const historical = render(
      createElement(HistoricalBlock, {
        title: p.historicalTitle,
        purchase: '1 USD',
        quantityPurchased: '1',
        purchasedAt: '1 ene 2030',
        snapshot: null,
        basis: null,
        basisValue: null,
        corrected: null,
        labels: { purchase: p.purchaseLabel, quantityPurchased: p.quantityPurchasedLabel, purchasedAt: p.purchasedAtLabel, snapshot: p.snapshotLabel, basis: p.historicalBasisLabel },
        noValue: p.noValue,
      }),
    );
    expect((historical.match(new RegExp(`<span class="product-unavailable">${p.noValue}</span>`, 'g')) ?? []).length).toBe(2);
    expect(current + historical).not.toMatch(/>0<|0,00/);
  });

  it('display: 2 fractional digits, HALF_UP, via the engine display helper (ARC-NUM-10)', () => {
    expect(formatCup('23666.666666666667', 'CUP')).toBe('23.666,67 CUP');
    expect(formatCup('0.125', 'CUP')).toBe('0,13 CUP');
  });
});

describe('Acquisition-snapshot provenance is truthful (CR-4, ARC-COST-2)', () => {
  const historical = PRODUCT.valuation!.historical;
  const snapshotOf = (source: string, isMock: boolean) => toHistoricalView({ ...historical, rateSnapshot: { cupPerUnit: '690.00', source, isMock } }, d).snapshot;

  it('a user-typed snapshot (source "user") keeps its value and is NOT attributed to a rate provider', () => {
    expect(historical.rateSnapshot).toEqual({ cupPerUnit: '690.00', source: 'user', isMock: false });
    const text = snapshotOf('user', false);
    expect(text).toBe('690.00 CUP');
    expect(text).not.toContain(d.rateSource.provider);
    expect(text).not.toMatch(/proveedor|Fuente/);
    const html = render(createElement(ProductDetailBody, { result: { kind: 'ok', product: PRODUCT }, dictionary: d }));
    const hist = html.slice(html.indexOf('product-block--historical'), html.indexOf('product-block--current'));
    expect(hist).toContain(`<dt>${p.snapshotLabel}</dt><dd>690.00 CUP</dd>`);
    expect(hist).not.toContain('proveedor');
  });

  it('mock and manual snapshots keep their labels; any other source gets no provenance claim, value kept', () => {
    expect(snapshotOf('mock', true)).toBe(`690.00 CUP · ${d.rateSource.mock}`);
    expect(snapshotOf('manual', false)).toBe(`690.00 CUP · ${d.rateSource.manual}`);
    expect(snapshotOf('something-new', false)).toBe('690.00 CUP');
    expect(snapshotOf('eltoque', false)).toBe('690.00 CUP');
  });

  it('only the provenance text changed: the historical values and the current block are untouched', () => {
    const view = toHistoricalView(historical, d);
    expect(view).toMatchObject({ purchase: `50 USD ${d.productBasis.PER_UNIT}`, basis: '103.500,00 CUP', basisValue: '103500' });
    const current = toCurrentView(PRODUCT.valuation!.current, d);
    expect(current.rates).toEqual([{ code: 'USD', value: '710.00', status: 'FRESH', statusLabel: d.rateStatus.FRESH, notes: [d.rateSource.provider, d.rates.ageHours.replace('{0}', '2')], attribution: null }]);
    expect(current).toMatchObject({ unitCost: '37.985,00 CUP', price: '49.381,00 CUP', variation: '+3000,00 CUP (+2,9 %)' });
  });
});
