/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CreateProductView } from '../../../../src/app/products/new/CreateProduct';
import { carriedInitialValues, type CarriedCalculation } from '../../../../src/app/products/new/carried';
import { acquisitionBody, correctionInitialValues, createInitialValues, FIELD, formReducer, initialState, lacksRate, siteRateFor, type FormState } from '../../../../src/app/products/new/forms';
import { getDictionary } from '../../../../src/i18n';

/** Milestone 2, remediation R1: the rate of a purchase belongs to its currency, in every form that writes a purchase. */

const d = getDictionary();
const f = d.productForm;
const SITE = { USD: '500.00', EUR: '600.00' };
const TODAY = '2030-01-10';
const carried = (currency: string, cupPerUnit: string | null): FormState => {
  const calculation: CarriedCalculation = { amount: '10', currency, cupPerUnit, marginMode: 'MARKUP_ON_COST', marginPercent: '30', roundingMode: 'HALF_UP', roundingStep: '1', extras: [] };
  return initialState(carriedInitialValues(calculation, new Date('2030-01-10T17:00:00.000Z')));
};
/** What the form does when the reader chooses another currency. */
const choose = (state: FormState, ...codes: string[]): FormState =>
  codes.reduce((current, value) => formReducer(current, { type: 'set', key: FIELD.purchaseCurrency, value, siteRate: siteRateFor(value, current.values.fields[FIELD.purchasedAt] ?? '', TODAY, SITE) }), state);
const type = (state: FormState, value: string): FormState => formReducer(state, { type: 'set', key: FIELD.snapshot, value });
const sent = (state: FormState) => {
  const { purchaseCurrency, rateSnapshot } = acquisitionBody(state.values) as { purchaseCurrency?: string; rateSnapshot?: { cupPerUnit: string } };
  return [purchaseCurrency, rateSnapshot?.cupPerUnit];
};

describe('another purchase currency', () => {
  it.each([
    ['a rate of the site', 'USD', '500.00', ['EUR'], ['EUR', '600.00']],
    ['a personal rate, to one of the site', 'MXN', '25', ['USD'], ['USD', '500.00']],
    ['to CUP', 'USD', '500.00', ['CUP'], ['CUP', undefined]],
    ['from CUP', 'CUP', null, ['EUR'], ['EUR', '600.00']],
    ['there and back', 'MXN', '25', ['CUP', 'USD', 'EUR', 'USD'], ['USD', '500.00']],
    ['through no currency at all', 'MXN', '25', ['', 'EUR'], ['EUR', '600.00']],
  ] as const)('%s: the pair that is sent belongs together', (_name, currency, rate, codes, expected) => {
    const state = choose(carried(currency, rate), ...codes);
    expect(sent(state)).toEqual(expected);
    expect(lacksRate(state)).toBe(false);
  });

  it.each([['USD', '500.00', ['MXN']], ['MXN', '25', ['CAD']], ['CUP', null, ['MXN']], ['MXN', '25', ['USD', 'MXN']], ['USD', '500.00', ['MXN', 'CAD']]] as const)('from %s (%s) to %j without a usable rate: it waits for a personal one', (currency, rate, codes) => {
    const state = choose(carried(currency, rate), ...codes);
    expect(sent(state)[1]).toBeUndefined();
    expect(lacksRate(state)).toBe(true);
    const refused = formReducer(state, { type: 'rateMissing' });
    expect(refused).toMatchObject({ status: 'idle', problem: 'invalid', errors: { [FIELD.snapshot]: { code: 'REQUIRED' } } });
    const typed = type(refused, '30,5');
    expect(lacksRate(typed)).toBe(false);
    expect(typed.errors).toEqual({});
    expect(sent(typed)).toEqual([codes.at(-1), '30.5']);
  });

  it('a rate erased after the change is asked for again; an error on the old rate goes with it', () => {
    expect(lacksRate(type(choose(carried('USD', '500.00'), 'EUR'), ' '))).toBe(true);
    expect(choose(formReducer(type(carried('USD', '500.00'), 'x'), { type: 'rateMissing' }), 'EUR').errors).toEqual({});
  });

  it('without a rate from the caller, the old one is dropped all the same', () => {
    const state = formReducer(carried('USD', '500.00'), { type: 'set', key: FIELD.purchaseCurrency, value: 'EUR' });
    expect(sent(state)).toEqual(['EUR', undefined]);
    expect(lacksRate(state)).toBe(true);
  });

  it('choosing the same currency, or changing anything else, touches no rate', () => {
    const state = carried('USD', '431');
    expect(choose(state, 'USD')).toBe(state);
    for (const key of [FIELD.name, FIELD.purchaseAmount, FIELD.marginPercent, FIELD.quantityPurchased]) expect(sent(formReducer(state, { type: 'set', key, value: '7' }))).toEqual(['USD', '431']);
  });
});

describe('what stays as it was', () => {
  it('an empty form: the rate is optional, not filled in by itself, and one typed before choosing the currency stays', () => {
    const empty = formReducer(initialState(createInitialValues()), { type: 'set', key: FIELD.purchasedAt, value: TODAY });
    expect(sent(choose(empty, 'USD'))).toEqual(['USD', undefined]);
    expect(lacksRate(choose(empty, 'USD'))).toBe(false);
    expect(sent(choose(type(empty, '431'), 'USD'))).toEqual(['USD', '431']);
    expect(sent(choose(type(empty, '431'), 'USD', 'EUR'))).toEqual(['EUR', '600.00']);
  });

  it('a purchase of another day never takes today\'s rate', () => {
    const recorded = initialState(correctionInitialValues({ purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2029-06-01', cupPerUnit: '410', version: 1 }));
    expect(sent(recorded)).toEqual(['USD', '410']);
    expect(sent(choose(recorded, 'EUR'))).toEqual(['EUR', undefined]);
    expect(lacksRate(choose(recorded, 'EUR'))).toBe(true);
  });

  it('a purchase recorded without a rate may still be corrected without one', () => {
    const recorded = initialState(correctionInitialValues({ purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2029-06-01', cupPerUnit: null, version: 1 }));
    expect(lacksRate(choose(recorded, 'EUR'))).toBe(false);
  });

  it('the rate of the site is read only from its own list', () => {
    expect(siteRateFor('constructor', TODAY, TODAY, SITE)).toBeNull();
    expect(siteRateFor('USD', '', TODAY, SITE)).toBeNull();
  });
});

describe('the reader is told', () => {
  const html = (state: FormState) => renderToStaticMarkup(createElement(CreateProductView, { state, dispatch: () => undefined, prefix: 'p', currencies: ['CUP', 'USD', 'EUR', 'MXN'], dictionary: d, onSubmit: () => undefined }));

  it('that the rate changed, or that one is needed, and nothing before that', () => {
    expect(html(carried('USD', '500.00'))).toContain('<p class="form-status" role="status"></p>');
    expect(html(choose(carried('USD', '500.00'), 'EUR'))).toContain(f.rateReplaced.replace('{0}', 'EUR'));
    const needed = html(choose(carried('USD', '500.00'), 'MXN'));
    expect(needed).toContain(f.rateNeeded.replace('{0}', 'MXN'));
    expect(needed).toContain(f.snapshotHelpNeeded);
    expect(needed).not.toContain(f.snapshotHelp); // it says that the rate may be left empty
    expect(needed).toMatch(/<input id="p-acquisition-rateSnapshot-cupPerUnit"[^>]*aria-required="true"/);
    expect(html(choose(carried('USD', '500.00'), 'CUP'))).toContain('<p class="form-status" role="status"></p>');
  });
});
