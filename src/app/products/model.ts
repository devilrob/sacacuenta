/** Author: Roberto Martin — www.getconnection.us */
import { compareDecimal, parseDecimal, toNumberForDisplay } from '../../domain/calc';
import type { Dictionary } from '../../i18n';
import { formatAmount, formatDecimalText, formatSignedAmount, formatWhole } from '../../i18n/number';
import { equivalentPrices, type Equivalent } from '../equivalents/model';
import { formatObservedAt, isUsable, rateAttribution, rateOrigin, rateTag, shownStatus, type RateAttribution, type RateTone, type RateView } from '../../ui/rates/model';

/**
 * Product screens: reading the EXISTING product API (representation + `valuation`, ARC-ENT-11)
 * and turning it into display-ready view models. Nothing here computes a cost, price, margin or comparison: every
 * figure is a value the API already returned (itself from `valuate()`, ARC-CALC-6), only formatted for display through
 * the engine's display helper (ARC-NUM-10). The historical block reads `valuation.historical` only (ARC-COST-1); a
 * missing value is shown as unavailable, never as zero (ARC-COST-5).
 */

export type RateStatus = 'FRESH' | 'STALE' | 'EXPIRED' | 'UNAVAILABLE';
export type AmountBasis = 'PER_UNIT' | 'PER_LOT';
export type CurrentStatus = 'OK' | 'RATES_EXPIRED' | 'RATES_UNAVAILABLE' | 'PRICE_NOT_POSITIVE';

/* ------------------------------------------------------------------------------------------------------------------ */
/* API shape (the accepted representation; only the fields the screens read)                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

export type ApiRate = Pick<RateView, 'code' | 'cupPerUnit' | 'status' | 'ageSeconds' | 'freshness' | 'source' | 'isMock' | 'isFallback'>;
export type ApiMoney = { amount: string; currency: string };
export type ApiBreakdownLine = { kind: 'PURCHASE' | 'ADDITIONAL'; label?: string; basis: AmountBasis; amount: ApiMoney; nativeTotal: ApiMoney; totalCup: string };
export type ApiHistorical = {
  purchaseAmount: string;
  purchaseCurrency: string;
  amountBasis: AmountBasis;
  quantityPurchased: number;
  purchasedAt: string;
  rateSnapshot: { cupPerUnit: string; source: string; isMock: boolean; observedAt?: string } | null;
  /** Which purchase of the product it is, from 1, and its place among the versions of that purchase. */
  purchase: number;
  revision: number;
  corrected: boolean;
  historicalBasisCup: string | null;
};
export type ApiCurrent = {
  status: CurrentStatus;
  rateStatus?: RateStatus;
  rates: ApiRate[];
  unitCostCup?: string;
  totalCostCup?: string;
  breakdown?: ApiBreakdownLine[];
  suggestedPrice?: { rawPrice: string; price: string; marginCup: string; effectiveMarginPercent: string };
  comparison: { status: 'OK'; deltaCup: string; deltaPercent: string } | { status: 'UNAVAILABLE' };
};
export type ApiAdditionalCost = { id: string; label: string; amount: string; currency: string; basis: AmountBasis; removedAt: string | null };
export type ApiProduct = {
  id: string;
  name: string;
  quantityOnHand: number;
  /** What the profit percentage is of; read defensively. */
  marginMode?: string;
  additionalCosts: ApiAdditionalCost[];
  valuation?: { historical: ApiHistorical; current: ApiCurrent };
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A product the screens can show: the identifying fields and the cost rows (the valuation block is read defensively). */
function isApiProduct(value: unknown): value is ApiProduct {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['name'] === 'string' &&
    typeof value['quantityOnHand'] === 'number' &&
    Array.isArray(value['additionalCosts'])
  );
}

/** What every product that matches is worth, in CUP; a total is `null` when not one product could be counted. */
export type ApiSummary = { products: number; units: number; costCup: string | null; saleCup: string | null; profitCup: string | null; excluded: number; missingRates: string[] };

