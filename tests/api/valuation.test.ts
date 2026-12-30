/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as correctionsRoute from '../../src/app/api/products/[id]/corrections/route';
import * as itemRoute from '../../src/app/api/products/[id]/route';
import * as collectionRoute from '../../src/app/api/products/route';
import * as calc from '../../src/domain/calc';
import { DatabaseError, closeDatabase } from '../../src/server/db';
import { handleProductRequest, productsMethodNotAllowed, type ProductAction, type ProductHttpOptions } from '../../src/server/inventory/http';
import { decorateProductResponse, valuationOf } from '../../src/server/inventory/valuation-service';
import { MockRateProvider } from '../../src/server/providers/mock';
import * as ratesHttp from '../../src/server/rates/http';
import type { RateService } from '../../src/server/rates/service';
import { FakeClock, T0, installMigratedTemplate, newMigratedDataDir, newSessionEnv, seededIds, type SessionEnv } from '../identity/support';

// Pass-through wrapper: counts how often the valuation path composes its default rate service (RateService lifetime).
vi.mock('../../src/server/rates/http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/rates/http')>();
  return { ...actual, composeRateService: vi.fn(actual.composeRateService) };
});

/**
 * Read-time valuation (ARC-ENT-11, ARC-CALC-6/10, ARC-COST-1/4/5/9, ARC-RATE-4/9, ARC-API-2/6/10):
 * the unchanged composition (`handleProductRequest`, real session, CSRF, repository and migrated SQLite) with
 * its response passed to `decorateProductResponse` exactly as the thin routes do, over the accepted
 * rate service composed with an injected mock provider and clock. Rates are DEVELOPMENT TEST DATA, not market data.
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const ORIGIN = 'http://localhost:3000';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
const HOURS = (n: number): number => T0 + n * 3_600_000;
const RATES = { USD: '710.00', EUR: '810.00', MLC: '448.09', CAD: '467.11', MXN: '49.94', ZELLE: '696.83', CLA: '621.90' };
const VALUATION_KEYS = ['historical', 'current'];
const HISTORICAL_KEYS = ['purchaseAmount', 'purchaseCurrency', 'amountBasis', 'quantityPurchased', 'purchasedAt', 'rateSnapshot', 'version', 'purchase', 'revision', 'corrected', 'historicalBasisCup'];
const RATE_KEYS = ['code', 'cupPerUnit', 'status', 'ageSeconds', 'freshness', 'source', 'isMock', 'isFallback'];
const NUMERIC_KEYS = ['unitCostCup', 'totalCostCup', 'breakdown', 'suggestedPrice'];

interface Rig {
  readonly env: SessionEnv;
  readonly options: ProductHttpOptions;
  readonly provider: MockRateProvider;
  readonly rateClock: FakeClock;
  readonly service: RateService;
  readonly getRates: ReturnType<typeof vi.fn>;
  readonly logs: string[];
}

/** A migrated database, the composition options and an isolated rate service whose `getRates` is counted. */
function rig(seed: string, provider: MockRateProvider | null = new MockRateProvider({ _meta: { mock: true }, rates: RATES })): Rig {
  const env = newSessionEnv(seed);
  const rateClock = new FakeClock(T0);
  const inner = ratesHttp.composeRateService({ dataDir: env.dir, rateProvider: 'mock', config: CONFIG, clock: rateClock, ids: seededIds(`${seed}:rates`), provider });
  const getRates = vi.fn(() => inner.getRates());
  const service: RateService = { ...inner, getRates };
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  return { env, options, provider: provider as MockRateProvider, rateClock, service, getRates, logs: [] };
}

function request(method: string, path: string, body?: unknown, cookie?: string): Request {
  const headers: Record<string, string> = { host: 'localhost:3000' };
  if (method !== 'GET') headers['origin'] = ORIGIN;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie !== undefined) headers['cookie'] = cookie;
  return new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const METHOD: Record<ProductAction, string> = { list: 'GET', overview: 'GET', create: 'POST', get: 'GET', patch: 'PATCH', delete: 'DELETE', correct: 'POST', purchases: 'GET', purchase: 'POST', purchasePreview: 'POST' };
const pathOf = (action: ProductAction, id: string | null): string =>
  action === 'overview' ? '/api/products/overview' : action === 'list' || action === 'create' ? '/api/products' : action === 'correct' ? `/api/products/${id}/corrections` : `/api/products/${id}`;

/** The unchanged handler. */
function undecorated(r: Rig, action: ProductAction, id: string | null, body?: unknown, cookie?: string): Promise<Response> {
  return handleProductRequest(action, request(METHOD[action], pathOf(action, id), body, cookie), id, r.options);
}

/** What a route does: the response passed to the valuation service (here with the injected rate service). */
async function call(r: Rig, action: ProductAction, id: string | null, body?: unknown, cookie?: string): Promise<Response> {
  return decorateProductResponse(await undecorated(r, action, id, body, cookie), { rateService: r.service, log: (line) => r.logs.push(line) });
}

function acquisition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { purchaseAmount: '100', purchaseCurrency: 'USD', amountBasis: 'PER_LOT', quantityPurchased: 1, purchasedAt: '2030-01-10', rateSnapshot: { cupPerUnit: '710.00' }, ...overrides };
}

function productBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: 'Arroz', quantityOnHand: 5, marginPercent: '30', acquisition: acquisition(), ...overrides };
}

const cookieOf = (response: Response): string => (response.headers.get('set-cookie') as string).split(';')[0] as string;

/** Creates a product through the decorated path; returns the cookie, the product and the 201 response. */
async function created(r: Rig, body = productBody(), cookie?: string) {
  const response = await call(r, 'create', null, body, cookie);
  expect(response.status).toBe(201);
  const product = (await response.clone().json()).data;
  return { cookie: cookie ?? cookieOf(response), product, response };
}

