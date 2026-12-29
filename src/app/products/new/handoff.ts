/** Author: Roberto Martin — www.getconnection.us */
import type { CarriedCalculation } from './carried';

/**
 * Takes a calculation from the calculator to the product form. It lives in the memory of the open page: nothing goes in the address, in the
 * browser's storage or to the server, and reloading forgets it.
 */
let waiting: CarriedCalculation | null = null;

export const carry = (calculation: CarriedCalculation): void => {
  waiting = calculation;
};

/** Reading does not consume it, because React may start a form twice; the form calls `forgetCarried` once it is on the page. */
export const readCarried = (): CarriedCalculation | null => waiting;

export const forgetCarried = (): void => {
  waiting = null;
};