export type ListPage = {
  products: ApiProduct[];
  nextCursor: string | null;
  /** How many the reader has, whatever the filters. */
  total: number;
  summary: ApiSummary | null;
  purchaseCurrencies: string[];
  /** The rates of the site, from the same moment as the valuations. */
  rates: readonly RateView[];
};

const isText = (value: unknown): value is string => typeof value === 'string';
const isFigure = (value: unknown): value is string | null => value === null || isText(value);

function isSummary(value: unknown): value is ApiSummary {
  return (
    isRecord(value) &&
    ['products', 'units', 'excluded'].every((key) => typeof value[key] === 'number') &&
    ['costCup', 'saleCup', 'profitCup'].every((key) => isFigure(value[key])) &&
    Array.isArray(value['missingRates']) &&
    value['missingRates'].every(isText)
  );
}

/** `GET /api/products/overview` → `{data: Product[], meta: {limit, nextCursor, total, summary, purchaseCurrencies, rates}}`; without a list it is null (an error state). */
export function parseListBody(body: unknown): ListPage | null {
  if (!isRecord(body) || !Array.isArray(body['data']) || !body['data'].every(isApiProduct)) return null;
  const meta = isRecord(body['meta']) ? body['meta'] : {};
  const currencies = meta['purchaseCurrencies'];
  return {
    products: body['data'],
    nextCursor: isText(meta['nextCursor']) ? meta['nextCursor'] : null,
    total: typeof meta['total'] === 'number' ? meta['total'] : body['data'].length,
    summary: isSummary(meta['summary']) ? meta['summary'] : null,
    purchaseCurrencies: Array.isArray(currencies) ? currencies.filter(isText) : [],
    rates: parseRates(body),
  };
}

/** The rates of the site that come with one product (`meta.rates`); none when the answer has no such list. */
export function parseRates(body: unknown): readonly RateView[] {
  const rates = isRecord(body) && isRecord(body['meta']) ? body['meta']['rates'] : undefined;
  const isRate = (value: unknown): value is RateView => isRecord(value) && typeof value['code'] === 'string' && typeof value['status'] === 'string' && (value['cupPerUnit'] === null || typeof value['cupPerUnit'] === 'string');
  return Array.isArray(rates) && rates.every(isRate) ? rates : [];
}

/** `GET /api/products/{id}` → `{data: Product}`; anything else is null. */
export function parseDetailBody(body: unknown): ApiProduct | null {
  return isRecord(body) && isApiProduct(body['data']) ? body['data'] : null;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Loading through the existing APIs (client side; the APIs own identity, ARC-ID-7)                                    */
/* ------------------------------------------------------------------------------------------------------------------ */

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const GET: RequestInit = { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } };

export type ListResult = { kind: 'ok'; page: ListPage } | { kind: 'error' };
/** `rates` are the ones of the site, from the same moment as the product's valuation. */
export type DetailResult = { kind: 'ok'; product: ApiProduct; rates?: readonly RateView[] } | { kind: 'notFound' } | { kind: 'error' };

/** The identifiers of the API, in the order of the menu. */
export const SHOW = ['ALL', 'IN_STOCK', 'OUT_OF_STOCK', 'NO_PRICE', 'COST_UP'] as const;

/** `currency` is the one of the purchase, empty for any. */
export type Filters = { readonly search: string; readonly show: (typeof SHOW)[number]; readonly currency: string };
export const NO_FILTERS: Filters = { search: '', show: 'ALL', currency: '' };
export const isFiltered = ({ search, show, currency }: Filters): boolean => search.trim() !== '' || show !== 'ALL' || currency !== '';

export function listUrl({ search, show, currency }: Filters, cursor: string | null): string {
  const query = new URLSearchParams();
  if (search.trim() !== '') query.set('q', search.trim());
  if (show !== 'ALL') query.set('show', show);
  if (currency !== '') query.set('currency', currency);
  if (cursor !== null) query.set('cursor', cursor);
  return query.size === 0 ? '/api/products/overview' : `/api/products/overview?${query}`;
}

