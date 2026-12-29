/** Author: Roberto Martin — www.getconnection.us */
import { havanaDay } from '../../../i18n/havana-date';
import { FIELD, createInitialValues, type FormValues } from './forms';

/** A calculation on its way to the product form, as the reader typed it. */
export type CarriedCalculation = {
  readonly amount: string;
  readonly currency: string;
  /** The rate the calculation used, or `null` for a purchase in CUP. */
  readonly cupPerUnit: string | null;
  readonly marginMode: string;
  readonly marginPercent: string;
  readonly roundingMode: string;
  readonly roundingStep: string;
  readonly extras: readonly { readonly label: string; readonly amount: string; readonly currency: string }[];
};

/** The form that a calculation starts: the purchase was today and per unit, which is what the calculator asks. The name and the quantities stay empty. */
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
      [FIELD.snapshot]: carried.cupPerUnit ?? '',
    },
    extras: carried.extras.map((extra) => ({ ...extra, basis: 'PER_UNIT' })),
  };
}
