/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProductDetailBody } from '../../../src/app/products/[id]/ProductDetail';
import { formatCup, toAdditionalCostViews, toCardView, toCurrentView, toHistoricalView, type ApiProduct } from '../../../src/app/products/model';
import { getDictionary } from '../../../src/i18n';
import { AdditionalCosts, CurrentBlock, HistoricalBlock, ProductRow, RateChip } from '../../../src/ui/products';

/**
 * Presentation (ARC-COST-1/5, ARC-UX-2, ARC-NUM-10) over an API-shaped fixture (the representation
 * and valuation, keys as the API emits them): empty/unavailable values, labels from the dictionary, the
 * prescribed block titles and the display format.
 */

const d = getDictionary();
const p = d.products;
const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);

const LABELS = { quantity: p.quantityLabel, cost: p.costTodayLabel, price: p.priceLabel, change: p.changeLabel };

const PRODUCT: ApiProduct = {
  id: 'b8d7c1a2-4f6e-4a3b-9c2d-1e0f9a8b7c6d',
  name: 'Aceite',
  quantityOnHand: 12,
  marginMode: 'MARKUP_ON_COST',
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
      purchase: 1,
      revision: 2,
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
    expect(card).toMatchObject({ href: `/products/${PRODUCT.id}`, name: 'Aceite', quantity: '12', price: '49.381 CUP', priceValue: '49381', cost: '37.985 CUP', missing: null, change: { text: 'Subió 3 %', tone: 'up' } });
    const html = render(createElement('table', null, createElement('tbody', null, createElement(ProductRow, { ...card, labels: LABELS, noValue: p.noValue }))));
    expect(html).toContain('<th scope="row"><a class="product-card__link" href="/products/b8d7c1a2-4f6e-4a3b-9c2d-1e0f9a8b7c6d">Aceite</a></th>');
    expect(html).toContain(`<span class="table__label">${p.priceLabel}</span><strong class="number"><data value="49381">49.381 CUP</data></strong>`);
    // Recent rates from their usual source need no remark.
    expect(html).not.toContain('product-chips');
  });

  it('no valuation (unexpected) → price and chip unavailable, never zero', () => {
    const card = toCardView({ ...PRODUCT, valuation: undefined }, d);
    expect(card).toMatchObject({ price: null, priceValue: null, chip: { status: null, label: p.noValue } });
    const html = render(createElement('table', null, createElement('tbody', null, createElement(ProductRow, { ...card, labels: LABELS, noValue: p.noValue }))));
    expect(html.match(/<span class="product-unavailable">no disponible<\/span>/g)).toHaveLength(3);
    expect(html).not.toMatch(/<data|0,00/);
  });

  it('the change since the purchase, in words: up, down, less than half a percent, and unknown without the rate of that day', () => {
    const changed = (deltaPercent: string | null) => {
      const { historical, current } = PRODUCT.valuation!;
      const valuation =
        deltaPercent === null
          ? { historical: { ...historical, rateSnapshot: null, historicalBasisCup: null }, current: { ...current, comparison: { status: 'UNAVAILABLE' as const } } }
          : { historical, current: { ...current, comparison: { status: 'OK' as const, deltaCup: '1', deltaPercent } } };
      return toCardView({ ...PRODUCT, valuation }, d).change;
    };
    expect(['12.5', '-7.4', '0.4', '-0.4', '0', '0.5', null].map(changed)).toEqual([
      { text: 'Subió 13 %', tone: 'up' },
      { text: 'Bajó 7 %', tone: 'down' },
      { text: p.changeNone, tone: 'none' },
      { text: p.changeNone, tone: 'none' },
      { text: p.changeNone, tone: 'none' },
      { text: 'Subió 1 %', tone: 'up' },
      { text: p.changeUnknown, tone: 'none' },
    ]);
  });

  it('each chip state is text: STALE, EXPIRED, UNAVAILABLE, mock and fallback markers', () => {
    expect(render(createElement(RateChip, { status: 'FRESH', label: d.rateStatus.FRESH, mock: null, fallback: null }))).toBe('');
    expect(render(createElement(RateChip, { status: 'FRESH', label: d.rateStatus.FRESH, mock: p.mock, fallback: null }))).toContain(`data-status="FRESH">${d.rateStatus.FRESH}</span>`);
    for (const status of ['STALE', 'EXPIRED', 'UNAVAILABLE'] as const) {
      expect(render(createElement(RateChip, { status, label: d.rateStatus[status], mock: null, fallback: null }))).toContain(
        `<span class="tag tag--${status === 'STALE' ? 'warn' : 'bad'}" data-status="${status}">${d.rateStatus[status]}</span>`,
      );
    }
    const both = render(createElement(RateChip, { status: 'STALE', label: d.rateStatus.STALE, mock: p.mock, fallback: p.fallback }));
    expect(both).toContain(`<span class="tag tag--warn product-chip--mock">${p.mock}</span>`);
    expect(both).toContain(`<span class="tag tag--warn product-chip--fallback">${p.fallback}</span>`);
  });
});

