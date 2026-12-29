/** Author: Roberto Martin — www.getconnection.us */
import { havanaDay } from '../../../i18n/havana-date';
import { FIELD, createInitialValues, formReducer, initialState, siteRateFor, type FormState, type FormValues, type SiteRates } from './forms';

/** A calculation on its way to the product form, as the reader typed it. */
export type CarriedCalculation = {
  readonly amount: string;
  readonly currency: string;
  /** The rate the calculation used, or `null` for a purchase in CUP. */
  readonly cupPerUnit: string | null;
  /** The day in Cuba on which the calculator was opened, which is the one of its rates. */
  readonly day: string;
  readonly marginMode: string;
  readonly marginPercent: string;
  readonly roundingMode: string;
  readonly roundingStep: string;
  readonly extras: readonly { readonly label: string; readonly amount: string; readonly currency: string }[];
};

/** The form that a calculation starts: the purchase was on the day of the calculator and per unit, which is what the calculator asks. The name and the quantities stay empty. */
export function carriedInitialValues(carried: CarriedCalculation): FormValues {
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
      [FIELD.purchasedAt]: carried.day,
      [FIELD.snapshot]: carried.cupPerUnit ?? '',
    },
    extras: carried.extras.map((extra) => ({ ...extra, basis: 'PER_UNIT' })),
  };
}

/** The purchase is of today. If the calculator was opened on another day, that is a change of date like any other: its rate is not the one of today. */
export function carriedInitialState(carried: CarriedCalculation, now: Date, siteRates: SiteRates): FormState {
  const today = havanaDay(now);
  return formReducer(initialState(carriedInitialValues(carried)), { type: 'set', key: FIELD.purchasedAt, value: today, siteRate: siteRateFor(carried.currency, today, siteRates) });
}
