/** Author: Roberto Martin — www.getconnection.us */
import { convert, CUP, parseDecimal, toNumberForDisplay, type Decimal } from '../../domain/calc';
import { formatConverted } from '../../i18n/number';
import { isUsable } from '../../ui/rates/model';
import { amountError, normalizeDecimalText, ratesUsed, type CalculatorRate, type FieldError } from './logic';

/**
 * Currency converter: it checks what the reader typed and that every rate can be used, and the engine's `convert` does the arithmetic
 * (through CUP, ARC-CALC-8). An expired or missing rate gives no result, exactly as in the calculator.
 */

export type ConversionForm = { readonly amount: string; readonly from: string; readonly to: string };

export type ConversionOutcome =
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'invalid'; readonly error: FieldError }
  | { readonly kind: 'missing'; readonly code: string; readonly expired: boolean; readonly rates: readonly CalculatorRate[] }
  | { readonly kind: 'error' }
  | { readonly kind: 'ok'; readonly amount: Decimal; readonly result: Decimal; readonly rates: readonly CalculatorRate[] };

export function convertAmount({ amount, from, to }: ConversionForm, rates: readonly CalculatorRate[]): ConversionOutcome {
  const used = ratesUsed([...new Set([from, to])].filter((code) => code !== CUP), rates);
  const missing = used.find((rate) => !isUsable(rate));
  if (missing !== undefined) return { kind: 'missing', code: missing.code, expired: missing.status === 'EXPIRED', rates: used };
  if (amount.trim() === '') return { kind: 'incomplete' };
  const error = amountError(amount);
  if (error !== null) return { kind: 'invalid', error };
  const value = parseDecimal(normalizeDecimalText(amount.trim()));
  try {
    const { amount: result } = convert({ amount: value, currency: from }, to, used.map(({ code, cupPerUnit }) => ({ code, cupPerUnit })));
    return { kind: 'ok', amount: value, result, rates: used };
  } catch {
    return { kind: 'error' };
  }
}

/** Swaps the two currencies and keeps the amount. */
export const swapped = ({ amount, from, to }: ConversionForm): ConversionForm => ({ amount, from: to, to: from });

/** 100 of the first foreign currency, in pesos: an example that already shows an answer. */
export const initialConversion = (currency: string): ConversionForm => ({ amount: '100', from: currency, to: CUP });

/** ARC-NUM-10: the engine's result, for display only. */
export const formatResult = (value: Decimal): string => formatConverted(toNumberForDisplay(value));

