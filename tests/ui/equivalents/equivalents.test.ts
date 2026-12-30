/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { calculate, initialForm, quickCalculate, type CalculatorForm } from '../../../src/app/calculator/logic';
import { EquivalentPrices } from '../../../src/app/equivalents/EquivalentPrices';
import { copiedNote, equivalentPrices, textToCopy } from '../../../src/app/equivalents/model';
import { parseRates } from '../../../src/app/products/model';
import { serializeDecimal } from '../../../src/domain/calc';
import { getDictionary } from '../../../src/i18n';
import type { RateView } from '../../../src/ui/rates/model';
import { valuationOf } from '../../../src/server/inventory/valuation-service';
import { publicRates } from '../../../src/server/rates/http';
import { cleanUp, environment, instrument } from '../../rates/support';

/** The selling price in other currencies: the figures, what is left out and why, what is said of each rate, and the copied text. */

afterEach(cleanUp);
const d = getDictionary();
const q = d.equivalents;
const HOUR = 3600;
const rate = (code: string, cupPerUnit: string | null, patch: Partial<RateView> = {}): RateView => ({ code, cupPerUnit, status: cupPerUnit === null ? 'UNAVAILABLE' : 'FRESH', ageSeconds: cupPerUnit === null ? null : 120, freshness: cupPerUnit === null ? null : 'FRESH', source: cupPerUnit === null ? null : 'eltoque', isMock: false, isFallback: false, ...patch });
const manual = (code: string, cupPerUnit: string, patch: Partial<RateView> = {}) => rate(code, cupPerUnit, { source: 'manual', ...patch });
const texts = (price: string, rates: readonly RateView[]) => equivalentPrices(price, rates).prices.map((item) => `${item.text} ${item.rate.code}`);
const html = (price: string, rates: readonly RateView[]) => renderToStaticMarkup(createElement(EquivalentPrices, { price, rates, open: true, onToggle: () => undefined, dictionary: d }));
const priceOf = (form: Partial<CalculatorForm>, rates: readonly RateView[]): string => {
  const outcome = calculate({ ...initialForm('USD'), amount: '12.5', marginPercent: '30', ...form }, rates);
  if (outcome.kind !== 'ok') throw new Error(outcome.kind);
  return serializeDecimal(outcome.valuation.price.price);
};

const EVERY = [rate('USD', '500'), rate('EUR', '600'), manual('MLC', '400'), rate('CAD', '350'), rate('MXN', '25'), rate('ZELLE', '480'), rate('CLA', '450.5'), rate('GBP', '640')];

describe('the figures', () => {
  it('converts the final price in CUP, after its rounding, for both methods', () => {
    const rates = [rate('USD', '500')];
    expect(priceOf({}, rates)).toBe('8125'); // 6250 and 30 % on the cost
    expect(texts(priceOf({}, rates), rates)).toEqual(['16,25 USD']);
    expect(priceOf({ marginMode: 'MARGIN_ON_PRICE' }, rates)).toBe('8929'); // 8928.57, rounded to 1 CUP
    expect(texts(priceOf({ marginMode: 'MARGIN_ON_PRICE' }, rates), rates)).toEqual(['17,86 USD']);
    // Rounded to 1000 CUP, the equivalent follows the rounded price and not the one before.
    expect(texts(priceOf({ roundingStep: '1000', roundingMode: 'UP' }, rates), rates)).toEqual(['18 USD']);
  });

  it('gives every currency and payment method with a rate, activated ones included, in the order of the site', () => {
    expect(texts('8125', EVERY)).toEqual(['16,25 USD', '13,54 EUR', '20,31 MLC', '23,21 CAD', '325 MXN', '16,93 ZELLE', '18,04 CLA', '12,70 GBP']);
  });

  it('accepts every code that an administrator can activate, also one with digits', () => {
    expect(texts('1000', [rate('USD2', '500')])).toEqual(['2 USD2']);
  });

  it('two decimals, or three significant digits below one: a price is never told as zero', () => {
    expect(texts('100', [rate('USD', '500')])).toEqual(['0,2 USD']);
    expect(texts('57', [rate('USD', '500')])).toEqual(['0,114 USD']);
    expect(texts('1', [rate('EUR', '999999999')])[0]).toBe('0,000000001 EUR');
    expect(texts('402', [rate('USD', '400')])).toEqual(['1,01 USD']); // 1.005
    expect(texts('12345678', [rate('USD', '1')])).toEqual(['12.345.678 USD']);
    expect(equivalentPrices('100', [rate('USD', '3')]).prices[0]?.value).toBe('33.333333333333'); // the engine's value, not the shown one
  });

  it('largest accepted figures do not fail', () => {
    const price = priceOf({ currency: 'EUR', amount: '999999999999.999999', marginMode: 'MARGIN_ON_PRICE', marginPercent: '99.9999', roundingStep: '0.000001' }, [rate('EUR', '999999999.999999')]);
    expect(equivalentPrices(price, [rate('USD', '0.000001')]).prices).toHaveLength(1);
  });

  it('CUP is never listed as an equivalent of itself', () => {
    expect(equivalentPrices('100', [rate('CUP', '1')])).toEqual({ prices: [], missing: [], expired: [] });
  });
});