const valuationOfBody = async (response: Response) => (await response.clone().json()).data.valuation;

/* ------------------------------------------------------------------------------------------------------------------ */

describe('Current rate states (ARC-ENT-11, ARC-RATE-4/9, ARC-COST-9)', () => {
  it('FRESH: current replacement cost, suggested price and comparison come from valuate(); historical is the acquisition', async () => {
    const r = rig('fresh');
    const { product } = await created(r);
    expect(Object.keys(product.valuation)).toEqual(VALUATION_KEYS);
    const { historical, current } = product.valuation;
    expect(Object.keys(historical)).toEqual(HISTORICAL_KEYS);
    expect(historical).toEqual({
      purchaseAmount: '100', purchaseCurrency: 'USD', amountBasis: 'PER_LOT', quantityPurchased: 1, purchasedAt: '2030-01-10',
      rateSnapshot: { cupPerUnit: '710.00', source: 'user', isMock: false }, version: 1, purchase: 1, revision: 1, corrected: false, historicalBasisCup: '71000',
    });
    expect(Object.keys(current)).toEqual(['status', 'rateStatus', 'rates', ...NUMERIC_KEYS, 'comparison']);
    expect(current).toMatchObject({ status: 'OK', rateStatus: 'FRESH', unitCostCup: '71000', totalCostCup: '71000' });
    expect(current.rates).toEqual([{ code: 'USD', cupPerUnit: '710.00', status: 'FRESH', ageSeconds: 0, freshness: 'FRESH', source: 'mock', isMock: true, isFallback: false }]);
    expect(Object.keys(current.rates[0])).toEqual(RATE_KEYS);
    expect(current.suggestedPrice).toEqual({ rawPrice: '92300', price: '92300', marginCup: '21300', effectiveMarginPercent: '30' });
    expect(current.breakdown).toEqual([{ kind: 'PURCHASE', basis: 'PER_LOT', amount: { amount: '100', currency: 'USD' }, nativeTotal: { amount: '100', currency: 'USD' }, totalCup: '71000' }]);
    expect(current.comparison).toEqual({ status: 'OK', deltaCup: '0', deltaPercent: '0' });

    // Oracle: the same numbers as the accepted public valuate() on the same inputs (no second formula here).
    const oracle = calc.valuate({
      purchase: { amount: calc.parseDecimal('100'), currency: 'USD', basis: 'PER_LOT' }, quantity: 1n, additionalCosts: [],
      acquisitionRateSnapshot: calc.parseDecimal('710.00'), rates: [{ code: 'USD', cupPerUnit: '710.00' }],
      margin: { mode: 'MARKUP_ON_COST', percent: calc.parseDecimal('30') }, rounding: { mode: 'HALF_UP', step: calc.parseDecimal('1') },
    });
    expect(current.totalCostCup).toBe(calc.serializeDecimal(oracle.current.totalCostCup));
    expect(current.suggestedPrice.price).toBe(calc.serializeDecimal(oracle.price.price));
  });

  it('710 → 730: the current block follows the new rate; the historical block and basis do not', async () => {
    const r = rig('rate-change');
    const { cookie, product } = await created(r);
    r.provider.changeRates({ USD: '730.00' });
    r.rateClock.set(HOURS(1)); // past the refresh interval: the next getRates() refreshes
    const after = (await (await call(r, 'get', product.id, undefined, cookie)).json()).data.valuation;
    expect(after.historical).toEqual(product.valuation.historical);
    expect(after.historical.historicalBasisCup).toBe('71000');
    expect(after.current).toMatchObject({ status: 'OK', rateStatus: 'FRESH', totalCostCup: '73000', unitCostCup: '73000' });
    expect(after.current.rates[0]).toMatchObject({ code: 'USD', cupPerUnit: '730.00' });
    expect(after.current.suggestedPrice).toEqual({ rawPrice: '94900', price: '94900', marginCup: '21900', effectiveMarginPercent: '30' });
    expect(after.current.comparison).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' });
  });

  it('STALE rates still value, with rateStatus STALE and fallback provenance; nothing is presented as fresh (ARC-RATE-4)', async () => {
    const r = rig('stale');
    const { cookie, product } = await created(r); // refresh at T0 stores a snapshot
    r.provider.fail();
    r.rateClock.set(HOURS(7)); // older than 6 h fresh, younger than 48 h stale
    const { current } = await valuationOfBody(await call(r, 'get', product.id, undefined, cookie));
    expect(current).toMatchObject({ status: 'OK', rateStatus: 'STALE', totalCostCup: '71000' });
    expect(current.rates).toEqual([{ code: 'USD', cupPerUnit: '710.00', status: 'STALE', ageSeconds: 25200, freshness: 'STALE', source: 'mock', isMock: true, isFallback: true }]);
    expect(current.suggestedPrice.price).toBe('92300');
  });

  it('EXPIRED → RATES_EXPIRED: valuate() is not run, no current numbers, comparison UNAVAILABLE; historical stays complete', async () => {
    const r = rig('expired');
    const { cookie, product } = await created(r);
    r.provider.fail();
    r.rateClock.set(HOURS(72));
    const { historical, current } = await valuationOfBody(await call(r, 'get', product.id, undefined, cookie));
    expect(current).toEqual({ status: 'RATES_EXPIRED', rateStatus: 'EXPIRED', rates: [{ code: 'USD', cupPerUnit: '710.00', status: 'EXPIRED', ageSeconds: 259200, freshness: 'STALE', source: 'mock', isMock: true, isFallback: true }], comparison: { status: 'UNAVAILABLE' } });
    for (const key of NUMERIC_KEYS) expect(current).not.toHaveProperty(key);
    expect(historical).toEqual(product.valuation.historical); // historicalBasisCup '71000' via the public primitive
  });

  it('UNAVAILABLE → RATES_UNAVAILABLE (no provider, no snapshot); the acquisition snapshot never stands in for a current rate', async () => {
    const r = rig('unavailable', null);
    const { product } = await created(r);
    const { historical, current } = product.valuation;
    expect(current).toEqual({ status: 'RATES_UNAVAILABLE', rateStatus: 'UNAVAILABLE', rates: [{ code: 'USD', cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, freshness: null, source: null, isMock: false, isFallback: false }], comparison: { status: 'UNAVAILABLE' } });
    expect(historical.historicalBasisCup).toBe('71000');
    expect(JSON.stringify(current)).not.toContain('710');
  });

  it('mixed needed rates: UNAVAILABLE outranks EXPIRED, EXPIRED outranks STALE (authorization R2); unused codes are not listed', () => {
    const base = { cupPerUnit: '1.00', source: 'mock', isMock: true, isFallback: true, observedAt: null, ageSeconds: null } as const;
    const rate = (code: string, status: 'FRESH' | 'STALE' | 'EXPIRED' | 'UNAVAILABLE') => ({ ...base, code, status }) as never;
    const product = {
      marginMode: 'MARKUP_ON_COST', marginPercent: '10', roundingMode: 'HALF_UP', roundingStep: '1',
      acquisition: { version: 1, purchase: 1, revision: 1, purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_LOT', quantityPurchased: 1, purchasedAt: '2030-01-10', rateSnapshot: null },
      additionalCosts: [{ label: 'x', amount: '1', currency: 'EUR', basis: 'PER_LOT', removedAt: null }],
    } as const;
    const statusOf = (usd: never, eur: never) => (valuationOf(product, [usd, eur, rate('MLC', 'UNAVAILABLE')]) as { current: { status: string; rateStatus: string; rates: unknown[] } }).current;
    expect(statusOf(rate('USD', 'EXPIRED'), rate('EUR', 'UNAVAILABLE'))).toMatchObject({ status: 'RATES_UNAVAILABLE', rateStatus: 'UNAVAILABLE' });
    expect(statusOf(rate('USD', 'STALE'), rate('EUR', 'EXPIRED'))).toMatchObject({ status: 'RATES_EXPIRED', rateStatus: 'EXPIRED' });
    expect(statusOf(rate('USD', 'FRESH'), rate('EUR', 'STALE'))).toMatchObject({ status: 'OK', rateStatus: 'STALE' });
    expect(statusOf(rate('USD', 'FRESH'), rate('EUR', 'FRESH')).rates.map((x) => (x as { code: string }).code)).toEqual(['USD', 'EUR']);
    expect(() => valuationOf(product, [rate('USD', 'FRESH')])).toThrow('A needed currency is missing from the rate set');
  });

  it('all-CUP product: no rate needed, rates [] and rateStatus absent (authorization R3); valued even with no provider', async () => {
    const r = rig('all-cup', null);
    const body = productBody({ acquisition: acquisition({ purchaseAmount: '500', purchaseCurrency: 'CUP', quantityPurchased: 2, rateSnapshot: undefined }), additionalCosts: [{ label: 'Flete', amount: '20', currency: 'CUP', basis: 'PER_LOT' }] });
    delete (body['acquisition'] as Record<string, unknown>)['rateSnapshot'];
    const { product } = await created(r, body);
    const { historical, current } = product.valuation;
    expect(current).not.toHaveProperty('rateStatus');
    expect(current).toMatchObject({ status: 'OK', rates: [], totalCostCup: '520', unitCostCup: '260' });
    expect(historical).toMatchObject({ purchaseCurrency: 'CUP', rateSnapshot: null, historicalBasisCup: '500' });
    expect(current.comparison).toEqual({ status: 'OK', deltaCup: '0', deltaPercent: '0' });
  });
});

describe('PRICE_NOT_POSITIVE and invariant errors (ARC-CALC-9/10)', () => {
  it('RoundedPriceNotPositive keeps the successful status, the complete historical block and usable-rate provenance; no price numbers', async () => {
    const r = rig('price-not-positive');
    const body = productBody({ marginPercent: '0', roundingMode: 'DOWN', roundingStep: '100', acquisition: acquisition({ purchaseAmount: '0.10' }) });
    const { product, response } = await created(r, body);
    expect(response.status).toBe(201);
    const { historical, current } = product.valuation;
    expect(current).toEqual({ status: 'PRICE_NOT_POSITIVE', rateStatus: 'FRESH', rates: [{ code: 'USD', cupPerUnit: '710.00', status: 'FRESH', ageSeconds: 0, freshness: 'FRESH', source: 'mock', isMock: true, isFallback: false }], comparison: { status: 'UNAVAILABLE' } });
    for (const key of NUMERIC_KEYS) expect(current).not.toHaveProperty(key);
    expect(Object.keys(historical)).toEqual(HISTORICAL_KEYS);
    expect(historical.historicalBasisCup).toBe('71'); // 0.10 USD × 710 at acquisition, through the public purchaseCupTotal
    expect(() => calc.valuate({
      purchase: { amount: calc.parseDecimal('0.10'), currency: 'USD', basis: 'PER_LOT' }, quantity: 1n, additionalCosts: [],
      acquisitionRateSnapshot: calc.parseDecimal('710.00'), rates: [{ code: 'USD', cupPerUnit: '710.00' }],
      margin: { mode: 'MARKUP_ON_COST', percent: calc.parseDecimal('0') }, rounding: { mode: 'DOWN', step: calc.parseDecimal('100') },
    })).toThrow(calc.RoundedPriceNotPositive);
  });

  it('PRICE_NOT_POSITIVE for a CUP purchase: basis is the purchase total; for a non-CUP purchase without snapshot it is null', async () => {
    const r = rig('pnp-cup');
    const cupBody = productBody({ marginPercent: '0', acquisition: acquisition({ purchaseAmount: '0.40', purchaseCurrency: 'CUP' }) });
    delete (cupBody['acquisition'] as Record<string, unknown>)['rateSnapshot'];
    const cup = (await created(r, cupBody)).product.valuation;
    expect(cup.current).toEqual({ status: 'PRICE_NOT_POSITIVE', rates: [], comparison: { status: 'UNAVAILABLE' } });
    expect(cup.historical.historicalBasisCup).toBe('0.4');
    const usdBody = productBody({ marginPercent: '0', roundingMode: 'DOWN', roundingStep: '100', acquisition: acquisition({ purchaseAmount: '0.10' }) });
    delete (usdBody['acquisition'] as Record<string, unknown>)['rateSnapshot'];
    const usd = (await created(r, usdBody, cookieOf((await call(r, 'list', null)) as Response))).product.valuation;
    expect(usd.current.status).toBe('PRICE_NOT_POSITIVE');
    expect(usd.historical).toMatchObject({ rateSnapshot: null, historicalBasisCup: null });
  });

  it('any other typed calc error is an invariant violation → sanitized 500 INTERNAL_ERROR, request id and cookie kept, one redacted log line', async () => {
    const r = rig('invariant');
    const { product } = await created(r);
    const forged = { ...product, marginMode: 'MARGIN_ON_PRICE', marginPercent: '100' }; // InvalidMargin: never storable
    delete forged.valuation;
    const original = new Response(JSON.stringify({ data: forged }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': 'req_0123456789abcdef0123456789abcdef', 'Set-Cookie': 'sc_session=abc; Path=/' } });
    const response = await decorateProductResponse(original, { rateService: r.service, log: (line) => r.logs.push(line) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', requestId: 'req_0123456789abcdef0123456789abcdef' } });
    expect(response.headers.get('x-request-id')).toBe('req_0123456789abcdef0123456789abcdef');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual(['sc_session=abc; Path=/']);
    expect(r.logs).toEqual([JSON.stringify({ level: 'error', msg: 'product valuation failed', code: 'INTERNAL_ERROR', requestId: 'req_0123456789abcdef0123456789abcdef' })]);
    expect(r.logs.join()).not.toMatch(/margin|InvalidMargin/i);
  });

  it('a failing rate store (not a provider outage) → sanitized 503 for a DatabaseError, 500 otherwise (project ruling)', async () => {
    const r = rig('store');
    const { cookie, product } = await created(r);
    const failing = (error: Error): RateService => ({ ...r.service, getRates: () => Promise.reject(error) });
    const db = await decorateProductResponse(await undecorated(r, 'get', product.id, undefined, cookie), { rateService: failing(new DatabaseError('OPEN_FAILED', 'secret path /x')), log: (line) => r.logs.push(line) });
    expect(db.status).toBe(503);
    expect((await db.json()).error.code).toBe('SERVICE_UNAVAILABLE');
    const other = await decorateProductResponse(await undecorated(r, 'get', product.id, undefined, cookie), { rateService: failing(new Error('secret')), log: (line) => r.logs.push(line) });
    expect(other.status).toBe(500);
    expect(await other.text()).not.toContain('secret');
    expect(r.logs.join()).not.toContain('secret');
  });
});

describe('Acquisition version, active costs, determinism (ARC-COST-1/5/8, ARC-ENT-10)', () => {
  it('a correction: current and historical follow the highest version; version 1 is not used', async () => {
    const r = rig('corrected');
    const { cookie, product } = await created(r);
    const correction = { reason: 'invoice', acquisition: acquisition({ purchaseAmount: '110', rateSnapshot: { cupPerUnit: '720.00' } }) };
    const response = await call(r, 'correct', product.id, correction, cookie);
    expect(response.status).toBe(200);
    const { historical, current } = await valuationOfBody(response);
    expect(historical).toMatchObject({ version: 2, corrected: true, purchaseAmount: '110', rateSnapshot: { cupPerUnit: '720.00' }, historicalBasisCup: '79200' });
    expect(current).toMatchObject({ status: 'OK', totalCostCup: '78100' }); // 110 × 710
    expect(current.comparison).toEqual({ status: 'OK', deltaCup: '-1100', deltaPercent: '-1.3889' });
  });

  it('only ACTIVE additional costs are valued and decide the needed rates; removed rows stay in the representation', async () => {
    const r = rig('costs');
    const body = productBody({ additionalCosts: [{ label: 'Flete', amount: '10', currency: 'EUR', basis: 'PER_LOT' }, { label: 'Carga', amount: '100', currency: 'CUP', basis: 'PER_LOT' }] });
    const { cookie, product } = await created(r, body);
    expect(product.valuation.current.rates.map((x: { code: string }) => x.code)).toEqual(['USD', 'EUR']);
    expect(product.valuation.current.totalCostCup).toBe('79200'); // 71000 + 10 × 810 + 100
    const eur = product.additionalCosts.find((c: { currency: string }) => c.currency === 'EUR');
    const patched = (await (await call(r, 'patch', product.id, { removeAdditionalCostIds: [eur.id] }, cookie)).json()).data;
    expect(patched.additionalCosts.find((c: { id: string }) => c.id === eur.id).removedAt).not.toBeNull();
    expect(patched.valuation.current.rates.map((x: { code: string }) => x.code)).toEqual(['USD']);
    expect(patched.valuation.current.totalCostCup).toBe('71100');
    expect(patched.valuation.current.breakdown.map((line: { kind: string }) => line.kind)).toEqual(['PURCHASE', 'ADDITIONAL']);
    expect(patched.valuation.historical).toEqual(product.valuation.historical); // extras never enter the basis (ARC-COST-9)
  });

  it('deterministic: the same representation and rate set give identical output; two reads in one generation are identical', async () => {
    const r = rig('determinism');
    const { cookie, product } = await created(r);
    const rateSet = await r.service.getRates();
    const representation = { ...product };
    delete representation.valuation;
    expect(valuationOf(representation, rateSet)).toEqual(valuationOf(representation, rateSet));
    const first = await (await call(r, 'get', product.id, undefined, cookie)).text();
    const second = await (await call(r, 'get', product.id, undefined, cookie)).text();
    expect(second).toBe(first);
  });
});

describe('Decoration contract (ARC-API-2/6/10)', () => {
  it('additive: status, every header (including Set-Cookie), envelope and every field are kept; one getRates() per response', async () => {
    const r = rig('additive');
    const raw = await undecorated(r, 'create', null, productBody()); // first contact: a session cookie is issued
    const rawHeaders = [...raw.headers.entries()];
    const rawSetCookie = raw.headers.getSetCookie();
    const rawBody = await raw.clone().json();
    expect(rawSetCookie).toHaveLength(1);
    const before = r.getRates.mock.calls.length;
    const decorated = await decorateProductResponse(raw, { rateService: r.service });
    expect(r.getRates.mock.calls.length - before).toBe(1);
    expect(decorated.status).toBe(201);
    expect([...decorated.headers.entries()]).toEqual(rawHeaders);
    expect(decorated.headers.getSetCookie()).toEqual(rawSetCookie);
    const body = await decorated.json();
    expect(Object.keys(body)).toEqual(['data']);
    const { valuation, ...rest } = body.data;
    expect(rest).toEqual(rawBody.data);
    expect(Object.keys(body.data)).toEqual([...Object.keys(rawBody.data), 'valuation']);
    expect(Object.keys(valuation)).toEqual(VALUATION_KEYS);
  });

  it('every successful product response is decorated with exactly one getRates(): create, get, list (once for all items), patch, correct, delete', async () => {
    const r = rig('six');
    const { cookie, product } = await created(r);
    await created(r, productBody({ name: 'Frijol' }), cookie);
    await created(r, productBody({ name: 'Aceite', acquisition: acquisition({ purchaseCurrency: 'EUR', rateSnapshot: { cupPerUnit: '800.00' } }) }), cookie);
    const counted = async (action: ProductAction, id: string | null, body?: unknown) => {
      const before = r.getRates.mock.calls.length;
      const response = await call(r, action, id, body, cookie);
      return { response, calls: r.getRates.mock.calls.length - before, body: await response.clone().json() };
    };
    const list = await counted('list', null);
    expect(list.calls).toBe(1);
    expect(list.body.data).toHaveLength(3);
    expect(list.body.meta).toEqual({ limit: 50, nextCursor: null });
    for (const item of list.body.data) expect(Object.keys(item.valuation)).toEqual(VALUATION_KEYS);
    const usd = list.body.data.filter((item: { valuation: { current: { rates: { code: string }[] } } }) => item.valuation.current.rates[0]?.code === 'USD');
    expect(new Set(usd.map((item: { valuation: { current: { rates: unknown } } }) => JSON.stringify(item.valuation.current.rates))).size).toBe(1); // one rate generation
    for (const [action, body, status] of [['get', undefined, 200], ['patch', { name: 'Arroz 2' }, 200], ['correct', { reason: 'fix', acquisition: acquisition() }, 200], ['delete', undefined, 200]] as const) {
      const result = await counted(action, product.id, body);
      expect(result.response.status, action).toBe(status);
      expect(result.calls, action).toBe(1);
      expect(result.body.data.valuation, action).toBeDefined();
    }
  });

  it('a soft-deleted product that the API returns (DELETE, then GET by id) is decorated; the list still omits it', async () => {
    const r = rig('soft-delete');
    const { cookie, product } = await created(r);
    const deleted = (await (await call(r, 'delete', product.id, undefined, cookie)).json()).data;
    expect(deleted.deletedAt).not.toBeNull();
    expect(deleted.valuation.current.status).toBe('OK');
    const read = await call(r, 'get', product.id, undefined, cookie);
    expect(read.status).toBe(200);
    expect((await read.json()).data).toMatchObject({ deletedAt: deleted.deletedAt, valuation: deleted.valuation });
    expect((await (await call(r, 'list', null, undefined, cookie)).json()).data).toEqual([]);
  });

  it('missing and foreign products keep their 404 unchanged with ZERO getRates() calls; so do other errors and 2xx non-product bodies', async () => {
    const r = rig('isolation');
    const { cookie, product } = await created(r);
    const stranger = cookieOf(await call(r, 'list', null));
    const before = r.getRates.mock.calls.length;
    for (const [action, id, body, who] of [
      ['get', MISSING_ID, undefined, cookie], ['get', product.id, undefined, stranger], ['patch', product.id, { name: 'x' }, stranger],
      ['delete', product.id, undefined, stranger], ['correct', product.id, { reason: 'x', acquisition: acquisition() }, stranger],
    ] as const) {
      const raw = await undecorated(r, action, id, body, who);
      expect(raw.status, action).toBe(404);
      expect(await decorateProductResponse(raw, { rateService: r.service }), action).toBe(raw); // the same object, untouched
    }
    const invalid = await undecorated(r, 'create', null, { name: '' }, cookie);
    expect(invalid.status).toBe(400);
    expect(await decorateProductResponse(invalid, { rateService: r.service })).toBe(invalid);
    const plain = new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    expect(await decorateProductResponse(plain, { rateService: r.service })).toBe(plain);
    const text = new Response('not json', { status: 200 });
    expect(await decorateProductResponse(text, { rateService: r.service })).toBe(text);
    const notAllowed = productsMethodNotAllowed('GET, POST');
    expect(await decorateProductResponse(notAllowed, { rateService: r.service })).toBe(notAllowed);
    expect(r.getRates.mock.calls.length).toBe(before);
  });
});

describe('Routes and the default rate service (authorization RateService lifetime)', () => {
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const composeCalls = (): number => vi.mocked(ratesHttp.composeRateService).mock.calls.length;

  it('routes decorate through ONE process default, recomposed only when the managed connection or the provider kind changes', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('TRUST_PROXY', 'false');
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const start = composeCalls();
    const body = productBody({ acquisition: acquisition({ purchasedAt: '2020-01-10' }) });
    const createdResponse = await collectionRoute.POST(request('POST', '/api/products', body));
    expect(createdResponse.status).toBe(201);
    const cookie = cookieOf(createdResponse);
    const product = (await createdResponse.json()).data;
    expect(product.valuation.current.rates[0]).toMatchObject({ code: 'USD', isMock: true });
    const read = await itemRoute.GET(request('GET', `/api/products/${product.id}`, undefined, cookie), params(product.id));
    const listed = await collectionRoute.GET(request('GET', '/api/products', undefined, cookie));
    expect((await read.json()).data.valuation).toBeDefined();
    expect((await listed.json()).data[0].valuation).toBeDefined();
    expect(composeCalls() - start).toBe(1); // one default for three requests, never per request or per product

    closeDatabase(); // the managed connection is reopened on the next request: the default is recomposed once
    await itemRoute.GET(request('GET', `/api/products/${product.id}`, undefined, cookie), params(product.id));
    await itemRoute.GET(request('GET', `/api/products/${product.id}`, undefined, cookie), params(product.id));
    expect(composeCalls() - start).toBe(2);

    vi.stubEnv('RATE_PROVIDER', 'manual'); // the provider kind changes: recomposed once more
    const manual = await itemRoute.GET(request('GET', `/api/products/${product.id}`, undefined, cookie), params(product.id));
    expect(composeCalls() - start).toBe(3);
    expect((await manual.json()).data.valuation.current.rates[0]).toMatchObject({ code: 'USD' }); // manual: last-known snapshot or UNAVAILABLE

    const missing = await itemRoute.GET(request('GET', `/api/products/${MISSING_ID}`, undefined, cookie), params(MISSING_ID));
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe('NOT_FOUND');
    const corrected = await correctionsRoute.POST(request('POST', `/api/products/${product.id}/corrections`, { reason: 'fix', acquisition: acquisition({ purchasedAt: '2020-01-11' }) }, cookie), params(product.id));
    expect((await corrected.json()).data.valuation.historical.version).toBe(2);
    expect(composeCalls() - start).toBe(3);
  });

  it('an injected rate service wins over the process default (the default is never composed for it)', async () => {
    const r = rig('injected');
    const start = composeCalls();
    const { product } = await created(r);
    expect(product.valuation.current.rates[0].source).toBe('mock');
    expect(composeCalls()).toBe(start);
    expect(r.getRates).toHaveBeenCalledTimes(1);
  });

  it('reading one product also gives the public rates, from the same rate set; no other answer changes', async () => {
    const r = rig('public-rates');
    const { cookie, product } = await created(r);
    const before = r.getRates.mock.calls.length;
    const response = await decorateProductResponse(await undecorated(r, 'get', product.id, undefined, cookie), { rateService: r.service, withPublicRates: true });
    expect(r.getRates.mock.calls.length - before).toBe(1);
    const body = await response.json();
    const site = await (await ratesHttp.handleRatesRequest({ service: r.service, clock: r.rateClock })).json();
    expect(body.meta).toEqual({ rates: site.data.rates });
    expect(body.meta.rates.map((x: { code: string }) => x.code)).toEqual(['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']);
    expect(body.data).toEqual((await (await call(r, 'get', product.id, undefined, cookie)).json()).data);
    const hiding: RateService = { ...r.service, getRates: async () => (await r.service.getRates()).map((rate) => (rate.code === 'USD' ? { ...rate, hidden: true } : rate)) };
    const hidden = await (await decorateProductResponse(await undecorated(r, 'get', product.id, undefined, cookie), { rateService: hiding, withPublicRates: true })).json();
    expect(hidden.meta.rates.map((x: { code: string }) => x.code)).not.toContain('USD');
    expect(hidden.data.valuation.current.status).toBe('OK'); // a hidden currency still values its products
    const route = readFileSync(join(root, 'src/app/api/products/[id]/route.ts'), 'utf8');
    expect(route.match(/withPublicRates/g)).toHaveLength(1);
    expect(route).toMatch(/GET = [^\n]*withPublicRates: true/);
  });

  it('405 responses of every product route pass through undecorated', async () => {
    for (const [route, method] of [[collectionRoute, 'PUT'], [itemRoute, 'POST'], [correctionsRoute, 'GET']] as const) {
      const response = (route as unknown as Record<string, () => Response>)[method]();
      expect(response.status).toBe(405);
      expect(await response.text()).not.toContain('valuation');
    }
  });
});

describe('Boundaries (ARC-CALC-6, ARC-COST-4)', () => {
  it('valuation-service imports the calculator only through the public facade and holds no SQL; no src module deep-imports calc', () => {
    const text = readFileSync(join(root, 'src/server/inventory/valuation-service.ts'), 'utf8');
    const specifiers = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]).sort();
    expect(specifiers).toEqual(['../../domain/calc', '../config', '../db', '../log', '../metrics/counters', '../rates/http', '../rates/service']);
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/\bSELECT\b|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|PRAGMA|node:sqlite|createInventoryRepository/);
    const src = join(root, 'src');
    const outside = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
      .map((entry) => relative(src, join(entry.parentPath, entry.name)).split('\\').join('/'))
      .filter((file) => !file.startsWith('domain/calc/'));
    for (const file of outside) {
      for (const [, spec] of readFileSync(join(src, file), 'utf8').matchAll(/from\s+'([^']+)'/g)) expect(spec, file).not.toMatch(/(^|\/)calc\/./);
    }
  });
});

describe('Regressions (Content-Length non-product passthrough)', () => {
  const utf8 = (text: string): number => new TextEncoder().encode(text).byteLength;

  /** The response re-issued with the same status, body and headers plus an explicit, correct Content-Length. */
  async function withContentLength(raw: Response): Promise<{ response: Response; original: number }> {
    const text = await raw.text();
    const headers = new Headers(raw.headers);
    headers.set('Content-Length', String(utf8(text)));
    return { response: new Response(text, { status: raw.status, statusText: raw.statusText, headers }), original: utf8(text) };
  }

  it('F-001: an existing Content-Length stays, updated to the UTF-8 byte length of the decorated body (not the stale value, not String.length)', async () => {
    const r = rig('r1-content-length');
    const raw = await undecorated(r, 'create', null, productBody({ name: 'Café “Ñandú” 🍚', notes: 'año — 日本' })); // multi-byte UTF-8
    const rawSetCookie = raw.headers.getSetCookie();
    const { response, original } = await withContentLength(raw);
    const otherHeaders = [...response.headers.entries()].filter(([name]) => name !== 'content-length');
    const decorated = await decorateProductResponse(response, { rateService: r.service });
    const body = await decorated.clone().text();
    expect(JSON.parse(body).data.valuation).toBeDefined();
    expect(decorated.headers.has('content-length')).toBe(true);
    expect(Number(decorated.headers.get('content-length'))).toBe(utf8(body));
    expect(Number(decorated.headers.get('content-length'))).not.toBe(original);
    expect(utf8(body)).not.toBe(body.length); // the fixture really distinguishes bytes from UTF-16 code units
    expect([...decorated.headers.entries()].filter(([name]) => name !== 'content-length')).toEqual(otherHeaders);
    expect(decorated.headers.getSetCookie()).toEqual(rawSetCookie);
    expect(decorated.status).toBe(201);
    expect(r.getRates).toHaveBeenCalledTimes(1);
  });

  it('F-001: a list with Content-Length and two Set-Cookie fields keeps both cookies and a correct length; without Content-Length none is added', async () => {
    const r = rig('r1-list-length');
    const { cookie } = await created(r);
    const raw = await undecorated(r, 'list', null, undefined, cookie);
    const text = await raw.text();
    const headers = new Headers(raw.headers);
    headers.append('Set-Cookie', 'a=1; Path=/');
    headers.append('Set-Cookie', 'b=2; Path=/');
    headers.set('Content-Length', String(utf8(text)));
    const decorated = await decorateProductResponse(new Response(text, { status: 200, headers }), { rateService: r.service });
    expect(decorated.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    expect(Number(decorated.headers.get('content-length'))).toBe(utf8(await decorated.clone().text()));

    const plain = await undecorated(r, 'list', null, undefined, cookie);
    expect(plain.headers.has('content-length')).toBe(false);
    expect((await decorateProductResponse(plain, { rateService: r.service })).headers.has('content-length')).toBe(false);
  });

  it('F-002: successful bodies that are not full product representations pass through unchanged with zero getRates()', async () => {
    const r = rig('r1-non-product');
    const { product } = await created(r);
    const valid = { ...product };
    delete valid.valuation;
    const bodies: unknown[] = [
      { data: { acquisition: null } },
      { data: { ...valid, acquisition: null } },
      { data: { name: 'x' } },
      { data: { ...valid, acquisition: undefined } },
      { data: { ...valid, acquisition: 'USD' } },
      { data: { ...valid, acquisition: 7 } },
      { data: { ...valid, acquisition: [] } },
      { data: { ...valid, additionalCosts: null } },
      { data: { ...valid, acquisition: { ...valid.acquisition, rateSnapshot: 'x' } } },
      { data: [valid, { acquisition: null }] },
      { data: null },
    ];
    const before = r.getRates.mock.calls.length;
    for (const body of bodies) {
      const text = JSON.stringify(body);
      const original = new Response(text, { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'sc=1; Path=/' } });
      const result = await decorateProductResponse(original, { rateService: r.service, log: (line) => r.logs.push(line) });
      expect(result, text).toBe(original); // same object: status, statusText, headers, cookies and body untouched
      expect(await result.text(), text).toBe(text);
      // Without an injected service the default is never composed or used (it would fail on the unset DATA_DIR database).
      const again = new Response(text, { status: 200 });
      expect(await decorateProductResponse(again), text).toBe(again);
    }
    expect(r.getRates.mock.calls.length).toBe(before);
    expect(r.logs).toEqual([]);
  });

  it('F-002: the tightened guard still decorates a real product and a real list (empty list included) with exactly one getRates()', async () => {
    const r = rig('r1-still-decorates');
    const { cookie, product } = await created(r);
    await created(r, productBody({ name: 'Frijol', additionalCosts: [{ label: 'Flete', amount: '5', currency: 'CUP', basis: 'PER_LOT' }] }), cookie);
    for (const [action, id] of [['get', product.id], ['list', null]] as const) {
      const before = r.getRates.mock.calls.length;
      const body = await (await call(r, action, id, undefined, cookie)).json();
      expect(r.getRates.mock.calls.length - before, action).toBe(1);
      for (const item of Array.isArray(body.data) ? body.data : [body.data]) expect(item.valuation.current.status, action).toBe('OK');
    }
    const stranger = cookieOf(await undecorated(r, 'list', null));
    const before = r.getRates.mock.calls.length;
    const empty = await (await call(r, 'list', null, undefined, stranger)).json();
    expect(empty.data).toEqual([]);
    expect(r.getRates.mock.calls.length - before).toBe(1); // accepted behavior for an empty collection, unchanged
  });

  it('F-002: a real product whose valuation fails still gets the accepted sanitized 503/500 (no broadened passthrough)', async () => {
    const r = rig('r1-still-fails');
    const { cookie, product } = await created(r);
    const failing: RateService = { ...r.service, getRates: () => Promise.reject(new DatabaseError('OPEN_FAILED', 'x')) };
    const response = await decorateProductResponse(await undecorated(r, 'get', product.id, undefined, cookie), { rateService: failing, log: () => {} });
    expect(response.status).toBe(503);
    const forged = { ...product, marginMode: 'MARGIN_ON_PRICE', marginPercent: '100' };
    delete forged.valuation;
    const invariant = await decorateProductResponse(new Response(JSON.stringify({ data: forged }), { status: 200, headers: { 'X-Request-Id': 'req_x' } }), { rateService: r.service, log: () => {} });
    expect(invariant.status).toBe(500);
  });
});

describe('Regressions (complete ARC-ENT-11 rateSnapshot at the eligibility guard)', () => {
  /** A real product representation (USD purchase, complete user snapshot) without its valuation block. */
  async function stored(r: Rig) {
    const { cookie, product } = await created(r);
    const valid = { ...product };
    delete valid.valuation;
    return { cookie, valid };
  }

  it('an incomplete or mistyped non-null rateSnapshot is not a product: unchanged Response, zero getRates(), no default service', async () => {
    const r = rig('r2-snapshot-shape');
    const { valid } = await stored(r);
    expect(valid.acquisition.rateSnapshot).toEqual({ cupPerUnit: '710.00', source: 'user', isMock: false });
    const withSnapshot = (rateSnapshot: unknown) => ({ ...valid, acquisition: { ...valid.acquisition, rateSnapshot } });
    const snapshots: unknown[] = [
      { cupPerUnit: '710' }, // the reviewed counterexample
      { cupPerUnit: '710.00', isMock: false }, // source missing
      { cupPerUnit: '710.00', source: 'user' }, // isMock missing
      { cupPerUnit: '710.00', source: null, isMock: false },
      { cupPerUnit: '710.00', source: 123, isMock: false },
      { cupPerUnit: '710.00', source: 'user', isMock: 'false' },
      { cupPerUnit: '710.00', source: 'user', isMock: null },
      { cupPerUnit: 710, source: 'user', isMock: false },
      { source: 'user', isMock: false }, // cupPerUnit missing
    ];
    const bodies: unknown[] = [...snapshots.map((s) => ({ data: withSnapshot(s) })), { data: [valid, withSnapshot({ cupPerUnit: '710' })], meta: {} }];
    const before = r.getRates.mock.calls.length;
    const composed = vi.mocked(ratesHttp.composeRateService).mock.calls.length;
    for (const body of bodies) {
      const text = JSON.stringify(body);
      const original = new Response(text, { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json', 'Content-Length': String(new TextEncoder().encode(text).byteLength), 'Set-Cookie': 'sc=1; Path=/' } });
      const result = await decorateProductResponse(original, { rateService: r.service, log: (line) => r.logs.push(line) });
      expect(result, text).toBe(original); // same object: status, statusText, headers, cookies and body untouched
      expect(await result.text(), text).toBe(text);
      const again = new Response(text, { status: 200 });
      expect(await decorateProductResponse(again), text).toBe(again); // default service never composed or used
    }
    expect(r.getRates.mock.calls.length).toBe(before);
    expect(vi.mocked(ratesHttp.composeRateService).mock.calls.length).toBe(composed);
    expect(r.logs).toEqual([]);
  });

  it('a complete snapshot and a null snapshot still decorate with exactly one getRates(); the snapshot is kept exactly', async () => {
    const r = rig('r2-lawful-snapshots');
    const { cookie, valid } = await stored(r);
    const complete = await decorateProductResponse(new Response(JSON.stringify({ data: valid }), { status: 200 }), { rateService: r.service });
    const before = r.getRates.mock.calls.length;
    const again = await decorateProductResponse(new Response(JSON.stringify({ data: valid }), { status: 200 }), { rateService: r.service });
    expect(r.getRates.mock.calls.length - before).toBe(1);
    for (const response of [complete, again]) {
      const { historical, current } = await valuationOfBody(response);
      expect(historical.rateSnapshot).toEqual({ cupPerUnit: '710.00', source: 'user', isMock: false });
      expect(historical.historicalBasisCup).toBe('71000');
      expect(current.status).toBe('OK');
    }

    const nullBody = productBody({ name: 'Sin tasa' });
    delete (nullBody['acquisition'] as Record<string, unknown>)['rateSnapshot'];
    const beforeNull = r.getRates.mock.calls.length;
    const { product } = await created(r, nullBody, cookie);
    expect(r.getRates.mock.calls.length - beforeNull).toBe(1);
    expect(product.valuation.historical).toMatchObject({ rateSnapshot: null, historicalBasisCup: null });
    expect(product.valuation.current).toMatchObject({ status: 'OK', comparison: { status: 'UNAVAILABLE' } });

    const beforeList = r.getRates.mock.calls.length;
    const list = await (await call(r, 'list', null, undefined, cookie)).json();
    expect(r.getRates.mock.calls.length - beforeList).toBe(1);
    expect(list.data).toHaveLength(2);
    for (const item of list.data) expect(item.valuation.current.status).toBe('OK');
  });
});
