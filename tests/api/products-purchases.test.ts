/** Author: Roberto Martin — www.getconnection.us */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDictionary } from '../../src/i18n';
import { handleBackup, handleImport } from '../../src/server/inventory/backup';
import { productsCsv, type ExportedProduct } from '../../src/server/inventory/export-csv';
import { handleProductRequest, type ProductAction, type ProductHttpOptions } from '../../src/server/inventory/http';
import { decorateProductResponse } from '../../src/server/inventory/valuation-service';
import { MockRateProvider } from '../../src/server/providers/mock';
import { composeRateService } from '../../src/server/rates/http';
import { referenceOf } from '../../src/server/rates/reference';
import { FakeClock, T0, installMigratedTemplate, newSessionEnv, seededIds } from '../identity/support';

/**
 * Buying more of a product, through the real session, validation, valuation and migrated SQLite: the quantity and the purchase go in together or not at
 * all, once, nothing recorded before changes, and the price follows the last purchase with the profit that the product already had.
 */

installMigratedTemplate();
afterEach(() => vi.unstubAllEnvs());
const ORIGIN = 'http://localhost:3000';
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
type Any = any;
const METHOD: Partial<Record<ProductAction, string>> = { get: 'GET', purchases: 'GET', overview: 'GET', patch: 'PATCH', delete: 'DELETE' };

