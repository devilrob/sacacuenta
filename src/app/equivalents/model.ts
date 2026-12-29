/** Author: Roberto Martin — www.getconnection.us */
import { convert, CUP, parseDecimal, serializeDecimal, toNumberForDisplay } from '../../domain/calc';
import type { Dictionary } from '../../i18n';
import { formatAmount, formatConverted } from '../../i18n/number';
import { isUsable, rateAttribution, rateOrigin, rateTag, type RateAttribution, type RateView } from '../../ui/rates/model';

/**
 * The suggested selling price in the other currencies. The price is always worked out in CUP; here the final, already rounded price goes through
 * the engine's `convert` with the rates that the accepted resolver gave. A currency without a usable rate gets no figure and is named instead.
 */

export type Equivalent = {
  readonly rate: RateView & { readonly cupPerUnit: string };
  /** What the reader sees, and the engine's own value. */
  readonly text: string;
  readonly value: string;
};

export type Equivalents = { readonly prices: readonly Equivalent[]; readonly missing: readonly string[]; readonly expired: readonly string[] };

const hasUsableValue = (rate: RateView): rate is Equivalent['rate'] => isUsable(rate);

/** `price` is the final price in CUP, as the engine wrote it. The order is the one of the rates. */
export function equivalentPrices(price: string, rates: readonly RateView[]): Equivalents {
  const others = rates.filter(({ code }) => code !== CUP);
  const source = { amount: parseDecimal(price), currency: CUP };
  const without = others.filter((rate) => !isUsable(rate));
  const codes = (list: readonly RateView[]) => list.map(({ code }) => code);
  return {
    prices: others.filter(hasUsableValue).map((rate) => {
      const { amount } = convert(source, rate.code, [{ code: rate.code, cupPerUnit: rate.cupPerUnit }]);
      return { rate, text: formatConverted(toNumberForDisplay(amount)), value: serializeDecimal(amount) };
    }),
    missing: codes(without.filter(({ status }) => status !== 'EXPIRED')),
    expired: codes(without.filter(({ status }) => status === 'EXPIRED')),
  };
}

/** Every provider these rates have to be attributed to, once each. */
export function attributionsOf(prices: readonly Equivalent[], d: Dictionary): readonly RateAttribution[] {
  const found = prices.map(({ rate }) => rateAttribution(rate.source, rate.isMock, d)).filter((attribution) => attribution !== null);
  return [...new Map(found.map((attribution) => [attribution.url, attribution])).values()];
}

/** What the person who receives the copied prices must know about a rate: that it is manual, invented or old. Nothing for a recent one of the provider. */
export function copiedNote(rate: RateView, d: Dictionary): string | null {
  const { source } = rateOrigin(rate, d);
  const { status, text } = rateTag(rate, d);
  const age = rate.ageSeconds !== null && (status !== 'FRESH' || rate.source === 'manual') ? text : null;
  return [source, age].filter((part) => part !== null).join('. ') || null;
}

/** The text to paste in a message: the price in CUP, one line per currency with the same figures as on the screen, and the source. */
export function textToCopy(price: string, prices: readonly Equivalent[], d: Dictionary): string {
  const c = d.equivalents;
  return [
    c.textPrice.replace('{0}', formatAmount(toNumberForDisplay(parseDecimal(price)))),
    ...prices.map(({ rate, text }) => {
      const note = copiedNote(rate, d);
      return (note === null ? c.textLine : c.textLineNote.replace('{2}', note)).replace('{0}', text).replace('{1}', rate.code);
    }),
    ...attributionsOf(prices, d).map(({ before, name, after }) => `${before}${name}${after}`),
  ].join('\n');
}
