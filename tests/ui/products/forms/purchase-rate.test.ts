/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CreateProductView } from '../../../../src/app/products/new/CreateProduct';
import { carriedInitialState, type CarriedCalculation } from '../../../../src/app/products/new/carried';
import { acquisitionBody, correctionInitialState, correctionInitialValues, createInitialValues, FIELD, formReducer, initialState, lacksRate, rateOriginClaim, type FormState } from '../../../../src/app/products/new/forms';
import { chooseRate, siteQuote, type PurchaseQuote } from '../../../../src/app/products/new/purchase-rate';
import { getDictionary } from '../../../../src/i18n';
import type { RateView } from '../../../../src/ui/rates/model';

/** Milestone 2, remediations R1 and R2: the rate of a purchase belongs to its currency and its date, in every form that writes a purchase, and it is its source that dates it. */

const d = getDictionary();
const f = d.productForm;
const TODAY = '2030-01-10';
/** 10:00 and noon of that day in Cuba. */
const MORNING = '2030-01-10T15:00:00.000Z';
const NOW = new Date('2030-01-10T17:00:00.000Z');
const view = (code: string, cupPerUnit: string, observedAt = MORNING, more: Partial<RateView> = {}): RateView => ({ code, cupPerUnit, observedAt, status: 'FRESH', ageSeconds: 0, source: 'eltoque', isMock: false, isFallback: false, ...more });
const SITE = { rates: [view('USD', '500.00'), view('EUR', '600.00')], retrievedAt: NOW.toISOString() };
const personal = (code: string, cupPerUnit: string, observedAt = MORNING): PurchaseQuote => ({ code, cupPerUnit, observedAt, retrievedAt: null, source: 'user', isMock: false, isFallback: false });
const carried = (currency: string, cupPerUnit: string | null, site = SITE, now = NOW): FormState => {
  const rate = cupPerUnit === null ? null : (siteQuote(currency, site) ?? personal(currency, cupPerUnit));
  const calculation: CarriedCalculation = { amount: '10', currency, rate: rate === null ? null : { ...rate, cupPerUnit: cupPerUnit as string }, marginMode: 'MARKUP_ON_COST', marginPercent: '30', roundingMode: 'HALF_UP', roundingStep: '1', extras: [] };
  return carriedInitialState(calculation, now, site);
};
const setter = (key: typeof FIELD.purchaseCurrency | typeof FIELD.purchasedAt) => (state: FormState, values: readonly string[], site = SITE, now = NOW): FormState =>
  values.reduce((current, value) => formReducer(current, { type: 'set', key, value, rates: { site, now } }), state);
