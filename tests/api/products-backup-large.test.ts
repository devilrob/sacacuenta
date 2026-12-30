/** Author: Roberto Martin — www.getconnection.us */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { partsOf, type Choices } from '../../src/app/backup-copy';
import { bringBackup, openBackup, type Opened } from '../../src/app/products/backup/model';
import { MAX_REQUEST_BYTES, handleBackup, handleImport } from '../../src/server/inventory/backup';
import { joinParts, parseBackup, parsePart } from '../../src/server/inventory/backup-schema';
import { handleProductRequest, type ProductHttpOptions } from '../../src/server/inventory/http';
import { installMigratedTemplate, newSessionEnv, seededIds } from '../identity/support';

/**
 * Copies of any size: what the site gives, the site takes back, whole or not at all. The code of the screen (it splits, compresses and asks) runs here against
 * the real handlers and the migrated SQLite.
 */

installMigratedTemplate();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const ORIGIN = 'http://localhost:3000';
const SAFE: Choices = { addSameName: false, replace: false };
const REPLACE: Choices = { addSameName: false, replace: true };
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
type Any = any;

let rigs = 0;
function rig() {
  rigs += 1;
  const env = newSessionEnv(`large-${rigs}`);
  vi.stubEnv('DATA_DIR', env.dir);
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`large-${rigs}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  const database = <T>(work: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(env.dir, 'sacacuenta.sqlite'));
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  const visitor = () => {
    let cookie: string | undefined;
    const sent: { path: string; bytes: number; gzip: boolean }[] = [];
    const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
      const headers = new Headers(init.headers);
      headers.set('host', 'localhost:3000');
      headers.set('origin', ORIGIN);
      if (cookie !== undefined) headers.set('cookie', cookie);
      const body = init.body === undefined ? undefined : await new Response(init.body).bytes();
      sent.push({ path, bytes: body?.byteLength ?? 0, gzip: headers.get('content-encoding') === 'gzip' });
      const request = new Request(`${ORIGIN}${path}`, { method: init.method ?? 'GET', headers, body: body as BodyInit | undefined });
      const kind = ({ '/api/products/import/parts': 'part', '/api/products/import/preview': 'preview', '/api/products/import': 'import' } as const)[path];
      const response = kind !== undefined ? await handleImport(kind, request, options) : path === '/api/products/backup' ? await handleBackup(request, options) : await handleProductRequest('create', request, null, options);
      cookie ??= response.headers.get('set-cookie')?.split(';')[0];
      env.clock.set(new Date(env.clock.now()).getTime() + 1000);
      return response;
    };
    const post = async (path: string, body: unknown): Promise<{ status: number; body: Any }> => {
      const response = await call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const open = async (text: string): Promise<Opened> => {
      const result = await openBackup(call, text);
      if (result.kind !== 'ok') throw new Error(`refused: ${result.kind}`);
      return result.opened;
    };
    return {
      sent,
      call,
      post,
      open,
      text: async () => (await call('/api/products/backup')).text(),
      openBackup: (text: string) => openBackup(call, text),
      bring: (opened: Opened, choices = SAFE) => bringBackup(call, opened, choices),
    };
  };
  const rows = () => database((db) => ['products', 'product_acquisition_versions', 'product_additional_costs'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((row) => ({ ...row }))));
  const waiting = () => database((db) => db.prepare('SELECT count(*) AS n FROM import_parts').get()?.['n']);
  return { env, visitor, rows, waiting, change: (sql: string) => database((db) => db.exec(sql)) };
}

const AT = '2030-01-10T10:00:00.000Z';
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const purchase = (over: Record<string, unknown> = {}) => ({ purchaseAmount: '12.5', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 4, purchasedAt: '2030-01-10', correctionReason: null, recordedAt: AT, rateSnapshot: { cupPerUnit: '410.5', source: 'personal', isMock: false, observedAt: null, proof: null }, ...over });
const cost = (n: number) => ({ label: `Gasto ${n}`, amount: '5', currency: 'CUP', basis: 'PER_LOT', addedAt: AT, removedAt: n % 2 === 0 ? AT : null });
const product = (n: number, over: Record<string, unknown> = {}) => ({ id: id(n), name: `Producto ${n}`, notes: null, quantityOnHand: 3, marginMode: 'MARGIN_ON_PRICE', marginPercent: '20', roundingMode: 'HALF_UP', roundingStep: '5', createdAt: AT, additionalCosts: [], purchases: [purchase()], ...over });
const copyOf = (products: unknown[], version = 2) => ({ format: 'sacacuenta-products', version, exportedAt: AT, products });
/** Purchases in the order of their dates, each third one a correction of the one before. */
const history = (count: number) => Array.from({ length: count }, (_, n) => purchase({ purchasedAt: `20${10 + Math.floor((n * 19) / count)}-05-05`, purchaseAmount: `${n + 1}`, correctionReason: n % 3 === 1 ? `Corregida ${n}: ${'ñ'.repeat(150)}` : null }));
const bytes = (value: unknown) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
/** The products of a copy in one order; its date is the only other thing that changes, and the extras have no order. */
const contents = (text: string): Any[] =>
  (JSON.parse(text) as Any).products.map((item: Any) => ({ ...item, additionalCosts: item.additionalCosts.map((entry: Any) => JSON.stringify(entry)).toSorted() })).toSorted((a: Any, b: Any) => (a.id < b.id ? -1 : 1));

describe('splitting a copy', () => {
  it('cut anywhere, the parts give exactly the whole file, in both versions', () => {
    const now = new Date('2030-01-15T12:00:00.000Z');
    const corrections = [purchase(), ...Array.from({ length: 8 }, (_, n) => purchase({ purchaseAmount: `${n + 2}`, correctionReason: `Corregida ${n}` }))];
    for (const file of [
      copyOf([product(1), product(2, { purchases: history(12), additionalCosts: Array.from({ length: 9 }, (_, n) => cost(n)) }), product(3), product(4, { purchases: history(7) }), product(5)]),
      copyOf([product(1), product(2, { purchases: corrections }), product(3, { additionalCosts: Array.from({ length: 12 }, (_, n) => cost(n)) })], 1),
    ]) {
      const whole = parseBackup(file, 'backup', now);
      expect(whole.ok).toBe(true);
      const cuts = new Set<number>();
      for (let max = 1300; max < bytes(file); max += 7) {
        const parts = partsOf(file, max) ?? [];
        cuts.add(parts.length);
        for (const part of parts) expect(bytes(part), `${max}`).toBeLessThanOrEqual(max + 60); // the names of the two fields
        const read = parts.map((part) => {
          const result = parsePart(part.backup, part.rest, now);
          if (!result.ok) throw new Error(`${max}: ${JSON.stringify(result)}`);
          return result.value;
        });
        expect(joinParts(read), `${max}`).toEqual(whole);
      }
      expect(cuts.size).toBeGreaterThan(3);
    }
  });

  it('a file that fits, or that is not a copy, is not split', () => {
    const file = copyOf([product(1)]);
    expect(partsOf(file, bytes(file) + 1)).toBeNull();
    expect(partsOf(file, bytes(file))).not.toBeNull();
    for (const other of [null, [], 'x', { products: 1 }]) expect(partsOf(other, 1)).toBeNull();
  });
});

describe('what the site gives, the site takes back', () => {
  /** Brings a copy, downloads it, opens the download with another visitor and downloads it again. */
  async function roundTrip(file: ReturnType<typeof copyOf>) {
    const r = rig();
    const [first, second] = [r.visitor(), r.visitor()];
    expect(await first.bring(await first.open(JSON.stringify(file)))).toEqual({ kind: 'ok' });
    const download = await first.text();
    expect(contents(download)).toEqual(contents(JSON.stringify(file)));
    second.sent.length = 0;
    const opened = await second.open(download);
    expect(await second.bring(opened)).toEqual({ kind: 'ok' });
    const requests = [...second.sent];
    expect(contents(await second.text())).toEqual(contents(download));
    for (const request of requests) expect(request.bytes).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    expect(r.waiting()).toBe(0);
    expect((await second.open(download)).preview).toMatchObject({ new: [], different: [], sameName: [] }); // and again adds nothing
    return { requests, download };
  }

  it.each([
    ['at the limit of one request', 900_000, 2],
    ['one byte over it', 900_001, 4],
    ['at the old limit of 3 MB', 3_000_000, 6],
    ['one byte over that', 3_000_001, 6],
  ])('%s', async (_name, size, requests) => {
    // `bytes` of a file count its last comma, as the screen does.
    const file = copyOf([]) as { products: Any[] } & ReturnType<typeof copyOf>;
    const filler = (n: number) => product(n, { notes: 'n'.repeat(1900) });
    const one = bytes(filler(1000)) + 1;
    const count = Math.floor((size - 3000) / one);
    for (let n = 0; n < count; n += 1) file.products.push(filler(1000 + n));
    let missing = size - 1 - bytes(file);
    while (missing > 0) {
      const extra = product(9000 + file.products.length, { notes: 'x' });
      const least = bytes(extra) + 1;
      const take = Math.min(missing, least + 1999);
      file.products.push({ ...extra, notes: 'x'.repeat(1 + take - least) });
      missing -= take;
    }
    expect(bytes(file) + 1).toBe(size);
    const trip = await roundTrip(file);
    expect(trip.requests).toHaveLength(requests);
  }, 60_000);

  it('5,000 products', async () => {
    const { download } = await roundTrip(copyOf(Array.from({ length: 5000 }, (_, n) => product(n))));
    expect(bytes(download)).toBeGreaterThan(2_000_000);
  }, 60_000);

  it('one product with 10,000 purchases and corrections and 2,000 extras, more than 3 MB by itself, between two others', async () => {
    const long = product(2, { purchases: history(10_000), additionalCosts: Array.from({ length: 2000 }, (_, n) => cost(n)) });
    const { download, requests } = await roundTrip(copyOf([product(1), long, product(3)]));
    expect(bytes(download)).toBeGreaterThan(3_000_000);
    expect(requests.filter(({ path }) => path.endsWith('/parts')).length).toBeGreaterThan(3);
  }, 60_000);

  it('in a browser that cannot compress', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const { requests } = await roundTrip(copyOf(Array.from({ length: 900 }, (_, n) => product(n, { notes: 'ñ'.repeat(1000) }))));
    expect(requests.every(({ gzip }) => !gzip)).toBe(true);
  }, 60_000);
});

describe('whole or not at all', () => {
  /** A visitor with one product, and a copy that changes it and adds 700. */
  async function large() {
    const r = rig();
    const me = r.visitor();
    const own = product(1, { purchases: history(5), additionalCosts: [cost(1)] });
    await me.bring(await me.open(JSON.stringify(copyOf([own]))));
    const copy = copyOf([{ ...own, quantityOnHand: 99 }, ...Array.from({ length: 700 }, (_, n) => product(100 + n, { notes: 'n'.repeat(1900) }))]);
    expect(partsOf(copy)).toHaveLength(2);
    return { ...r, me, copy };
  }

  it('replaces what was confirmed, adds the rest and keeps the history of the replaced one', async () => {
    const { me, rows, copy } = await large();
    const [, versions = []] = rows();
    const opened = await me.open(JSON.stringify(copy));
    expect([opened.preview.new.length, opened.preview.different]).toEqual([700, ['Producto 1']]);
    expect(await me.bring(opened, REPLACE)).toEqual({ kind: 'ok' });
    expect(contents(await me.text())).toEqual(contents(JSON.stringify(copy)));
    const kept = new Map((rows()[1] ?? []).map((row) => [row['id'], row]));
    for (const version of versions) expect(kept.get(version['id'])).toEqual(version);
  });

  it.each([
    ['a product twice, first and last', (products: Any[]) => products.push({ ...products[0], quantityOnHand: 5 })],
    ['a wrong value in the last one', (products: Any[]) => Object.assign(products[700], { quantityOnHand: -1 })],
    ['a long history that goes back in time where it was cut', (products: Any[]) => products.push(product(5, { purchases: [...history(4000), purchase({ purchasedAt: '2009-01-01' })] }))],
    ['a long history with an extra that is wrong', (products: Any[]) => products.push(product(5, { purchases: history(4000), additionalCosts: [{ ...cost(1), amount: '-1' }] }))],
    ['a value larger than a request', (products: Any[]) => Object.assign(products[700], { notes: 'n'.repeat(1_100_000) })],
  ])('with %s, it is refused before anything changes', async (_name, damage) => {
    const { me, rows, copy } = await large();
    damage(copy.products as Any[]);
    const before = rows();
    expect(await me.openBackup(JSON.stringify(copy))).toEqual({ kind: 'invalid' });
    expect(rows()).toEqual(before);
  }, 30_000);

  it.each([
    ['products', "NEW.name = 'Producto 799'"],
    ['product_acquisition_versions', '(SELECT count(*) FROM product_acquisition_versions) > 650'],
    ['product_additional_costs', '(SELECT count(*) FROM product_additional_costs) >= 1'],
  ])('a failure while writing %s takes everything back; the copy is still waiting and comes in when the failure ends', async (table, when) => {
    const { me, rows, change, waiting, copy } = await large();
    const opened = await me.open(JSON.stringify(copy));
    const before = rows();
    change(`CREATE TRIGGER test_failure BEFORE INSERT ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'test'); END`);
    expect(await me.bring(opened, REPLACE)).toEqual({ kind: 'error' });
    expect(rows()).toEqual(before);
    expect(waiting()).toBe(2);
    change('DROP TRIGGER test_failure');
    expect(await me.bring(opened, REPLACE)).toEqual({ kind: 'ok' });
    expect(waiting()).toBe(0);
  });

  it('the parts are not products: nobody sees them, and an unfinished copy leaves nothing', async () => {
    const { me, rows, copy } = await large();
    const before = [rows(), contents(await me.text())];
    await me.open(JSON.stringify(copy));
    expect([rows(), contents(await me.text())]).toEqual(before);
  });

  it('only its visitor can use it, once, and a newer one takes its place', async () => {
    const { me, visitor, rows, copy } = await large();
    const other = visitor();
    const opened = await me.open(JSON.stringify(copy));
    const { upload } = opened.source as { upload: string };
    const before = rows();
    expect((await other.post('/api/products/import/preview', { upload })).status).toBe(409);
    expect(await other.bring(opened)).toEqual({ kind: 'changed' });
    expect((await other.post('/api/products/import/parts', { backup: copyOf([]), upload, position: 2 })).status).toBe(409);
    expect(rows()).toEqual(before);
    const newer = await me.open(JSON.stringify(copy));
    expect(await me.bring(opened)).toEqual({ kind: 'changed' });
    expect(await me.bring(newer)).toEqual({ kind: 'ok' });
    expect(await me.bring(newer)).toEqual({ kind: 'changed' });
  });

  it('the parts go in order, and what is left behind is deleted after a day', async () => {
    const { env, visitor, waiting } = rig();
    const [me, other] = [visitor(), visitor()];
    const part = (over: Record<string, unknown>) => me.post('/api/products/import/parts', { backup: copyOf([product(1)]), upload: null, position: 0, ...over });
    expect((await part({ position: 1 })).status).toBe(409);
    const { upload } = (await part({})).body.data;
    for (const position of [0, 2]) expect((await part({ upload, position })).status).toBe(409);
    expect((await part({ upload, position: 1, backup: copyOf([product(2)]) })).status).toBe(200);
    for (const over of [{ upload: 'x' }, { upload: 1 }, { position: '1' }, { position: -1 }, { position: undefined }, { rest: {} }, { rest: { purchases: [], additionalCosts: [], name: 'x' } }, { user: 'x' }]) expect((await part(over)).status, JSON.stringify(over)).toBe(400);
    expect((await part({ backup: copyOf([], 3) })).body.error.code).toBe('UNSUPPORTED_VERSION');
    for (const body of [{ upload: 'x' }, { upload, backup: copyOf([]) }]) expect((await me.post('/api/products/import/preview', body)).status).toBe(400);
    expect(waiting()).toBe(2);
    env.clock.set(new Date(env.clock.now()).getTime() + 86_400_000);
    await other.post('/api/products/import/parts', { backup: copyOf([]), upload: null, position: 0 });
    expect(waiting()).toBe(1);
  });

  it('the end of a product without its beginning is refused', async () => {
    const me = rig().visitor();
    const { body } = await me.post('/api/products/import/parts', { backup: copyOf([product(1)]), rest: { purchases: [purchase()], additionalCosts: [] }, upload: null, position: 0 });
    expect((await me.post('/api/products/import/preview', { upload: body.data.upload })).body.error.details.fields).toMatchObject([{ path: 'rest', code: 'INVALID_FORMAT' }]);
  });
});

describe('the limits of a request', () => {
  it('a megabyte before and after decompressing it, exactly', async () => {
    const me = rig().visitor();
    const answer = async (body: Uint8Array | string, gzip = true) => {
      const response = await me.call('/api/products/import/preview', { method: 'POST', headers: { 'content-type': 'application/json', ...(gzip ? { 'content-encoding': 'gzip' } : {}) }, body: body as BodyInit });
      return [response.status, ((await response.json()) as Any).error?.code];
    };
    const exact = JSON.stringify({ backup: copyOf([]) });
    const padded = (size: number) => exact + ' '.repeat(size - exact.length);
    expect(await answer(padded(MAX_REQUEST_BYTES), false)).toEqual([200, undefined]);
    expect(await answer(padded(MAX_REQUEST_BYTES + 1), false)).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expect(await answer(gzipSync(padded(MAX_REQUEST_BYTES)))).toEqual([200, undefined]);
    expect(await answer(gzipSync(padded(MAX_REQUEST_BYTES + 1)))).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expect(await answer(gzipSync(' '.repeat(200_000_000)))).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expect(await answer(gzipSync('{}').subarray(0, 12))).toEqual([400, 'MALFORMED_JSON']);
    expect(await answer('{}')).toEqual([400, 'MALFORMED_JSON']);
    expect(await answer(gzipSync('{}'), false)).toEqual([400, 'MALFORMED_JSON']);
  });

  it('one that is wrong everywhere stops being read at the first twenty faults', async () => {
    const me = rig().visitor();
    const { status, body } = await me.post('/api/products/import/preview', { backup: copyOf(Array.from({ length: 400_000 }, () => 1)) });
    expect([status, body.error.details.fields.length, body.error.details.fields[19].path]).toEqual([400, 20, 'backup.products[19]']);
  });
});