describe('which rates are used', () => {
  it('a missing or expired one gives no figure and is named', () => {
    const rates = [rate('USD', '500'), rate('MLC', null), rate('CAD', '350', { status: 'EXPIRED', freshness: 'STALE' })];
    expect(equivalentPrices('1000', rates)).toMatchObject({ prices: [{ text: '2' }], missing: ['MLC'], expired: ['CAD'] });
    const page = html('1000', rates);
    expect(page).toContain(q.missing.replace('{0}', 'MLC'));
    expect(page).toContain(q.expired.replace('{0}', 'CAD'));
    expect(page).not.toMatch(/data-code="(MLC|CAD)"/);
    expect(textToCopy('1000', equivalentPrices('1000', rates).prices, d)).not.toMatch(/MLC|CAD/);
  });

  it('without any usable rate it says so, and there is nothing to copy', () => {
    for (const rates of [[], [rate('USD', null)]]) {
      const page = html('1000', rates);
      expect(page).toContain(q.none);
      expect(page).not.toContain('<button');
    }
  });

  it('includes the rate the reader typed, in its place and told as theirs; the next calculation without it does not have it', () => {
    const rates = [rate('USD', '500'), rate('MLC', null), rate('EUR', '600')];
    const form = { ...initialForm('MLC'), amount: '10', marginPercent: '30' };
    const used = quickCalculate(form, '400', rates);
    expect(used.rates.map(({ code }) => code)).toEqual(['USD', 'MLC', 'EUR']);
    expect(texts('5200', used.rates)).toEqual(['10,40 USD', '13 MLC', '8,67 EUR']);
    expect(copiedNote(used.rates[1]!, d)).toBe(d.rateSource.user);
    expect(quickCalculate({ ...form, currency: 'USD' }, '', rates).rates).toEqual(rates);
    const labels = [d.rateSource.user, d.rateSource.manual, d.rateFallback.manual, d.rateSource.provider, d.rateAttributionName.eltoque];
    expect(new Set(labels).size).toBe(labels.length);
    expect(textToCopy('5200', equivalentPrices('5200', used.rates).prices, d).split('\n')).toContain('13 MLC (Tasa personal)');
  });

  it('a personal rate never replaces a rate of the site that can be used, whatever its source or age', () => {
    for (const site of [rate('EUR', '600'), rate('EUR', '600', { status: 'STALE', freshness: 'STALE', isFallback: true }), manual('EUR', '600'), manual('EUR', '600', { isFallback: true })]) {
      const used = quickCalculate({ ...initialForm('EUR'), amount: '10', marginPercent: '30' }, '1', [site]);
      expect(used.rates).toEqual([site]);
      expect(used.outcome.kind === 'ok' && serializeDecimal(used.outcome.valuation.price.price)).toBe('7800');
    }
  });

  it('takes the resolver\'s word at every step: automatic, outdated, manual backup, expired; hidden currencies are left out', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('GBP', '640')];
    await env.sync.syncNow();
    const now = async () => publicRates(await env.rates.getRates()) as RateView[];
    const row = async (code: string) => (await now()).find((item) => item.code === code)!;
    expect(texts('1000', await now())).toEqual(['2 USD']); // GBP is not activated
    env.instruments.setVisible('GBP', true, env.clock.now().toISOString());
    expect(texts('1000', await now())).toEqual(['2 USD', '1,56 GBP']);
    env.instruments.setVisible('GBP', false, env.clock.now().toISOString());
    expect(equivalentPrices('1000', await now()).missing).toContain('MLC');
    env.manualRate('MLC', '400', 'FALLBACK');
    expect(texts('1000', await now())).toEqual(['2 USD', '2,50 MLC']);
    expect(copiedNote(await row('USD'), d)).toBeNull();
    expect(copiedNote(await row('MLC'), d)).toBe(`${d.rateFallback.manual}. ${d.rates.entered} ${d.rates.ageJustNow}`);
    env.advance(7 * HOUR);
    expect(copiedNote(await row('USD'), d)).toBe(`${d.rateStatus.STALE}, hace 7 h`);
    env.advance(48 * HOUR);
    expect(equivalentPrices('1000', await now())).toMatchObject({ prices: [{ text: '2,50' }], expired: ['USD'] });
    env.manualRate('USD', '490', 'OVERRIDE');
    expect(texts('980', await now())).toEqual(['2 USD', '2,45 MLC']);
  });
});