/** The report of every product, whatever the filters, with the prices also in the chosen currency. */
export const exportUrl = (currency: string): string => `/api/products/export?currency=${encodeURIComponent(currency)}`;

export function detailUrl(id: string): string {
  return `/api/products/${encodeURIComponent(id)}`;
}

/** One page of the user's products that match; any failure is an error result (never an exception, never invented data). */
export async function loadProductPage(fetchImpl: Fetch, filters: Filters, cursor: string | null): Promise<ListResult> {
  try {
    const response = await fetchImpl(listUrl(filters, cursor), GET);
    if (!response.ok) return { kind: 'error' };
    const page = parseListBody(await response.json());
    return page === null ? { kind: 'error' } : { kind: 'ok', page };
  } catch {
    return { kind: 'error' };
  }
}

/** One product; the API's 404 (missing, foreign or deleted, ARC-API-10) is "not found". */
export async function loadProduct(fetchImpl: Fetch, id: string): Promise<DetailResult> {
  try {
    const response = await fetchImpl(detailUrl(id), GET);
    if (response.status === 404) return { kind: 'notFound' };
    if (!response.ok) return { kind: 'error' };
    const body: unknown = await response.json();
    const product = parseDetailBody(body);
    return product === null ? { kind: 'error' } : { kind: 'ok', product, rates: parseRates(body) };
  } catch {
    return { kind: 'error' };
  }
}

export type PurchasesResult = { kind: 'ok'; purchases: readonly ApiPurchase[] } | { kind: 'error' };
export type ApiPurchase = Pick<ApiHistorical, 'purchaseAmount' | 'purchaseCurrency' | 'amountBasis' | 'quantityPurchased' | 'purchasedAt' | 'rateSnapshot' | 'purchase' | 'revision'>;

const isPurchase = (value: unknown): value is ApiPurchase =>
  isRecord(value) &&
  ['purchaseAmount', 'purchaseCurrency', 'amountBasis', 'purchasedAt'].every((key) => isText(value[key])) &&
  ['quantityPurchased', 'purchase', 'revision'].every((key) => typeof value[key] === 'number') &&
  (value['rateSnapshot'] === null || (isRecord(value['rateSnapshot']) && isText(value['rateSnapshot']['cupPerUnit']) && isText(value['rateSnapshot']['source'])));

/** Every purchase of one product, with its corrections, in order. */
export async function loadPurchases(fetchImpl: Fetch, id: string): Promise<PurchasesResult> {
  try {
    const response = await fetchImpl(`${detailUrl(id)}/purchases`, GET);
    const body: unknown = response.ok ? await response.json() : null;
    return isRecord(body) && Array.isArray(body['data']) && body['data'].every(isPurchase) ? { kind: 'ok', purchases: body['data'] } : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Display (ARC-NUM-10: 2 fractional digits, HALF_UP, through the engine display helper; decimals verbatim otherwise)  */
/* ------------------------------------------------------------------------------------------------------------------ */

const DATE_DISPLAY = new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeZone: 'UTC' });

/** A CUP value the API returned, for display (`12.345,68 CUP`, `12.345 CUP`). */
export function formatCup(value: string, unit: string): string {
  return `${formatAmount(toNumberForDisplay(parseDecimal(value)))} ${unit}`;
}

function formatSignedCup(value: string, unit: string): string {
  return `${formatSignedAmount(toNumberForDisplay(parseDecimal(value)))} ${unit}`;
}

const formatPercent = (value: string): string => `${formatAmount(toNumberForDisplay(parseDecimal(value)))} %`;

/** How the cost has moved since the purchase, in words. Less than half a percent is no change. */
export type ChangeView = { readonly text: string; readonly tone: 'up' | 'down' | 'none' };

const ZERO = parseDecimal('0');

