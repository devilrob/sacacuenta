/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { calculationToCarry } from '../../../../src/app/calculator/PriceCalculator';
import { initialForm, quickCalculate, type CalculatorRate } from '../../../../src/app/calculator/logic';
import { CreateProduct } from '../../../../src/app/products/new/CreateProduct';
import { carriedInitialState, type CarriedCalculation } from '../../../../src/app/products/new/carried';
import { createInitialValues, FIELD, lacksRate } from '../../../../src/app/products/new/forms';
import { carry, forgetCarried, readCarried } from '../../../../src/app/products/new/handoff';
import { havanaDay } from '../../../../src/i18n/havana-date';
import { getDictionary } from '../../../../src/i18n';

/** "Guardar como producto": the calculation reaches the product form as the reader typed it, once, and through nothing but the memory of the page. */

const d = getDictionary();
const router = {} as AppRouterInstance;
const page = () => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router }, createElement(CreateProduct, { currencies: ['CUP', 'USD', 'CAD'], dictionary: d })));
const CARRIED: CarriedCalculation = {
  amount: '12,50', currency: 'USD', rate: { code: 'USD', cupPerUnit: '665', observedAt: '2030-01-11T02:00:00.000Z', retrievedAt: '2030-01-11T02:30:00.000Z', source: 'eltoque', isMock: false, isFallback: false }, marginMode: 'MARGIN_ON_PRICE', marginPercent: '25', roundingMode: 'UP', roundingStep: '10', extras: [{ label: 'Gasto 1', amount: '500', currency: 'CUP' }],
};
const usd = (cupPerUnit: string, observedAt: string): CalculatorRate => ({ code: 'USD', cupPerUnit, observedAt, status: 'STALE', ageSeconds: 9, source: 'eltoque', isMock: false, isFallback: true });
const site = (cupPerUnit: string, observedAt: string) => ({ rates: [usd(cupPerUnit, observedAt)], retrievedAt: '2030-01-11T14:00:00.000Z' });
afterEach(forgetCarried);

describe('from the calculator to the product form', () => {
  it('fills in what the calculator asks; the name and both quantities stay empty', () => {
    const values = carriedInitialState(CARRIED, new Date('2030-01-11T03:00:00.000Z'), site('670', '2030-01-11T02:50:00.000Z')).values;
    const empty = createInitialValues();
    expect(values.fields).toEqual({
      ...empty.fields,
      [FIELD.marginMode]: 'MARGIN_ON_PRICE',
      [FIELD.marginPercent]: '25',
      [FIELD.roundingMode]: 'UP',
      [FIELD.roundingStep]: '10',
      [FIELD.purchaseAmount]: '12,50',
      [FIELD.purchaseCurrency]: 'USD',
      [FIELD.amountBasis]: 'PER_UNIT',
      [FIELD.purchasedAt]: '2030-01-10', // still the day before in Cuba
      [FIELD.snapshot]: '665',
    });
    for (const key of [FIELD.name, FIELD.quantityOnHand, FIELD.quantityPurchased]) expect(values.fields[key], key).toBe('');
    expect(values.extras).toEqual([{ label: 'Gasto 1', amount: '500', currency: 'CUP', basis: 'PER_UNIT' }]);
    expect(havanaDay(new Date('2030-01-11T06:00:00.000Z'))).toBe('2030-01-11');
  });

  it('a calculator left open since another day: its rate waits, unless the site has one that its source dates today', () => {
    const now = new Date('2030-01-11T15:00:00.000Z');
    const today = carriedInitialState(CARRIED, now, site('670', '2030-01-11T13:00:00.000Z'));
    expect(today.values.fields).toMatchObject({ [FIELD.purchasedAt]: '2030-01-11', [FIELD.snapshot]: '670' });
    expect(today.rateFrom).toMatchObject({ cupPerUnit: '670' });
    // Read today, but dated yesterday: 23:59 in Cuba.
    const old = carriedInitialState(CARRIED, now, site('668', '2030-01-11T04:59:00.000Z'));
    expect(old.values.fields[FIELD.snapshot]).toBe('');
    expect(lacksRate(old)).toBe(true);
    expect(old.rateOffer).toMatchObject({ cupPerUnit: '668' });
    // The site does not answer: what the calculation used is all there is to offer. It answers without the currency: nothing.
    expect(carriedInitialState(CARRIED, now, { rates: [], retrievedAt: null }).rateOffer).toMatchObject({ cupPerUnit: '665' });
    expect(carriedInitialState(CARRIED, now, { rates: [], retrievedAt: '2030-01-11T14:00:00.000Z' }).rateOffer).toBeNull();
    expect(lacksRate(carriedInitialState({ ...CARRIED, currency: 'CUP', rate: null }, now, site('670', '2030-01-11T13:00:00.000Z')))).toBe(false);
  });

  it('carries the rate that was used with its origin and its date, none for CUP, and no empty extra', () => {
    const rates = [usd('665.00', '2030-01-10T12:00:00.000Z')];
    const carried = (currency: string, own?: string) => {
      const form = { ...initialForm(currency), amount: '2', marginPercent: '30', extras: [{ label: 'Gasto 1', amount: '', currency: 'USD', basis: 'PER_UNIT' as const }, { label: 'Gasto 2', amount: '3', currency: 'CUP', basis: 'PER_UNIT' as const }] };
      return calculationToCarry(form, quickCalculate(form, own ?? '', rates).outcome, '2030-01-10T13:00:00.000Z', own === undefined ? undefined : { text: own, at: '2030-01-11T05:00:00.000Z' });
    };
    expect(carried('USD')).toMatchObject({ amount: '2', currency: 'USD', extras: [{ label: 'Gasto 2', amount: '3', currency: 'CUP' }] });
    expect(carried('USD').rate).toEqual({ code: 'USD', cupPerUnit: '665.00', observedAt: '2030-01-10T12:00:00.000Z', retrievedAt: '2030-01-10T13:00:00.000Z', source: 'eltoque', isMock: false, isFallback: true });
    // A personal rate is of when it was written; it was not got from the site.
    expect(carried('CAD', '430,5').rate).toMatchObject({ code: 'CAD', cupPerUnit: '430.5', source: 'user', observedAt: '2030-01-11T05:00:00.000Z', retrievedAt: null });
    expect(carried('CUP').rate).toBeNull();
  });

  it('the form says where its data came from; without a calculation it starts empty', () => {
    expect(page()).not.toContain(d.productForm.carriedNote);
    carry(CARRIED);
    const html = page();
    expect(html).toContain(d.productForm.carriedNote);
    expect(html).toMatch(/<input id="[^"]*-acquisition-purchaseAmount"[^>]*value="12,50"/);
    // Rendering twice, as React may, does not lose it; the form forgets it once mounted.
    expect(readCarried()).toBe(CARRIED);
    forgetCarried();
    expect(page()).not.toContain(d.productForm.carriedNote);
  });
});
