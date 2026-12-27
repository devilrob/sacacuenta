/** Author: Roberto Martin — www.getconnection.us */
import { parseDecimal, toNumberForDisplay } from '../../domain/calc';
import type { Dictionary } from '../../i18n';
import { fallbackNote, formatAge, rateAttribution, shownStatus, type RateAttribution } from '../../ui/rates/model';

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

export type ApiRate = { code: string; cupPerUnit: string | null; status: RateStatus; ageSeconds: number | null; freshness?: 'FRESH' | 'STALE' | null; source: string | null; isMock: boolean; isFallback: boolean };
export type ApiMoney = { amount: string; currency: string };
export type ApiBreakdownLine = { kind: 'PURCHASE' | 'ADDITIONAL'; label?: string; basis: AmountBasis; amount: ApiMoney; nativeTotal: ApiMoney; totalCup: string };
export type ApiHistorical = {
  purchaseAmount: string;
  purchaseCurrency: string;
  amountBasis: AmountBasis;
  quantityPurchased: number;
  purchasedAt: string;
  rateSnapshot: { cupPerUnit: string; source: string; isMock: boolean } | null;
  version: number;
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

export type ListPage = { products: ApiProduct[]; nextCursor: string | null };

/** `GET /api/products` → `{data: Product[], meta: {limit, nextCursor}}`; anything else is null (an error state). */
export function parseListBody(body: unknown): ListPage | null {
  if (!isRecord(body) || !Array.isArray(body['data']) || !body['data'].every(isApiProduct)) return null;
  const meta = isRecord(body['meta']) ? body['meta'] : {};
  return { products: body['data'], nextCursor: typeof meta['nextCursor'] === 'string' ? meta['nextCursor'] : null };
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
export type DetailResult = { kind: 'ok'; product: ApiProduct } | { kind: 'notFound' } | { kind: 'error' };

export function listUrl(cursor: string | null): string {
  return cursor === null ? '/api/products' : `/api/products?cursor=${encodeURIComponent(cursor)}`;
}

export function detailUrl(id: string): string {
  return `/api/products/${encodeURIComponent(id)}`;
}

/** One page of the user's products; any failure is an error result (never an exception, never invented data). */
export async function loadProductPage(fetchImpl: Fetch, cursor: string | null): Promise<ListResult> {
  try {
    const response = await fetchImpl(listUrl(cursor), GET);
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
    const product = parseDetailBody(await response.json());
    return product === null ? { kind: 'error' } : { kind: 'ok', product };
  } catch {
    return { kind: 'error' };
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Display (ARC-NUM-10: 2 fractional digits, HALF_UP, through the engine display helper; decimals verbatim otherwise)  */
/* ------------------------------------------------------------------------------------------------------------------ */

const CUP_DISPLAY = new Intl.NumberFormat('es', { minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: 'halfExpand' });
const SIGNED_CUP_DISPLAY = new Intl.NumberFormat('es', { minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: 'halfExpand', signDisplay: 'exceptZero' });
const SIGNED_PERCENT_DISPLAY = new Intl.NumberFormat('es', { maximumFractionDigits: 2, roundingMode: 'halfExpand', signDisplay: 'exceptZero' });
const PERCENT_DISPLAY = new Intl.NumberFormat('es', { maximumFractionDigits: 2, roundingMode: 'halfExpand' });
const DATE_DISPLAY = new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeZone: 'UTC' });

/** A CUP value the API returned, for display (`12.345,68 CUP`). */
export function formatCup(value: string, unit: string): string {
  return `${CUP_DISPLAY.format(toNumberForDisplay(parseDecimal(value)))} ${unit}`;
}

function formatSignedCup(value: string, unit: string): string {
  return `${SIGNED_CUP_DISPLAY.format(toNumberForDisplay(parseDecimal(value)))} ${unit}`;
}

function formatPercent(value: string, signed: boolean): string {
  return `${(signed ? SIGNED_PERCENT_DISPLAY : PERCENT_DISPLAY).format(toNumberForDisplay(parseDecimal(value)))} %`;
}

/** `purchasedAt` is a calendar date (`YYYY-MM-DD`, ARC-ENT-1); shown in Spanish, never shifted by the time zone. */
function formatDate(date: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? DATE_DISPLAY.format(new Date(`${date}T00:00:00Z`)) : date;
}

const sourceLabel = (source: string, isMock: boolean, d: Dictionary): string =>
  isMock ? d.rateSource.mock : source === 'manual' ? d.rateSource.manual : d.rateSource.provider;

/**
 * Provenance of the ACQUISITION snapshot. The snapshot records `user` when the rate was typed by the
 * user (the only source the product API writes), otherwise the source of a resolved rate. Only what the record itself proves is
 * stated: mock data and a manual rate keep their labels; any other source — `user` above all — gets no provenance text,
 * never a rate-provider claim. The snapshot value itself is always shown.
 */
const snapshotSourceLabel = (source: string, isMock: boolean, d: Dictionary): string | null =>
  isMock ? d.rateSource.mock : source === 'manual' ? d.rateSource.manual : null;

/* ------------------------------------------------------------------------------------------------------------------ */
/* View models                                                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

export type RateChipView = { status: RateStatus | null; label: string; mock: string | null; fallback: string | null };

export type CardView = {
  id: string;
  href: string;
  name: string;
  quantity: string;
  /** The current suggested price, or null when the API has none (then shown as "no disponible"). */
  price: string | null;
  priceValue: string | null;
  chip: RateChipView;
};

export type RateRowView = { code: string; value: string | null; status: RateStatus; statusLabel: string; notes: string[]; attribution: RateAttribution | null };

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
  margin: string | null;
  variation: string | null;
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

export function toCardView(product: ApiProduct, d: Dictionary): CardView {
  const current = product.valuation?.current;
  const price = priceOf(current);
  return {
    id: product.id,
    href: `/products/${encodeURIComponent(product.id)}`,
    name: product.name,
    quantity: String(product.quantityOnHand),
    price: price === null ? null : formatCup(price, d.rates.unit),
    priceValue: price,
    chip: chipOf(current, d),
  };
}

/** The recorded snapshot value (verbatim, ARC-NUM-8), with its provenance only when the record proves it. */
function snapshotText(snapshot: NonNullable<ApiHistorical['rateSnapshot']>, d: Dictionary): string {
  const provenance = snapshotSourceLabel(snapshot.source, snapshot.isMock, d);
  return provenance === null ? `${snapshot.cupPerUnit} ${d.rates.unit}` : `${snapshot.cupPerUnit} ${d.rates.unit} · ${provenance}`;
}

/** The historical block, from `valuation.historical` ONLY (ARC-COST-1): never from current rates or current figures. */
export function toHistoricalView(historical: ApiHistorical, d: Dictionary): HistoricalView {
  const snapshot = historical.rateSnapshot;
  return {
    purchase: `${historical.purchaseAmount} ${historical.purchaseCurrency} ${d.productBasis[historical.amountBasis]}`,
    quantityPurchased: String(historical.quantityPurchased),
    purchasedAt: formatDate(historical.purchasedAt),
    snapshot: snapshot === null ? null : snapshotText(snapshot, d),
    snapshotAttribution: snapshot === null ? null : rateAttribution(snapshot.source, snapshot.isMock, d),
    basis: historical.historicalBasisCup === null ? null : formatCup(historical.historicalBasisCup, d.rates.unit),
    basisValue: historical.historicalBasisCup,
    corrected: historical.corrected ? d.products.correctedNote.replace('{0}', String(historical.version)) : null,
  };
}

/** The current block, from `valuation.current` ONLY; figures only when the API computed them (`status: OK`). */
export function toCurrentView(current: ApiCurrent, d: Dictionary): CurrentView {
  const codesWith = (status: RateStatus) => current.rates.filter((rate) => rate.status === status).map((rate) => rate.code).join(', ');
  const message =
    current.status === 'RATES_EXPIRED'
      ? d.products.statusExpired.replace('{0}', codesWith('EXPIRED'))
      : current.status === 'RATES_UNAVAILABLE'
        ? d.products.statusUnavailable.replace('{0}', codesWith('UNAVAILABLE'))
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
    margin: ok && current.suggestedPrice ? `${formatCup(current.suggestedPrice.marginCup, d.rates.unit)} (${formatPercent(current.suggestedPrice.effectiveMarginPercent, false)})` : null,
    variation: comparison.status === 'OK' ? `${formatSignedCup(comparison.deltaCup, d.rates.unit)} (${formatPercent(comparison.deltaPercent, true)})` : null,
    rates: current.rates.map((rate) => ({
      code: rate.code,
      value: rate.cupPerUnit,
      status: shownStatus(rate, d),
      statusLabel: d.rateStatus[shownStatus(rate, d)],
      notes: [...(rate.source === null || rateAttribution(rate.source, rate.isMock, d) !== null ? [] : [sourceLabel(rate.source, rate.isMock, d)]), ...(typeof rate.ageSeconds === 'number' ? [formatAge(rate.ageSeconds, d.rates)] : []), ...(rate.isFallback ? [fallbackNote(rate.source, d)] : [])],
      attribution: rateAttribution(rate.source, rate.isMock, d),
    })),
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
      amount: `${cost.amount} ${cost.currency} ${d.productBasis[cost.basis]}`,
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
    current: valuation ? toCurrentView(valuation.current, d) : null,
    additionalCosts: toAdditionalCostViews(product, d),
  };
}
