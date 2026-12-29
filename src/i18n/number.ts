/** Author: Roberto Martin — www.getconnection.us */

/**
 * How numbers are written for the reader: `1.250`, `8.312,50`. One place for every screen. It only writes a number that the engine already
 * computed; nothing here is an input of a calculation.
 */

const AMOUNT = { minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: 'halfExpand', useGrouping: 'always' } as const;
const PLAIN = new Intl.NumberFormat('es', AMOUNT);
const SIGNED = new Intl.NumberFormat('es', { ...AMOUNT, signDisplay: 'exceptZero' });
const SMALL = new Intl.NumberFormat('es', { maximumSignificantDigits: 3, roundingMode: 'halfExpand' });
const WHOLE = new Intl.NumberFormat('es', { maximumFractionDigits: 0, roundingMode: 'halfExpand', useGrouping: 'always', signDisplay: 'never' });

const withoutZeroCents = (text: string): string => text.replace(/,00$/, '');

/** Two decimals, or none when they are zero. */
export const formatAmount = (value: number): string => withoutZeroCents(PLAIN.format(value));

export const formatSignedAmount = (value: number): string => withoutZeroCents(SIGNED.format(value));

/** A converted amount. Below 1, two decimals would say `0` for one peso in dollars, so it keeps three significant digits. */
export const formatConverted = (value: number): string => (value < 1 ? SMALL.format(value) : formatAmount(value));

/** Without decimals or sign, for "Subió 12 %". */
export const formatWhole = (value: number): string => WHOLE.format(value);

/** A decimal text (`1234.50`) as it is written in Spanish, with every digit it has: `1.234,50`. It is never turned into a number. */
export function formatDecimalText(text: string): string {
  const [whole = '', fraction = ''] = text.split('.');
  const digits = fraction.replace(/0+$/, '');
  return `${whole.replace(/\B(?=(\d{3})+$)/g, '.')}${digits === '' ? '' : `,${digits.padEnd(2, '0')}`}`;
}
