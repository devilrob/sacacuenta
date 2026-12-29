/** Author: Roberto Martin — www.getconnection.us */
import { havanaDay } from '../../../i18n/havana-date';
import { FIELD, createInitialValues, startWithRate, type FormState, type FormValues } from './forms';
import type { PurchaseQuote, SiteRates } from './purchase-rate';

/** A calculation on its way to the product form, as the reader typed it. */
export type CarriedCalculation = {
  readonly amount: string;
  readonly currency: string;
  /** The rate the calculation used, with where it comes from and its date, or `null` for a purchase in CUP. */
  readonly rate: PurchaseQuote | null;
  readonly marginMode: string;
  readonly marginPercent: string;
  readonly roundingMode: string;
  readonly roundingStep: string;
  readonly extras: readonly { readonly label: string; readonly amount: string; readonly currency: string }[];
};

/** The form that a calculation starts: the purchase is of today, by the clock when the form opens, and per unit, which is what the calculator asks. The name and the quantities stay empty, and so does the rate. */
export function carriedInitialValues(carried: CarriedCalculation, now: Date): FormValues {
  const empty = createInitialValues();
  return {
    ...empty,
    fields: {
      ...empty.fields,
      [FIELD.marginMode]: carried.marginMode,
      [FIELD.marginPercent]: carried.marginPercent,
      [FIELD.roundingMode]: carried.roundingMode,
      [FIELD.roundingStep]: carried.roundingStep,
      [FIELD.purchaseAmount]: carried.amount,
      [FIELD.purchaseCurrency]: carried.currency,
      [FIELD.amountBasis]: 'PER_UNIT',
      [FIELD.purchasedAt]: havanaDay(now),
    },
    extras: carried.extras.map((extra) => ({ ...extra, basis: 'PER_UNIT' })),
  };
}

/** The form with the rate of the calculation if it is of the date of the purchase. An older one, a day or a minute before midnight, waits for the reader. */
export function carriedInitialState(carried: CarriedCalculation, now: Date, siteRates: SiteRates): FormState {
  return startWithRate(carriedInitialValues(carried, now), carried.rate, siteRates, now);
}