function changeOf({ historical, current }: { historical: ApiHistorical; current: ApiCurrent }, d: Dictionary): ChangeView | null {
  const { comparison } = current;
  if (comparison.status !== 'OK') return historical.historicalBasisCup === null ? { text: d.products.changeUnknown, tone: 'none' } : null;
  const value = comparison.deltaPercent;
  const whole = formatWhole(toNumberForDisplay(parseDecimal(value)));
  if (whole === '0') return { text: d.products.changeNone, tone: 'none' };
  return compareDecimal(parseDecimal(value), ZERO) === 'GT' ? { text: d.products.changeUp.replace('{0}', whole), tone: 'up' } : { text: d.products.changeDown.replace('{0}', whole), tone: 'down' };
}

/** `purchasedAt` is a calendar date (`YYYY-MM-DD`, ARC-ENT-1); shown in Spanish, never shifted by the time zone. */
function formatDate(date: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? DATE_DISPLAY.format(new Date(`${date}T00:00:00Z`)) : date;
}


/**
 * Provenance of the ACQUISITION snapshot. Only what the record itself proves is stated: mock data, a manual rate and the reader's own keep their
 * labels, and a provider's rate has its attribution. `user` is a rate whose origin nobody verified, as every one saved before origins were recorded: it
 * gets the neutral label, as any other source does, never a personal or rate-provider claim. The snapshot value itself is always shown.
 */
const snapshotSourceLabel = (source: string, isMock: boolean, d: Dictionary): string | null =>
  isMock ? d.rateSource.mock : source === 'manual' ? d.rateSource.manual : source === 'personal' ? d.rateSource.user : rateAttribution(source, isMock, d) === null ? d.products.snapshotRecorded : null;

/* ------------------------------------------------------------------------------------------------------------------ */
/* View models                                                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

/** The state of the rates behind a price; `status` is `null` when it needs none. */
export type RateChipView = { status: RateStatus | null; label: string; mock: string | null; fallback: string | null };

/** A price in the currency the reader chose. */
export type ConvertedView = { readonly text: string; readonly value: string };

/** The currency of the prices: the chosen one, the ones that can be chosen today, and its rate, `null` for CUP and when it has no usable one. */
export type DisplayCurrency = { readonly code: string; readonly options: readonly string[]; readonly rate: Equivalent['rate'] | null };

export function displayCurrency(code: string, rates: readonly RateView[], d: Dictionary): DisplayCurrency {
  const cup = d.rates.unit;
  const usable = rates.filter((rate): rate is Equivalent['rate'] => rate.code !== cup && isUsable(rate));
  return { code, options: [cup, ...usable.map((rate) => rate.code)], rate: usable.find((rate) => rate.code === code) ?? null };
}

/** A final figure in CUP, converted once by the engine. */
function convertedView(cup: string | null, { rate }: DisplayCurrency): ConvertedView | null {
  const [found] = cup === null || rate === null ? [] : equivalentPrices(cup, [rate]).prices;
  return found === undefined ? null : { text: `${found.text} ${found.rate.code}`, value: found.value };
}

export type CardView = {
  id: string;
  href: string;
  name: string;
  quantity: string;
  /** The current suggested price, or null when the API has none (then shown as "no disponible"). */
  price: string | null;
  priceValue: string | null;
  /** The same price in the currency the reader chose; null when it is CUP or has no usable rate. */
  equivalent: ConvertedView | null;
  /** What replacing one unit costs today, or which rate is missing to know it. */
  cost: string | null;
  missing: string | null;
  change: ChangeView | null;
  chip: RateChipView;
};

export type RateRowView = { code: string; value: string | null; status: RateStatus; tone: RateTone; statusLabel: string; notes: string[]; attribution: RateAttribution | null };

