/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleProductRequest, type ProductAction, type ProductHttpOptions } from '../../src/server/inventory/http';
import { readReference, REFERENCE_TTL_MS, referenceOf, verifiedSnapshot, type OfferedRate } from '../../src/server/rates/reference';
import { handleRatesRequest } from '../../src/server/rates/http';
import { installMigratedTemplate, newSessionEnv, query, seededIds } from '../identity/support';

/** Milestone 3: the origin of a purchase rate is what the server verified, and never what the browser says or what the figure suggests. */

installMigratedTemplate();
const SECRET = 'test-only-not-a-secret-0123456789abcdef';
afterEach(() => vi.unstubAllEnvs());

/** T0 of the fake clock is 2030-01-15T12:00Z, 07:00 in Havana. */
const NOW = new Date('2030-01-15T12:00:00.000Z');
const OBSERVED = '2030-01-15T11:00:00.000Z';
const ELTOQUE: OfferedRate = { code: 'USD', cupPerUnit: '500.50', source: 'eltoque', isMock: false, observedAt: OBSERVED };
const issue = (rate: OfferedRate = ELTOQUE, now = NOW): string => referenceOf(rate, { now, secret: SECRET }) as string;

describe('the reference of a rate', () => {
  it('says exactly what the server signed, for a day', () => {
    expect(readReference(issue(), { now: NOW, secret: SECRET })).toEqual(ELTOQUE);
    expect(readReference(issue(), { now: new Date(NOW.getTime() + REFERENCE_TTL_MS), secret: SECRET })).toEqual(ELTOQUE);
    expect(readReference(issue(), { now: new Date(NOW.getTime() + REFERENCE_TTL_MS + 1), secret: SECRET })).toBeNull();
    expect(readReference(issue(), { now: new Date(NOW.getTime() - 1), secret: SECRET })).toBeNull();
  });

  it('is nothing when it was changed, forged, cut or signed by another secret', () => {
    const [payload, signature] = issue().split('.') as [string, string];
    const other = Buffer.from(JSON.stringify({ ...ELTOQUE, cupPerUnit: '1', issuedAt: NOW.getTime() })).toString('base64url');
    for (const bad of ['', 'x', payload, `${other}.${signature}`, `${payload}.${'A'.repeat(43)}`, `${payload}.${signature}=`, 'a'.repeat(2000), `${payload}.${signature}.x`]) {
      expect(readReference(bad, { now: NOW, secret: SECRET }), bad.slice(0, 40)).toBeNull();
    }
    expect(readReference(issue(), { now: NOW, secret: `${SECRET}x` })).toBeNull();
  });

  it('is never given for a rate whose origin is unknown', () => {
    for (const source of ['unknown', 'user', 'personal', 'other']) expect(referenceOf({ ...ELTOQUE, source }, { now: NOW, secret: SECRET })).toBeNull();
  });

  it('proves the origin only of its own currency, exact value and a purchase of that day or later', () => {
    const purchase = { reference: issue(), currency: 'USD', cupPerUnit: '500.50', purchasedAt: '2030-01-15' };
    const verify = (change: Partial<typeof purchase>) => verifiedSnapshot({ ...purchase, ...change }, { now: NOW, secret: SECRET });
    expect(verify({})).toEqual({ cupPerUnit: '500.50', source: 'eltoque', isMock: false, observedAt: OBSERVED });
    expect(verify({ purchasedAt: '2030-01-16' })).not.toBeNull(); // an older rate that the reader took
    expect(verify({ purchasedAt: '2030-01-14' })).toBeNull();
    expect(verify({ currency: 'EUR' })).toBeNull();
    expect(verify({ cupPerUnit: '500.5' })).toBeNull();
    // 03:00 UTC is still the day before in Cuba.
    expect(verify({ reference: issue({ ...ELTOQUE, observedAt: '2030-01-15T03:00:00.000Z' }), purchasedAt: '2030-01-14' })).not.toBeNull();
  });
});

