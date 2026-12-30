/** Author: Roberto Martin — www.getconnection.us */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { Choices } from '../../src/app/backup-copy';
import { bringBackup, openBackup, type Opened } from '../../src/app/products/backup/model';
import { handleBackup, handleImport } from '../../src/server/inventory/backup';
import { handleProductRequest, type ProductHttpOptions } from '../../src/server/inventory/http';
import { newSessionEnv, seededIds } from '../identity/support';

/** The code of the copy screen against the real handlers and a migrated SQLite, and test copies of any size. */

const ORIGIN = 'http://localhost:3000';
export const SAFE: Choices = { addSameName: false, replace: false };
export const REPLACE: Choices = { addSameName: false, replace: true };
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
export type Any = any;

let rigs = 0;
export function rig() {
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

export const AT = '2030-01-10T10:00:00.000Z';
export const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const purchase = (over: Record<string, unknown> = {}) => ({ purchaseAmount: '12.5', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 4, purchasedAt: '2030-01-10', correctionReason: null, recordedAt: AT, rateSnapshot: { cupPerUnit: '410.5', source: 'personal', isMock: false, observedAt: null, proof: null }, ...over });
export const cost = (n: number) => ({ label: `Gasto ${n}`, amount: '5', currency: 'CUP', basis: 'PER_LOT', addedAt: AT, removedAt: n % 2 === 0 ? AT : null });
export const product = (n: number, over: Record<string, unknown> = {}) => ({ id: id(n), name: `Producto ${n}`, notes: null, quantityOnHand: 3, marginMode: 'MARGIN_ON_PRICE', marginPercent: '20', roundingMode: 'HALF_UP', roundingStep: '5', createdAt: AT, additionalCosts: [], purchases: [purchase()], ...over });
export const copyOf = (products: unknown[], version = 2) => ({ format: 'sacacuenta-products', version, exportedAt: AT, products });
/** Purchases in the order of their dates, each third one a correction of the one before. */
export const history = (count: number) => Array.from({ length: count }, (_, n) => purchase({ purchasedAt: `20${10 + Math.floor((n * 19) / count)}-05-05`, purchaseAmount: `${n + 1}`, correctionReason: n % 3 === 1 ? `Corregida ${n}: ${'ñ'.repeat(150)}` : null }));
export const bytes = (value: unknown) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
/** The products of a copy in one order; its date is the only other thing that changes, and the extras have no order. */
export const contents = (text: string): Any[] =>
  (JSON.parse(text) as Any).products.map((item: Any) => ({ ...item, additionalCosts: item.additionalCosts.map((entry: Any) => JSON.stringify(entry)).toSorted() })).toSorted((a: Any, b: Any) => (a.id < b.id ? -1 : 1));