let rigs = 0;
function rig() {
  rigs += 1;
  const seed = `purchases-${rigs}`;
  const env = newSessionEnv(seed);
  vi.stubEnv('DATA_DIR', env.dir);
  const rates = { USD: '500.00', EUR: '600.00', MLC: '400.00', CAD: '350.00', MXN: '25.00', ZELLE: '490.00', CLA: '480.00' };
  const rateService = composeRateService({ dataDir: env.dir, rateProvider: 'mock', config: { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 }, clock: new FakeClock(T0), ids: seededIds(`${seed}:rates`), provider: new MockRateProvider({ _meta: { mock: true }, rates }) });
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  const visitor = () => {
    let cookie: string | undefined;
    const send = async (serve: (request: Request) => Promise<Response>, method: string, body?: unknown): Promise<{ status: number; body: Any }> => {
      const text = body === undefined ? undefined : JSON.stringify(body);
      const response = await serve(new Request(`${ORIGIN}/api/products`, { method, body: text, headers: { host: 'localhost:3000', origin: ORIGIN, ...(text === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie === undefined ? {} : { cookie }) } }));
      cookie ??= response.headers.get('set-cookie')?.split(';')[0];
      env.clock.set(new Date(env.clock.now()).getTime() + 1000);
      return { status: response.status, body: await response.json() };
    };
    const call = (action: ProductAction, id: string | null, body?: unknown) =>
      send(async (request) => decorateProductResponse(await handleProductRequest(action, request, id, options), { rateService }), METHOD[action] ?? 'POST', body);
    return {
      call,
      ok: async (action: ProductAction, id: string | null, body?: unknown): Promise<Any> => {
        const { status, body: answer } = await call(action, id, body);
        expect(status, JSON.stringify(answer)).toBeLessThan(300);
        return answer.data;
      },
      backup: async () => (await send((request) => handleBackup(request, options), 'GET')).body,
      preview: (backup: unknown) => send((request) => handleImport('preview', request, options), 'POST', { backup }),
      bring: async (backup: unknown) => {
        const { plan } = (await send((request) => handleImport('preview', request, options), 'POST', { backup })).body.data;
        return send((request) => handleImport('import', request, options), 'POST', { backup, plan });
      },
    };
  };
  const rows = (sql: string): Any[] => {
    const db = new DatabaseSync(join(env.dir, 'sacacuenta.sqlite'), { readOnly: true });
    try {
      return db.prepare(sql).all().map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  return { env, visitor, rows };
}

const bought = (over: Record<string, unknown> = {}) => ({ purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 4, purchasedAt: '2030-01-10', rateSnapshot: { cupPerUnit: '450', personal: true }, ...over });
const coffee = (over: Record<string, unknown> = {}) => ({ name: 'Café', quantityOnHand: 3, marginMode: 'MARKUP_ON_COST', marginPercent: '30', acquisition: bought(), additionalCosts: [], ...over });
const more = (over: Record<string, unknown> = {}) => bought({ purchaseAmount: '12', quantityPurchased: 10, purchasedAt: '2030-01-14', rateSnapshot: null, ...over });
const seen = (version: number, quantityOnHand: number) => ({ version, quantityOnHand });
const VERSIONS = 'SELECT * FROM product_acquisition_versions ORDER BY version';
const fieldsOf = ({ status, body }: { status: number; body: Any }) => [status, body.error.code, body.error.details?.fields.map(({ path, code }: Any) => `${path} ${code}`)];

describe('another purchase', () => {
  it.each([
    ['MARKUP_ON_COST', '30', '6500', '7800'],
    ['MARGIN_ON_PRICE', '20', '6250', '7500'],
  ])('%s: adds what was bought, keeps the profit settings and prices with the last purchase', async (marginMode, marginPercent, before, after) => {
    const { visitor, rows } = rig();
    const me = visitor();
    const made = await me.ok('create', null, coffee({ marginMode, marginPercent }));
    expect(made.valuation.current.suggestedPrice.price).toBe(before);
    const [first] = rows(VERSIONS);
    const product = await me.ok('purchase', made.id, { acquisition: more(), seen: seen(1, 3) });
    expect(product).toMatchObject({ quantityOnHand: 13, marginMode, marginPercent, acquisition: { version: 2, purchase: 2, revision: 1, purchaseAmount: '12', correctionReason: null } });
    expect(product.valuation).toMatchObject({ historical: { purchase: 2, corrected: false }, current: { suggestedPrice: { price: after } } });
    // The first purchase is the same row, with its own rate.
    expect(rows(VERSIONS)[0]).toEqual(first);
    expect((await me.ok('purchases', made.id)).map((version: Any) => [version.purchase, version.revision, version.purchaseAmount, version.rateSnapshot?.cupPerUnit ?? null])).toEqual([[1, 1, '10', '450'], [2, 1, '12', null]]);
  });

  it('the preview is what is saved, and writes nothing', async () => {
    const { visitor, rows } = rig();
    const me = visitor();
    const { id } = await me.ok('create', null, coffee());
    const stored = () => [rows(VERSIONS), rows('SELECT * FROM products')];
    const untouched = stored();
    const { body } = await me.call('purchasePreview', id, { acquisition: more() });
    expect(body.meta).toEqual({ before: seen(1, 3) });
    expect(stored()).toEqual(untouched);
    const saved = await me.ok('purchase', id, { acquisition: more(), seen: body.meta.before });
    expect(saved.quantityOnHand).toBe(body.data.quantityOnHand);
    expect(saved.valuation).toEqual(body.data.valuation);
  });

  it('enters once when it is sent twice, and not at all if the product changed after the preview', async () => {
    const { visitor, rows } = rig();
    const me = visitor();
    const { id } = await me.ok('create', null, coffee());
    const purchase = { acquisition: more(), seen: seen(1, 3) };
    await me.ok('purchase', id, purchase);
    expect(fieldsOf(await me.call('purchase', id, purchase)).slice(0, 2)).toEqual([409, 'VERSION_CONFLICT']);
    await me.ok('patch', id, { quantityOnHand: 12 });
    expect((await me.call('purchase', id, { acquisition: more(), seen: seen(2, 13) })).status).toBe(409);
    expect(rows(VERSIONS)).toHaveLength(2);
    expect((await me.ok('get', id)).quantityOnHand).toBe(12);
  });

  it('after selling everything, it starts again from zero', async () => {
    const me = rig().visitor();
    const { id } = await me.ok('create', null, coffee({ quantityOnHand: 0 }));
    expect((await me.ok('purchase', id, { acquisition: more(), seen: seen(1, 0) })).quantityOnHand).toBe(10);
  });

  it('refuses, with nothing written, what does not fit or is not asked for', async () => {
    const { visitor, rows } = rig();
    const me = visitor();
    const { id } = await me.ok('create', null, coffee({ quantityOnHand: 999_995 }));
    const on = seen(1, 999_995);
    for (const [body, field] of [
      [{ acquisition: more({ purchasedAt: '2030-01-09' }), seen: on }, 'acquisition.purchasedAt BEFORE_LAST_PURCHASE'],
      [{ acquisition: more({ quantityPurchased: 6 }), seen: on }, 'acquisition.quantityPurchased OUT_OF_RANGE'],
      [{ acquisition: more({ quantityPurchased: 0 }), seen: on }, 'acquisition.quantityPurchased OUT_OF_RANGE'],
      [{ acquisition: more({ purchaseAmount: '0' }), seen: on }, 'acquisition.purchaseAmount OUT_OF_RANGE'],
      [{ acquisition: more({ purchasedAt: '2031-01-01' }), seen: on }, 'acquisition.purchasedAt OUT_OF_RANGE'],
      [{ acquisition: more({ quantityPurchased: 5 }) }, 'seen REQUIRED'],
      [{ acquisition: more({ quantityPurchased: 5 }), seen: { version: 1.5, quantityOnHand: 3 } }, 'seen.version INVALID_TYPE'],
      [{ acquisition: more({ quantityPurchased: 5 }), seen: on, marginPercent: '1' }, 'marginPercent UNKNOWN_FIELD'],
    ] as const) expect(fieldsOf(await me.call('purchase', id, body)), field).toEqual([400, 'VALIDATION_FAILED', [field]]);
    expect(fieldsOf(await me.call('purchasePreview', id, { acquisition: more({ purchasedAt: '2030-01-09' }) }))).toEqual([400, 'VALIDATION_FAILED', ['acquisition.purchasedAt BEFORE_LAST_PURCHASE']]);
    expect(rows(VERSIONS)).toHaveLength(1);
    // The same day as the last one is fine, and so is exactly the most there can be.
    expect((await me.ok('purchase', id, { acquisition: more({ purchasedAt: '2030-01-10', quantityPurchased: 5 }), seen: on })).quantityOnHand).toBe(1_000_000);
  });

  it('a deleted product and one of somebody else are not found', async () => {
    const { visitor } = rig();
    const [me, other] = [visitor(), visitor()];
    const { id } = await me.ok('create', null, coffee());
    await other.ok('create', null, coffee());
    const purchase = { acquisition: more(), seen: seen(1, 3) };
    for (const [action, body] of [['purchase', purchase], ['purchasePreview', { acquisition: more() }], ['purchases', undefined]] as const) expect((await other.call(action, id, body)).status, action).toBe(404);
    await me.ok('delete', id, {});
    expect((await me.call('purchase', id, purchase)).status).toBe(404);
    expect((await me.call('purchasePreview', id, { acquisition: more() })).status).toBe(404);
  });

  it('records the origin of its rate only when the server gave it, and each purchase keeps its own', async () => {
    const { env, visitor } = rig();
    const me = visitor();
    const { id } = await me.ok('create', null, coffee());
    const day = env.clock.now().toISOString().slice(0, 10);
    const reference = referenceOf({ code: 'USD', cupPerUnit: '500.00', source: 'eltoque', isMock: false, observedAt: env.clock.now().toISOString() }, { now: env.clock.now() });
    await me.ok('purchase', id, { acquisition: more({ purchasedAt: day, rateSnapshot: { cupPerUnit: '500.00', reference } }), seen: seen(1, 3) });
    await me.ok('purchase', id, { acquisition: more({ purchasedAt: day, rateSnapshot: { cupPerUnit: '501.00', reference } }), seen: seen(2, 13) });
    expect((await me.ok('purchases', id)).map(({ rateSnapshot }: Any) => rateSnapshot.source)).toEqual(['personal', 'eltoque', 'user']);
  });
});

describe('correcting', () => {
  it('changes only the last purchase, whatever the reason says, and never the quantity', async () => {
    const { visitor, rows } = rig();
    const me = visitor();
    const { id } = await me.ok('create', null, coffee());
    await me.ok('correct', id, { acquisition: bought({ purchaseAmount: '11' }), reason: 'NEW_PURCHASE' });
    await me.ok('purchase', id, { acquisition: more(), seen: seen(2, 3) });
    const before = rows(VERSIONS);
    const corrected = await me.ok('correct', id, { acquisition: more({ purchaseAmount: '13' }), reason: 'Era 13' });
    expect(corrected).toMatchObject({ quantityOnHand: 13, acquisition: { version: 4, purchase: 2, revision: 2 }, valuation: { historical: { corrected: true } } });
    expect(rows(VERSIONS).slice(0, 3)).toEqual(before);
    expect((await me.ok('purchases', id)).map((version: Any) => [version.purchase, version.revision, version.correctionReason])).toEqual([[1, 1, null], [1, 2, 'NEW_PURCHASE'], [2, 1, null], [2, 2, 'Era 13']]);
    // Its date cannot go before the purchase that came before it.
    expect(fieldsOf(await me.call('correct', id, { acquisition: more({ purchasedAt: '2030-01-09' }), reason: 'x' }))).toEqual([400, 'VALIDATION_FAILED', ['acquisition.purchasedAt BEFORE_LAST_PURCHASE']]);
    expect((await me.call('correct', id, { acquisition: more({ purchasedAt: '2030-01-10' }), reason: 'x' })).status).toBe(200);
  });
});

describe('copies and report', () => {
  async function withTwo(me: ReturnType<ReturnType<typeof rig>['visitor']>) {
    const { id } = await me.ok('create', null, coffee());
    await me.ok('correct', id, { acquisition: bought({ purchaseAmount: '11' }), reason: 'Era 11' });
    await me.ok('purchase', id, { acquisition: more(), seen: seen(2, 3) });
    return me.ok('correct', id, { acquisition: more({ purchaseAmount: '13' }), reason: 'Era 13' });
  }

  it('a copy brings every purchase and its corrections to another browser, and can go on from there', async () => {
    const { visitor } = rig();
    const [me, later] = [visitor(), visitor()];
    await withTwo(me);
    const file = await me.backup();
    expect(file.version).toBe(2);
    expect(file.products[0].purchases.map(({ purchaseAmount, correctionReason }: Any) => [purchaseAmount, correctionReason])).toEqual([['10', null], ['11', 'Era 11'], ['12', null], ['13', 'Era 13']]);
    expect((await later.bring(file)).body.data).toEqual({ added: 1, replaced: 0 });
    const { body } = await later.call('overview', null);
    expect(body.data[0]).toMatchObject({ quantityOnHand: 13, acquisition: { version: 4, purchase: 2, revision: 2 } });
    expect((await later.preview(file)).body.data).toMatchObject({ same: ['Café'], new: [] });
    await later.ok('purchase', body.data[0].id, { acquisition: more(), seen: seen(4, 13) });
    expect((await me.preview(await later.backup())).body.data).toMatchObject({ different: ['Café'] });
  });

  it('a file of version 1 still opens; in it, an entry without a reason is an error, as it was', async () => {
    const { visitor } = rig();
    const [me, later] = [visitor(), visitor()];
    await withTwo(me);
    const file = await me.backup();
    const [product] = file.products;
    const old = { ...file, version: 1, products: [{ ...product, purchases: product.purchases.slice(0, 2) }] };
    expect(fieldsOf(await later.preview({ ...file, version: 1 }))).toEqual([400, 'VALIDATION_FAILED', ['backup.products[0].purchases[2].correctionReason INVALID_TYPE']]);
    expect((await later.bring(old)).body.data).toEqual({ added: 1, replaced: 0 });
    expect((await later.call('overview', null)).body.data[0].acquisition).toMatchObject({ version: 2, purchase: 1, revision: 2 });
  });

  it('refuses a file whose purchases go back in time', async () => {
    const { visitor } = rig();
    const me = visitor();
    await withTwo(me);
    const file = await me.backup();
    file.products[0].purchases[2].purchasedAt = '2030-01-09';
    expect(fieldsOf(await me.preview(file))).toEqual([400, 'VALIDATION_FAILED', ['backup.products[0].purchases[2].purchasedAt BEFORE_LAST_PURCHASE']]);
  });

  it('the report has the quantity of now, the last purchase and how many there were', async () => {
    const product = (await withTwo(rig().visitor())) as ExportedProduct;
    const { productCsv, productCsvColumn: column, productCsvSource, productBasis, calculatorMarginMode, rateStatus } = getDictionary();
    const csv = productsCsv([product], [], null, { ...productCsv, column, source: productCsvSource, basis: productBasis, method: calculatorMarginMode, status: rateStatus } as Any);
    const [head, line] = csv.replaceAll('"', '').replace('\uFEFF', '').split('\r\n').map((text) => text.split(',')) as [string[], string[]];
    const cell = (name: string) => line[head.indexOf(name)];
    expect([column.quantity, column.purchaseAmount, column.quantityPurchased, column.purchasedAt, column.purchaseVersion, column.purchases].map(cell)).toEqual(['13', '13', '10', '2030-01-14', '2', '2']);
  });
});