describe('Detail (Deliverables: two separated blocks with the prescribed titles, snapshot, variation, extras)', () => {
  const html = render(createElement(ProductDetailBody, { result: { kind: 'ok', product: PRODUCT }, dictionary: d }));

  it('the product name is the page heading; the blocks carry exactly the prescribed titles, historical first', () => {
    expect(p.historicalTitle).toBe('Cuando lo compraste');
    expect(p.currentTitle).toBe('Hoy');
    expect(p.noValue).toBe('no disponible');
    expect(html).toContain('<h1 class="page-title product-detail__name">Aceite</h1>');
    const hist = html.indexOf(`<section class="panel product-block product-block--historical"><h2 class="section-title">${p.historicalTitle}</h2>`);
    const cur = html.indexOf(`<section class="panel product-block product-block--current"><h2 class="section-title">${p.currentTitle}</h2>`);
    expect(hist).toBeGreaterThan(-1);
    expect(cur).toBeGreaterThan(hist);
  });

  it('historical block: purchase as recorded, quantity, date, snapshot, basis and the correction note', () => {
    const view = toHistoricalView(PRODUCT.valuation!.historical, d);
    expect(view).toEqual({
      purchase: `50 USD ${d.productBasis.PER_UNIT}`,
      quantityPurchased: '3',
      purchasedAt: '10 ene 2030',
      snapshot: `690 CUP · ${p.snapshotRecorded}`, // source `user`: the typed value with no provenance claim
      snapshotAttribution: null, // The canonical attribution only for a recorded `eltoque` snapshot
      basis: '103.500 CUP',
      basisValue: '103500',
      corrected: p.correctedNote.replace('{0}', '2'),
    });
  });

  it('current block: today\'s figures from the API, variation signed, rates with status and source', () => {
    const view = toCurrentView({ valuation: PRODUCT.valuation!, marginMode: PRODUCT.marginMode }, d);
    expect(view).toMatchObject({
      message: null,
      unitCost: '37.985 CUP',
      totalCost: '113.955 CUP',
      price: '49.381 CUP',
      profit: '11.396 CUP',
      margin: '30 % del costo',
      variation: '+3.000 CUP',
      change: { text: 'Subió 3 %', tone: 'up' },
      rates: [{ code: 'USD', value: '710', status: 'FRESH', tone: 'ok', statusLabel: `${d.rateStatus.FRESH}, hace 2 h`, notes: [d.rateSource.provider] }],
    });
    // The percentage is of what the product says, and of nothing when it does not say it.
    const marginOf = (marginMode?: string) => toCurrentView({ valuation: PRODUCT.valuation!, marginMode }, d).margin;
    expect([marginOf('MARGIN_ON_PRICE'), marginOf(), marginOf('constructor')]).toEqual(['30 % de la venta', '30 %', '30 %']);
  });

  it('additional costs: only active ones, as entered, with today\'s CUP from the current breakdown', () => {
    expect(toAdditionalCostViews(PRODUCT, d)).toEqual([{ id: 'e1', label: 'Envío', amount: `3,50 USD ${d.productBasis.PER_UNIT}`, todayCup: '7.455 CUP' }]);
    const html2 = render(createElement(AdditionalCosts, { title: p.additionalCostsTitle, rows: [], empty: p.noAdditionalCosts, todayLabel: p.additionalCostTodayLabel, noValue: p.noValue }));
    expect(html2).toContain(p.noAdditionalCosts);
    expect(html).not.toContain('Antiguo');
  });

  it('without current figures the extras keep their entered amounts and show today as "no disponible"', () => {
    const expired = { ...PRODUCT, valuation: { ...PRODUCT.valuation!, current: { status: 'RATES_EXPIRED' as const, rateStatus: 'EXPIRED' as const, rates: [{ code: 'USD', cupPerUnit: '710.00', status: 'EXPIRED' as const, ageSeconds: 7200, source: 'x', isMock: false, isFallback: true }], comparison: { status: 'UNAVAILABLE' as const } } } };
    expect(toAdditionalCostViews(expired, d)).toEqual([{ id: 'e1', label: 'Envío', amount: `3,50 USD ${d.productBasis.PER_UNIT}`, todayCup: null }]);
    const cur = toCurrentView(expired, d);
    expect(cur).toMatchObject({ message: p.statusExpired.replace('{0}', 'USD'), unitCost: null, totalCost: null, price: null, margin: null, variation: null });
    expect(toCurrentView({ valuation: { ...expired.valuation, current: { ...expired.valuation.current, status: 'PRICE_NOT_POSITIVE' } } }, d).message).toBe(p.statusPriceNotPositive);
  });

  it('presentational blocks render unavailable values as "no disponible", never 0', () => {
    const current = render(
      createElement(CurrentBlock, {
        title: p.currentTitle,
        message: null,
        totalCost: null,
        margin: null,
        variation: null,
        change: null,
        rates: [],
        labels: { totalCost: p.totalCostLabel, margin: p.marginLabel, variation: p.variationLabel, ratesUsed: p.ratesUsedLabel, noRateNeeded: p.noRateNeeded },
        rateLine: d.calculator.rateLine,
        noValue: p.noValue,
      }),
    );
    expect((current.match(new RegExp(`<span class="product-unavailable">${p.noValue}</span>`, 'g')) ?? []).length).toBe(3);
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

  it('display: 2 fractional digits unless they are zero, HALF_UP, via the engine display helper (ARC-NUM-10)', () => {
    expect(formatCup('23666.666666666667', 'CUP')).toBe('23.666,67 CUP');
    expect(formatCup('0.125', 'CUP')).toBe('0,13 CUP');
  });
});

describe('Acquisition-snapshot provenance is truthful (CR-4, ARC-COST-2)', () => {
  const historical = PRODUCT.valuation!.historical;
  const snapshotOf = (source: string, isMock: boolean) => toHistoricalView({ ...historical, rateSnapshot: { cupPerUnit: '690.00', source, isMock } }, d).snapshot;

  it('a user-typed snapshot (source "user") keeps its value and gets the neutral label: NOT personal, NOT attributed to a rate provider', () => {
    expect(historical.rateSnapshot).toEqual({ cupPerUnit: '690.00', source: 'user', isMock: false });
    const text = snapshotOf('user', false);
    expect(text).toBe(`690 CUP · ${p.snapshotRecorded}`);
    expect(text).not.toContain(d.rateSource.provider);
    expect(text).not.toContain(d.rateSource.user);
    expect(text).not.toMatch(/proveedor|Fuente/);
    const html = render(createElement(ProductDetailBody, { result: { kind: 'ok', product: PRODUCT }, dictionary: d }));
    const hist = html.slice(html.indexOf('product-block--historical'), html.indexOf('product-block--current'));
    expect(hist).toContain(`<dt>${p.snapshotLabel}</dt><dd>690 CUP · ${p.snapshotRecorded}</dd>`);
    expect(hist).not.toContain('proveedor');
  });

  it('mock and manual snapshots keep their labels; any other source gets the neutral label, value kept', () => {
    expect(snapshotOf('mock', true)).toBe(`690 CUP · ${d.rateSource.mock}`);
    expect(snapshotOf('manual', false)).toBe(`690 CUP · ${d.rateSource.manual}`);
    expect(snapshotOf('something-new', false)).toBe(`690 CUP · ${p.snapshotRecorded}`);
    expect(snapshotOf('eltoque', false)).toBe('690 CUP');
  });

  it('only the provenance text changed: the historical values and the current block are untouched', () => {
    const view = toHistoricalView(historical, d);
    expect(view).toMatchObject({ purchase: `50 USD ${d.productBasis.PER_UNIT}`, basis: '103.500 CUP', basisValue: '103500' });
    const current = toCurrentView({ valuation: PRODUCT.valuation!, marginMode: PRODUCT.marginMode }, d);
    expect(current.rates).toEqual([{ code: 'USD', value: '710', status: 'FRESH', tone: 'ok', statusLabel: `${d.rateStatus.FRESH}, hace 2 h`, notes: [d.rateSource.provider], attribution: null }]);
    expect(current).toMatchObject({ unitCost: '37.985 CUP', price: '49.381 CUP', variation: '+3.000 CUP' });
  });
});