describe('what is said of each rate', () => {
  const stale = rate('EUR', '600', { status: 'STALE', freshness: 'STALE', ageSeconds: 7 * HOUR, isFallback: true });
  const backup = manual('MLC', '400', { status: 'STALE', isFallback: true, ageSeconds: 3 * HOUR });
  const old = manual('CAD', '350', { status: 'STALE', freshness: 'STALE', ageSeconds: 30 * 24 * HOUR });

  it('on the screen: value, source, state and age, with the attribution once', () => {
    const page = html('6000', [rate('USD', '500'), stale, backup, old]);
    const row = (code: string) => page.split('<li').find((part) => part.includes(`data-code="${code}"`)) ?? '';
    expect(row('USD')).toContain('1 USD = 500 CUP.');
    expect(row('EUR')).toMatch(/data-status="STALE"[^>]*>Desactualizada, hace 7 h/);
    expect(row('EUR')).toContain(d.rates.fallback);
    expect(row('MLC')).toContain(d.rateFallback.manual);
    expect(row('MLC')).toContain('Puesta hace 3 h');
    expect(row('CAD')).toContain(`${d.rateSource.manual}.`);
    expect(row('CAD')).toContain('Desactualizada, hace 30 días');
    expect(page.match(/<a href="https:\/\/eltoque\.com/g)).toHaveLength(1);
    expect(html('6000', [backup])).not.toContain('elTOQUE');
  });

  it('in the copied text: old and manual rates are marked, and the source is there only when it was used', () => {
    const rates = [rate('USD', '500'), stale, backup, old];
    expect(textToCopy('6000', equivalentPrices('6000', rates).prices, d)).toBe(
      ['Precio: 6.000 CUP', '12 USD', '10 EUR (Desactualizada, hace 7 h)', '15 MLC (Tasa manual de respaldo. Puesta hace 3 h)', '17,14 CAD (Tasa manual. Desactualizada, hace 30 días)', 'Fuente: elTOQUE · Tasas referenciales'].join('\n'),
    );
    expect(textToCopy('6000', equivalentPrices('6000', [backup]).prices, d)).not.toContain('elTOQUE');
  });

  it('an invented or unconfirmed rate is told as such and attributed to nobody', () => {
    for (const [patch, note] of [[{ isMock: true }, d.rateSource.mock], [{ source: 'unknown' }, d.rateSource.unknown]] as const) {
      const text = textToCopy('1000', equivalentPrices('1000', [rate('USD', '500', patch)]).prices, d);
      expect(text).toContain(`(${note})`);
      expect(text).not.toContain('elTOQUE');
    }
  });

  it('is closed until asked for, and is not read aloud while typing', () => {
    const page = renderToStaticMarkup(createElement(EquivalentPrices, { price: '1000', rates: EVERY, open: false, onToggle: () => undefined, dictionary: d }));
    expect(page).toMatch(/^<details class="equivalents" aria-live="off">/);
    expect(page).toContain(`>${q.title}</summary>`);
  });
});

describe('the rates that come with a product', () => {
  it('reads the list of the answer, and none when it is missing or malformed', () => {
    const rates = [rate('USD', '500')];
    expect(parseRates({ data: {}, meta: { rates } })).toEqual(rates);
    for (const body of [null, {}, { meta: {} }, { meta: { rates: 'x' } }, { meta: { rates: [{ code: 'USD', status: 'FRESH', cupPerUnit: 500 }] } }]) expect(parseRates(body)).toEqual([]);
  });

  it('a product bought in a currency with digits has a price', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('USD2', '510')];
    await env.sync.syncNow();
    expect(env.instruments.setVisible('USD2', true, env.clock.now().toISOString())).toBe(true);
    const rates = await env.rates.getRates();
    expect(texts('1020', publicRates(rates) as RateView[])).toEqual(['2,04 USD', '2 USD2']);
    const product = { marginMode: 'MARKUP_ON_COST', marginPercent: '30', roundingMode: 'HALF_UP', roundingStep: '1', acquisition: { version: 1, purchase: 1, revision: 1, purchaseAmount: '10', purchaseCurrency: 'USD2', amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2030-01-10', rateSnapshot: null }, additionalCosts: [] } as const;
    expect(valuationOf(product, rates)).toMatchObject({ current: { status: 'OK', suggestedPrice: { price: '6630' } } });
  });
});
