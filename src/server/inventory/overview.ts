/** Author: Roberto Martin — www.getconnection.us */
import { compareDecimal, parseDecimal, serializeDecimal, stockTotals } from '../../domain/calc';
import type { Arrangement, ValuedProduct } from './valuation-service';
import type { OverviewQuery } from './schemas';

/**
 * `GET /api/products/overview`: one page of the visitor's products that match a search and some filters, with the totals of ALL the ones that match and
 * not only of the page. Filters by price and by change need the valuation of today, so they run over the valued products and not in SQL. Everything here is
 * in CUP; a screen converts the final figures, once.
 */

/** Less than this is "Igual" on the screen, so it is not a rise either. */
const NOTICEABLE_PERCENT = parseDecimal('0.5');

/** Without accents or capitals: "jabon" finds "Jabón". */
const folded = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const isPriced = ({ valuation }: ValuedProduct): boolean => valuation.current.status === 'OK';

const SHOWN: Readonly<Record<OverviewQuery['show'], (product: ValuedProduct) => boolean>> = {
  ALL: () => true,
  IN_STOCK: ({ quantityOnHand }) => quantityOnHand > 0,
  OUT_OF_STOCK: ({ quantityOnHand }) => quantityOnHand === 0,
  NO_PRICE: (product) => !isPriced(product),
  COST_UP: ({ valuation: { current } }) => current.comparison.status === 'OK' && compareDecimal(parseDecimal(current.comparison.deltaPercent as string), NOTICEABLE_PERCENT) !== 'LT',
};

function matches({ search, show, currency }: OverviewQuery): (product: ValuedProduct) => boolean {
  const words = folded(search).split(/\s+/).filter((word) => word !== '');
  return (product) => {
    const name = folded(product.name);
    return words.every((word) => name.includes(word)) && SHOWN[show](product) && (currency === null || product.acquisition.purchaseCurrency === currency);
  };
}

/** The rates that keep a product without a price. Empty when the reason is another. */
export const missingRates = ({ valuation: { current } }: ValuedProduct): string[] =>
  current.rates.filter(({ status }) => status === 'EXPIRED' || status === 'UNAVAILABLE').map(({ code }) => code);

/**
 * What the products are worth. One without a price today is left out of the three totals alike and counted in `excluded`, with the rates it needs: a total
 * is never made of parts that do not match. Without units it is worth nothing whatever its price, so it leaves nothing out. When no product could be
 * counted there is no total, which is not the same as zero.
 */
export function summaryOf(products: readonly ValuedProduct[]): Record<string, unknown> {
  const priced = products.filter(isPriced);
  const excluded = products.filter((product) => !isPriced(product) && product.quantityOnHand > 0);
  const totals = stockTotals(
    priced.map(({ quantityOnHand, valuation: { current } }) => ({
      unitCostCup: parseDecimal(current.unitCostCup as string),
      price: parseDecimal((current.suggestedPrice as { price: string }).price),
      quantity: BigInt(quantityOnHand),
    })),
  );
  const known = priced.length > 0 || excluded.length === 0;
  return {
    products: products.length,
    units: products.reduce((sum, { quantityOnHand }) => sum + quantityOnHand, 0),
    costCup: known ? serializeDecimal(totals.costCup) : null,
    saleCup: known ? serializeDecimal(totals.saleCup) : null,
    profitCup: known ? serializeDecimal(totals.profitCup) : null,
    excluded: excluded.length,
    missingRates: [...new Set(excluded.flatMap(missingRates))].sort(),
  };
}

const isAfter = (product: ValuedProduct, { createdAt, id }: NonNullable<OverviewQuery['after']>): boolean => product.createdAt < createdAt || (product.createdAt === createdAt && product.id < id);

/** The answer for a query, from every product of the visitor, newest first as the list has them. */
export const overviewOf = (query: OverviewQuery) => (products: readonly ValuedProduct[]): Arrangement => {
  const matching = products.filter(matches(query));
  const { after } = query;
  const rest = after === null ? matching : matching.filter((product) => isAfter(product, after));
  const page = rest.slice(0, query.limit);
  const last = page.at(-1);
  return {
    data: page,
    meta: {
      limit: query.limit,
      nextCursor: rest.length > page.length && last !== undefined ? Buffer.from(`${last.createdAt}|${last.id}`, 'utf8').toString('base64url') : null,
      total: products.length,
      summary: summaryOf(matching),
      purchaseCurrencies: [...new Set(products.map(({ acquisition }) => acquisition.purchaseCurrency))].sort(),
    },
  };
};
