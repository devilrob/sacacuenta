/** Author: Roberto Martin — www.getconnection.us */
import {
  isDecimal,
  parseDecimal,
  purchaseCupTotal,
  RoundedPriceNotPositive,
  serializeDecimal,
  valuate,
  type AmountBasis,
  type MarginMode,
  type PurchaseInput,
  type RoundingMode,
  type ValuationInput,
} from '../../domain/calc';
import { readRatesConfig, readRuntimeConfig } from '../config';
import { DatabaseError, openDatabase, type Database } from '../db';
import { currentRequestId, logLegacyLine } from '../log';
import { defaultMetricsCounter, type MetricsCounter } from '../metrics/counters';
import { composeRateService, publicRates } from '../rates/http';
import type { RateService } from '../rates/service';

/**
 * Read-time valuation of product responses (ARC-ENT-11, ARC-CALC-6/10, ARC-COST-1/4/5/9, ARC-RATE-4/9).
 * a product route passes the `Response` of the unchanged `handleProductRequest` to
 * `decorateProductResponse`, which adds a derived `valuation` block to every product of a successful (2xx) body and
 * changes nothing else, unless the route asks for the public rates too (`withPublicRates`). Error and `405` responses pass through untouched, so a missing or foreign product keeps its
 * `404` and costs no rate lookup. Nothing is stored (ARC-COST-4).
 *
 * - One rate set per response: `getRates()` is called exactly once per decorated response, and that single result is
 *   used for every item, every `rates` entry and every `valuate()` input, so one response never mixes rate generations.
 * - Complete valuation comes only from the accepted `valuate()` of the public facade `src/domain/calc`; this module has
 *   no cost, price, rounding, margin or basis formula of its own. The public `purchaseCupTotal` gives
 *   `historicalBasisCup` only when `valuate()` gives no result: after `RoundedPriceNotPositive`, and
 *   under `RATES_EXPIRED` / `RATES_UNAVAILABLE`, where `valuate()` is not called.
 *   It never yields a `current` value.
 * - Needed rates are the distinct non-CUP currencies of the current acquisition and its ACTIVE additional costs.
 *   `rateStatus` is the least-fresh of them (FRESH > STALE > EXPIRED > UNAVAILABLE); any UNAVAILABLE gives
 *   `RATES_UNAVAILABLE`, otherwise any EXPIRED gives `RATES_EXPIRED`. An all-CUP product needs no rate: `rates` is `[]`
 *   and `rateStatus` is absent.
 * - A typed calc error other than `RoundedPriceNotPositive` is an invariant violation for valid stored data, and so is a
 *   failing rate store: the response becomes the sanitized `500 INTERNAL_ERROR` (`503 SERVICE_UNAVAILABLE` for a
 *   `DatabaseError`), with the same request id and session cookie and one redacted log line.
 */

type ResolvedRate = Awaited<ReturnType<RateService['getRates']>>[number];
type RateProviderKind = ReturnType<typeof readRuntimeConfig>['rateProvider'];

export interface ValuationOptions {
  /** Best-effort `valuations_served` counter; defaults to the process counter. Never changes a response. */
  readonly metrics?: MetricsCounter;
  /** Takes precedence over the process default (tests inject isolated services built with `composeRateService`). */
  readonly rateService?: RateService;
  /** One redacted JSON line per failed decoration (never a body, cookie, message or cause). Defaults to stderr. */
  readonly log?: (line: string) => void;
  /** Adds `meta.rates`: every rate the public site offers, as `GET /api/rates` gives them, from the same rate set as the valuation. */
  readonly withPublicRates?: boolean;
  /** For a list: chooses, from every valued product, what the answer brings, and adds its own `meta`. Pure. */
  readonly arrange?: (products: readonly ValuedProduct[]) => Arrangement;
}

/** A product of the answer once it has its valuation, with the fields that an arrangement reads. */
export interface ValuedProduct extends ProductRepresentation {
  readonly id: string;
  readonly name: string;
  readonly notes: string | null;
  readonly quantityOnHand: number;
  readonly createdAt: string;
  readonly valuation: {
    readonly historical: { readonly historicalBasisCup: string | null };
    readonly current: {
      readonly status: CurrentStatus;
      readonly rates: readonly { readonly code: string; readonly status: ResolvedRate['status'] }[];
      readonly unitCostCup?: string;
      readonly suggestedPrice?: { readonly price: string; readonly marginCup: string; readonly effectiveMarginPercent: string };
      readonly comparison: { readonly status: string; readonly deltaPercent?: string };
    };
  };
}

