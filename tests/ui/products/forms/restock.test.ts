/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RestockFormView, RestockReview } from '../../../../src/app/products/[id]/restock/Restock';
import { UpdateQuantityView } from '../../../../src/app/products/[id]/quantity/UpdateQuantity';
import { toPurchaseRows, type ApiPurchase } from '../../../../src/app/products/model';
import { FIELD, askPurchasePreview, formReducer, purchaseRequest, purchasePreviewRequest, quantityInitialState, quantityRequest, rateOriginClaim, restockInitialState, type FormState, type PurchasePreview } from '../../../../src/app/products/new/forms';
import type { SiteRates } from '../../../../src/app/products/new/purchase-rate';
import { getDictionary } from '../../../../src/i18n';

/** "Añadir mercancía" and "Actualizar cantidad": what is asked, what is only told, and what reaches the API. */

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
const d = getDictionary();
const s = d.productStock;
const NOW = new Date('2030-01-15T17:00:00.000Z');
const TODAY = '2030-01-15';
const rate = (code: string, observedAt: string) => ({ code, cupPerUnit: '500.00', status: 'FRESH', source: 'eltoque', isMock: false, isFallback: false, ageSeconds: 60, freshness: 'FRESH', observedAt, reference: `ref-${code}` });
const site = (observedAt = '2030-01-15T12:00:00.000Z') => ({ rates: [rate('USD', observedAt)], retrievedAt: NOW.toISOString() }) as unknown as SiteRates;
const start = (over = {}, rates = site()): FormState => restockInitialState({ purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', ...over }, ['CUP', 'USD', 'EUR'], TODAY, rates, NOW);
const set = (state: FormState, key: (typeof FIELD)[keyof typeof FIELD], value: string) => formReducer(state, { type: 'set', key, value, rates: { site: site(), now: NOW } });
const form = (state: FormState, open = { date: false, rate: false }) =>
  renderToStaticMarkup(createElement(RestockFormView, { name: 'Café', state, dispatch: () => {}, prefix: 'r', currencies: ['CUP', 'USD', 'EUR'], siteRates: site(), today: TODAY, open, onOpen: () => {}, dictionary: d, onNext: () => {} }));
const controls = (html: string) => [...html.matchAll(/<(?:input|select)[^>]* id="r-([\w-]+)"|<(?:input|select) id="r-([\w-]+)"/g)].map((m) => m[1] ?? m[2]);

describe('what is asked', () => {
  it('with a rate of today: quantity, price and currency, and nothing else', () => {
    const html = form(start());
    expect(controls(html)).toEqual(['acquisition-quantityPurchased', 'acquisition-purchaseAmount', 'acquisition-purchaseCurrency']);
    expect(html).toContain(s.dateToday);
    expect(html).toContain(s.rate.replace('{0}', '500'));
    expect(html).toContain('<option value="USD" selected="">USD</option>');
  });

  it('a purchase in CUP does not mention rates', () => {
    const html = form(start({ purchaseCurrency: 'CUP' }));
    expect(controls(html)).toHaveLength(3);
    expect(html).not.toMatch(/tasa/i);
  });

  it('without a rate of today it offers the older one and lets the rate be written or left empty', () => {
    const state = start({}, site('2030-01-14T12:00:00.000Z'));
    const html = form(state);
    expect(controls(html)).toContain('acquisition-rateSnapshot-cupPerUnit');
    expect(html).toContain(d.productForm.rateOfferUse.replace('{0}', '500'));
    expect(html).not.toMatch(/rateSnapshot-cupPerUnit"[^>]*aria-required/);
    expect(form(formReducer(state, { type: 'confirmRate' }))).toContain(d.productForm.rateOtherDay);
  });

  it('the price says what it is of, as the last purchase had it, and can be changed', () => {
    expect(form(start())).toContain(s.unitPriceLabel);
    const lot = form(start({ amountBasis: 'PER_LOT' }));
    expect(lot).toContain(s.lotPriceLabel);
    expect(lot).toContain(s.useUnitPrice);
  });

  it('a problem with the date or the rate opens its field; a currency that is not offered has to be chosen', () => {
    const failed = formReducer(start(), { type: 'result', result: { kind: 'invalid', issues: [{ path: FIELD.purchasedAt, code: 'BEFORE_LAST_PURCHASE' }, { path: FIELD.snapshot, code: 'INVALID_DECIMAL' }] } });
    expect(controls(form(failed))).toHaveLength(5);
    expect(form(failed)).toContain(d.productFieldErrorSpecific.dateBefore);
    expect(start({ purchaseCurrency: 'MXN' }).values.fields[FIELD.purchaseCurrency]).toBe('');
  });
});

describe('what reaches the API', () => {
  it('the purchase with the reference of its rate, and the product it was decided on', () => {
    const state = set(set(start(), FIELD.quantityPurchased, '10'), FIELD.purchaseAmount, '12,5');
    const acquisition = { purchaseAmount: '12.5', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 10, purchasedAt: TODAY, rateSnapshot: { cupPerUnit: '500.00', reference: 'ref-USD' } };
    expect(purchasePreviewRequest('a', state.values, rateOriginClaim(state))).toEqual({ method: 'POST', url: '/api/products/a/purchases/preview', body: { acquisition } });
    expect(purchaseRequest('a', state.values, rateOriginClaim(state), { version: 1, quantityOnHand: 3 })).toEqual({ method: 'POST', url: '/api/products/a/purchases', body: { acquisition, seen: { version: 1, quantityOnHand: 3 } } });
    // Another currency never keeps the rate of the first one.
    expect(set(state, FIELD.purchaseCurrency, 'EUR').values.fields[FIELD.snapshot]).toBe('');
  });

  it('only the quantity, when it is only the quantity', () => {
    const state = quantityInitialState(5);
    expect(quantityRequest('a', state.values)).toEqual({ method: 'PATCH', url: '/api/products/a', body: { quantityOnHand: 5 } });
    expect(quantityRequest('a', set(state, FIELD.quantityOnHand, '').values).body).toEqual({ quantityOnHand: '' });
    const html = renderToStaticMarkup(createElement(UpdateQuantityView, { name: 'Café', state, dispatch: () => {}, prefix: 'q', dictionary: d, onSubmit: () => {} }));
    expect(html.match(/<input/g)).toHaveLength(1);
    expect(html).toContain('value="5"');
  });

  it('a preview that is not one is an error, never an invented result', async () => {
    for (const body of [{ data: {} }, { data: { id: 'a', name: 'x', quantityOnHand: 1, additionalCosts: [] } }, null]) {
      expect(await askPurchasePreview(async () => new Response(JSON.stringify(body)), purchasePreviewRequest('a', start().values, {}))).toEqual({ kind: 'error' });
    }
  });
});

describe('the result, before saving', () => {
  const preview = (over = {}, current = {}): PurchasePreview =>
    ({
      before: { version: 1, quantityOnHand: 3 },
      product: {
        id: 'a', name: 'Café', quantityOnHand: 13, marginMode: 'MARKUP_ON_COST', additionalCosts: [],
        valuation: {
          historical: { purchaseAmount: '12', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 10, purchasedAt: TODAY, rateSnapshot: { cupPerUnit: '500', source: 'personal', isMock: false }, version: 2, purchase: 2, revision: 1, corrected: false, historicalBasisCup: '60000' },
          current: { status: 'OK', rates: [], unitCostCup: '6000', totalCostCup: '60000', suggestedPrice: { rawPrice: '7800', price: '7800', marginCup: '1800', effectiveMarginPercent: '30' }, comparison: { status: 'UNAVAILABLE' }, ...current },
        },
        ...over,
      },
    }) as unknown as PurchasePreview;
  const review = (value: PurchasePreview, priceNow: string | null = '6.500 CUP', state = start()) => renderToStaticMarkup(createElement(RestockReview, { preview: value, priceNow, state, dictionary: d, onSave: () => {}, onChange: () => {} }));

  it('says how many there will be, the price, how it was and that the profit is the same', () => {
    const html = review(preview());
    for (const text of ['13 unidades', 'Ahora tienes 3', '7.800 CUP', 'Ahora: 6.500 CUP', s.profitKept.replace('{0}', '30 % del costo'), 'Compraste 10 unidades a 12 USD cada una, con fecha 15 ene 2030.']) expect(html).toContain(text);
    expect(html).not.toContain(s.noRate);
    expect(review(preview(), '7.800 CUP')).toContain(s.priceSame);
  });

  it('without rates there is no invented price, and the extras and a missing purchase rate are said', () => {
    const html = review(preview({ additionalCosts: [{ id: 'x', label: 'Flete', amount: '100', currency: 'CUP', basis: 'PER_LOT', removedAt: null }] }, { status: 'RATES_UNAVAILABLE', rates: [], suggestedPrice: undefined, unitCostCup: undefined }));
    expect(html).toContain(d.products.noValue);
    expect(html).toContain('Flete, 100 CUP por lote');
    const none = preview();
    none.product.valuation!.historical.rateSnapshot = null;
    expect(review(none)).toContain(s.noRate);
  });

  it('a product that changed in the meantime says that nothing was saved and where to look', () => {
    const html = review(preview(), null, formReducer(start(), { type: 'result', result: { kind: 'conflict' } }));
    expect(html).toContain(s.conflict);
    expect(html).toContain('href="/products/a"');
  });
});

it('the history has each purchase once, as its last correction left it, the newest first', () => {
  const version = (purchase: number, revision: number, purchaseAmount: string): ApiPurchase => ({ purchase, revision, purchaseAmount, purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: purchase, purchasedAt: `2030-01-1${purchase}`, rateSnapshot: null });
  expect(toPurchaseRows([version(1, 1, '10'), version(1, 2, '11'), version(2, 1, '12')], d).map(({ price, quantity, corrected }) => [price, quantity, corrected])).toEqual([['12 USD por unidad', '2 unidades', false], ['11 USD por unidad', '1 unidad', true]]);
});
