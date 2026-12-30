/** Author: Roberto Martin — www.getconnection.us */
import { convert, CUP, parseDecimal, serializeDecimal, stockTotals, type AmountBasis, type MarginMode } from '../../domain/calc';
import type { ApiRate } from '../rates/http';

/**
 * The products as a CSV report for a spreadsheet: one line each, in the order of the list, with the figures of the engine exactly as it writes them
 * (point for the decimals, no thousands, not rounded for the screen). It is for reading and adding up; the copy that can be brought back is the JSON one.
 */

/** Everything written in words. The caller gives it, so that this module has no copy of its own. */
export interface CsvLabels {
  readonly column: Readonly<Record<(typeof COLUMNS)[number] | (typeof CHOSEN_COLUMNS)[number], string>>;
  readonly basis: Readonly<Record<AmountBasis, string>>;
  readonly method: Readonly<Record<MarginMode, string>>;
  readonly source: Readonly<Record<string, string>>;
  readonly status: Readonly<Record<ApiRate['status'], string>>;
  readonly noPurchaseRate: string;
  readonly priced: string;
  /** `{0}` is replaced by the currencies. */
  readonly missing: string;
  readonly expired: string;
  readonly notPositive: string;
  readonly attribution: string;
}

const COLUMNS = [
  'name', 'notes', 'quantity',
  'purchasedAt', 'purchaseAmount', 'purchaseCurrency', 'purchaseBasis', 'quantityPurchased', 'extras',
  'purchaseRate', 'purchaseRateSource', 'purchaseRateDate', 'purchaseCup', 'purchaseVersion', 'purchases',
  'state', 'rates', 'unitCost', 'price', 'unitProfit', 'marginPercent', 'method',
  'stockCost', 'stockSale', 'stockProfit',
] as const;
const CHOSEN_COLUMNS = ['chosen', 'chosenPrice', 'chosenSale', 'chosenRate', 'chosenSource', 'chosenState', 'chosenDate'] as const;

export interface ExportedProduct {
  readonly name: string;
  readonly notes: string | null;
  readonly quantityOnHand: number;
  readonly marginMode: MarginMode;
  readonly marginPercent: string;
  readonly additionalCosts: readonly { readonly label: string; readonly amount: string; readonly currency: string; readonly basis: AmountBasis; readonly removedAt: string | null }[];
  readonly valuation: {
    readonly historical: {
      readonly purchaseAmount: string;
      readonly purchaseCurrency: string;
      readonly amountBasis: AmountBasis;
      readonly quantityPurchased: number;
      readonly purchasedAt: string;
      readonly rateSnapshot: { readonly cupPerUnit: string; readonly source: string; readonly isMock: boolean; readonly observedAt?: string } | null;
      readonly revision: number;
      readonly purchase: number;
      readonly historicalBasisCup: string | null;
    };
    readonly current: {
      readonly status: string;
      readonly rates: readonly Pick<ApiRate, 'code' | 'cupPerUnit' | 'status' | 'source' | 'isMock'>[];
      readonly unitCostCup?: string;
      readonly suggestedPrice?: { readonly price: string; readonly marginCup: string };
    };
  };
}

/** A number or a date that this module wrote: never quoted or changed. */
type Cell = { readonly own: string } | { readonly text: string };
const own = (value: string | number | null | undefined): Cell => ({ own: value === null || value === undefined ? '' : String(value) });
const text = (value: string): Cell => ({ text: value });

/**
 * A spreadsheet runs a cell that starts with one of these. Some, by their regional settings, also cut the cells at a semicolon or a tab whatever the
 * file says, so what follows a separator inside a text counts as a start too. The apostrophe makes it text; nothing is removed.
 */
