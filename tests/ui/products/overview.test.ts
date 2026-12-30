/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { displayCurrency, NO_FILTERS, parseListBody, toCardView, toSummaryView, type ApiProduct, type Filters, type ListPage } from '../../../src/app/products/model';
import { ProductListView } from '../../../src/app/products/ProductList';
import { getDictionary } from '../../../src/i18n';
import type { RateView } from '../../../src/ui/rates/model';

/** The totals, the filters and the currency of the prices on the product list, over an answer shaped as the one of `GET /api/products/overview`. */

const d = getDictionary();
const p = d.products;
const rate = (code: string, over: Partial<RateView> = {}): RateView => ({ code, cupPerUnit: '500.00', status: 'FRESH', ageSeconds: 3600, source: 'eltoque', isMock: false, isFallback: false, ...over }) as RateView;
const priced = (id: string, name: string, price = '1625'): ApiProduct => ({
  id,
  name,
  quantityOnHand: 2,
  additionalCosts: [],
  valuation: {
    historical: { purchaseAmount: '1', purchaseCurrency: 'CUP', amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2030-01-10', rateSnapshot: null, purchase: 1, revision: 1, corrected: false, historicalBasisCup: '1' },
    current: { status: 'OK', rates: [], unitCostCup: '1250', totalCostCup: '1250', suggestedPrice: { rawPrice: price, price, marginCup: '375', effectiveMarginPercent: '30' }, comparison: { status: 'OK', deltaCup: '0', deltaPercent: '0' } },
  },
});
const summary = { products: 3, units: 1200, costCup: '2500.005', saleCup: '3250', profitCup: '749.995', excluded: 0, missingRates: [] as string[] };
const RATES = [rate('CUP', { cupPerUnit: '1' }), rate('USD'), rate('EUR', { status: 'STALE', cupPerUnit: '650', source: 'manual', ageSeconds: 100_000 }), rate('MXN', { status: 'UNAVAILABLE', cupPerUnit: null, source: null, ageSeconds: null }), rate('CAD', { status: 'EXPIRED' })];
const page = (over: Partial<ListPage> = {}): ListPage => ({ products: [priced('a', 'Café'), priced('b', 'Té')], nextCursor: null, total: 3, summary, purchaseCurrencies: ['CUP', 'USD'], rates: RATES, ...over });
const view = (over: Partial<ListPage> = {}, currency = 'CUP', filters: Filters = NO_FILTERS) =>
  renderToStaticMarkup(createElement(ProductListView, { state: { kind: 'ready', page: page(over), loadingMore: false, moreFailed: false }, filters, currency, dictionary: d, onRetry: () => {}, onLoadMore: () => {}, onFilter: () => {}, onCurrency: () => {} }));

describe('the currency of the prices', () => {
  it('offers CUP and every currency with a usable rate today', () => {
    expect(displayCurrency('CUP', RATES, d)).toEqual({ code: 'CUP', options: ['CUP', 'USD', 'EUR'], rate: null });
    expect(displayCurrency('EUR', RATES, d).rate).toMatchObject({ code: 'EUR', source: 'manual' });
  });

  it('converts the final price once and keeps the one in CUP in sight', () => {
    expect(toCardView(priced('a', 'Café'), d, displayCurrency('USD', RATES, d))).toMatchObject({ price: '1.625 CUP', priceValue: '1625', cost: '1.250 CUP', equivalent: { text: '3,25 USD' } });
    const html = view({}, 'USD');
    expect(html).toMatch(/<strong class="number"><data value="3\.25">3,25 USD<\/data><\/strong><small class="number">1\.625 CUP<\/small>/);
    expect(html).toContain('1.250 CUP'); // the cost stays in CUP
    expect(view()).not.toContain('<small class="number">');
  });

  it('says the rate, its source and its age once, above the list', () => {
    expect(view({}, 'USD')).toMatch(/1 USD = 500 CUP\.<\/strong>.*Fuente: .*elTOQUE.*hace 1 h/);
    const manual = view({}, 'EUR');
    expect(manual).toContain('1 EUR = 650 CUP');
    expect(manual).toContain(d.rateSource.manual);
    expect(manual).toContain(d.rateStatus.STALE);
    expect(view()).not.toContain('products-rate');
  });

  it.each(['MXN', 'CAD', 'GBP'])('%s, chosen before and without a usable rate now: prices in CUP, the reason, and the choice still there to change', (code) => {
    const html = view({}, code);
    expect(html).toContain(p.viewInUnavailable.replace('{0}', code));
    expect(html).toContain(`<option value="${code}" selected="">${p.viewInMissing.replace('{0}', code)}</option>`);
    expect(html).toContain('<data value="1625">1.625 CUP</data>');
  });
});

describe('the totals', () => {
  it('are the figures of the API; only what it would sell for is converted', () => {
    expect(toSummaryView(page(), displayCurrency('CUP', RATES, d), d)).toEqual({
      facts: [
        { label: p.countLabel, text: '3', notes: ['1.200 unidades'] },
        { label: p.stockCostLabel, text: '2.500,01 CUP', value: '2500.005' },
        { label: p.stockSaleLabel, text: '3.250 CUP', value: '3250', notes: ['Ganancia estimada: 750 CUP'] },
      ],
      incomplete: null,
    });
    expect(toSummaryView(page(), displayCurrency('USD', RATES, d), d)!.facts[2]).toEqual({ label: p.stockSaleLabel, text: '6,50 USD', value: '6.5', notes: ['3.250 CUP', 'Ganancia estimada: 750 CUP'] });
  });

  it('say what they leave out and which rate is missing', () => {
    const incomplete = (excluded: number, missingRates: string[]) => toSummaryView(page({ summary: { ...summary, excluded, missingRates } }), displayCurrency('CUP', [], d), d)!.incomplete;
    expect(incomplete(1, ['MXN'])).toBe('Totales incompletos: falta 1 producto que hoy no tiene precio. Sin tasa vigente de MXN.');
    expect(incomplete(4, ['CAD', 'MXN'])).toBe('Totales incompletos: faltan 4 productos que hoy no tienen precio. Sin tasa vigente de CAD, MXN.');
    expect(incomplete(2, [])).toBe('Totales incompletos: faltan 2 productos que hoy no tienen precio.');
  });

  it('that nobody can know are not zero', () => {
    const html = view({ summary: { ...summary, costCup: null, saleCup: null, profitCup: null, excluded: 3, missingRates: ['MXN'] } }, 'USD');
    expect(html.match(/<dd class="number"><span class="product-unavailable">no disponible<\/span><\/dd>/g)).toHaveLength(2);
    expect(html).not.toContain('Ganancia estimada');
  });

  it('an answer without them shows the products and no figures', () => {
    const parsed = parseListBody({ data: [priced('a', 'Café')], meta: { summary: { products: 'x' } } })!;
    expect(parsed).toMatchObject({ summary: null, total: 1, rates: [] });
    expect(view(parsed)).not.toContain('product-summary');
  });
});

describe('the search and the filters', () => {
  it('appear from three products on, each with its label; the one of the purchase currency only when there are several', () => {
    const html = view();
    for (const [id, label] of [['buscar', p.searchLabel], ['mostrar', p.showLabel], ['comprados', p.boughtInLabel], ['ver-en', p.viewInLabel]]) {
      expect(html).toContain(`for="${id}">${label}</label>`);
      expect(html).toContain(`id="${id}"`);
    }
    expect(view({ purchaseCurrencies: ['CUP'] })).not.toContain('id="comprados"');
    const few = view({ total: 2 });
    expect(few).not.toContain('id="buscar"');
    expect(few).toContain('id="ver-en"');
  });

  it('say how many they leave and that the totals are of those', () => {
    const html = view({ summary: { ...summary, products: 1 } }, 'CUP', { ...NO_FILTERS, search: 'caf' });
    expect(html).toContain('<p class="products-count" role="status">Viendo 1 de 3 productos. Los totales son de estos.</p>');
    expect(html).toContain('<dd class="number">1 de 3</dd>');
    expect(view()).toContain('<p class="products-count" role="status"></p>');
  });

  it('nothing found: says so, keeps the filters to change them, and offers to remove them', () => {
    const none = { products: [], summary: { ...summary, products: 0, units: 0 } };
    const searched = view(none, 'CUP', { ...NO_FILTERS, search: 'zzz' });
    expect(searched).toContain(p.noneFound);
    expect(searched).toContain('value="zzz"');
    expect(searched).toContain(p.clearFilters);
    expect(searched).not.toMatch(/<table|product-summary|Guarda tu primer producto/);
    expect(view(none, 'CUP', { ...NO_FILTERS, show: 'NO_PRICE' })).toContain(p.noneMatches);
  });
});

describe('the memory of the chosen currency', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  const load = async (localStorage: unknown) => {
    vi.resetModules();
    vi.stubGlobal('window', { localStorage, addEventListener: () => {}, removeEventListener: () => {} });
    return import('../../../src/app/display-currency');
  };
  const storage = (initial: Record<string, string> = {}) => {
    const values = new Map(Object.entries(initial));
    return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
  };

  it('is CUP until the reader chooses, then only the code, for the next visit', async () => {
    const kept = storage();
    const first = await load(kept);
    expect(first.readDisplayCurrency()).toBe('CUP');
    first.chooseDisplayCurrency('EUR');
    expect([...kept.values]).toEqual([['sacacuenta.moneda', 'EUR']]);
    expect((await load(kept)).readDisplayCurrency()).toBe('EUR');
  });

  it('ignores what is not a code, stored or chosen', async () => {
    const module = await load(storage({ 'sacacuenta.moneda': '<img src=x>' }));
    expect(module.readDisplayCurrency()).toBe('CUP');
    module.chooseDisplayCurrency('no');
    expect(module.readDisplayCurrency()).toBe('CUP');
  });

  it('a browser that does not allow storage keeps it while the page is open', async () => {
    const refuse = () => {
      throw new Error('denied');
    };
    const module = await load({ getItem: refuse, setItem: refuse });
    expect(module.readDisplayCurrency()).toBe('CUP');
    module.chooseDisplayCurrency('USD');
    expect(module.readDisplayCurrency()).toBe('USD');
  });
});
