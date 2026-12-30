/** Author: Roberto Martin — www.getconnection.us */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as backupRoute from '../../src/app/api/products/backup/route';
import * as previewRoute from '../../src/app/api/products/import/preview/route';
import * as importRoute from '../../src/app/api/products/import/route';
import { getCookieSecret } from '../../src/server/config';
import { MAX_BACKUP_BYTES, MAX_REQUEST_BYTES, handleBackup, handleImport } from '../../src/server/inventory/backup';
import { handleProductRequest, type ProductHttpOptions } from '../../src/server/inventory/http';
import { backupProof, isBackupProof, referenceOf } from '../../src/server/rates/reference';
import { T0, installMigratedTemplate, newSessionEnv, seededIds } from '../identity/support';

/**
 * A copy of the products and its way back, through the real session, CSRF, validation and migrated SQLite: everything survives the trip, nothing is
 * duplicated or lost without being asked, one visitor never reaches another, and a file is believed only where the server can check it.
 */

installMigratedTemplate();
afterEach(() => vi.unstubAllEnvs());
const ORIGIN = 'http://localhost:3000';
// Test data: a copy is whatever JSON a person has in a file.
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
type Any = any;

let rigs = 0;
function rig() {
  rigs += 1;
  const env = newSessionEnv(`backup-${rigs}`);
  vi.stubEnv('DATA_DIR', env.dir); // the list of accepted currencies is read from the default database
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`backup-${rigs}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  const visitor = () => {
    let cookie: string | undefined;
    const send = async (serve: (request: Request) => Promise<Response>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const text = body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array ? (body as string | Uint8Array<ArrayBuffer>) : JSON.stringify(body);
      const response = await serve(new Request(`${ORIGIN}${path}`, { method, body: text, headers: { host: 'localhost:3000', origin: ORIGIN, ...(text === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie === undefined ? {} : { cookie }), ...headers } }));
      cookie ??= response.headers.get('set-cookie')?.split(';')[0];
      env.clock.set(new Date(env.clock.now()).getTime() + 1000);
      return response;
    };
    const product = async (action: 'create' | 'correct' | 'patch' | 'get' | 'delete' | 'overview', id: string | null, body?: unknown): Promise<Any> => {
      const method = { create: 'POST', correct: 'POST', patch: 'PATCH', get: 'GET', delete: 'DELETE', overview: 'GET' }[action];
      const response = await send((request) => handleProductRequest(action, request, id, options), method, '/api/products', body);
      expect(response.ok, await response.clone().text()).toBe(true);
      return ((await response.json()) as Any).data;
    };
    const importing = (kind: 'preview' | 'import', body: unknown, headers?: Record<string, string>) => send((request) => handleImport(kind, request, options), 'POST', '/api/products/import', body, headers);
    return {
      product,
      importing,
      list: () => product('overview', null) as Promise<Any[]>,
      backup: async (): Promise<Any> => (await send((request) => handleBackup(request, options), 'GET', '/api/products/backup')).json(),
      preview: async (backup: unknown): Promise<Any> => {
        const response = await importing('preview', { backup });
        expect(response.status, await response.clone().text()).toBe(200);
        return ((await response.json()) as Any).data;
      },
      bring: async (backup: unknown, choices: Record<string, unknown> = {}): Promise<Any> => {
        const { plan } = (((await (await importing('preview', { backup })).json()) as Any)).data;
        const response = await importing('import', { backup, plan, ...choices });
        return { status: response.status, body: (await response.json()) as Any };
      },
    };
  };
  const query = (sql: string, ...values: string[]): Any[] => {
    const db = new DatabaseSync(join(env.dir, 'sacacuenta.sqlite'), { readOnly: true });
    try {
      return db.prepare(sql).all(...values).map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  return { env, visitor, query };
}

const acquisition = (over: Record<string, unknown> = {}) => ({ purchaseAmount: '12.50', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 4, purchasedAt: '2030-01-10', rateSnapshot: null, ...over });
const create = (name: string, over: Record<string, unknown> = {}) => ({ name, quantityOnHand: 3, marginPercent: '30', acquisition: acquisition(), additionalCosts: [], ...over });
const siteRate = (now: Date) => ({ cupPerUnit: '410.50', reference: referenceOf({ code: 'USD', cupPerUnit: '410.50', source: 'eltoque', isMock: false, observedAt: '2030-01-10T09:00:00.000Z' }, { now }) });

/** One product with everything: both methods' settings, notes, a removed extra, three versions with three origins. */
async function rich(r: ReturnType<typeof rig>, me: ReturnType<ReturnType<typeof rig>['visitor']>) {
  const made = await me.product('create', null, create('Café molido', {
    notes: 'Bolsa de 1 kg\nestante 2',
    marginMode: 'MARGIN_ON_PRICE',
    marginPercent: '25.5000',
    roundingMode: 'UP',
    roundingStep: '5.0',
    acquisition: acquisition({ rateSnapshot: siteRate(r.env.clock.now()) }),
    additionalCosts: [{ label: 'Flete', amount: '10', currency: 'EUR', basis: 'PER_LOT' }, { label: 'Bolsa', amount: '0.5', currency: 'CUP', basis: 'PER_UNIT' }],
  }));
  await me.product('correct', made.id, { acquisition: acquisition({ rateSnapshot: { cupPerUnit: '400', personal: true } }), reason: 'Era otra tasa' });
  await me.product('correct', made.id, { acquisition: acquisition({ purchaseAmount: '13', rateSnapshot: { cupPerUnit: '405' } }), reason: 'Y otro precio' });
  await me.product('patch', made.id, { removeAdditionalCostIds: [made.additionalCosts.find(({ label }: Any) => label === 'Flete').id] });
  return made.id as string;
}
/** What a copy says: not when it was made, and the extras in one order, because they have none. */
const withoutDate = ({ products, format, version }: Any) => ({
  format,
  version,
  products: products.map((product: Any) => ({ ...product, additionalCosts: product.additionalCosts.toSorted((a: Any, b: Any) => (a.label < b.label ? -1 : 1)) })),
});

describe('there and back', () => {
  it('brings everything to another visitor: settings, notes, every version with its reason, date and origin, and the removed extras', async () => {
    const r = rig();
    const [ana, later] = [r.visitor(), r.visitor()];
    await rich(r, ana);
    const file = await ana.backup();
    expect(file).toMatchObject({ format: 'sacacuenta-products', version: 2 });
    expect(await later.preview(file)).toMatchObject({ new: ['Café molido'], same: [], different: [], sameName: [], unconfirmedRates: 0 });
    expect((await later.bring(file)).body).toEqual({ data: { added: 1, replaced: 0 } });
    expect(withoutDate(await later.backup())).toEqual(withoutDate(file));
    const [first, second, third] = file.products[0].purchases;
    expect(first.rateSnapshot).toMatchObject({ cupPerUnit: '410.50', source: 'eltoque', isMock: false, observedAt: '2030-01-10T09:00:00.000Z' });
    expect(second).toMatchObject({ correctionReason: 'Era otra tasa', rateSnapshot: { source: 'personal', proof: null } });
    expect(third).toMatchObject({ correctionReason: 'Y otro precio', rateSnapshot: { source: 'user', proof: null } });
    // The same product, with its own id here.
    const [mine] = await later.list();
    expect(mine).toMatchObject({ name: 'Café molido', marginMode: 'MARGIN_ON_PRICE', marginPercent: '25.5000', roundingStep: '5.0', acquisition: { version: 3, purchaseAmount: '13' } });
    expect(mine.id).not.toBe(file.products[0].id);
  });

  it('a copy of a copy is still the same products, and an imported one can be corrected and changed as any other', async () => {
    const r = rig();
    const [a, b] = [r.visitor(), r.visitor()];
    await rich(r, a);
    const file = await a.backup();
    await b.bring(file);
    expect(await a.preview(await b.backup())).toMatchObject({ new: [], same: ['Café molido'] });
    const [mine] = await b.list();
    await b.product('correct', mine.id, { acquisition: acquisition({ purchaseAmount: '14' }), reason: 'Otra vez' });
    expect((await b.product('get', mine.id)).acquisition).toMatchObject({ version: 4 });
    expect(await a.preview(await b.backup())).toMatchObject({ different: ['Café molido'] });
  });

  it('a deleted product is not in the copy, and an old copy brings it back', async () => {
    const r = rig();
    const me = r.visitor();
    const id = await rich(r, me);
    const file = await me.backup();
    await me.product('delete', id, {});
    expect((await me.backup()).products).toEqual([]);
    expect((await me.bring(file)).body.data).toEqual({ added: 1, replaced: 0 });
    expect(withoutDate(await me.backup())).toEqual(withoutDate(file));
    // And again after deleting that one too.
    await me.product('delete', (await me.list())[0].id, {});
    expect((await me.bring(file)).body.data).toEqual({ added: 1, replaced: 0 });
  });

  it('names nobody: no user, session, internal id or anything of the site', async () => {
    const r = rig();
    const me = r.visitor();
    await rich(r, me);
    const text = JSON.stringify(await me.backup());
    const [{ id }] = r.query('SELECT id FROM users');
    expect(text).not.toContain(id);
    expect(text).not.toContain(getCookieSecret());
    expect(text).not.toMatch(/user_?id|token|session|cookie|secret|admin|password|supersedes/i);
    expect(Object.keys(await me.backup())).toEqual(['format', 'version', 'exportedAt', 'products']);
  });
});

describe('nothing twice, nothing lost by accident', () => {
  it('the same copy again adds nothing', async () => {
    const r = rig();
    const me = r.visitor();
    await rich(r, me);
    const file = await me.backup();
    const before = r.query('SELECT count(*) AS n FROM products');
    expect((await me.bring(file)).body.data).toEqual({ added: 0, replaced: 0 });
    expect((await me.bring(file, { sameName: 'ADD', different: 'REPLACE' })).body.data).toEqual({ added: 0, replaced: 0 });
    expect(r.query('SELECT count(*) AS n FROM products')).toEqual(before);
  });

  it('a different one is kept unless its replacement is asked for with the exact number; then the old one stays in the history', async () => {
    const r = rig();
    const me = r.visitor();
    const id = await rich(r, me);
    const file = await me.backup();
    await me.product('patch', id, { quantityOnHand: 99 });
    expect(await me.preview(file)).toMatchObject({ different: ['Café molido'], new: [] });
    expect((await me.bring(file)).body.data).toEqual({ added: 0, replaced: 0 });
    for (const confirmReplace of [undefined, 0, 2]) {
      expect(await me.bring(file, { different: 'REPLACE', ...(confirmReplace === undefined ? {} : { confirmReplace }) })).toMatchObject({ status: 409, body: { error: { code: 'IMPORT_CHANGED' } } });
      expect((await me.list())[0].quantityOnHand).toBe(99);
    }
    const versions = r.query('SELECT * FROM product_acquisition_versions WHERE product_id = ? ORDER BY version', id);
    expect((await me.bring(file, { different: 'REPLACE', confirmReplace: 1 })).body.data).toEqual({ added: 0, replaced: 1 });
    const list = await me.list();
    expect(list).toHaveLength(1);
    expect(list[0].quantityOnHand).toBe(3);
    expect(withoutDate(await me.backup())).toEqual(withoutDate(file));
    expect(r.query('SELECT * FROM product_acquisition_versions WHERE product_id = ? ORDER BY version', id)).toEqual(versions);
    expect(r.query('SELECT deleted_at FROM products WHERE id = ?', id)[0].deleted_at).toEqual(expect.any(String));
  });

  it('one with the name of another is left out unless asked for', async () => {
    const r = rig();
    const [ana, eva] = [r.visitor(), r.visitor()];
    await ana.product('create', null, create('Jabón  Lux'));
    await eva.product('create', null, create('jabón lux'));
    const file = await ana.backup();
    expect(await eva.preview(file)).toMatchObject({ sameName: ['Jabón  Lux'], new: [] });
    expect((await eva.bring(file)).body.data).toEqual({ added: 0, replaced: 0 });
    expect((await eva.bring(file, { sameName: 'ADD' })).body.data).toEqual({ added: 1, replaced: 0 });
    expect(await eva.list()).toHaveLength(2);
  });

  it('an import that is not what the preview showed writes nothing', async () => {
    const r = rig();
    const [ana, eva] = [r.visitor(), r.visitor()];
    const id = await rich(r, ana);
    const file = await ana.backup();
    const { plan } = await eva.preview(file);
    const changed = structuredClone(file);
    changed.products[0].quantityOnHand = 4;
    expect((await eva.importing('import', { backup: changed, plan })).status).toBe(409);
    // The visitor's own products changed after the preview.
    const mine = await ana.preview(changed);
    await ana.product('patch', id, { name: 'Café en grano' });
    expect((await ana.importing('import', { backup: changed, plan: mine.plan, different: 'REPLACE', confirmReplace: 1 })).status).toBe(409);
    expect((await ana.list()).map(({ name }) => name)).toEqual(['Café en grano']);
    expect(await eva.list()).toEqual([]);
  });

  it('a failure half way leaves nothing', async () => {
    const r = rig();
    const [ana, eva] = [r.visitor(), r.visitor()];
    for (const name of ['Uno', 'Dos', 'Tres']) await ana.product('create', null, create(name));
    const file = await ana.backup();
    const db = new DatabaseSync(join(r.env.dir, 'sacacuenta.sqlite'));
    db.exec("CREATE TRIGGER fail_third BEFORE INSERT ON products WHEN NEW.name = 'Uno' BEGIN SELECT RAISE(ABORT, 'test'); END");
    db.close();
    expect((await eva.bring(file)).status).toBe(500);
    expect(await eva.list()).toEqual([]);
  });
});

describe('visitors', () => {
  it('a copy never tells or touches what another visitor has', async () => {
    const r = rig();
    const [ana, eva] = [r.visitor(), r.visitor()];
    const id = await rich(r, ana);
    const file = await ana.backup();
    // Eva has the file of Ana, with the real id of a product of Ana: for her it is new, and Ana's is not touched.
    expect(await eva.preview(file)).toMatchObject({ new: ['Café molido'], same: [], different: [] });
    file.products[0].quantityOnHand = 77;
    await eva.bring(file, { different: 'REPLACE', confirmReplace: 0 });
    expect((await ana.product('get', id)).quantityOnHand).toBe(3);
    expect((await ana.backup()).products).toHaveLength(1);
    expect((await eva.list())[0].quantityOnHand).toBe(77);
  });

  it('refuses another site and a form, before it knows who asks', async () => {
    const r = rig();
    const me = r.visitor();
    expect((await me.importing('import', '{}', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await me.importing('import', '{}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect(r.query('SELECT id FROM users')).toEqual([]);
  });

  it('each address has one method', () => {
    for (const [route, allowed] of [[backupRoute, 'GET'], [previewRoute, 'POST'], [importRoute, 'POST']] as const) {
      for (const method of (['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).filter((candidate) => candidate !== allowed)) {
        const response = (route as Any)[method]();
        expect([response.status, response.headers.get('allow')]).toEqual([405, allowed]);
      }
    }
  });
});

describe('the origin of the rates', () => {
  const origins = async (mutate: (snapshot: Any, purchase: Any) => void) => {
    const r = rig();
    const [ana, eva] = [r.visitor(), r.visitor()];
    await rich(r, ana);
    const file = await ana.backup();
    mutate(file.products[0].purchases[0].rateSnapshot, file.products[0].purchases[0]);
    const { unconfirmedRates } = await eva.preview(file);
    await eva.bring(file);
    return { unconfirmedRates, snapshot: (await eva.backup()).products[0].purchases[0].rateSnapshot };
  };

  it.each<[string, (snapshot: Any, purchase: Any) => void]>([
    ['another value', (s) => (s.cupPerUnit = '999')],
    ['another source', (s) => (s.source = 'manual')],
    ['another date', (s) => (s.observedAt = '2030-01-09T09:00:00.000Z')],
    ['no signature', (s) => (s.proof = null)],
    ['an invented one', (s) => (s.proof = 'A'.repeat(43))],
    ['another currency', (_s, p) => (p.purchaseCurrency = 'EUR')],
    ['another purchase date', (_s, p) => (p.purchasedAt = '2030-01-11')],
    ['real data told as a test', (s) => (s.isMock = true)],
  ])('%s: the rate stays, its origin becomes unknown, and the preview says so', async (_name, mutate) => {
    const { unconfirmedRates, snapshot } = await origins(mutate);
    expect(unconfirmedRates).toBe(1);
    expect(snapshot).toMatchObject({ source: 'user', isMock: false, observedAt: null, proof: null });
  });

  it('nobody can turn a personal or unknown rate into one of elTOQUE', async () => {
    const { snapshot } = await origins((s) => Object.assign(s, { source: 'personal' }));
    expect(snapshot).toMatchObject({ source: 'personal', observedAt: null, proof: null });
  });

  it('a signature belongs to one use and one key', () => {
    const rate = { currency: 'USD', purchasedAt: '2030-01-10', snapshot: { cupPerUnit: '1', source: 'eltoque', isMock: false, observedAt: '2030-01-10T09:00:00.000Z' } };
    const proof = backupProof(rate, 'a'.repeat(32));
    expect(isBackupProof(proof, rate, 'a'.repeat(32))).toBe(true);
    expect(isBackupProof(proof, rate, 'b'.repeat(32))).toBe(false);
    expect(isBackupProof(proof, { ...rate, snapshot: { ...rate.snapshot, source: 'personal' } }, 'a'.repeat(32))).toBe(false);
    const reference = referenceOf({ code: 'USD', ...rate.snapshot }, { now: new Date(T0), secret: 'a'.repeat(32) }) as string;
    expect(isBackupProof(reference.split('.')[1] as string, rate, 'a'.repeat(32))).toBe(false);
  });
});

describe('files that are refused, whole', () => {
  const file = async () => {
    const r = rig();
    const ana = r.visitor();
    await rich(r, ana);
    return { r, me: r.visitor(), copy: await ana.backup() };
  };

  it.each<[string, (copy: Any) => void, string, string]>([
    ['another format', (c) => (c.format = 'x'), 'backup.format', 'INVALID_FORMAT'],
    ['a version that is not a number', (c) => (c.version = '1'), 'backup.version', 'INVALID_FORMAT'],
    ['an unknown field', (c) => (c.owner = 'me'), 'backup.owner', 'UNKNOWN_FIELD'],
    ['an owner in a product', (c) => (c.products[0].userId = 'x'), 'backup.products[0].userId', 'UNKNOWN_FIELD'],
    ['no products', (c) => delete c.products, 'backup.products', 'REQUIRED'],
    ['a missing setting', (c) => delete c.products[0].roundingMode, 'backup.products[0].roundingMode', 'REQUIRED'],
    ['an id that is not one', (c) => (c.products[0].id = '1'), 'backup.products[0].id', 'INVALID_FORMAT'],
    ['the same id twice', (c) => c.products.push(c.products[0]), 'backup.products[1].id', 'INVALID_FORMAT'],
    ['a number instead of a decimal', (c) => (c.products[0].purchases[0].purchaseAmount = 12.5), 'backup.products[0].purchases[0].purchaseAmount', 'INVALID_TYPE'],
    ['a negative amount in a correction', (c) => (c.products[0].purchases[2].purchaseAmount = '-1'), 'backup.products[0].purchases[2].purchaseAmount', 'INVALID_DECIMAL'],
    ['a currency nobody has', (c) => (c.products[0].additionalCosts[0].currency = 'XXX'), 'backup.products[0].additionalCosts[0].currency', 'INVALID_ENUM'],
    ['a percentage out of the method', (c) => (c.products[0].marginPercent = '100'), 'backup.products[0].marginPercent', 'OUT_OF_RANGE'],
    ['no purchase', (c) => (c.products[0].purchases = []), 'backup.products[0].purchases', 'REQUIRED'],
    ['a correction without a reason', (c) => (c.products[0].purchases[1].correctionReason = ' '), 'backup.products[0].purchases[1].correctionReason', 'TOO_SHORT'],
    ['a first purchase with one', (c) => (c.products[0].purchases[0].correctionReason = 'x'), 'backup.products[0].purchases[0].correctionReason', 'INVALID_FORMAT'],
    ['a date in the future', (c) => (c.products[0].createdAt = '2999-01-01T00:00:00.000Z'), 'backup.products[0].createdAt', 'OUT_OF_RANGE'],
    ['a date that does not exist', (c) => (c.products[0].purchases[0].recordedAt = '2030-02-31T00:00:00.000Z'), 'backup.products[0].purchases[0].recordedAt', 'INVALID_FORMAT'],
    ['a rate that is not one', (c) => (c.products[0].purchases[0].rateSnapshot.cupPerUnit = '0'), 'backup.products[0].purchases[0].rateSnapshot.cupPerUnit', 'OUT_OF_RANGE'],
  ])('%s', async (_name, mutate, path, code) => {
    const { r, me, copy } = await file();
    mutate(copy);
    for (const kind of ['preview', 'import'] as const) {
      const response = await me.importing(kind, { backup: copy, ...(kind === 'import' ? { plan: '0'.repeat(64) } : {}) });
      expect(response.status).toBe(400);
      expect(((await response.json()) as Any).error).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: expect.arrayContaining([expect.objectContaining({ path, code })]) } });
    }
    expect(r.query('SELECT count(*) AS n FROM products')).toEqual([{ n: 1 }]); // the one of the first visitor
  });

  it('another version is told apart, whatever else it brings', async () => {
    const { me } = await file();
    const response = await me.importing('preview', { backup: { format: 'sacacuenta-products', version: 3, items: [] } });
    expect([response.status, ((await response.json()) as Any).error.code]).toEqual([400, 'UNSUPPORTED_VERSION']);
  });

  it('what is not JSON, not an object, too large or with choices it does not know', async () => {
    const { me, copy } = await file();
    const codes = async (body: unknown, kind: 'preview' | 'import' = 'preview') => {
      const response = await me.importing(kind, body);
      return [response.status, ((await response.json()) as Any).error.code];
    };
    expect(await codes('no')).toEqual([400, 'MALFORMED_JSON']);
    expect(await codes([])).toEqual([400, 'VALIDATION_FAILED']);
    expect(await codes({ backup: null })).toEqual([400, 'VALIDATION_FAILED']);
    expect(await codes('x'.repeat(MAX_REQUEST_BYTES + 1))).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expect(await codes({ backup: copy, user: 'x' })).toEqual([400, 'VALIDATION_FAILED']);
    const { plan } = await me.preview(copy);
    for (const choice of [{ plan: 'x' }, { plan, sameName: 'YES' }, { plan, different: 'DELETE' }, { plan, confirmReplace: '1' }]) expect(await codes({ backup: copy, ...choice }, 'import')).toEqual([400, 'VALIDATION_FAILED']);
  });
});

describe('a large copy: whole or not at all', () => {
  const GZIP = { 'content-encoding': 'gzip' };
  const zipped = (body: unknown) => gzipSync(typeof body === 'string' ? body : JSON.stringify(body));
  const hex = (index: number) => index.toString(16).padStart(12, '0');
  /** The product of the visitor with another quantity, and 700 more. */
  async function large() {
    const r = rig();
    const me = r.visitor();
    const id = await rich(r, me);
    const file = await me.backup();
    const [own] = file.products;
    const products = [{ ...own, quantityOnHand: 99 }, ...Array.from({ length: 700 }, (_, index) => ({ ...own, id: `00000000-0000-4000-8000-${hex(index)}`, name: `Producto ${index}`, notes: 'n'.repeat(1900) }))];
    const rows = () => ['products', 'product_acquisition_versions', 'product_additional_costs'].map((table) => r.query(`SELECT * FROM ${table} ORDER BY id`));
    const ask = async (kind: 'preview' | 'import', body: unknown) => {
      const response = await me.importing(kind, zipped(body), GZIP);
      return { status: response.status, body: (await response.json()) as Any };
    };
    return { r, me, id, rows, ask, copy: { ...file, products } };
  }

  it('compressed, it replaces what was confirmed, adds the rest and keeps the history of the replaced one', async () => {
    const { me, r, id, ask, copy } = await large();
    const versions = r.query('SELECT * FROM product_acquisition_versions WHERE product_id = ? ORDER BY version', id);
    expect(Buffer.byteLength(JSON.stringify(copy))).toBeGreaterThan(MAX_REQUEST_BYTES);
    const { data } = (await ask('preview', { backup: copy })).body;
    expect([data.new.length, data.different]).toEqual([700, ['Café molido']]);
    expect(await ask('import', { backup: copy, plan: data.plan, different: 'REPLACE', confirmReplace: 1 })).toMatchObject({ status: 200, body: { data: { added: 700, replaced: 1 } } });
    expect(withoutDate(await me.backup()).products.toSorted((a: Any, b: Any) => (a.id < b.id ? -1 : 1))).toEqual(withoutDate(copy).products.toSorted((a: Any, b: Any) => (a.id < b.id ? -1 : 1)));
    expect(r.query('SELECT * FROM product_acquisition_versions WHERE product_id = ? ORDER BY version', id)).toEqual(versions);
    expect((await ask('preview', { backup: copy })).body.data).toMatchObject({ new: [], different: [], sameName: [] });
  });

  it.each([
    ['a product twice, first and last', (products: Any[]) => products.push({ ...products[0], quantityOnHand: 5 }), 'backup.products[701].id'],
    ['a wrong value in the last one', (products: Any[]) => Object.assign(products[700], { quantityOnHand: -1 }), 'backup.products[700].quantityOnHand'],
    ['a wrong purchase in the last one', (products: Any[]) => Object.assign(products[700], { purchases: [] }), 'backup.products[700].purchases'],
  ])('with %s, nothing changes, in the preview or without it', async (_name, damage, path) => {
    const { rows, ask, copy } = await large();
    const { plan } = (await ask('preview', { backup: copy })).body.data;
    const damaged = { ...copy, products: copy.products.slice() };
    damage(damaged.products);
    const before = rows();
    for (const [kind, body] of [['preview', { backup: damaged }], ['import', { backup: damaged, plan, different: 'REPLACE', confirmReplace: 1 }]] as const) {
      expect(await ask(kind, body)).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_FAILED', details: { fields: [{ path }] } } } });
    }
    expect(rows()).toEqual(before);
  });

  it.each([
    ['products', "NEW.name = 'Producto 699'"],
    ['product_acquisition_versions', '(SELECT count(*) FROM product_acquisition_versions) > 1500'],
    ['product_additional_costs', '(SELECT count(*) FROM product_additional_costs) > 1000'],
  ])('a failure while writing %s takes everything back, the replacement too', async (table, when) => {
    const { r, rows, ask, copy } = await large();
    const change = (sql: string) => {
      const db = new DatabaseSync(join(r.env.dir, 'sacacuenta.sqlite'));
      db.exec(sql);
      db.close();
    };
    const { plan } = (await ask('preview', { backup: copy })).body.data;
    const request = { backup: copy, plan, different: 'REPLACE', confirmReplace: 1 };
    const before = rows();
    change(`CREATE TRIGGER test_failure BEFORE INSERT ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'test'); END`);
    expect((await ask('import', request)).status).toBe(500);
    expect(rows()).toEqual(before);
    change('DROP TRIGGER test_failure');
    expect(await ask('import', request)).toMatchObject({ status: 200, body: { data: { added: 700, replaced: 1 } } }); // the preview was still good
  });

  it('comes in with as many products as the limit takes', async () => {
    const { me, ask, copy } = await large();
    const [own] = copy.products;
    const products = Array.from({ length: 4500 }, (_, index) => ({ ...own, notes: null, additionalCosts: [], purchases: own.purchases.slice(0, 1), id: `00000000-0000-4000-9000-${hex(index)}`, name: `Producto ${index}` }));
    const full = { ...copy, products };
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(MAX_BACKUP_BYTES * 0.9);
    const { plan } = (await ask('preview', { backup: full })).body.data;
    expect(await ask('import', { backup: full, plan })).toMatchObject({ status: 200, body: { data: { added: 4500, replaced: 0 } } });
    expect((await me.backup()).products).toHaveLength(4501);
  }, 60_000);

  it('is refused without unpacking more than the limit, or when it is not what it says', async () => {
    const { me, rows } = await large();
    const before = rows();
    const answer = async (body: Uint8Array, headers: Record<string, string> = GZIP) => {
      const response = await me.importing('preview', body, headers);
      return [response.status, ((await response.json()) as Any).error.code];
    };
    expect(await answer(zipped(' '.repeat(MAX_BACKUP_BYTES + 1)))).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expect(await answer(zipped(' '.repeat(200_000_000)))).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expect(await answer(zipped('{}').subarray(0, 12))).toEqual([400, 'MALFORMED_JSON']);
    expect(await answer(Buffer.from('{}'))).toEqual([400, 'MALFORMED_JSON']);
    expect(await answer(zipped('{}'), {})).toEqual([400, 'MALFORMED_JSON']);
    expect(await answer(zipped('no'))).toEqual([400, 'MALFORMED_JSON']);
    expect(rows()).toEqual(before);
  });

  it('one that is wrong everywhere stops being read at the first twenty faults', async () => {
    const { me } = await large();
    const response = await me.importing('preview', zipped(`{"backup":{"format":"sacacuenta-products","version":2,"exportedAt":"2030-01-01T00:00:00.000Z","products":[${'1,'.repeat(1_000_000)}1]}}`), GZIP);
    const { error } = (await response.json()) as Any;
    expect([response.status, error.details.fields.length, error.details.fields[19].path]).toEqual([400, 20, 'backup.products[19]']);
  });
});
