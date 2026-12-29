/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CreateProductView } from '../../../../src/app/products/new/CreateProduct';
import { carriedInitialValues, type CarriedCalculation } from '../../../../src/app/products/new/carried';
import { acquisitionBody, correctionInitialValues, createInitialValues, FIELD, formReducer, initialState, lacksRate, siteRateFor, type FormState } from '../../../../src/app/products/new/forms';
import { getDictionary } from '../../../../src/i18n';

/** Milestone 2, remediation R1: the rate of a purchase belongs to its currency and its date, in every form that writes a purchase. */

const d = getDictionary();
const f = d.productForm;
const TODAY = '2030-01-10';
const SITE = { day: TODAY, cupPerUnit: { USD: '500.00', EUR: '600.00' } };
const carried = (currency: string, cupPerUnit: string | null): FormState => {
  const calculation: CarriedCalculation = { amount: '10', currency, cupPerUnit, day: TODAY, marginMode: 'MARKUP_ON_COST', marginPercent: '30', roundingMode: 'HALF_UP', roundingStep: '1', extras: [] };
  return initialState(carriedInitialValues(calculation));
};
/** What the form does when the reader chooses another currency. */
const choose = (state: FormState, ...codes: string[]): FormState =>
  codes.reduce((current, value) => formReducer(current, { type: 'set', key: FIELD.purchaseCurrency, value, siteRate: siteRateFor(value, current.values.fields[FIELD.purchasedAt] ?? '', SITE) }), state);
/** The same for the date. */
const move = (state: FormState, ...dates: string[]): FormState =>
  dates.reduce((current, value) => formReducer(current, { type: 'set', key: FIELD.purchasedAt, value, siteRate: siteRateFor(current.values.fields[FIELD.purchaseCurrency] ?? '', value, SITE) }), state);
