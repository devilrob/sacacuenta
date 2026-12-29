/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { calculationToCarry } from '../../../../src/app/calculator/PriceCalculator';
import { initialForm, quickCalculate, type CalculatorRate } from '../../../../src/app/calculator/logic';
import { CreateProduct } from '../../../../src/app/products/new/CreateProduct';
import { carriedInitialState, carriedInitialValues, type CarriedCalculation } from '../../../../src/app/products/new/carried';
import { createInitialValues, FIELD, lacksRate } from '../../../../src/app/products/new/forms';
import { carry, forgetCarried, readCarried } from '../../../../src/app/products/new/handoff';
import { havanaDay } from '../../../../src/i18n/havana-date';
import { getDictionary } from '../../../../src/i18n';

/** "Guardar como producto": the calculation reaches the product form as the reader typed it, once, and through nothing but the memory of the page. */

const d = getDictionary();
const router = {} as AppRouterInstance;
const page = () => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router }, createElement(CreateProduct, { currencies: ['CUP', 'USD', 'CAD'], dictionary: d })));
const CARRIED: CarriedCalculation = {
  amount: '12,50', currency: 'USD', cupPerUnit: '665', day: '2030-01-10', marginMode: 'MARGIN_ON_PRICE', marginPercent: '25', roundingMode: 'UP', roundingStep: '10', extras: [{ label: 'Gasto 1', amount: '500', currency: 'CUP' }],
};
afterEach(forgetCarried);

describe('from the calculator to the product form', () => {
  it('fills in what the calculator asks; the name and both quantities stay empty', () => {
    const values = carriedInitialState(CARRIED, new Date('2030-01-11T03:00:00.000Z'), { day: '2030-01-10', cupPerUnit: { USD: '670' } }).values;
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

  it('a calculator left open since another day: its rate is not the one of today', () => {
    const now = new Date('2030-01-11T15:00:00.000Z');
    const start = (carried: CarriedCalculation, day: string) => carriedInitialState(carried, now, { day, cupPerUnit: { USD: '670' } });
    expect(start(CARRIED, '2030-01-11').values.fields).toMatchObject({ [FIELD.purchasedAt]: '2030-01-11', [FIELD.snapshot]: '670' });
    expect(start(CARRIED, '2030-01-10').values.fields[FIELD.snapshot]).toBe('');
    expect(lacksRate(start(CARRIED, '2030-01-10'))).toBe(true);
    expect(lacksRate(start({ ...CARRIED, currency: 'CUP', cupPerUnit: null }, '2030-01-11'))).toBe(false);
    expect(carriedInitialValues(CARRIED).fields[FIELD.purchasedAt]).toBe('2030-01-10');
  });

  it('carries the rate that was used, also one that the reader wrote, none for CUP, and no empty extra', () => {
    const rates: CalculatorRate[] = [{ code: 'USD', cupPerUnit: '665.00', status: 'STALE', ageSeconds: 9, source: 'eltoque', isMock: false, isFallback: false }];
    const carried = (currency: string, own = '') => {
      const form = { ...initialForm(currency), amount: '2', marginPercent: '30', extras: [{ label: 'Gasto 1', amount: '', currency: 'USD', basis: 'PER_UNIT' as const }, { label: 'Gasto 2', amount: '3', currency: 'CUP', basis: 'PER_UNIT' as const }] };
      return calculationToCarry(form, quickCalculate(form, own, rates).outcome, '2030-01-10');
    };
    expect(carried('USD')).toMatchObject({ amount: '2', currency: 'USD', cupPerUnit: '665.00', extras: [{ label: 'Gasto 2', amount: '3', currency: 'CUP' }] });
    expect(carried('CAD', '430,5').cupPerUnit).toBe('430.5');
    expect(carried('CUP').cupPerUnit).toBeNull();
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