const FORMULA = /((?:^|[;,|\t\r\n])\s*)(?=[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/g;

function written(cell: Cell): string {
  if ('own' in cell) return cell.own;
  return cell.text === '' ? '' : `"${cell.text.replace(FORMULA, "$1'").replaceAll('"', '""')}"`;
}

const sourceOf = ({ source, isMock }: { source: string | null; isMock: boolean }, labels: CsvLabels): string => (isMock ? labels.source['mock'] : source !== null && Object.hasOwn(labels.source, source) ? labels.source[source] : labels.source['unknown']) as string;

function stateOf({ status, rates }: ExportedProduct['valuation']['current'], labels: CsvLabels): string {
  const codes = (wanted: string) => rates.filter((rate) => rate.status === wanted).map(({ code }) => code).join(', ');
  if (status === 'OK') return labels.priced;
  if (status === 'RATES_UNAVAILABLE') return labels.missing.replace('{0}', codes('UNAVAILABLE'));
  if (status === 'RATES_EXPIRED') return labels.expired.replace('{0}', codes('EXPIRED'));
  return labels.notPositive;
}

function purchaseRate({ rateSnapshot: snapshot, purchaseCurrency }: ExportedProduct['valuation']['historical'], labels: CsvLabels): readonly Cell[] {
  if (snapshot === null) return [own(null), text(purchaseCurrency === CUP ? '' : labels.noPurchaseRate), own(null)];
  return [own(snapshot.cupPerUnit), text(sourceOf(snapshot, labels)), own(snapshot.observedAt)];
}

function chosenCells(code: string, rate: ApiRate | undefined, price: string | undefined, sale: string | null, labels: CsvLabels): readonly Cell[] {
  const usable = rate !== undefined && rate.cupPerUnit !== null && (rate.status === 'FRESH' || rate.status === 'STALE') ? { ...rate, cupPerUnit: rate.cupPerUnit } : null;
  const inChosen = (cup: string | null | undefined) =>
    cup === null || cup === undefined || usable === null ? own(null) : own(serializeDecimal(convert({ amount: parseDecimal(cup), currency: CUP }, code, [{ code, cupPerUnit: usable.cupPerUnit }]).amount));
  return [own(code), inChosen(price), inChosen(sale), own(rate?.cupPerUnit), text(rate === undefined || rate.source === null ? '' : sourceOf(rate, labels)), text(labels.status[rate?.status ?? 'UNAVAILABLE']), own(rate?.observedAt)];
}

/** `currency` adds the prices in that currency, or why there are none; CUP adds nothing, because every figure already is in it. */
export function productsCsv(products: readonly ExportedProduct[], rates: readonly ApiRate[], currency: string | null, labels: CsvLabels): string {
  const chosen = currency === null || currency === CUP ? null : currency;
  const chosenRate = rates.find(({ code }) => code === chosen);
  const headers = [...COLUMNS, ...(chosen === null ? [] : CHOSEN_COLUMNS)].map((column) => text(labels.column[column]));
  const lines = products.map((product): readonly Cell[] => {
    const { historical, current } = product.valuation;
    const { unitCostCup, suggestedPrice } = current;
    const priced = unitCostCup !== undefined && suggestedPrice !== undefined;
    const stock = priced ? stockTotals([{ unitCostCup: parseDecimal(unitCostCup), price: parseDecimal(suggestedPrice.price), quantity: BigInt(product.quantityOnHand) }]) : null;
    const sale = stock === null ? null : serializeDecimal(stock.saleCup);
    const extras = product.additionalCosts.filter(({ removedAt }) => removedAt === null).map(({ label, amount, currency: code, basis }) => `${label}: ${amount} ${code} ${labels.basis[basis]}`);
    return [
      text(product.name), text(product.notes ?? ''), own(product.quantityOnHand),
      own(historical.purchasedAt), own(historical.purchaseAmount), own(historical.purchaseCurrency), text(labels.basis[historical.amountBasis]), own(historical.quantityPurchased), text(extras.join(' / ')),
      ...purchaseRate(historical, labels), own(historical.historicalBasisCup), own(historical.revision), own(historical.purchase),
      text(stateOf(current, labels)), text(current.rates.map((rate) => [`${rate.code} ${rate.cupPerUnit ?? '-'}`, ...(rate.source === null ? [] : [sourceOf(rate, labels)]), labels.status[rate.status]].join(' · ')).join(' / ')),
      own(unitCostCup), own(suggestedPrice?.price), own(suggestedPrice?.marginCup), own(product.marginPercent), text(labels.method[product.marginMode]),
      own(stock === null ? null : serializeDecimal(stock.costCup)), own(sale), own(stock === null ? null : serializeDecimal(stock.profitCup)),
      ...(chosen === null ? [] : chosenCells(chosen, chosenRate, suggestedPrice?.price, sale, labels)),
    ];
  });
  // Whoever receives the file must know whose rates they are (the same line as on the screens).
  const attributed = products.some(({ valuation: { historical, current } }) => [historical.rateSnapshot, ...current.rates].some((rate) => rate?.source === 'eltoque' && !rate.isMock)) || (chosenRate?.source === 'eltoque' && !chosenRate.isMock);
  const all = [headers, ...lines, ...(attributed ? [[], [text(labels.attribution)]] : [])];
  // The mark at the start tells Excel that the accents are UTF-8.
  return `\uFEFF${all.map((cells) => cells.map(written).join(',')).join('\r\n')}\r\n`;
}