function setup(seed = 'provenance') {
  vi.stubEnv('COOKIE_SECRET', SECRET);
  const env = newSessionEnv(seed);
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => undefined };
  const call = async (action: ProductAction, id: string | null, cookie: string | null, body?: unknown) => {
    const headers: Record<string, string> = { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json', ...(cookie === null ? {} : { cookie }) };
    const method = action === 'get' || action === 'list' ? 'GET' : 'POST';
    const response = await handleProductRequest(action, new Request('http://localhost:3000/api/products', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), id, options);
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? cookie, body: (await response.json()) as never as { data: { id: string; acquisition: { id: string; version: number; rateSnapshot: unknown } }; error?: { details?: { fields: { path: string; code: string }[] } } } };
  };
  const acquisition = (rateSnapshot: unknown, more: Record<string, unknown> = {}) => ({ purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2030-01-15', rateSnapshot, ...more });
  const create = (rateSnapshot: unknown, cookie: string | null = null) => call('create', null, cookie, { name: 'Café', quantityOnHand: 1, marginPercent: '30', acquisition: acquisition(rateSnapshot) });
  const stored = () => query(env.dbPath, 'SELECT version, rate_snapshot_cup_per_unit AS rate, rate_snapshot_source AS source, rate_snapshot_is_mock AS mock, rate_snapshot_observed_at AS observed FROM product_acquisition_versions ORDER BY version, created_at');
  return { env, options, call, acquisition, create, stored };
}

describe('a purchase records the origin that was verified', () => {
  it.each([
    ['elTOQUE', ELTOQUE],
    ['a manual rate of the site', { ...ELTOQUE, source: 'manual' }],
    ['a simulated elTOQUE', { ...ELTOQUE, isMock: true }],
    ['test data', { ...ELTOQUE, source: 'mock', isMock: true }],
  ])('%s, with its date', async (_name, rate) => {
    const { create, stored } = setup();
    const { status, body } = await create({ cupPerUnit: rate.cupPerUnit, reference: issue(rate) });
    expect(status).toBe(201);
    expect(body.data.acquisition.rateSnapshot).toEqual({ cupPerUnit: '500.50', source: rate.source, isMock: rate.isMock, observedAt: OBSERVED });
    expect(stored()).toEqual([{ version: 1, rate: '500.50', source: rate.source, mock: rate.isMock ? 1 : 0, observed: OBSERVED }]);
  });

  it('a personal rate is personal, also with the very figure of the site; without any claim the origin is unknown', async () => {
    const { create } = setup();
    expect((await create({ cupPerUnit: '500.50', personal: true })).body.data.acquisition.rateSnapshot).toEqual({ cupPerUnit: '500.50', source: 'personal', isMock: false });
    expect((await create({ cupPerUnit: '500.50' })).body.data.acquisition.rateSnapshot).toEqual({ cupPerUnit: '500.50', source: 'user', isMock: false });
  });

  it.each([
    ['a changed value', { cupPerUnit: '501', reference: issue() }],
    ['another currency', { cupPerUnit: '500.50', reference: issue({ ...ELTOQUE, code: 'EUR' }) }],
    ['a rate later than the purchase', { cupPerUnit: '500.50', reference: issue({ ...ELTOQUE, observedAt: '2030-01-16T12:00:00.000Z' }) }],
    ['an expired reference', { cupPerUnit: '500.50', reference: issue(ELTOQUE, new Date(NOW.getTime() - REFERENCE_TTL_MS - 1)) }],
    ['a forged reference', { cupPerUnit: '500.50', reference: 'eyJ.x' }],
    ['a version that is not of this product', { cupPerUnit: '500.50', recordedIn: '00000000-0000-4000-8000-000000000000' }],
  ])('%s leaves it unknown: the purchase is saved and claims nothing', async (_name, snapshot) => {
    const { create } = setup();
    const { status, body } = await create(snapshot);
    expect(status).toBe(201);
    expect(body.data.acquisition.rateSnapshot).toEqual({ cupPerUnit: snapshot.cupPerUnit, source: 'user', isMock: false });
  });

  it('the origin itself is never taken from the body, and two claims at once are refused', async () => {
    const { create, stored } = setup();
    const fields = async (snapshot: unknown) => (await create(snapshot)).body.error?.details?.fields.map(({ path, code }) => [path, code]);
    expect(await fields({ cupPerUnit: '1', source: 'eltoque', observedAt: OBSERVED })).toEqual([['acquisition.rateSnapshot.source', 'UNKNOWN_FIELD'], ['acquisition.rateSnapshot.observedAt', 'UNKNOWN_FIELD']]);
    expect(await fields({ cupPerUnit: '1', reference: issue(), personal: true })).toEqual([['acquisition.rateSnapshot', 'INVALID_FORMAT']]);
    expect(await fields({ cupPerUnit: '1', personal: false })).toEqual([['acquisition.rateSnapshot.personal', 'INVALID_TYPE']]);
    expect(await fields({ cupPerUnit: '1', reference: 5 })).toEqual([['acquisition.rateSnapshot.reference', 'INVALID_TYPE']]);
    expect(await fields({ cupPerUnit: '1', reference: 'x'.repeat(1025) })).toEqual([['acquisition.rateSnapshot.reference', 'TOO_LONG']]);
    expect(stored()).toEqual([]);
  });
});

describe('every correction keeps its own rate and origin', () => {
  it('a kept rate keeps its origin, a changed one has its own, and the earlier versions do not move', async () => {
    const { create, call, acquisition, stored } = setup();
    const first = await create({ cupPerUnit: '500.50', reference: issue() });
    const { id, acquisition: v1 } = first.body.data;
    const correct = async (rateSnapshot: unknown, more = {}) => (await call('correct', id, first.cookie, { reason: 'factura', acquisition: acquisition(rateSnapshot, more) })).body.data.acquisition;
    const kept = await correct({ cupPerUnit: '500.50', recordedIn: v1.id }, { quantityPurchased: 3 });
    expect(kept.rateSnapshot).toEqual(v1.rateSnapshot);
    expect((await correct({ cupPerUnit: '480', personal: true })).rateSnapshot).toEqual({ cupPerUnit: '480', source: 'personal', isMock: false });
    // Naming a version does not prove another value or another date.
    expect((await correct({ cupPerUnit: '480', recordedIn: v1.id })).rateSnapshot).toEqual({ cupPerUnit: '480', source: 'user', isMock: false });
    expect((await correct({ cupPerUnit: '500.50', recordedIn: v1.id }, { purchasedAt: '2030-01-16' })).rateSnapshot).toEqual({ cupPerUnit: '500.50', source: 'user', isMock: false });
    expect(stored().map((row) => [row['version'], row['rate'], row['source'], row['observed']])).toEqual([
      [1, '500.50', 'eltoque', OBSERVED],
      [2, '500.50', 'eltoque', OBSERVED],
      [3, '480', 'personal', null],
      [4, '480', 'user', null],
      [5, '500.50', 'user', null],
    ]);
  });

  it('the version of another visitor proves nothing and is not told apart from a missing one', async () => {
    const { create, call, acquisition } = setup();
    const theirs = await create({ cupPerUnit: '500.50', reference: issue() });
    const mine = await create({ cupPerUnit: '7', personal: true });
    const { body } = await call('correct', mine.body.data.id, mine.cookie, { reason: 'x', acquisition: acquisition({ cupPerUnit: '500.50', recordedIn: theirs.body.data.acquisition.id }) });
    expect(body.data.acquisition.rateSnapshot).toEqual({ cupPerUnit: '500.50', source: 'user', isMock: false });
  });
});

describe('the rates that a page gets', () => {
  const rate = (code: string, more = {}) => ({ code, cupPerUnit: '500.50', status: 'FRESH', ageSeconds: 1, freshness: 'FRESH', observedAt: OBSERVED, source: 'eltoque', isMock: false, isFallback: false, ...more });
  const rates = async (withReferences: boolean) => {
    vi.stubEnv('COOKIE_SECRET', SECRET);
    const service = { getRates: async () => [rate('USD'), rate('EUR', { status: 'EXPIRED' }), rate('MLC', { source: 'unknown', unverified: true }), rate('CAD', { hidden: true })], lastRefresh: () => null } as never;
    const body = (await (await handleRatesRequest({ service, clock: { now: () => NOW }, withReferences })).json()) as { data: { rates: { code: string; reference?: string }[] } };
    return Object.fromEntries(body.data.rates.map(({ code, reference }) => [code, reference]));
  };

  it('have a reference only when they can be used and their origin is known; hidden ones never leave; the public API is as before', async () => {
    const given = await rates(true);
    expect(Object.keys(given)).toEqual(['USD', 'EUR', 'MLC']);
    expect(readReference(given['USD'] as string, { now: NOW, secret: SECRET })).toEqual(ELTOQUE);
    expect([given['EUR'], given['MLC']]).toEqual([undefined, undefined]);
    expect(Object.values(await rates(false))).toEqual([undefined, undefined, undefined]);
  });
});
