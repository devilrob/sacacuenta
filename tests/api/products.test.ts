/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as correctionsRoute from '../../src/app/api/products/[id]/corrections/route';
import * as itemRoute from '../../src/app/api/products/[id]/route';
import * as collectionRoute from '../../src/app/api/products/route';
import { ACQUISITION_BASIS_FIELDS } from '../../src/domain/inventory/mutations';
import { BUSY_TIMEOUT_MS, migrationExecutor } from '../../src/server/db/connection';
import { MAX_BODY_BYTES, handleProductRequest, type ProductAction, type ProductHttpOptions } from '../../src/server/inventory/http';
import { T0, UUID_V4, installMigratedTemplate, newMigratedDataDir, newSessionEnv, query, seededIds, type SessionEnv } from '../identity/support';

/**
 * Product API: the six endpoints end to end over the real composition (`src/server/inventory/http.ts`), the real
 * Session integration and CSRF check, the accepted inventory repository and a real migrated SQLite database
 * (template copy). Only the session identity service (fake clock, seeded ids), the inventory clock/ids and the request id
 * are injected, as the composition allows. Contracts: ARC-API-2/3/4/5/6/7/8/9/10, ARC-ID-6/7, ARC-SEC-5/7/8,
 * ARC-NUM-3/8, ARC-ENT-8/9/10, ARC-COST-3/6/8; out of scope and asserted absent: valuation and history.
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const ORIGIN = 'http://localhost:3000';
const TODAY = '2030-01-15'; // UTC date of T0 (2030-01-15T12:00:00.000Z)
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const FIXED_ID = 'req_00000000000000000000000000000000';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';

interface Harness {
  readonly env: SessionEnv;
  readonly options: ProductHttpOptions;
  readonly logs: string[];
}

function harness(seed = 'products'): Harness {
  const env = newSessionEnv(seed);
  const logs: string[] = [];
  const options: ProductHttpOptions = {
    identity: env.identity,
    clock: env.clock,
    ids: seededIds(`${seed}:inventory`),
    dataDir: env.dir,
    trustProxy: false,
    databaseHealthy: () => true,
    log: (line) => logs.push(line),
  };
  return { env, options, logs };
}

interface RequestSpec {
  readonly body?: string | ReadableStream<Uint8Array<ArrayBuffer>> | Uint8Array<ArrayBuffer>;
  readonly cookie?: string;
  /** `undefined`: same origin on mutations, none on reads; `null`: no Origin header. */
  readonly origin?: string | null;
  /** `undefined`: `application/json` when there is a body; `null`: no Content-Type header. */
  readonly contentType?: string | null;
  readonly headers?: Record<string, string>;
}

function request(method: string, path: string, spec: RequestSpec = {}): Request {
  const headers: Record<string, string> = { host: 'localhost:3000' };
  const origin = spec.origin === undefined ? (method === 'GET' ? null : ORIGIN) : spec.origin;
  if (origin !== null) headers['origin'] = origin;
  if (spec.body !== undefined) {
    const type = spec.contentType === undefined ? 'application/json' : spec.contentType;
    if (type !== null) headers['content-type'] = type;
  }
  if (spec.cookie !== undefined) headers['cookie'] = spec.cookie;
  Object.assign(headers, spec.headers);
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (spec.body !== undefined) {
    init.body = spec.body;
    if (spec.body instanceof ReadableStream) init.duplex = 'half';
  }
  return new Request(`${ORIGIN}${path}`, init);
}

const METHOD: Record<ProductAction, string> = { list: 'GET', overview: 'GET', create: 'POST', get: 'GET', patch: 'PATCH', delete: 'DELETE', correct: 'POST', purchases: 'GET', purchase: 'POST', purchasePreview: 'POST' };

function pathOf(action: ProductAction, id: string | null): string {
  if (action === 'list' || action === 'create') return '/api/products';
  if (action === 'purchases' || action === 'purchase') return `/api/products/${id}/purchases`;
  if (action === 'purchasePreview') return `/api/products/${id}/purchases/preview`;
  return action === 'correct' ? `/api/products/${id}/corrections` : `/api/products/${id}`;
}

async function call(h: Harness, action: ProductAction, id: string | null, spec: RequestSpec = {}, extra: Partial<ProductHttpOptions> = {}): Promise<Response> {
  return handleProductRequest(action, request(METHOD[action], pathOf(action, id), spec), id, { ...h.options, ...extra });
}

const json = (value: unknown): string => JSON.stringify(value);

/** A copy of `object` without `key` (the field is then absent, not `undefined`). */
function without(object: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(object).filter(([k]) => k !== key));
}

function cookieOf(response: Response): string {
  const header = response.headers.get('set-cookie');
  expect(header, 'a session cookie was issued').not.toBeNull();
  return (header as string).split(';')[0] as string;
}

/** A new anonymous user: its first product request creates the session (ARC-ID-7). */
async function newUser(h: Harness): Promise<string> {
  const response = await call(h, 'list', null);
  expect(response.status).toBe(200);
  return cookieOf(response);
}

function createBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Arroz 1 kg',
    quantityOnHand: 10,
    marginPercent: '30.50',
    acquisition: {
      purchaseAmount: '710.00',
      purchaseCurrency: 'USD',
      amountBasis: 'PER_LOT',
      quantityPurchased: 10,
      purchasedAt: '2030-01-10',
      rateSnapshot: { cupPerUnit: '355.500000' },
    },
    additionalCosts: [{ label: '  Flete ', amount: '5.00', currency: 'CUP', basis: 'PER_LOT' }],
    ...overrides,
  };
}

function correctionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    reason: '  typo in the invoice  ',
    acquisition: {
      purchaseAmount: '720.50',
      purchaseCurrency: 'USD',
      amountBasis: 'PER_LOT',
      quantityPurchased: 10,
      purchasedAt: '2030-01-11',
      rateSnapshot: null,
    },
    ...overrides,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

async function create(h: Harness, cookie: string, overrides: Record<string, unknown> = {}): Promise<Body> {
  const response = await call(h, 'create', null, { cookie, body: json(createBody(overrides)) });
  expect(response.status).toBe(201);
  return (await response.json()).data;
}

function rows(h: Harness, table: string): string {
  return json(query(h.env.dbPath, `SELECT * FROM ${table} ORDER BY id`));
}

function count(h: Harness, table: string): number {
  return Number(query<{ n: number }>(h.env.dbPath, `SELECT count(*) AS n FROM ${table}`)[0]?.n);
}

function snapshot(h: Harness): string {
  return ['users', 'sessions', 'products', 'product_acquisition_versions', 'product_additional_costs'].map((t) => rows(h, t)).join('\n');
}

/** ARC-API-9: no owner id in any response, under any spelling, and not the owner's actual id value either. */
function expectNoOwner(h: Harness, text: string): void {
  expect(text).not.toMatch(/user_?id/i);
  for (const { id } of query<{ id: string }>(h.env.dbPath, 'SELECT id FROM users')) expect(text).not.toContain(id);
}

async function expectError(response: Response, status: number, code: string): Promise<Body> {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  const body = await response.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
  expect(body.error.requestId).toBe(response.headers.get('x-request-id'));
  expect(body.error.requestId).toMatch(REQUEST_ID);
  return body;
}

async function expectFields(response: Response, fields: readonly { path: string; code: string }[]): Promise<void> {
  const body = await expectError(response, 400, 'VALIDATION_FAILED');
  expect(body.error.details.fields.map((f: { path: string; code: string }) => ({ path: f.path, code: f.code }))).toEqual(fields);
}

const PRODUCT_KEYS = [
  'acquisition',
  'additionalCosts',
  'createdAt',
  'deletedAt',
  'id',
  'marginMode',
  'marginPercent',
  'name',
  'notes',
  'quantityOnHand',
  'roundingMode',
  'roundingStep',
  'updatedAt',
];
const ACQUISITION_KEYS = [
  'amountBasis',
  'correctionReason',
  'createdAt',
  'id',
  'purchase',
  'purchaseAmount',
  'purchaseCurrency',
  'purchasedAt',
  'quantityPurchased',
  'rateSnapshot',
  'revision',
  'supersedesId',
  'version',
];
const COST_KEYS = ['amount', 'basis', 'createdAt', 'currency', 'id', 'label', 'removedAt'];