/** What the form does when the reader chooses another currency, or another date. */
const choose = (state: FormState, ...codes: string[]): FormState => setter(FIELD.purchaseCurrency)(state, codes);
const move = (state: FormState, ...dates: string[]): FormState => setter(FIELD.purchasedAt)(state, dates);
const recorded = (purchaseCurrency: string, cupPerUnit: string | null): FormState =>
  initialState(correctionInitialValues({ purchaseAmount: '10', purchaseCurrency, amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2029-06-01', cupPerUnit, purchase: 1, revision: 1 }));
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
});

describe('the source dates the rate', () => {
  /** 23:59 of the day before, and 00:00 of the day, in Cuba. */
  const BEFORE = '2030-01-10T04:59:59.000Z';
  const AFTER = '2030-01-10T05:00:00.000Z';
  const sources = (rate: RateView, retrievedAt = NOW.toISOString()) => ({ calculation: null, site: { rates: [rate], retrievedAt } });

  it.each([
    ['fresh', {}],
    ['stale', { status: 'STALE' }],
    ['the last known one', { status: 'STALE', isFallback: true }],
    ['a manual backup', { status: 'STALE', freshness: 'FRESH', source: 'manual', isFallback: true }],
    ['a manual one in force', { source: 'manual' }],
  ] as [string, Partial<RateView>][])('%s: only its own day decides, on either side of midnight', (_name, more) => {
    const choice = (observedAt: string, day: string, now = NOW) => chooseRate('USD', day, sources(view('USD', '500', observedAt, more)), now)?.belongs ?? null;
    expect(choice(AFTER, TODAY)).toBe(true);
    expect(choice(BEFORE, TODAY)).toBe(false);
    expect(choice(BEFORE, '2030-01-09')).toBe(true);
    // Later than the purchase, or a purchase still to come: it has nothing to say.
    expect(choice(AFTER, '2030-01-09')).toBeNull();
    expect(choice(AFTER, '2030-01-11')).toBeNull();
    expect(choice(AFTER, '2030-01-11', new Date('2030-01-11T05:00:00.000Z'))).toBe(false);
  });

  it('when the page got it, or that it is fresh now, never makes it of the day', () => {
    const old = view('USD', '500', '2030-01-08T15:00:00.000Z', { source: 'manual' });
    for (const retrievedAt of [NOW.toISOString(), '2030-01-08T16:00:00.000Z']) expect(chooseRate('USD', TODAY, sources(old, retrievedAt), NOW)).toMatchObject({ belongs: false, quote: { retrievedAt } });
  });

  it('an expired or missing rate, or one without a date, is not even offered', () => {
    for (const rate of [view('USD', '500', MORNING, { status: 'EXPIRED' }), { ...view('USD', '500'), cupPerUnit: null }, { ...view('USD', '500'), observedAt: null }, view('EUR', '600')]) expect(chooseRate('USD', TODAY, sources(rate), NOW)).toBeNull();
  });

  it('an older rate is never recorded by itself: from the calculator, another currency, another date or a correction', () => {
    const site = { rates: [view('USD', '500', BEFORE), view('EUR', '600', BEFORE)], retrievedAt: NOW.toISOString() };
    const started = carried('USD', '500', site);
    for (const state of [started, setter(FIELD.purchaseCurrency)(started, ['EUR'], site), setter(FIELD.purchasedAt)(recorded('USD', '410'), [TODAY], site), setter(FIELD.purchasedAt)(started, ['2030-01-08', TODAY], site)]) {
      expect(sent(state)[1]).toBeUndefined();
      expect(lacksRate(state)).toBe(true);
      expect(state.rateOffer).toMatchObject({ observedAt: BEFORE });
      const confirmed = formReducer(formReducer(state, { type: 'rateMissing' }), { type: 'confirmRate' });
      expect(sent(confirmed)[1]).toBe(state.rateOffer?.cupPerUnit);
      expect(lacksRate(confirmed)).toBe(false);
      expect(confirmed.errors).toEqual({});
      // It says where it comes from until the reader writes another one, and it can be taken again if that is erased.
      expect(confirmed.rateFrom).toBe(state.rateOffer);
      expect(type(confirmed, '501').rateFrom).toBeNull();
      expect(formReducer(type(confirmed, ''), { type: 'confirmRate' }).rateFrom).toBe(state.rateOffer);
    }
    expect(sent(setter(FIELD.purchasedAt)(started, ['2030-01-09'], site))).toEqual(['USD', '500']);
  });

  it('a confirmation is for one currency and date: it does not follow the purchase, and comes back with them', () => {
    const site = { rates: [view('USD', '500', BEFORE), view('EUR', '600', BEFORE)], retrievedAt: NOW.toISOString() };
    const confirmed = formReducer(carried('USD', '500', site), { type: 'confirmRate' });
    const other = setter(FIELD.purchaseCurrency)(confirmed, ['EUR'], site);
    expect(sent(other)).toEqual(['EUR', undefined]);
    const back = setter(FIELD.purchaseCurrency)(other, ['USD'], site);
    expect(sent(back)).toEqual(['USD', '500']);
    expect(back.rateFrom).toBe(confirmed.rateFrom);
  });

  it('nothing is offered to a purchase in CUP, nor to one that never had a rate, and nothing can be confirmed there', () => {
    const site = { rates: [view('USD', '500', BEFORE)], retrievedAt: NOW.toISOString() };
    for (const state of [setter(FIELD.purchaseCurrency)(carried('USD', '500', site), ['CUP'], site), setter(FIELD.purchasedAt)(recorded('USD', null), [TODAY], site)]) {
      expect(state.rateOffer).toBeNull();
      expect(formReducer(state, { type: 'confirmRate' })).toBe(state);
    }
  });

  it('a personal rate is of the day it was written, whichever day the calculator was opened', () => {
    const late = new Date('2030-01-11T05:10:00.000Z'); // 00:10 of the 11th
    const start = (at: string) => carriedInitialState({ amount: '10', currency: 'MXN', rate: personal('MXN', '25', at), marginMode: 'MARKUP_ON_COST', marginPercent: '30', roundingMode: 'HALF_UP', roundingStep: '1', extras: [] }, late, SITE);
    expect(sent(start('2030-01-11T05:05:00.000Z'))).toEqual(['MXN', '25']);
    const earlier = start('2030-01-11T04:50:00.000Z');
    expect(sent(earlier)).toEqual(['MXN', undefined]);
    expect(earlier.rateOffer).toMatchObject({ source: 'user', cupPerUnit: '25' });
    expect(sent(setter(FIELD.purchasedAt)(earlier, [TODAY], SITE, late))).toEqual(['MXN', '25']);
  });
});

describe('the reader is told', () => {
  const html = (state: FormState) => renderToStaticMarkup(createElement(CreateProductView, { state, dispatch: () => undefined, prefix: 'p', currencies: ['CUP', 'USD', 'EUR', 'MXN'], dictionary: d, onSubmit: () => undefined }));

  const NOTE = /class="rate-note" role="status">[^<]/;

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

  it('who gives a rate and when it is from, for the one in the form and for the one offered', () => {
    const own = html(carried('USD', '500.00'));
    expect(own).toContain('rate-basis');
    expect(own).toContain('Fecha de la tasa: 10/01/2030, 10:00 (hora de La Habana).');
    expect(own).not.toContain(f.rateOtherDay);
    const site = { rates: [view('USD', '1500.50', '2030-01-09T15:00:00.000Z', { status: 'STALE', isFallback: true })], retrievedAt: NOW.toISOString() };
    const started = carried('USD', '1500.50', site);
    const offered = html(started);
    for (const text of [f.calculationRateNeeded.replace('{0}', 'USD'), '1.500,50 CUP', d.rates.fallback, 'Fecha de la tasa: 09/01/2030, 10:00', 'Consultada en el sitio: 10/01/2030, 12:00', 'https://eltoque.com']) expect(offered).toContain(text);
    const confirmed = html(formReducer(started, { type: 'confirmRate' }));
    expect(confirmed).not.toContain('rate-offer');
    expect(confirmed).not.toMatch(NOTE); // not "the one for that date"
    for (const text of [f.rateOtherDay, d.rates.fallback, 'Fecha de la tasa: 09/01/2030, 10:00']) expect(confirmed).toContain(text);
    expect(html(type(started, '1490'))).not.toMatch(/rate-offer|rate-basis/);
    expect(html(recorded('USD', '410'))).not.toMatch(/rate-offer|rate-basis/);
  });
});

describe('what the form tells the API about the origin of its rate', () => {
  const REFERRED = { ...SITE, rates: [view('USD', '500.00', MORNING, { reference: 'usd.ref' }), view('EUR', '600.00', MORNING, { reference: 'eur.ref' })] };
  const rate = (state: FormState) => (acquisitionBody(state.values, rateOriginClaim(state)) as { rateSnapshot?: unknown }).rateSnapshot;

  it('the reference of the site while its rate is untouched, and the reader\'s own from the first key, also with the same figure', () => {
    const start = carried('USD', '500.00', REFERRED);
    expect(rate(start)).toEqual({ cupPerUnit: '500.00', reference: 'usd.ref' });
    expect(rate(type(type(start, '500.0'), '500.00'))).toEqual({ cupPerUnit: '500.00', personal: true });
    expect(rate(setter(FIELD.purchaseCurrency)(start, ['EUR'], REFERRED))).toEqual({ cupPerUnit: '600.00', reference: 'eur.ref' });
    expect(rate(setter(FIELD.purchaseCurrency)(start, ['EUR', 'USD'], REFERRED))).toEqual({ cupPerUnit: '500.00', reference: 'usd.ref' });
  });

  it('nothing for a rate of the site without a reference: its origin stays unknown', () => {
    expect(rate(carried('USD', '500.00'))).toEqual({ cupPerUnit: '500.00' });
  });

  it('personal for the rate written in the calculator', () => {
    expect(rate(carried('MXN', '25'))).toEqual({ cupPerUnit: '25', personal: true });
  });

  it('a correction names the version that recorded its rate until the reader writes another', () => {
    const current = { purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2029-06-01', cupPerUnit: '410', purchase: 1, revision: 1, id: 'v1' } as const;
    const start = correctionInitialState(current);
    expect(rate(start)).toEqual({ cupPerUnit: '410', recordedIn: 'v1' });
    expect(rate(type(start, '411'))).toEqual({ cupPerUnit: '411', personal: true });
    const away = move(start, TODAY);
    expect(rate(away)).toEqual({ cupPerUnit: '500.00' });
    expect(rate(move(away, '2029-06-01'))).toEqual({ cupPerUnit: '410', recordedIn: 'v1' });
    expect(rate(correctionInitialState({ ...current, id: undefined }))).toEqual({ cupPerUnit: '410' });
  });
});