export type HistoricalView = {
  purchase: string;
  quantityPurchased: string;
  purchasedAt: string;
  /** The acquisition rate snapshot, or null ("no disponible", ARC-COST-5). */
  snapshot: string | null;
  /** The canonical attribution, only when the snapshot RECORDS the provider source (never `user` or `manual`). */
  snapshotAttribution: RateAttribution | null;
  basis: string | null;
  basisValue: string | null;
  corrected: string | null;
};

export type CurrentView = {
  /** Explanation when the API gives no current figures (expired/unavailable rates, non-positive price). */
  message: string | null;
  unitCost: string | null;
  totalCost: string | null;
  price: string | null;
  priceValue: string | null;
  /** Profit of one unit at the suggested price. */
  profit: string | null;
  margin: string | null;
  variation: string | null;
  change: ChangeView | null;
  rates: RateRowView[];
};

export type AdditionalCostView = { id: string; label: string; amount: string; todayCup: string | null };

export type DetailView = {
  name: string;
  quantity: string;
  chip: RateChipView;
  historical: HistoricalView | null;
  current: CurrentView | null;
  additionalCosts: AdditionalCostView[];
};

const LEAST_FRESH_FIRST: readonly RateStatus[] = ['UNAVAILABLE', 'EXPIRED', 'STALE', 'FRESH'];

function chipOf(current: ApiCurrent | undefined, d: Dictionary): RateChipView {
  if (current === undefined) return { status: null, label: d.products.noValue, mock: null, fallback: null };
  // The least fresh of the labels its rates show; `rateStatus` is absent when only CUP is used.
  const shown = current.rates.map((rate) => shownStatus(rate, d));
  const status = current.rateStatus === undefined ? null : (LEAST_FRESH_FIRST.find((candidate) => shown.includes(candidate)) ?? current.rateStatus);
  return {
    status,
    label: status === null ? d.products.onlyCup : d.rateStatus[status],
    mock: current.rates.some((rate) => rate.isMock) ? d.products.mock : null,
    fallback: current.rates.some((rate) => rate.isFallback) ? d.products.fallback : null,
  };
}

const priceOf = (current: ApiCurrent | undefined): string | null => (current?.status === 'OK' && current.suggestedPrice ? current.suggestedPrice.price : null);

const codesWith = (current: ApiCurrent, status: RateStatus): string => current.rates.filter((rate) => rate.status === status).map((rate) => rate.code).join(', ');

export function toCardView(product: ApiProduct, d: Dictionary, display: DisplayCurrency = displayCurrency(d.rates.unit, [], d)): CardView {
  const current = product.valuation?.current;
  const price = priceOf(current);
  return {
    id: product.id,
    href: `/products/${encodeURIComponent(product.id)}`,
    name: product.name,
    quantity: String(product.quantityOnHand),
    price: price === null ? null : formatCup(price, d.rates.unit),
    priceValue: price,
    equivalent: convertedView(price, display),
    cost: current?.status === 'OK' && current.unitCostCup !== undefined ? formatCup(current.unitCostCup, d.rates.unit) : null,
    missing:
      current?.status === 'RATES_UNAVAILABLE'
        ? d.products.rateMissing.replace('{0}', codesWith(current, 'UNAVAILABLE'))
        : current?.status === 'RATES_EXPIRED'
          ? d.products.rateExpired.replace('{0}', codesWith(current, 'EXPIRED'))
          : null,
    change: product.valuation === undefined ? null : changeOf(product.valuation, d),
    chip: chipOf(current, d),
  };
}

/** The recorded snapshot value (every digit, ARC-NUM-8), with its provenance when the record proves it and a neutral label when it does not. */
function snapshotText(snapshot: NonNullable<ApiHistorical['rateSnapshot']>, d: Dictionary): string {
  const provenance = snapshotSourceLabel(snapshot.source, snapshot.isMock, d);
  const dated = snapshot.observedAt === undefined ? null : formatObservedAt(snapshot.observedAt, d.rates);
  return [`${formatDecimalText(snapshot.cupPerUnit)} ${d.rates.unit}`, dated, provenance].filter((part) => part !== null).join(' · ');
}