/** The only JSON numbers a product carries are these integers; every decimal is a string (ARC-API-9, ARC-NUM-8). */
function expectNoNumericDecimals(value: unknown, key = ''): void {
  if (typeof value === 'number') expect(['quantityOnHand', 'quantityPurchased', 'version', 'purchase', 'revision', 'limit'], key).toContain(key);
  else if (Array.isArray(value)) value.forEach((item) => expectNoNumericDecimals(item, key));
  else if (typeof value === 'object' && value !== null) for (const [k, v] of Object.entries(value)) expectNoNumericDecimals(v, k);
}

/* ------------------------------------------------------------------------------------------------------------------ */

describe('Create, read, list (ARC-API-2/4/5/9, ARC-NUM-8, ARC-ID-7)', () => {
  it('POST /api/products → 201 with the stored product: decimals verbatim, service defaults, current acquisition v1, no owner id, no-store', async () => {
    const h = harness();
    const response = await call(h, 'create', null, { body: json(createBody()) });
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(response.headers.getSetCookie()).toHaveLength(1); // first contact created the anonymous user (ARC-ID-7)
    const text = await response.text();
    expectNoOwner(h, text);
    const body = JSON.parse(text);
    expect(Object.keys(body)).toEqual(['data']);
    const product = body.data;
    expect(Object.keys(product).sort()).toEqual(PRODUCT_KEYS);
    expect(product.id).toMatch(UUID_V4);
    expect(product).toMatchObject({
      name: 'Arroz 1 kg',
      notes: null,
      quantityOnHand: 10,
      marginMode: 'MARKUP_ON_COST', //
      marginPercent: '30.50',
      roundingMode: 'HALF_UP', //
      roundingStep: '1',
      createdAt: new Date(T0).toISOString(),
      updatedAt: new Date(T0).toISOString(),
      deletedAt: null,
    });
    expect(Object.keys(product.acquisition).sort()).toEqual(ACQUISITION_KEYS);
    expect(product.acquisition).toMatchObject({
      version: 1,
      supersedesId: null,
      purchaseAmount: '710.00',
      purchaseCurrency: 'USD',
      amountBasis: 'PER_LOT',
      quantityPurchased: 10,
      purchasedAt: '2030-01-10',
      rateSnapshot: { cupPerUnit: '355.500000', source: 'user', isMock: false },
      correctionReason: null,
    });
    expect(product.additionalCosts).toHaveLength(1);
    expect(Object.keys(product.additionalCosts[0]).sort()).toEqual(COST_KEYS);
    expect(product.additionalCosts[0]).toMatchObject({ label: 'Flete', amount: '5.00', currency: 'CUP', basis: 'PER_LOT', removedAt: null });
    expectNoNumericDecimals(body);

    // Ownership comes from the session: the stored owner is the only user, whose id never appeared in the response.
    const [owner] = query<{ user_id: string }>(h.env.dbPath, 'SELECT user_id FROM products');
    expect(query<{ id: string }>(h.env.dbPath, 'SELECT id FROM users')).toEqual([{ id: owner?.user_id }]);
    expect(query(h.env.dbPath, 'SELECT purchase_amount, rate_snapshot_cup_per_unit, rate_snapshot_source FROM product_acquisition_versions')).toEqual([
      { purchase_amount: '710.00', rate_snapshot_cup_per_unit: '355.500000', rate_snapshot_source: 'user' },
    ]);
  });

  it('GET /api/products/:id returns the same representation; GET /api/products lists the caller’s live products newest first with ARC-API-9 paging', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const first = await create(h, cookie, { name: 'first' });
    h.env.clock.set(T0 + 1000);
    const second = await create(h, cookie, { name: 'second' });

    const got = await call(h, 'get', first.id, { cookie });
    expect(got.status).toBe(200);
    expect(got.headers.get('cache-control')).toBe('no-store');
    expect(got.headers.getSetCookie()).toEqual([]); // existing session, no renewal needed
    expect((await got.json()).data).toEqual(first);

    const list = await call(h, 'list', null, { cookie });
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('no-store');
    const listText = await list.text();
    expectNoOwner(h, listText);
    const page = JSON.parse(listText);
    expect(Object.keys(page).sort()).toEqual(['data', 'meta']);
    expect(page.data).toEqual([second, first]);
    expect(page.meta).toEqual({ limit: 50, nextCursor: null });
    expectNoNumericDecimals(page);

    const one = await (await call(h, 'list', null, { cookie }, {})).json();
    expect(one.data).toHaveLength(2);
    const paged = await (
      await handleProductRequest('list', request('GET', '/api/products?limit=1', { cookie }), null, h.options)
    ).json();
    expect(paged.data.map((p: Body) => p.name)).toEqual(['second']);
    expect(paged.meta.limit).toBe(1);
    expect(typeof paged.meta.nextCursor).toBe('string');
    const rest = await (
      await handleProductRequest('list', request('GET', `/api/products?limit=1&cursor=${paged.meta.nextCursor}`, { cookie }), null, h.options)
    ).json();
    expect(rest.data.map((p: Body) => p.name)).toEqual(['first']);
    expect(rest.meta.nextCursor).toBeNull();
  });

  it('list query validation: limit 1…100, well-formed and decodable cursor (ARC-API-7/9)', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const list = (search: string): Promise<Response> => handleProductRequest('list', request('GET', `/api/products?${search}`, { cookie }), null, h.options);
    await expectFields(await list('limit=0'), [{ path: 'limit', code: 'INVALID_FORMAT' }]);
    await expectFields(await list('limit=abc'), [{ path: 'limit', code: 'INVALID_FORMAT' }]);
    await expectFields(await list('limit=101'), [{ path: 'limit', code: 'OUT_OF_RANGE' }]);
    await expectFields(await list('limit=1&limit=2'), [{ path: 'limit', code: 'INVALID_FORMAT' }]);
    await expectFields(await list('cursor=***'), [{ path: 'cursor', code: 'INVALID_FORMAT' }]);
    await expectFields(await list('cursor=bm90LWEtY3Vyc29y'), [{ path: 'cursor', code: 'INVALID_FORMAT' }]); // base64url, not a cursor
    expect((await list('limit=100')).status).toBe(200);
  });

  it('the full lifecycle through the thin route handlers and the default runtime composition (DATA_DIR): create → read → patch → correct → delete', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('TRUST_PROXY', 'false');
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    const body = createBody();
    (body['acquisition'] as Record<string, unknown>)['purchasedAt'] = '2020-01-10'; // real clock here: any past date

    const created = await collectionRoute.POST(request('POST', '/api/products', { body: json(body) }));
    expect(created.status).toBe(201);
    const cookie = cookieOf(created);
    const product = (await created.json()).data;

    const read = await itemRoute.GET(request('GET', `/api/products/${product.id}`, { cookie }), params(product.id));
    expect(read.status).toBe(200);
    const readProduct = (await read.json()).data;
    expect(without(readProduct, 'valuation')).toEqual(without(product, 'valuation'));
    expect(readProduct).toHaveProperty('valuation');
    expect(product).toHaveProperty('valuation');

    const patched = await itemRoute.PATCH(request('PATCH', `/api/products/${product.id}`, { cookie, body: json({ name: 'Arroz 2 kg', quantityOnHand: 3 }) }), params(product.id));
    expect(patched.status).toBe(200);
    expect((await patched.json()).data).toMatchObject({ name: 'Arroz 2 kg', quantityOnHand: 3, acquisition: product.acquisition });

    const corrected = await correctionsRoute.POST(request('POST', `/api/products/${product.id}/corrections`, { cookie, body: json(correctionBody({ acquisition: { ...correctionBody()['acquisition'] as object, purchasedAt: '2020-01-11' } })) }), params(product.id));
    expect(corrected.status).toBe(200);
    expect((await corrected.json()).data.acquisition).toMatchObject({ version: 2, supersedesId: product.acquisition.id, correctionReason: 'typo in the invoice' });

    const deleted = await itemRoute.DELETE(request('DELETE', `/api/products/${product.id}`, { cookie }), params(product.id));
    expect(deleted.status).toBe(200);
    const deletedProduct = (await deleted.json()).data;
    expect(deletedProduct.id).toBe(product.id);
    expect(deletedProduct.deletedAt).not.toBeNull();

    const listed = await collectionRoute.GET(request('GET', '/api/products', { cookie }));
    expect((await listed.json()).data).toEqual([]); // soft-deleted products leave the list (ARC-COST-6)
    const again = await itemRoute.DELETE(request('DELETE', `/api/products/${product.id}`, { cookie }), params(product.id));
    await expectError(again, 404, 'NOT_FOUND'); // no restore and no second delete
    const repatch = await itemRoute.PATCH(request('PATCH', `/api/products/${product.id}`, { cookie, body: json({ name: 'x' }) }), params(product.id));
    await expectError(repatch, 404, 'NOT_FOUND');
    // Rows stay for audit: the product is still stored, only marked deleted.
    expect(query<{ n: number }>(join(dataDir, 'sacacuenta.sqlite'), 'SELECT count(*) AS n FROM products WHERE deleted_at IS NOT NULL')).toEqual([{ n: 1 }]);
  });

  it('unsupported methods are 405 METHOD_NOT_ALLOWED with Allow, on every product route (ARC-API-6)', async () => {
    const cases: [Record<string, unknown>, string, string[]][] = [
      [collectionRoute, 'GET, POST', ['HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']],
      [itemRoute, 'GET, PATCH, DELETE', ['HEAD', 'OPTIONS', 'POST', 'PUT']],
      [correctionsRoute, 'POST', ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']],
    ];
    for (const [route, allow, methods] of cases) {
      expect(route['dynamic']).toBe('force-dynamic');
      expect(route['runtime']).toBe('nodejs');
      for (const method of methods) {
        const response = (route[method] as () => Response)();
        const body = await expectError(response, 405, 'METHOD_NOT_ALLOWED');
        expect(response.headers.get('allow'), method).toBe(allow);
        expect(body.error.requestId).toMatch(REQUEST_ID);
      }
    }
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */

describe('PATCH and DELETE (ARC-COST-1/3/6, ARC-ENT-8/10)', () => {
  it('PATCH changes only non-basis fields and costs; acquisition rows stay byte-identical; updatedAt moves', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie, { notes: 'old notes' });
    const acquisitionBefore = rows(h, 'product_acquisition_versions');
    h.env.clock.set(T0 + 60_000);
    const response = await call(h, 'patch', product.id, {
      cookie,
      body: json({
        name: '  Arroz premium  ',
        notes: null,
        quantityOnHand: 0,
        marginMode: 'MARGIN_ON_PRICE',
        marginPercent: '99.9999',
        roundingMode: 'DOWN',
        roundingStep: '0.50',
        addAdditionalCosts: [{ label: 'Aduana', amount: '0', currency: 'USD', basis: 'PER_UNIT' }],
        removeAdditionalCostIds: [product.additionalCosts[0].id],
      }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expectNoOwner(h, text);
    const patched = JSON.parse(text).data;
    expect(patched).toMatchObject({
      name: 'Arroz premium',
      notes: null,
      quantityOnHand: 0,
      marginMode: 'MARGIN_ON_PRICE',
      marginPercent: '99.9999',
      roundingMode: 'DOWN',
      roundingStep: '0.50',
      createdAt: product.createdAt,
      updatedAt: new Date(T0 + 60_000).toISOString(),
    });
    expect(patched.acquisition).toEqual(product.acquisition);
    expect(patched.additionalCosts.map((c: Body) => [c.label, c.amount, c.removedAt])).toEqual([
      ['Flete', '5.00', new Date(T0 + 60_000).toISOString()],
      ['Aduana', '0', null],
    ]);
    expect(rows(h, 'product_acquisition_versions')).toBe(acquisitionBefore);
  });

  it('an empty PATCH {} changes nothing and still answers 200 with the product', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    h.env.clock.set(T0 + 60_000);
    const before = snapshot(h);
    const response = await call(h, 'patch', product.id, { cookie, body: '{}' });
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual(product);
    expect(snapshot(h)).toBe(before);
  });

  it('PATCH naming any acquisition-basis field → 400 BASIS_FIELD_IMMUTABLE (checked before unknown fields); nothing changes (ARC-COST-3)', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const before = snapshot(h);
    for (const field of ACQUISITION_BASIS_FIELDS) {
      const response = await call(h, 'patch', product.id, { cookie, body: json({ name: 'ok', [field]: '1', somethingUnknown: true }) });
      const body = await expectError(response, 400, 'BASIS_FIELD_IMMUTABLE');
      expect(body.error.details, field).toBeUndefined();
    }
    expect(snapshot(h)).toBe(before);
  });

  it('PATCH rejects unknown fields (including an owner id), nulls on required fields and an invalid margin pair', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const before = snapshot(h);
    const patch = async (body: unknown): Promise<Response> => call(h, 'patch', product.id, { cookie, body: json(body) });
    await expectFields(await patch({ userId: MISSING_ID, color: 'red' }), [
      { path: 'userId', code: 'UNKNOWN_FIELD' },
      { path: 'color', code: 'UNKNOWN_FIELD' },
    ]);
    await expectFields(await patch({ name: null }), [{ path: 'name', code: 'INVALID_TYPE' }]);
    await expectFields(await patch({ marginPercent: '10000.0001' }), [{ path: 'marginPercent', code: 'OUT_OF_RANGE' }]); // beyond every mode
    await expectFields(await patch({ marginMode: 'markup' }), [{ path: 'marginMode', code: 'INVALID_ENUM' }]);
    await expectFields(await patch({ marginMode: 'MARGIN_ON_PRICE', marginPercent: '100' }), [{ path: 'marginPercent', code: 'OUT_OF_RANGE' }]);
    await expectFields(await patch({ removeAdditionalCostIds: ['a', 'a'] }), [{ path: 'removeAdditionalCostIds', code: 'INVALID_FORMAT' }]);
    await expectFields(await patch([]), [{ path: '', code: 'INVALID_TYPE' }]);
    expect(snapshot(h)).toBe(before);
  });

  it('marginMode and marginPercent are independently mutable (ARC-ENT-8); the RESULTING stored pair is validated (ARC-NUM-3), invalid pairs write nothing', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie, { marginPercent: '30.50' }); // MARKUP_ON_COST 30.50
    const patch = (id: string, body: unknown, extra: Partial<ProductHttpOptions> = {}): Promise<Response> => call(h, 'patch', id, { cookie, body: json(body) }, extra);
    const stored = (): unknown => query(h.env.dbPath, 'SELECT margin_mode, margin_percent FROM products WHERE id = ?', product.id)[0];
    const others = (p: Body) => ({ ...p, marginMode: undefined, marginPercent: undefined, updatedAt: undefined });

    // A. mode only: stored 30.50 fits MARGIN_ON_PRICE (0 ≤ p < 100); only the mode changes.
    h.env.clock.set(T0 + 1000);
    const modeOnly = await patch(product.id, { marginMode: 'MARGIN_ON_PRICE' });
    expect(modeOnly.status).toBe(200);
    const afterMode = (await modeOnly.json()).data;
    expect([afterMode.marginMode, afterMode.marginPercent]).toEqual(['MARGIN_ON_PRICE', '30.50']);
    expect(others(afterMode)).toEqual(others(product));
    expect(stored()).toEqual({ margin_mode: 'MARGIN_ON_PRICE', margin_percent: '30.50' });

    // B. percent only, checked against the stored MARGIN_ON_PRICE: boundaries 0 and 99.9999 fit, 100 does not.
    for (const ok of ['0', '99.9999', '45.1000']) {
      const response = await patch(product.id, { marginPercent: ok });
      expect(response.status, ok).toBe(200);
      expect((await response.json()).data.marginPercent, ok).toBe(ok); // verbatim text
    }
    let before = snapshot(h);
    for (const bad of ['100', '100.0000', '150', '10000']) {
      const response = await patch(product.id, { marginPercent: bad });
      const text = await response.clone().text();
      await expectFields(response, [{ path: 'marginPercent', code: 'OUT_OF_RANGE' }]);
      expect(text).not.toContain('MARGIN_ON_PRICE'); // the stored counterpart is never revealed
    }
    expect(snapshot(h)).toBe(before);

    // C. both fields: the proposed pair is validated together.
    const both = await patch(product.id, { marginMode: 'MARKUP_ON_COST', marginPercent: '150' });
    expect(both.status).toBe(200);
    expect(stored()).toEqual({ margin_mode: 'MARKUP_ON_COST', margin_percent: '150' });
    before = snapshot(h);
    await expectFields(await patch(product.id, { marginMode: 'MARGIN_ON_PRICE', marginPercent: '99.99999' }), [{ path: 'marginPercent', code: 'INVALID_DECIMAL' }]);
    await expectFields(await patch(product.id, { marginMode: 'MARGIN_ON_PRICE', marginPercent: '100' }), [{ path: 'marginPercent', code: 'OUT_OF_RANGE' }]);

    // D. mode only that does NOT fit the stored percent (150 under MARGIN_ON_PRICE): rejected, nothing written, 150 not revealed.
    const badMode = await patch(product.id, { marginMode: 'MARGIN_ON_PRICE' });
    const badModeText = await badMode.clone().text();
    await expectFields(badMode, [{ path: 'marginMode', code: 'OUT_OF_RANGE' }]);
    expect(badModeText).not.toContain('150');
    // E. percent only under the stored MARKUP_ON_COST: 10000 and 10000.0000 fit, 10000.0001 fits no mode.
    await expectFields(await patch(product.id, { marginPercent: '10000.0001' }), [{ path: 'marginPercent', code: 'OUT_OF_RANGE' }]);
    expect(snapshot(h)).toBe(before);
    for (const ok of ['10000', '10000.0000', '0']) expect((await patch(product.id, { marginPercent: ok })).status, ok).toBe(200);
    // Unrelated fields together with a lone margin field still apply.
    const mixed = await patch(product.id, { name: 'renamed', marginMode: 'MARGIN_ON_PRICE' });
    expect((await mixed.json()).data).toMatchObject({ name: 'renamed', marginMode: 'MARGIN_ON_PRICE', marginPercent: '0' });
    // H. a basis field still wins over everything else.
    await expectError(await patch(product.id, { marginMode: 'MARKUP_ON_COST', purchaseAmount: '1' }), 400, 'BASIS_FIELD_IMMUTABLE');
  });

  it('a lone margin field on a missing, foreign, non-UUID or soft-deleted product is the generic 404, never a validation error that reveals state', async () => {
    const h = harness();
    const alice = await newUser(h);
    const bob = await newUser(h);
    // Alice's stored percent 150 would make a MARGIN_ON_PRICE mode-only patch INVALID if the pair were checked first.
    const alices = await create(h, alice, { marginPercent: '150' });
    const bobsDeleted = await create(h, bob, { marginPercent: '150' });
    expect((await call(h, 'delete', bobsDeleted.id, { cookie: bob })).status).toBe(200);
    const before = snapshot(h);
    const opts = { requestId: () => FIXED_ID };
    const reference = await (await call(h, 'patch', MISSING_ID, { cookie: bob, body: json({ name: 'x' }) }, opts)).text();
    for (const body of [{ marginMode: 'MARGIN_ON_PRICE' }, { marginPercent: '99' }, { marginPercent: '5000' }]) {
      for (const id of [alices.id, MISSING_ID, 'not-a-uuid', bobsDeleted.id]) {
        const response = await call(h, 'patch', id, { cookie: bob, body: json(body) }, opts);
        expect(response.status, `${id} ${json(body)}`).toBe(404);
        expect(await response.text()).toBe(reference);
      }
    }
    expect(snapshot(h)).toBe(before);
  });

  it('removing a cost that is not an active cost of THIS product → the same generic 404 NOT_FOUND as a missing product (ARC-API-6/8)', async () => {
    const h = harness();
    const alice = await newUser(h);
    const bob = await newUser(h);
    const alices = await create(h, alice);
    const bobs = await create(h, bob);
    const before = snapshot(h);
    const opts = { requestId: () => FIXED_ID };
    const missingProduct = await (await call(h, 'patch', MISSING_ID, { cookie: bob, body: json({ name: 'x' }) }, opts)).text();
    for (const costId of [MISSING_ID, alices.additionalCosts[0].id, 'not-a-uuid']) {
      const response = await call(h, 'patch', bobs.id, { cookie: bob, body: json({ removeAdditionalCostIds: [costId] }) }, opts);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(missingProduct);
    }
    // an already removed cost is no longer active either
    await call(h, 'patch', bobs.id, { cookie: bob, body: json({ removeAdditionalCostIds: [bobs.additionalCosts[0].id] }) });
    const removedAgain = await call(h, 'patch', bobs.id, { cookie: bob, body: json({ removeAdditionalCostIds: [bobs.additionalCosts[0].id] }) }, opts);
    expect(await removedAgain.text()).toBe(missingProduct);
    expect(query(h.env.dbPath, 'SELECT removed_at FROM product_additional_costs WHERE id = ?', bobs.additionalCosts[0].id)).toEqual([{ removed_at: new Date(T0).toISOString() }]);
    expect(before).toContain(bobs.additionalCosts[0].id);
    expect(query(h.env.dbPath, 'SELECT removed_at FROM product_additional_costs WHERE id = ?', alices.additionalCosts[0].id)).toEqual([{ removed_at: null }]);
  });

  it('DELETE soft-deletes (row kept, deletedAt set once), answers 200 with the product; the body, if any, must be empty', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    await expectFields(await call(h, 'delete', product.id, { cookie, body: json({ hard: true }) }), [{ path: 'hard', code: 'UNKNOWN_FIELD' }]);
    await expectError(await call(h, 'delete', product.id, { cookie, body: '{' }), 400, 'MALFORMED_JSON');
    h.env.clock.set(T0 + 5000);
    const response = await call(h, 'delete', product.id, { cookie, body: '{}' });
    expect(response.status).toBe(200);
    const deleted = (await response.json()).data;
    expect(deleted).toMatchObject({ id: product.id, deletedAt: new Date(T0 + 5000).toISOString() });
    expect(count(h, 'products')).toBe(1);
    expect(count(h, 'product_acquisition_versions')).toBe(1);
    expect((await (await call(h, 'list', null, { cookie })).json()).data).toEqual([]);
    // The owner can still read the soft-deleted product (repository semantics, ARC-COST-6); mutations see it as gone.
    expect((await (await call(h, 'get', product.id, { cookie })).json()).data.deletedAt).toBe(deleted.deletedAt);
    await expectError(await call(h, 'delete', product.id, { cookie }), 404, 'NOT_FOUND');
    await expectError(await call(h, 'correct', product.id, { cookie, body: json(correctionBody()) }), 404, 'NOT_FOUND');
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */

describe('Corrections (ARC-COST-3/8)', () => {
  it('POST /api/products/:id/corrections appends version 2 superseding version 1; version 1 stays byte-identical', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const v1 = json(query(h.env.dbPath, 'SELECT * FROM product_acquisition_versions WHERE version = 1'));
    h.env.clock.set(T0 + 1000);
    const response = await call(h, 'correct', product.id, { cookie, body: json(correctionBody()) });
    expect(response.status).toBe(200);
    const text = await response.text();
    expectNoOwner(h, text);
    const corrected = JSON.parse(text).data;
    expect(corrected.acquisition).toMatchObject({
      version: 2,
      supersedesId: product.acquisition.id,
      purchaseAmount: '720.50',
      purchasedAt: '2030-01-11',
      rateSnapshot: null,
      correctionReason: 'typo in the invoice',
      createdAt: new Date(T0 + 1000).toISOString(),
    });
    expect(json(query(h.env.dbPath, 'SELECT * FROM product_acquisition_versions WHERE version = 1'))).toBe(v1);
    expect(count(h, 'product_acquisition_versions')).toBe(2);
    expect(Object.keys(corrected)).not.toContain('history'); // only the current basis; no history endpoint (scope untouched)
  });

  it('an invalid correction reason → 400 VALIDATION_FAILED (REQUIRED, INVALID_TYPE, TOO_SHORT, TOO_LONG); nothing is written', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const before = snapshot(h);
    const correct = async (body: Record<string, unknown>): Promise<Response> => call(h, 'correct', product.id, { cookie, body: json(body) });
    const withoutReason = without(correctionBody(), 'reason');
    await expectFields(await correct(withoutReason), [{ path: 'reason', code: 'REQUIRED' }]);
    await expectFields(await correct(correctionBody({ reason: 5 })), [{ path: 'reason', code: 'INVALID_TYPE' }]);
    await expectFields(await correct(correctionBody({ reason: ' \t\n ' })), [{ path: 'reason', code: 'TOO_SHORT' }]);
    await expectFields(await correct(correctionBody({ reason: 'é'.repeat(501) })), [{ path: 'reason', code: 'TOO_LONG' }]);
    await expectFields(await correct(correctionBody({ extra: 1 })), [{ path: 'extra', code: 'UNKNOWN_FIELD' }]);
    expect(snapshot(h)).toBe(before);
    const accepted = await correct(correctionBody({ reason: ` ${'é'.repeat(500)} ` })); // 500 code points after trimming
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).data.acquisition.correctionReason).toBe('é'.repeat(500));
  });

  it('a correction that loses the race for the next version → 409 VERSION_CONFLICT from the real repository; nothing written; a retry succeeds', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const sql = migrationExecutor(h.env.db);
    expect(sql.all('PRAGMA busy_timeout')[0]).toEqual({ timeout: BUSY_TIMEOUT_MS });
    const before = snapshot(h);
    // An independent connection owns the write lock for the whole attempt (no timing race); the managed connection's
    // busy timeout is shortened for this test only so SQLite raises its real BUSY at the correction's BEGIN IMMEDIATE.
    sql.exec('PRAGMA busy_timeout = 200');
    const winner = new DatabaseSync(h.env.dbPath);
    try {
      winner.exec('BEGIN IMMEDIATE');
      const response = await call(h, 'correct', product.id, { cookie, body: json(correctionBody()) });
      const body = await expectError(response, 409, 'VERSION_CONFLICT');
      expect(JSON.stringify(body)).not.toMatch(/SQLITE|locked|busy/i);
    } finally {
      try {
        winner.exec('ROLLBACK');
      } catch {
        // no open transaction
      }
      winner.close();
      sql.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
    expect(snapshot(h)).toBe(before);
    const retry = await call(h, 'correct', product.id, { cookie, body: json(correctionBody()) });
    expect(retry.status).toBe(200);
    expect((await retry.json()).data.acquisition.version).toBe(2);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */

describe('Ownership isolation (ARC-ID-6, ARC-API-10)', () => {
  it('another user’s product reads exactly like a missing or non-UUID one on GET, PATCH, DELETE and corrections: same 404 body bytes, no change', async () => {
    const h = harness();
    const alice = await newUser(h);
    const bob = await newUser(h);
    const product = await create(h, alice);
    const before = snapshot(h);
    const opts = { requestId: () => FIXED_ID };
    const bodies: Record<ProductAction, string | undefined> = {
      overview: undefined,
      get: undefined,
      patch: json({ name: 'stolen' }),
      delete: undefined,
      correct: json(correctionBody()),
      list: undefined,
      create: undefined,
      purchases: undefined,
      purchase: json({ acquisition: correctionBody().acquisition, seen: { version: 1, quantityOnHand: 1 } }),
      purchasePreview: json({ acquisition: correctionBody().acquisition }),
    };
    for (const action of ['get', 'patch', 'delete', 'correct', 'purchases', 'purchase', 'purchasePreview'] as const) {
      const spec = { cookie: bob, ...(bodies[action] === undefined ? {} : { body: bodies[action] }) };
      const foreign = await call(h, action, product.id, spec, opts);
      const missing = await call(h, action, MISSING_ID, spec, opts);
      const malformed = await call(h, action, 'not-a-uuid', spec, opts);
      for (const response of [foreign, missing, malformed]) expect(response.status, action).toBe(404);
      const [a, b, c] = await Promise.all([foreign.text(), missing.text(), malformed.text()]);
      expect(a, action).toBe(b);
      expect(a, action).toBe(c);
      expect(JSON.parse(a)).toEqual({ error: { code: 'NOT_FOUND', message: 'The requested resource was not found.', requestId: FIXED_ID } });
    }
    expect((await (await call(h, 'list', null, { cookie: bob })).json()).data).toEqual([]);
    expect(snapshot(h)).toBe(before);
    // The owner still sees the untouched product.
    expect((await (await call(h, 'get', product.id, { cookie: alice })).json()).data).toEqual(product);
  });

  it('the owner never comes from the request: body, query and header owner ids are rejected or ignored', async () => {
    const h = harness();
    const alice = await newUser(h);
    const bob = await newUser(h);
    await create(h, alice);
    const [aliceId] = query<{ user_id: string }>(h.env.dbPath, 'SELECT user_id FROM products');
    await expectFields(await call(h, 'create', null, { cookie: bob, body: json(createBody({ userId: aliceId?.user_id })) }), [{ path: 'userId', code: 'UNKNOWN_FIELD' }]);
    const spoofed = await handleProductRequest(
      'list',
      request('GET', `/api/products?userId=${aliceId?.user_id}&user_id=${aliceId?.user_id}`, { cookie: bob, headers: { 'x-user-id': aliceId?.user_id as string } }),
      null,
      h.options,
    );
    expect(spoofed.status).toBe(200);
    expect((await spoofed.json()).data).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */

describe('CSRF, session and body boundary (ARC-SEC-5/8, ARC-ID-7, ARC-API-3/8)', () => {
  const mutations = (id: string): [ProductAction, string | null, string | undefined][] => [
    ['create', null, json(createBody())],
    ['patch', id, json({ name: 'x' })],
    ['delete', id, undefined],
    ['correct', id, json(correctionBody())],
  ];

  it('mutations without Origin/Sec-Fetch-Site, with a forged Origin or a cross-site fetch → 403 FORBIDDEN_ORIGIN; nothing written, no user created', async () => {
    const h = harness();
    // Without a cookie a rejected mutation does not create a user.
    await expectError(await call(h, 'create', null, { body: json(createBody()), origin: null }), 403, 'FORBIDDEN_ORIGIN');
    expect(count(h, 'users')).toBe(0);
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const before = snapshot(h);
    for (const [action, id, body] of mutations(product.id)) {
      const base = { cookie, ...(body === undefined ? {} : { body }) };
      await expectError(await call(h, action, id, { ...base, origin: null }), 403, 'FORBIDDEN_ORIGIN');
      await expectError(await call(h, action, id, { ...base, origin: 'http://evil.example' }), 403, 'FORBIDDEN_ORIGIN');
      await expectError(await call(h, action, id, { ...base, origin: 'null' }), 403, 'FORBIDDEN_ORIGIN');
      await expectError(await call(h, action, id, { ...base, headers: { 'sec-fetch-site': 'cross-site' } }), 403, 'FORBIDDEN_ORIGIN');
    }
    expect(snapshot(h)).toBe(before);
  });

  it('a same-origin mutation (Origin, or Sec-Fetch-Site: same-origin) proceeds; reads need no Origin', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const viaOrigin = await call(h, 'create', null, { cookie, body: json(createBody()) });
    expect(viaOrigin.status).toBe(201);
    const viaFetchMetadata = await call(h, 'create', null, { cookie, body: json(createBody()), origin: null, headers: { 'sec-fetch-site': 'same-origin' } });
    expect(viaFetchMetadata.status).toBe(201);
    expect((await call(h, 'list', null, { cookie })).status).toBe(200);
  });

  it('a body that is not application/json → 415 UNSUPPORTED_MEDIA_TYPE via the CSRF check; no user created', async () => {
    const h = harness();
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', null]) {
      await expectError(await call(h, 'create', null, { body: json(createBody()), contentType }), 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    expect((await call(h, 'create', null, { body: json(createBody()), contentType: 'application/json; charset=utf-8' })).status).toBe(201);
    expect(count(h, 'users')).toBe(1);
  });

  it('GET /api/products creates exactly one anonymous user on first contact and reuses it with the cookie (ARC-ID-7)', async () => {
    const h = harness();
    expect(count(h, 'users')).toBe(0);
    const first = await call(h, 'list', null);
    expect(first.status).toBe(200);
    expect(count(h, 'users')).toBe(1);
    const cookie = cookieOf(first);
    const second = await call(h, 'list', null, { cookie });
    expect(second.headers.getSetCookie()).toEqual([]);
    expect(count(h, 'users')).toBe(1);
  });

  it('malformed JSON → 400 MALFORMED_JSON (empty, truncated, invalid UTF-8) on every body endpoint; valid non-object JSON is a validation error', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const before = snapshot(h);
    for (const [action, id] of [['create', null], ['patch', product.id], ['correct', product.id]] as const) {
      for (const body of ['', '{"name":', '{name: 1}', new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d])]) {
        await expectError(await call(h, action, id, { cookie, body }), 400, 'MALFORMED_JSON');
      }
      await expectFields(await call(h, action, id, { cookie, body: '[1]' }), [{ path: '', code: 'INVALID_TYPE' }]);
    }
    expect(snapshot(h)).toBe(before);
  });

  it(`a body over ${MAX_BODY_BYTES} bytes → 413 PAYLOAD_TOO_LARGE, counted in bytes and enforced on streamed bodies; exactly ${MAX_BODY_BYTES} bytes is accepted`, async () => {
    const h = harness();
    const base = json(createBody());
    const exact = base + ' '.repeat(MAX_BODY_BYTES - Buffer.byteLength(base));
    expect(Buffer.byteLength(exact)).toBe(MAX_BODY_BYTES);
    const over = exact + ' ';
    // Rejected before any session work: no user is created.
    await expectError(await call(h, 'create', null, { body: over }), 413, 'PAYLOAD_TOO_LARGE');
    expect(count(h, 'users')).toBe(0);
    const accepted = await call(h, 'create', null, { body: exact });
    expect(accepted.status).toBe(201);
    const cookie = cookieOf(accepted);
    const before = snapshot(h);

    await expectError(await call(h, 'create', null, { cookie, body: over }), 413, 'PAYLOAD_TOO_LARGE');
    // 2-byte characters: under the cap in string length, over it in UTF-8 bytes.
    const wide = json({ ...createBody(), padding: 'é'.repeat(33_000) });
    expect(wide.length).toBeLessThan(MAX_BODY_BYTES);
    expect(Buffer.byteLength(wide)).toBeGreaterThan(MAX_BODY_BYTES);
    await expectError(await call(h, 'create', null, { cookie, body: wide }), 413, 'PAYLOAD_TOO_LARGE');
    // A streamed body with no Content-Length is cut off by the reader itself.
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) controller.close();
        else controller.enqueue(new Uint8Array(16_384).fill(0x20));
      },
    });
    const streamed = request('POST', '/api/products', { cookie, body: stream });
    expect(streamed.headers.get('content-length')).toBeNull();
    await expectError(await handleProductRequest('create', streamed, null, h.options), 413, 'PAYLOAD_TOO_LARGE');
    expect(pulled).toBeLessThan(10);
    // A declared length over the cap is refused without reading.
    await expectError(await call(h, 'patch', MISSING_ID, { cookie, body: '{}', headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }), 413, 'PAYLOAD_TOO_LARGE');
    expect(snapshot(h)).toBe(before);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */

describe('Schema validation (ARC-API-3/7, ARC-NUM-3/8, ARC-ENT-8/9/10)', () => {
  it('each ARC-API-7 field code on create, with JSON paths; a canary value never appears in the response', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const canary = 'CANARY-3f9c1e7b';
    const acquisition = createBody()['acquisition'] as Record<string, unknown>;
    const cases: [Record<string, unknown>, string, string][] = [
      [{ name: undefined }, 'name', 'REQUIRED'],
      [{ name: 42 }, 'name', 'INVALID_TYPE'],
      [{ acquisition: { ...acquisition, purchasedAt: '2030/01/10' } }, 'acquisition.purchasedAt', 'INVALID_FORMAT'],
      [{ acquisition: { ...acquisition, purchaseAmount: '1e3' } }, 'acquisition.purchaseAmount', 'INVALID_DECIMAL'],
      [{ acquisition: { ...acquisition, purchaseCurrency: canary } }, 'acquisition.purchaseCurrency', 'INVALID_ENUM'],
      [{ quantityOnHand: -1 }, 'quantityOnHand', 'OUT_OF_RANGE'],
      [{ name: ' \t ' }, 'name', 'TOO_SHORT'],
      [{ name: `${canary}${'x'.repeat(120)}` }, 'name', 'TOO_LONG'],
      [{ [canary]: 1 }, canary, 'UNKNOWN_FIELD'],
    ];
    for (const [overrides, path, code] of cases) {
      const body = createBody(overrides);
      if ('name' in overrides && overrides['name'] === undefined) delete body['name'];
      const response = await call(h, 'create', null, { cookie, body: json(body) });
      const text = await response.clone().text();
      await expectFields(response, [{ path, code }]);
      if (code !== 'UNKNOWN_FIELD') expect(text, code).not.toContain(canary); // an unknown field's NAME is its path
    }
    expect(count(h, 'products')).toBe(0);
  });

  it('reports every issue (at most 20) and nested cost paths', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const costs = Array.from({ length: 30 }, () => ({ label: '', amount: '-1', currency: 'CUP', basis: 'PER_LOT' }));
    const response = await call(h, 'create', null, { cookie, body: json(createBody({ additionalCosts: costs })) });
    const body = await expectError(response, 400, 'VALIDATION_FAILED');
    expect(body.error.details.fields).toHaveLength(20);
    expect(body.error.details.fields.slice(0, 2).map((f: Body) => [f.path, f.code])).toEqual([
      ['additionalCosts[0].label', 'TOO_SHORT'],
      ['additionalCosts[0].amount', 'INVALID_DECIMAL'],
    ]);
  });

  it('ARC-NUM-3 decimal grammar per kind: plain notation only, digit caps, ranges; accepted values are stored and echoed verbatim', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const acquisition = createBody()['acquisition'] as Record<string, unknown>;
    const withAmount = (purchaseAmount: unknown) => createBody({ acquisition: { ...acquisition, purchaseAmount } });
    for (const bad of ['1e3', 'NaN', 'Infinity', '0x10', '1,5', ' 1', '1 ', '+1', '-1', '.5', '1.', '01', '1.0000001']) {
      await expectFields(await call(h, 'create', null, { cookie, body: json(withAmount(bad)) }), [{ path: 'acquisition.purchaseAmount', code: 'INVALID_DECIMAL' }]);
    }
    await expectFields(await call(h, 'create', null, { cookie, body: json(withAmount(710)) }), [{ path: 'acquisition.purchaseAmount', code: 'INVALID_TYPE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(withAmount('0')) }), [{ path: 'acquisition.purchaseAmount', code: 'OUT_OF_RANGE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(withAmount('1000000000000')) }), [{ path: 'acquisition.purchaseAmount', code: 'OUT_OF_RANGE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ acquisition: { ...acquisition, rateSnapshot: { cupPerUnit: '1000000000' } } })) }), [
      { path: 'acquisition.rateSnapshot.cupPerUnit', code: 'OUT_OF_RANGE' },
    ]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ roundingStep: '0' })) }), [{ path: 'roundingStep', code: 'OUT_OF_RANGE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ marginPercent: '10000.0001' })) }), [{ path: 'marginPercent', code: 'OUT_OF_RANGE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ marginPercent: '1.00001' })) }), [{ path: 'marginPercent', code: 'INVALID_DECIMAL' }]);

    const created = await create(h, cookie, {
      marginPercent: '10000.0000',
      roundingStep: '0.500000',
      acquisition: { ...acquisition, purchaseAmount: '999999999999.999999', rateSnapshot: { cupPerUnit: '0.000001' } },
      additionalCosts: [{ label: 'Gratis', amount: '0.00', currency: 'EUR', basis: 'PER_UNIT' }],
    });
    expect([created.marginPercent, created.roundingStep, created.acquisition.purchaseAmount, created.acquisition.rateSnapshot.cupPerUnit, created.additionalCosts[0].amount]).toEqual([
      '10000.0000',
      '0.500000',
      '999999999999.999999',
      '0.000001',
      '0.00',
    ]);
    expect(query(h.env.dbPath, 'SELECT margin_percent, rounding_step FROM products')).toEqual([{ margin_percent: '10000.0000', rounding_step: '0.500000' }]);
  });

  it('acquisition rules: registry currency, explicit amount basis, lot size, user rate snapshot only, none for a CUP purchase (ARC-ENT-9, ARC-COST-9)', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const acquisition = createBody()['acquisition'] as Record<string, unknown>;
    const withAcquisition = (changes: Record<string, unknown>) => json(createBody({ acquisition: { ...acquisition, ...changes } }));
    const noBasis = without(acquisition, 'amountBasis');
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ acquisition: noBasis })) }), [{ path: 'acquisition.amountBasis', code: 'REQUIRED' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: withAcquisition({ amountBasis: 'per_lot' }) }), [{ path: 'acquisition.amountBasis', code: 'INVALID_ENUM' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: withAcquisition({ quantityPurchased: 0 }) }), [{ path: 'acquisition.quantityPurchased', code: 'OUT_OF_RANGE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: withAcquisition({ quantityPurchased: 1.5 }) }), [{ path: 'acquisition.quantityPurchased', code: 'INVALID_TYPE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: withAcquisition({ rateSnapshot: { cupPerUnit: '1', source: 'eltoque', isMock: true } }) }), [
      { path: 'acquisition.rateSnapshot.source', code: 'UNKNOWN_FIELD' },
      { path: 'acquisition.rateSnapshot.isMock', code: 'UNKNOWN_FIELD' },
    ]);
    await expectFields(await call(h, 'create', null, { cookie, body: withAcquisition({ purchaseCurrency: 'CUP', rateSnapshot: { cupPerUnit: '1' } }) }), [
      { path: 'acquisition.rateSnapshot', code: 'INVALID_TYPE' },
    ]);
    await expectFields(await call(h, 'create', null, { cookie, body: withAcquisition({ id: MISSING_ID }) }), [{ path: 'acquisition.id', code: 'UNKNOWN_FIELD' }]);
    const cup = await create(h, cookie, { acquisition: { ...acquisition, purchaseCurrency: 'CUP', rateSnapshot: null } });
    expect(cup.acquisition).toMatchObject({ purchaseCurrency: 'CUP', rateSnapshot: null });
    const noSnapshot = without(acquisition, 'rateSnapshot');
    const unavailable = await create(h, cookie, { acquisition: noSnapshot });
    expect(unavailable.acquisition.rateSnapshot).toBeNull(); // unavailable, never zero (ARC-COST-5)
  });

  it('purchasedAt is a real calendar date no later than today + 1 day in UTC, from the injected clock (ARC-ENT-9); also on corrections', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const acquisition = createBody()['acquisition'] as Record<string, unknown>;
    const at = (purchasedAt: string) => json(createBody({ acquisition: { ...acquisition, purchasedAt } }));
    expect(new Date(T0).toISOString().slice(0, 10)).toBe(TODAY);
    for (const ok of ['2030-01-15', '2030-01-16', '2024-02-29', '0001-01-01']) expect((await call(h, 'create', null, { cookie, body: at(ok) })).status, ok).toBe(201);
    await expectFields(await call(h, 'create', null, { cookie, body: at('2030-01-17') }), [{ path: 'acquisition.purchasedAt', code: 'OUT_OF_RANGE' }]);
    for (const bad of ['2030-02-30', '2031-02-29', '2030-13-01', '2030-1-5', '20300115', '0000-01-01', '2030-01-15T00:00:00Z']) {
      await expectFields(await call(h, 'create', null, { cookie, body: at(bad) }), [{ path: 'acquisition.purchasedAt', code: 'INVALID_FORMAT' }]);
    }
    // The UTC day boundary moves the ceiling, whatever the process time zone.
    h.env.clock.set(Date.UTC(2030, 0, 15, 23, 59, 59, 999));
    await expectFields(await call(h, 'create', null, { cookie, body: at('2030-01-17') }), [{ path: 'acquisition.purchasedAt', code: 'OUT_OF_RANGE' }]);
    h.env.clock.set(Date.UTC(2030, 0, 16, 0, 0, 0, 0));
    const product = await create(h, cookie, { acquisition: { ...acquisition, purchasedAt: '2030-01-17' } });
    const correction = (purchasedAt: string) => json(correctionBody({ acquisition: { ...(correctionBody()['acquisition'] as object), purchasedAt } }));
    await expectFields(await call(h, 'correct', product.id, { cookie, body: correction('2030-01-18') }), [{ path: 'acquisition.purchasedAt', code: 'OUT_OF_RANGE' }]);
    expect((await call(h, 'correct', product.id, { cookie, body: correction('2030-01-17') })).status).toBe(200);
  });

  it('text fields: names and labels trimmed with code-point limits, notes 1–2000 or null, quantity 0–1 000 000, enums exact', async () => {
    const h = harness();
    const cookie = await newUser(h);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ notes: '' })) }), [{ path: 'notes', code: 'TOO_SHORT' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ notes: 'n'.repeat(2001) })) }), [{ path: 'notes', code: 'TOO_LONG' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ quantityOnHand: 1_000_001 })) }), [{ path: 'quantityOnHand', code: 'OUT_OF_RANGE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ quantityOnHand: '10' })) }), [{ path: 'quantityOnHand', code: 'INVALID_TYPE' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ marginMode: 'markup' })) }), [{ path: 'marginMode', code: 'INVALID_ENUM' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ roundingMode: 'CEILING' })) }), [{ path: 'roundingMode', code: 'INVALID_ENUM' }]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ additionalCosts: [{ label: 'l'.repeat(81), amount: '1', currency: 'USD', basis: 'PER_UNIT' }] })) }), [
      { path: 'additionalCosts[0].label', code: 'TOO_LONG' },
    ]);
    await expectFields(await call(h, 'create', null, { cookie, body: json(createBody({ additionalCosts: {} })) }), [{ path: 'additionalCosts', code: 'INVALID_TYPE' }]);
    const product = await create(h, cookie, { name: ` ${'ñ'.repeat(120)}\t`, notes: ' spaced ', quantityOnHand: 1_000_000, marginMode: 'MARGIN_ON_PRICE', marginPercent: '0' });
    expect([product.name, product.notes, product.quantityOnHand]).toEqual(['ñ'.repeat(120), ' spaced ', 1_000_000]);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */

describe('Literal storage, errors and scope (ARC-SEC-7, ARC-API-2/5/6/8, CR-5)', () => {
  it('names with SQL metacharacters are stored and returned literally (parameterized persistence, no escaping)', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const names = [`Robert'); DROP TABLE products;--`, `a" OR "1"="1`, `100% _pure_ \\ ; --`, `x'||(SELECT 1)||'`];
    for (const name of names) {
      const product = await create(h, cookie, { name, additionalCosts: [{ label: `'; DELETE FROM users; --`, amount: '1', currency: 'CUP', basis: 'PER_LOT' }] });
      expect(product.name).toBe(name);
      expect(product.additionalCosts[0].label).toBe(`'; DELETE FROM users; --`);
    }
    expect(query<{ name: string }>(h.env.dbPath, 'SELECT name FROM products ORDER BY created_at, id').map((r) => r.name).sort()).toEqual([...names].sort());
    expect(count(h, 'users')).toBe(1);
    expect((await (await call(h, 'list', null, { cookie })).json()).data.map((p: Body) => p.name).sort()).toEqual([...names].sort());
  });

  it('request id: fresh per request in the header and every error body, inbound X-Request-Id ignored (ARC-API-5)', async () => {
    const h = harness();
    const ids = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      const response = await call(h, 'get', MISSING_ID, { headers: { 'x-request-id': 'req_ffffffffffffffffffffffffffffffff' } });
      const body = await expectError(response, 404, 'NOT_FOUND');
      expect(body.error.requestId).not.toBe('req_ffffffffffffffffffffffffffffffff');
      ids.add(body.error.requestId);
    }
    expect(ids.size).toBe(3);
  });

  it('Without an injected health check the 503/500 decision uses only the db barrel: unreachable database → 503, reachable → 500; causes never leak', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const internalDetail = 'boom-internal-detail';
    const failing = { createAnonymousUser: () => Promise.reject(new Error(internalDetail)), resolveAndRenewSession: () => Promise.reject(new Error(internalDetail)) };
    const defaults = { identity: failing, databaseHealthy: undefined, requestId: () => FIXED_ID };
    const unreachable = await call(h, 'list', null, { cookie }, { ...defaults, dataDir: join(h.env.dir, 'missing-directory') });
    const unreachableText = await unreachable.clone().text();
    await expectError(unreachable, 503, 'SERVICE_UNAVAILABLE');
    const reachable = await call(h, 'list', null, { cookie }, defaults);
    const reachableText = await reachable.clone().text();
    await expectError(reachable, 500, 'INTERNAL_ERROR');
    for (const text of [unreachableText, reachableText]) expect(text).not.toMatch(/boom|missing-directory|sqlite|migrat|stack|Error:/i);
    expect(h.logs.map((line) => JSON.parse(line).code)).toEqual(['SERVICE_UNAVAILABLE', 'INTERNAL_ERROR']);
    for (const line of h.logs) expect(line).not.toContain(internalDetail);
  });

  it('a database failure is 503 SERVICE_UNAVAILABLE, anything else unexpected 500 INTERNAL_ERROR: sanitized body, one redacted log line (ARC-API-6, E-LOG-2)', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const unusable = await call(h, 'list', null, { cookie }, { dataDir: join(h.env.dir, 'missing-directory'), requestId: () => FIXED_ID });
    const unusableBody = await expectError(unusable, 503, 'SERVICE_UNAVAILABLE');
    expect(JSON.stringify(unusableBody)).not.toMatch(/missing-directory|dataDir|sqlite/i);

    const internalDetail = 'boom-internal-detail';
    const failing = { createAnonymousUser: () => Promise.reject(new Error(internalDetail)), resolveAndRenewSession: () => Promise.reject(new Error(internalDetail)) };
    const internal = await call(h, 'list', null, { cookie }, { identity: failing, requestId: () => FIXED_ID });
    const internalText = await internal.clone().text();
    await expectError(internal, 500, 'INTERNAL_ERROR');
    expect(internalText).not.toContain(internalDetail);
    const unhealthy = await call(h, 'list', null, { cookie }, { identity: failing, databaseHealthy: () => false, requestId: () => FIXED_ID });
    await expectError(unhealthy, 503, 'SERVICE_UNAVAILABLE');

    expect(h.logs.map((line) => JSON.parse(line))).toEqual([
      { level: 'error', msg: 'products request failed', code: 'SERVICE_UNAVAILABLE', requestId: FIXED_ID },
      { level: 'error', msg: 'products request failed', code: 'INTERNAL_ERROR', requestId: FIXED_ID },
      { level: 'error', msg: 'products request failed', code: 'SERVICE_UNAVAILABLE', requestId: FIXED_ID },
    ]);
    for (const line of h.logs) expect(line).not.toContain(internalDetail);
  });

  it('no valuation, rate or history data in any product representation (scope)', async () => {
    const h = harness();
    const cookie = await newUser(h);
    const product = await create(h, cookie);
    const texts = [
      await (await call(h, 'get', product.id, { cookie })).text(),
      await (await call(h, 'list', null, { cookie })).text(),
      await (await call(h, 'correct', product.id, { cookie, body: json(correctionBody()) })).text(),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/"(valuation|current|historical|history|versions|suggestedPrice|replacementCost|comparison|rates)"/);
      expectNoOwner(h, text);
    }
  });

  it('only the eleven thin routes exist (no history or valuation route); routes import only the product HTTP layer', () => {
    const dir = join(root, 'src/app/api/products');
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split('\\').join('/'))
      .sort();
    expect(files).toEqual(['[id]/corrections/route.ts', '[id]/purchases/preview/route.ts', '[id]/purchases/route.ts', '[id]/route.ts', 'backup/route.ts', 'export/route.ts', 'import/parts/route.ts', 'import/preview/route.ts', 'import/route.ts', 'overview/route.ts', 'route.ts']);
    for (const file of files) {
      const text = readFileSync(join(dir, file), 'utf8');
      const specifiers = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
      const up = '../'.repeat(file.split('/').length + 2);
      const report = file === 'export/route.ts'; // milestone 3: the CSV report takes its words from the dictionary
      const overview = file === 'overview/route.ts' ? [`${up}server/inventory/overview`, `${up}server/inventory/schemas`] : []; // milestone 3: search, filters and totals
      const copies = /^(backup|import)\//.test(file); // milestone 3: the copies are served by their own module, over the same HTTP layer
      if (copies) expect(specifiers, file).toEqual([`${up}server/inventory/backup`, `${up}server/inventory/http`, `${up}server/log`]);
      else expect(specifiers, file).toEqual([...(report ? [`${up}i18n`, `${up}i18n/havana-date`, `${up}server/inventory/export-csv`] : []), `${up}server/inventory/http`, ...overview, `${up}server/inventory/valuation-service`, `${up}server/log`, ...(report ? [`${up}server/rates/http`] : [])]); // The route wrapper
      expect(text, file).not.toMatch(/server\/config|process\.env|\bSELECT\b|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|cookies|userId/);
    }
  });

  it('src/server/inventory/http.ts composes only the accepted modules: no connection internals, driver, SQL, identity repository, rates or valuation', () => {
    const text = readFileSync(join(root, 'src/server/inventory/http.ts'), 'utf8');
    const specifiers = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]).sort();
    expect(specifiers).toEqual([
      '../../domain/inventory/model',
      '../../domain/inventory/mutations',
      '../../domain/inventory/repository',
      '../config',
      '../db',
      '../db/inventory-repository',
      '../identity/http',
      '../log', //
      './rate-origin', // milestone 3: who verifies the origin of a purchase rate
      './schemas',
      'node:crypto',
    ]);
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/db\/connection|migrationExecutor|runMigrations|migrateOnStartup|node:sqlite|identity-repository|\brates\b|\bproviders?\b|valuat/i);
    expect(code.match(/\.history\(/g)).toHaveLength(1); // only the request for the purchases of a product
    expect(code).not.toMatch(/\bSELECT\b|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|PRAGMA/);
    // No migration-module dependency or migration-state probe in the composition.
    expect(code).not.toMatch(/db\/migrate|areMigrationsCurrent|schema_migrations|sqlite_master|import\(/);
    expect(code).not.toMatch(/sec-fetch-site|headers\.get\('origin'\)|headers\.get\('cookie'\)|headers\.get\('content-type'\)/i);
    const schemas = readFileSync(join(root, 'src/server/inventory/schemas.ts'), 'utf8');
    for (const spec of [...schemas.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])) expect(spec).toMatch(/^(\.\.\/\.\.\/domain\/|\.\.\/rates\/currencies$)/); // the list of currencies, never a rate
  });
});