export interface Arrangement {
  readonly data: readonly ValuedProduct[];
  readonly meta: Readonly<Record<string, unknown>>;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Default rate service (RateService lifetime)                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * One rate service per process for the valuation path, so the refresh interval and single-flight hold across requests.
 * It is recomposed only when the managed connection was reopened or replaced, or the provider kind changed: the key of
 * the accepted (module-private) default in `src/server/rates/http.ts`. It is a separate instance from that default and
 * shares its persisted snapshot store.
 */
let composed: { readonly db: Database; readonly rateProvider: RateProviderKind; readonly service: RateService } | null = null;

function defaultRateService(): RateService {
  const { dataDir, rateProvider } = readRuntimeConfig();
  const db = openDatabase({ dataDir });
  if (composed !== null && composed.db === db && composed.rateProvider === rateProvider) return composed.service;
  const service = composeRateService({ dataDir, rateProvider, config: readRatesConfig() });
  composed = { db, rateProvider, service };
  return service;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Valuation of one product representation (ARC-ENT-11)                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

/** The product representation fields valuation reads (decimals are verbatim strings, ARC-NUM-8). */
interface ProductRepresentation {
  readonly marginMode: MarginMode;
  readonly marginPercent: string;
  readonly roundingMode: RoundingMode;
  readonly roundingStep: string;
  readonly acquisition: {
    readonly version: number;
    readonly purchase: number;
    readonly revision: number;
    readonly purchaseAmount: string;
    readonly purchaseCurrency: string;
    readonly amountBasis: AmountBasis;
    readonly quantityPurchased: number;
    readonly purchasedAt: string;
    readonly rateSnapshot: { readonly cupPerUnit: string; readonly source: string; readonly isMock: boolean; readonly observedAt?: string } | null;
  };
  readonly additionalCosts: readonly {
    readonly label: string;
    readonly amount: string;
    readonly currency: string;
    readonly basis: AmountBasis;
    readonly removedAt: string | null;
  }[];
}

export type CurrentStatus = 'OK' | 'RATES_EXPIRED' | 'RATES_UNAVAILABLE' | 'PRICE_NOT_POSITIVE';

const CUP = 'CUP';
const FRESHNESS: readonly ResolvedRate['status'][] = ['FRESH', 'STALE', 'EXPIRED', 'UNAVAILABLE'];

/** Canonical JSON of engine output: every Decimal becomes its canonical string (ARC-NUM-8); structure is kept. */
function toJson(value: unknown): unknown {
  if (isDecimal(value)) return serializeDecimal(value);
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJson(item)]));
  return value;
}

function purchaseOf(acquisition: ProductRepresentation['acquisition']): PurchaseInput {
  return { amount: parseDecimal(acquisition.purchaseAmount), currency: acquisition.purchaseCurrency, basis: acquisition.amountBasis };
}

/**
 * ARC-COST-9 historical basis through the public primitive: the purchase total at the acquisition snapshot (no rate for
 * a CUP purchase), `null` without a call for a non-CUP purchase whose snapshot is `null`. Used only when `valuate()`
 * gives no result.
 */
function historicalBasisFromPrimitive(acquisition: ProductRepresentation['acquisition']): string | null {
  const input = { purchase: purchaseOf(acquisition), quantity: BigInt(acquisition.quantityPurchased) };
  if (acquisition.purchaseCurrency === CUP) return serializeDecimal(purchaseCupTotal(input, []).amount);
  if (acquisition.rateSnapshot === null) return null;
  return serializeDecimal(purchaseCupTotal(input, [{ code: acquisition.purchaseCurrency, cupPerUnit: acquisition.rateSnapshot.cupPerUnit }]).amount);
}

/**
 * The ARC-ENT-11 valuation of one product for one rate set. Pure: the same representation and rate set always give the
 * same result. Throws for an invariant violation (a typed calc error other than `RoundedPriceNotPositive`, a needed code
 * missing from the rate set).
 */