/** The historical block, from `valuation.historical` ONLY (ARC-COST-1): never from current rates or current figures. */
export function toHistoricalView(historical: ApiHistorical, d: Dictionary): HistoricalView {
  const snapshot = historical.rateSnapshot;
  return {
    purchase: `${formatDecimalText(historical.purchaseAmount)} ${historical.purchaseCurrency} ${d.productBasis[historical.amountBasis]}`,
    quantityPurchased: String(historical.quantityPurchased),
    purchasedAt: formatDate(historical.purchasedAt),
    snapshot: snapshot === null ? null : snapshotText(snapshot, d),
    snapshotAttribution: snapshot === null ? null : rateAttribution(snapshot.source, snapshot.isMock, d),
    basis: historical.historicalBasisCup === null ? null : formatCup(historical.historicalBasisCup, d.rates.unit),
    basisValue: historical.historicalBasisCup,
    corrected: historical.corrected ? d.products.correctedNote.replace('{0}', String(historical.revision)) : null,
  };
}

export const unitsText = (quantity: number, d: Dictionary): string => (quantity === 1 ? d.products.unitsOne : d.products.units.replace('{0}', formatWhole(quantity)));

export type PurchaseRowView = { id: string; date: string; quantity: string; price: string; snapshot: string | null; attribution: RateAttribution | null; corrected: boolean };

/** Each purchase once, as its last correction left it, the newest first. */
export function toPurchaseRows(purchases: readonly ApiPurchase[], d: Dictionary): PurchaseRowView[] {
  const last = new Map(purchases.map((version) => [version.purchase, version]));
  return [...last.values()].reverse().map(({ purchase, revision, purchasedAt, quantityPurchased, purchaseAmount, purchaseCurrency, amountBasis, rateSnapshot }) => ({
    id: String(purchase),
    date: formatDate(purchasedAt),
    quantity: unitsText(quantityPurchased, d),
    price: `${formatDecimalText(purchaseAmount)} ${purchaseCurrency} ${d.productBasis[amountBasis]}`,
    snapshot: rateSnapshot === null ? null : snapshotText(rateSnapshot, d),
    attribution: rateSnapshot === null ? null : rateAttribution(rateSnapshot.source, rateSnapshot.isMock, d),
    corrected: revision > 1,
  }));
}

/** The current block, from `valuation.current` ONLY; figures only when the API computed them (`status: OK`). */
export function toCurrentView({ valuation, marginMode }: { valuation: NonNullable<ApiProduct['valuation']>; marginMode?: string }, d: Dictionary): CurrentView {
  const { current } = valuation;
  const marginOf: Readonly<Record<string, string>> = d.productMarginOf;
  const marginText = marginMode !== undefined && Object.hasOwn(marginOf, marginMode) ? (marginOf[marginMode] as string) : '{0}';
  const message =
    current.status === 'RATES_EXPIRED'
      ? d.products.statusExpired.replace('{0}', codesWith(current, 'EXPIRED'))
      : current.status === 'RATES_UNAVAILABLE'
        ? d.products.statusUnavailable.replace('{0}', codesWith(current, 'UNAVAILABLE'))
        : current.status === 'PRICE_NOT_POSITIVE'
          ? d.products.statusPriceNotPositive
          : null;
  const ok = current.status === 'OK';
  const price = priceOf(current);
  const comparison = current.comparison;
  return {
    message,
    unitCost: ok && current.unitCostCup !== undefined ? formatCup(current.unitCostCup, d.rates.unit) : null,
    totalCost: ok && current.totalCostCup !== undefined ? formatCup(current.totalCostCup, d.rates.unit) : null,
    price: price === null ? null : formatCup(price, d.rates.unit),
    priceValue: price,
    profit: ok && current.suggestedPrice ? formatCup(current.suggestedPrice.marginCup, d.rates.unit) : null,
    margin: ok && current.suggestedPrice ? marginText.replace('{0}', formatPercent(current.suggestedPrice.effectiveMarginPercent)) : null,
    variation: comparison.status === 'OK' ? formatSignedCup(comparison.deltaCup, d.rates.unit) : null,
    change: changeOf(valuation, d),
    rates: current.rates.map((rate) => {
      const { status, tone, text } = rateTag(rate, d);
      const { attribution, source, note } = rateOrigin(rate, d);
      return { code: rate.code, value: rate.cupPerUnit === null ? null : formatDecimalText(rate.cupPerUnit), status, tone, statusLabel: text, notes: [source, note].filter((line) => line !== null), attribution };
    }),
  };
}

