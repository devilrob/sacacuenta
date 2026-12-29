/** Author: Roberto Martin — www.getconnection.us */
import { InvalidDecimal, isDecimal, type Decimal } from './decimal';

/**
 * `Money {amount: Decimal, currency}`. A plain immutable pair: no conversion, rate lookup, formatting or
 * I/O. Whether `currency` is a known registry code is decided where rates are supplied (`UnknownCurrency`);
 * here it only has to be an upper-case code such as `CUP`, `USD` or `ZELLE`, or one of the wider form that the
 * catalog lets an administrator activate (3 to 8 characters, digits after the first letter).
 */
export interface Money {
  readonly amount: Decimal;
  readonly currency: string;
}

const CURRENCY_CODE = /^(?:[A-Z]+|[A-Z][A-Z0-9]{2,7})$/;

/**
 * Creates an immutable `Money`.
 * @throws InvalidDecimal when `amount` is not a Decimal; TypeError when `currency` is not an upper-case code.
 */
export function money(amount: Decimal, currency: string): Money {
  if (!isDecimal(amount)) throw new InvalidDecimal('Money amount is not a Decimal');
  if (typeof currency !== 'string' || !CURRENCY_CODE.test(currency)) throw new TypeError('Money currency must be an upper-case code');
  return Object.freeze({ amount, currency });
}