export function valuationOf(product: ProductRepresentation, rateSet: readonly ResolvedRate[]): Record<string, unknown> {
  const { acquisition } = product;
  const active = product.additionalCosts.filter((cost) => cost.removedAt === null);
  const needed = new Set([acquisition.purchaseCurrency, ...active.map((cost) => cost.currency)].filter((code) => code !== CUP));
  const used = rateSet.filter((rate) => needed.has(rate.code));
  if (used.length !== needed.size) throw new Error('A needed currency is missing from the rate set');

  const rates = used.map(({ code, cupPerUnit, status, ageSeconds, freshness, source, isMock, isFallback }) => ({ code, cupPerUnit, status, ageSeconds, freshness, source, isMock, isFallback }));
  const leastFresh = used.reduce<number>((worst, rate) => Math.max(worst, FRESHNESS.indexOf(rate.status)), -1);
  const provenance = leastFresh < 0 ? { rates } : { rateStatus: FRESHNESS[leastFresh], rates };

  const historical = (historicalBasisCup: string | null): Record<string, unknown> => ({
    purchaseAmount: acquisition.purchaseAmount,
    purchaseCurrency: acquisition.purchaseCurrency,
    amountBasis: acquisition.amountBasis,
    quantityPurchased: acquisition.quantityPurchased,
    purchasedAt: acquisition.purchasedAt,
    rateSnapshot: acquisition.rateSnapshot,
    version: acquisition.version,
    purchase: acquisition.purchase,
    revision: acquisition.revision,
    corrected: acquisition.revision > 1,
    historicalBasisCup,
  });
  const withoutNumbers = (status: CurrentStatus): Record<string, unknown> => ({
    historical: historical(historicalBasisFromPrimitive(acquisition)),
    current: { status, ...provenance, comparison: { status: 'UNAVAILABLE' } },
  });

  if (used.some((rate) => rate.status === 'UNAVAILABLE')) return withoutNumbers('RATES_UNAVAILABLE');
  if (used.some((rate) => rate.status === 'EXPIRED')) return withoutNumbers('RATES_EXPIRED');

  const input: ValuationInput = {
    purchase: purchaseOf(acquisition),
    quantity: BigInt(acquisition.quantityPurchased),
    additionalCosts: active.map((cost) => ({ label: cost.label, amount: parseDecimal(cost.amount), currency: cost.currency, basis: cost.basis })),
    acquisitionRateSnapshot: acquisition.rateSnapshot === null ? null : parseDecimal(acquisition.rateSnapshot.cupPerUnit),
    rates: used.map(({ code, cupPerUnit }) => ({ code, cupPerUnit })),
    margin: { mode: product.marginMode, percent: parseDecimal(product.marginPercent) },
    rounding: { mode: product.roundingMode, step: parseDecimal(product.roundingStep) },
  };
  let result;
  try {
    result = valuate(input);
  } catch (error) {
    if (error instanceof RoundedPriceNotPositive) return withoutNumbers('PRICE_NOT_POSITIVE');
    throw error;
  }
  return {
    historical: historical(result.historical.status === 'AVAILABLE' ? serializeDecimal(result.historical.basisCup) : null),
    current: {
      status: 'OK',
      ...provenance,
      unitCostCup: serializeDecimal(result.current.unitCostCup),
      totalCostCup: serializeDecimal(result.current.totalCostCup),
      breakdown: toJson(result.current.breakdown),
      suggestedPrice: toJson(result.price),
      comparison: toJson(result.comparison),
    },
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Response decoration                                                                                                 */
/* ------------------------------------------------------------------------------------------------------------------ */

type Body = { readonly data: unknown } & Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A full decoratable product representation: every field valuation reads is present with its
 * representation type, and `acquisition` / `rateSnapshot` are real objects (never `null` just because `typeof null` is
 * `'object'`). A non-null `rateSnapshot` must be the complete ARC-ENT-11 `{cupPerUnit, source, isMock}`.
 * Values are not validated here: a product that has this shape is valued, and an invariant violation in its values
 * still gives the sanitized 500.
 */
function isProduct(value: unknown): value is ProductRepresentation {
  if (!isRecord(value) || !isRecord(value['acquisition']) || !Array.isArray(value['additionalCosts'])) return false;
  const { acquisition: a, additionalCosts } = value;
  const strings = (object: Record<string, unknown>, keys: readonly string[]): boolean => keys.every((key) => typeof object[key] === 'string');
  return (
    strings(value, ['marginMode', 'marginPercent', 'roundingMode', 'roundingStep']) &&
    strings(a, ['purchaseAmount', 'purchaseCurrency', 'amountBasis', 'purchasedAt']) &&
    typeof a['version'] === 'number' &&
    typeof a['purchase'] === 'number' &&
    typeof a['revision'] === 'number' &&
    typeof a['quantityPurchased'] === 'number' &&
    (a['rateSnapshot'] === null ||
      (isRecord(a['rateSnapshot']) && strings(a['rateSnapshot'], ['cupPerUnit', 'source']) && typeof a['rateSnapshot']['isMock'] === 'boolean')) &&
    additionalCosts.every((cost) => isRecord(cost) && strings(cost, ['label', 'amount', 'currency', 'basis']) && (cost['removedAt'] === null || typeof cost['removedAt'] === 'string'))
  );
}

/** A successful product body: `{data: product}` or `{data: product[], meta}`; anything else is not decorated. */
function productBody(value: unknown): Body | null {
  if (typeof value !== 'object' || value === null || !('data' in value)) return null;
  const { data } = value as Body;
  if (Array.isArray(data) ? data.every(isProduct) : isProduct(data)) return value as Body;
  return null;
}

function defaultLog(line: string): void {
  logLegacyLine(line);
}

const FAILURES = {
  INTERNAL_ERROR: { status: 500, message: 'An unexpected error occurred.' },
  SERVICE_UNAVAILABLE: { status: 503, message: 'The service is temporarily unavailable.' },
} as const;

/** The ARC-API-6/8 sanitized failure, keeping the request id and every session cookie of the original response. */
function failure(original: Response, error: unknown, log: (line: string) => void): Response {
  const code = error instanceof DatabaseError ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
  const requestId = original.headers.get('x-request-id') ?? currentRequestId() ?? '';
  log(JSON.stringify({ level: 'error', msg: 'product valuation failed', code, requestId }));
  const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': requestId });
  for (const cookie of original.headers.getSetCookie()) headers.append('Set-Cookie', cookie);
  const { status, message } = FAILURES[code];
  return new Response(JSON.stringify({ error: { code, message, requestId } }), { status, headers });
}

/**
 * Adds `valuation` to every product of a successful product response. Status, headers (including every
 * `Set-Cookie`), envelope, `meta` and every existing field are kept; any other response is returned as it is.
 */
export async function decorateProductResponse(response: Response, options: ValuationOptions = {}): Promise<Response> {
  if (response.status < 200 || response.status > 299) return response;
  let body: Body | null;
  try {
    body = productBody(JSON.parse(await response.clone().text()) as unknown);
  } catch {
    body = null;
  }
  if (body === null) return response;

  const log = options.log ?? defaultLog;
  let decorated: Body;
  try {
    const rateSet = await (options.rateService ?? defaultRateService()).getRates();
    const data = body.data as ProductRepresentation | ProductRepresentation[];
    const withValuation = (product: ProductRepresentation) => ({ ...product, valuation: valuationOf(product, rateSet) });
    decorated = { ...body, data: Array.isArray(data) ? data.map(withValuation) : withValuation(data) };
    if (options.arrange !== undefined && Array.isArray(decorated.data)) {
      const { data: chosen, meta } = options.arrange(decorated.data as readonly ValuedProduct[]);
      decorated = { ...decorated, data: chosen, meta };
    }
    if (options.withPublicRates === true) decorated['meta'] = { ...(isRecord(decorated['meta']) ? decorated['meta'] : {}), rates: publicRates(rateSet) };
  } catch (error) {
    return failure(response, error, log);
  }
  // One unit per product that received a valuation object, after the functional success and never
  // before it; a counter failure is swallowed inside the counter and cannot change the response.
  const valued = Array.isArray(decorated.data) ? decorated.data.length : 1;
  if (valued > 0) (options.metrics ?? defaultMetricsCounter()).record('valuations_served', valued);
  const text = JSON.stringify(decorated);
  const headers = new Headers(response.headers);
  // An existing Content-Length is kept, with the UTF-8 byte length of the decorated body; none is added.
  if (headers.has('content-length')) headers.set('content-length', String(new TextEncoder().encode(text).byteLength));
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}