/** Active additional costs as entered, with today's CUP total from the current breakdown when the API computed one. */
export function toAdditionalCostViews(product: ApiProduct, d: Dictionary): AdditionalCostView[] {
  const active = product.additionalCosts.filter((cost) => cost.removedAt === null);
  const current = product.valuation?.current;
  const lines = current?.status === 'OK' && current.breakdown ? current.breakdown.filter((line) => line.kind === 'ADDITIONAL') : null;
  return active.map((cost, index) => {
    const line = lines?.[index];
    return {
      id: cost.id,
      label: cost.label,
      amount: `${formatDecimalText(cost.amount)} ${cost.currency} ${d.productBasis[cost.basis]}`,
      todayCup: line === undefined ? null : formatCup(line.totalCup, d.rates.unit),
    };
  });
}

export function toDetailView(product: ApiProduct, d: Dictionary): DetailView {
  const valuation = product.valuation;
  return {
    name: product.name,
    quantity: String(product.quantityOnHand),
    chip: chipOf(valuation?.current, d),
    historical: valuation ? toHistoricalView(valuation.historical, d) : null,
    current: valuation ? toCurrentView({ valuation, marginMode: product.marginMode }, d) : null,
    additionalCosts: toAdditionalCostViews(product, d),
  };
}

export type SummaryFact = { readonly label: string; readonly text: string | null; readonly value?: string | null; readonly notes?: readonly string[] };
export type SummaryView = { readonly facts: readonly SummaryFact[]; readonly incomplete: string | null };

/** The totals of the products that match. Cost and profit stay in CUP; what they would sell for is also in the chosen currency. */
export function toSummaryView({ total, summary }: ListPage, display: DisplayCurrency, d: Dictionary): SummaryView | null {
  if (summary === null || summary.products === 0) return null;
  const p = d.products;
  const { products, units, costCup, saleCup, profitCup, excluded, missingRates } = summary;
  const inCup = (value: string | null) => (value === null ? null : formatCup(value, d.rates.unit));
  const sale = convertedView(saleCup, display);
  const profit = inCup(profitCup);
  const left = excluded === 1 ? p.totalsWithoutOne : p.totalsWithout.replace('{0}', String(excluded));
  return {
    facts: [
      { label: p.countLabel, text: products === total ? String(products) : p.countOf.replace('{0}', String(products)).replace('{1}', String(total)), notes: [units === 1 ? p.unitsOne : p.units.replace('{0}', formatWhole(units))] },
      { label: p.stockCostLabel, text: inCup(costCup), value: costCup },
      { label: p.stockSaleLabel, text: sale?.text ?? inCup(saleCup), value: sale?.value ?? saleCup, notes: [sale === null ? null : inCup(saleCup), profit === null ? null : p.stockProfit.replace('{0}', profit)].filter((note) => note !== null) },
    ],
    incomplete: excluded === 0 ? null : missingRates.length === 0 ? left : `${left} ${p.totalsMissing.replace('{0}', missingRates.join(', '))}`,
  };
}

/** Every rate behind the loaded products, once each, for the notices at the top of the list. */
export function ratesOf(products: readonly ApiProduct[]): ApiRate[] {
  return [...new Map(products.flatMap((product) => product.valuation?.current.rates ?? []).map((rate) => [rate.code, rate])).values()];
}