const recorded = (purchaseCurrency: string, cupPerUnit: string | null): FormState =>
  initialState(correctionInitialValues({ purchaseAmount: '10', purchaseCurrency, amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2029-06-01', cupPerUnit, version: 1 }));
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

  it.each([['USD', '500.00', ['MXN']], ['MXN', '25', ['CAD']], ['CUP', null, ['MXN']], ['USD', '500.00', ['MXN', 'CAD']]] as const)('from %s (%s) to %j without a usable rate: it waits for a personal one', (currency, rate, codes) => {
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

describe('another purchase date', () => {
  it.each([
    ['a rate of the site', carried('USD', '500.00'), 'USD'],
    ['a personal rate', carried('MXN', '25'), 'MXN'],
    ['a recorded rate', recorded('USD', '410'), 'USD'],
  ] as const)('%s does not go to another day: it waits for the one of that day', (_name, start, currency) => {
    const moved = move(start, '2029-06-15');
    expect(sent(moved)).toEqual([currency, undefined]);
    expect(lacksRate(moved)).toBe(true);
    expect(sent(type(moved, '41'))).toEqual([currency, '41']);
    // The one written for that day does not go to a third one either.
    expect(sent(move(type(moved, '41'), '2029-06-16'))).toEqual([currency, undefined]);
  });

  it('a purchase that is now of today takes the rate of the site, or asks for one', () => {
    expect(sent(move(recorded('USD', '410'), TODAY))).toEqual(['USD', '500.00']);
    expect(lacksRate(move(recorded('MXN', '20'), TODAY))).toBe(true);
  });

  it('in CUP there is no rate on any day', () => {
    const state = move(recorded('CUP', null), '2029-06-15', TODAY);
    expect(sent(state)).toEqual(['CUP', undefined]);
    expect(lacksRate(state)).toBe(false);
    expect(lacksRate(choose(move(recorded('CUP', null), '2029-06-15'), 'EUR'))).toBe(true);
  });

  it('with the currency, in either order: neither the old currency nor the old date leaves its rate', () => {
    for (const start of [carried('USD', '500.00'), recorded('USD', '410')]) {
      for (const state of [move(choose(start, 'EUR'), '2029-06-15'), choose(move(start, '2029-06-15'), 'EUR')]) {
        expect(sent(state)).toEqual(['EUR', undefined]);
        expect(lacksRate(state)).toBe(true);
      }
    }
    expect(sent(move(choose(recorded('USD', '410'), 'EUR'), TODAY))).toEqual(['EUR', '600.00']);
  });

  it('a rate comes back only with exactly its own currency and date', () => {
    expect(sent(move(recorded('USD', '410'), '2029-06-15', '2029-06-01'))).toEqual(['USD', '410']);
    expect(sent(move(recorded('USD', '410'), '', '2029-06-01'))).toEqual(['USD', '410']);
    expect(sent(choose(carried('MXN', '25'), 'USD', 'MXN'))).toEqual(['MXN', '25']);
    expect(sent(choose(move(choose(recorded('USD', '410'), 'EUR'), '2029-06-15'), 'USD'))).toEqual(['USD', undefined]);
    expect(sent(move(choose(move(recorded('USD', '410'), '2029-06-15'), 'EUR'), '2029-06-01'))).toEqual(['EUR', undefined]);
  });

  it('erasing the date drops the rate; one written meanwhile stays with the date that is chosen next', () => {
    const erased = move(recorded('USD', '410'), '');
    expect(lacksRate(erased)).toBe(true);
    expect(sent(move(type(erased, '433'), '2029-06-15'))).toEqual(['USD', '433']);
  });

  it('a year typed digit by digit is one date, not four', () => {
    const empty = type(choose(initialState(createInitialValues()), 'USD'), '431');
    expect(sent(move(empty, '0002-06-15', '0020-06-15', '0202-06-15', '2029-06-15'))).toEqual(['USD', '431']);
    const typed = move(recorded('USD', '410'), '0002-06-01', '0020-06-01', '0202-06-01');
    expect(typed.values.fields[FIELD.purchasedAt]).toBe('0202-06-01');
    expect(sent(move(typed, '2029-06-01'))).toEqual(['USD', '410']);
    expect(sent(move(typed, '2028-06-01'))).toEqual(['USD', undefined]);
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
    expect(sent(recorded('USD', '410'))).toEqual(['USD', '410']);
    expect(sent(choose(recorded('USD', '410'), 'EUR'))).toEqual(['EUR', undefined]);
    expect(lacksRate(choose(recorded('USD', '410'), 'EUR'))).toBe(true);
  });

  it('a purchase recorded without a rate may still be corrected without one', () => {
    for (const state of [choose(recorded('USD', null), 'EUR'), move(recorded('USD', null), '2029-06-02'), move(recorded('USD', null), TODAY), move(choose(recorded('USD', null), 'EUR'), '', '2029-06-02')]) {
      expect(sent(state)[1]).toBeUndefined();
      expect(lacksRate(state)).toBe(false);
    }
  });

  it('the rate of the site is read only from its own list', () => {
    expect(siteRateFor('constructor', TODAY, SITE)).toBeNull();
    expect(siteRateFor('USD', '', SITE)).toBeNull();
    expect(siteRateFor('USD', '', { ...SITE, day: '' })).toBeNull();
  });
});

describe('the reader is told', () => {
  const html = (state: FormState) => renderToStaticMarkup(createElement(CreateProductView, { state, dispatch: () => undefined, prefix: 'p', currencies: ['CUP', 'USD', 'EUR', 'MXN'], dictionary: d, onSubmit: () => undefined }));

  const NOTE = /class="form-status" role="status">[^<]/;

  it('that the rate changed, or that one is needed, and nothing before that', () => {
    expect(html(carried('USD', '500.00'))).not.toMatch(NOTE);
    expect(html(choose(carried('USD', '500.00'), 'EUR'))).toContain(f.currencyRateReplaced.replace('{0}', 'EUR'));
    const needed = html(choose(carried('USD', '500.00'), 'MXN'));
    expect(needed).toContain(f.currencyRateNeeded.replace('{0}', 'MXN'));
    expect(needed).toContain(f.snapshotHelpNeeded);
    expect(needed).not.toContain(f.snapshotHelp); // it says that the rate may be left empty
    expect(needed).toMatch(/<input id="p-acquisition-rateSnapshot-cupPerUnit"[^>]*aria-required="true"/);
    expect(html(choose(carried('USD', '500.00'), 'CUP'))).not.toMatch(NOTE);
    const dated = html(move(carried('USD', '500.00'), '2029-12-01'));
    expect(dated).toContain(f.dateRateNeeded.replace('{0}', 'USD'));
    expect(dated.match(/role="status">[^<]/g)).toHaveLength(1);
    expect(html(move(recorded('USD', '410'), TODAY))).toContain(f.dateRateReplaced.replace('{0}', 'USD'));
  });
});
