/** Author: Roberto Martin — www.getconnection.us */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { FIRST_ACQUISITION_VERSION, INVENTORY_LIMITS, USER_RATE_SNAPSHOT_SOURCE } from '../../src/domain/inventory/model';
import { closeDatabase, migrationExecutor, openDatabase } from '../../src/server/db/connection';
import { runMigrations } from '../../src/server/db/migrate';

/**
 * Inventory schema (migration 0004; ARC-ENT-8/9/10, ARC-ENT-1, ARC-COST-2/3/5/6/7/8, ARC-NUM-3,
 * ARC-DB-5). The schema itself is under test: the real migration set is applied to a fresh database by the real
 * runner, then SQLite metadata (PRAGMA table_info / foreign_key_list / index_list, sqlite_master) and raw SQL on a
 * plain `node:sqlite` handle prove the columns, CHECKs, NOT NULLs, foreign keys, the `(product_id, version)` UNIQUE,
 * the `user_id` index and the immutability triggers. The raw handle enables `foreign_keys` exactly as the managed
 * connection does (ARC-DB-1); one test also goes through the managed connection. All data is synthetic.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const MIGRATION_FILE = '0004_inventory.sql';
const T0 = '2026-09-23T10:00:00.000Z';
const T1 = '2026-09-23T11:00:00.000Z';

const dirs: string[] = [];
const raws: DatabaseSync[] = [];
afterEach(() => {
  for (const raw of raws.splice(0)) raw.close();
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-inventory-'));
  dirs.push(dir);
  return dir;
}

/** Applies the REAL migration set with the real runner, closes the managed connection and opens a raw handle. */
function migratedRaw(): DatabaseSync {
  const dir = dataDir();
  expect(runMigrations(openDatabase({ dataDir: dir })).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  closeDatabase();
  const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON');
  raws.push(raw);
  return raw;
}

type Row = Record<string, string | number | null>;

function insert(raw: DatabaseSync, table: string, row: Row): void {
  const columns = Object.keys(row);
  raw.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
}

function user(raw: DatabaseSync): string {
  const id = randomUUID();
  insert(raw, 'users', { id, created_at: T0, last_seen_at: T0, status: 'ACTIVE' });
  return id;
}

const productRow = (userId: string, overrides: Row = {}): Row => ({
  id: randomUUID(),
  user_id: userId,
  name: 'Synthetic widget',
  notes: null,
  quantity_on_hand: 10,
  margin_mode: 'MARKUP_ON_COST',
  margin_percent: '30',
  rounding_mode: 'HALF_UP',
  rounding_step: '1',
  created_at: T0,
  updated_at: T0,
  deleted_at: null,
  ...overrides,
});

const versionRow = (productId: string, overrides: Row = {}): Row => ({
  id: randomUUID(),
  product_id: productId,
  version: 1,
  supersedes_id: null,
  purchase_amount: '100.00',
  purchase_currency: 'USD',
  amount_basis: 'PER_LOT',
  quantity_purchased: 4,
  purchased_at: '2026-09-20',
  rate_snapshot_cup_per_unit: '710.00',
  rate_snapshot_source: 'mock',
  rate_snapshot_is_mock: 1,
  correction_reason: null,
  created_at: T0,
  ...overrides,
});

const costRow = (productId: string, overrides: Row = {}): Row => ({
  id: randomUUID(),
  product_id: productId,
  label: 'freight',
  amount: '500',
  currency: 'EUR',
  basis: 'PER_LOT',
  created_at: T0,
  removed_at: null,
  ...overrides,
});

/** A user and one product; returns the product id. */
function product(raw: DatabaseSync, overrides: Row = {}): string {
  const row = productRow(user(raw), overrides);
  insert(raw, 'products', row);
  return String(row['id']);
}

function version(raw: DatabaseSync, productId: string, overrides: Row = {}): string {
  const row = versionRow(productId, overrides);
  insert(raw, 'product_acquisition_versions', row);
  return String(row['id']);
}

/**
 * Exact column contract in PRAGMA table_info order: name, declared type, notnull, dflt_value, pk. `dflt_value` is kept
 * so a DB default is visible: ARC-ENT-8/9/10 give no column a DB default (creation defaults such as `MARKUP_ON_COST`
 * and `HALF_UP` belong to the service, ARC-CALC-9; `amount_basis`/`basis` have none, ARC-COST-7), so every expected
 * `dflt_value` is SQL NULL, which `node:sqlite` returns as `null`.
 */
const columns = (raw: DatabaseSync, table: string) =>
  raw.prepare(`PRAGMA table_info(${table})`).all().map((c) => [c['name'], c['type'], c['notnull'], c['dflt_value'], c['pk']]);
const foreignKeys = (raw: DatabaseSync, table: string) =>
  raw.prepare(`PRAGMA foreign_key_list(${table})`).all().map((f) => [f['from'], f['table'], f['to']]).sort();
const count = (raw: DatabaseSync, table: string) => raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.['n'];

describe('migration 0004_inventory: registration and structure (ARC-ENT-8/9/10, ARC-ENT-1, ARC-DB-2)', () => {
  it('is applied after 0001–0003 by the real runner as id 4 `inventory` with the file checksum; a second run applies nothing', () => {
    const dir = dataDir();
    const db = openDatabase({ dataDir: dir });
    expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(runMigrations(db).applied).toEqual([]);
    closeDatabase();
    const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
    raws.push(raw);
    const checksum = createHash('sha256').update(readFileSync(join(root, 'migrations', MIGRATION_FILE))).digest('hex');
    expect(raw.prepare('SELECT id, name, checksum FROM schema_migrations WHERE id = 4').get()).toEqual({ id: 4, name: 'inventory', checksum });
    expect(raw.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map((r) => r['id'])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });

  it('creates the three tables as STRICT tables with exactly the ARC-ENT columns, types, NOT NULLs and no DB defaults', () => {
    const raw = migratedRaw();
    for (const table of ['products', 'product_acquisition_versions', 'product_additional_costs']) {
      expect(raw.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(table), table).toEqual({ strict: 1 });
    }
    expect(columns(raw, 'products')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['user_id', 'TEXT', 1, null, 0],
      ['name', 'TEXT', 1, null, 0],
      ['notes', 'TEXT', 0, null, 0],
      ['quantity_on_hand', 'INTEGER', 1, null, 0],
      ['margin_mode', 'TEXT', 1, null, 0],
      ['margin_percent', 'TEXT', 1, null, 0],
      ['rounding_mode', 'TEXT', 1, null, 0],
      ['rounding_step', 'TEXT', 1, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
      ['updated_at', 'TEXT', 1, null, 0],
      ['deleted_at', 'TEXT', 0, null, 0],
      ['portable_id', 'TEXT', 0, null, 0],
    ]);
    expect(columns(raw, 'product_acquisition_versions')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['product_id', 'TEXT', 1, null, 0],
      ['version', 'INTEGER', 1, null, 0],
      ['supersedes_id', 'TEXT', 0, null, 0],
      ['purchase_amount', 'TEXT', 1, null, 0],
      ['purchase_currency', 'TEXT', 1, null, 0],
      ['amount_basis', 'TEXT', 1, null, 0],
      ['quantity_purchased', 'INTEGER', 1, null, 0],
      ['purchased_at', 'TEXT', 1, null, 0],
      ['rate_snapshot_cup_per_unit', 'TEXT', 0, null, 0],
      ['rate_snapshot_source', 'TEXT', 0, null, 0],
      ['rate_snapshot_is_mock', 'INTEGER', 1, null, 0],
      ['correction_reason', 'TEXT', 0, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
      ['rate_snapshot_observed_at', 'TEXT', 0, null, 0],
      ['is_new_purchase', 'INTEGER', 1, '0', 0], // 0018
    ]);
    expect(columns(raw, 'product_additional_costs')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['product_id', 'TEXT', 1, null, 0],
      ['label', 'TEXT', 1, null, 0],
      ['amount', 'TEXT', 1, null, 0],
      ['currency', 'TEXT', 1, null, 0],
      ['basis', 'TEXT', 1, null, 0],
      ['created_at', 'TEXT', 1, null, 0],
      ['removed_at', 'TEXT', 0, null, 0],
    ]);
  });

  it('declares the foreign keys: products→users, versions→products and →versions (supersedes), costs→products', () => {
    const raw = migratedRaw();
    expect(foreignKeys(raw, 'products')).toEqual([['user_id', 'users', 'id']]);
    expect(foreignKeys(raw, 'product_acquisition_versions')).toEqual([
      ['product_id', 'products', 'id'],
      ['supersedes_id', 'product_acquisition_versions', 'id'],
    ]);
    expect(foreignKeys(raw, 'product_additional_costs')).toEqual([['product_id', 'products', 'id']]);
  });

  it('indexes products.user_id and makes (product_id, version) and (user_id, portable_id) UNIQUE; no other index is added', () => {
    const raw = migratedRaw();
    const indexColumns = (name: string) => raw.prepare(`PRAGMA index_info('${name}')`).all().map((c) => c['name']);
    expect(raw.prepare('PRAGMA index_list(products)').all().map((i) => [i['name'], i['unique'], i['origin']]).sort()).toEqual([
      ['products_portable_id_idx', 1, 'c'], // 0017: one live product of a visitor for each one of a copy
      ['products_user_id_idx', 0, 'c'],
      ['sqlite_autoindex_products_1', 1, 'pk'],
    ]);
    expect(indexColumns('products_user_id_idx')).toEqual(['user_id']);
    const versionIndexes = raw.prepare('PRAGMA index_list(product_acquisition_versions)').all();
    const unique = versionIndexes.filter((i) => i['origin'] === 'u');
    expect(unique.map((i) => i['unique'])).toEqual([1]);
    expect(indexColumns(String(unique[0]?.['name']))).toEqual(['product_id', 'version']);
    expect(versionIndexes.filter((i) => i['origin'] === 'c')).toEqual([]);
    expect(raw.prepare('PRAGMA index_list(product_additional_costs)').all().filter((i) => i['origin'] === 'c')).toEqual([]);
  });

  it('installs exactly the inventory triggers (chain, append-only, soft delete, set-once)', () => {
    const raw = migratedRaw();
    const triggers = raw
      .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('products', 'product_acquisition_versions', 'product_additional_costs') ORDER BY name")
      .all()
      .map((t) => [t['name'], t['tbl_name']]);
    expect(triggers).toEqual([
      ['product_acquisition_versions_chain', 'product_acquisition_versions'],
      ['product_acquisition_versions_no_delete', 'product_acquisition_versions'],
      ['product_acquisition_versions_no_update', 'product_acquisition_versions'],
      ['product_additional_costs_no_delete', 'product_additional_costs'],
      ['product_additional_costs_remove_once_only', 'product_additional_costs'],
      ['products_immutable_columns', 'products'],
      ['products_no_delete', 'products'],
      ['products_portable_id_immutable', 'products'], // 0017
    ]);
  });
});

describe('decimals are TEXT and stored verbatim (ARC-NUM-3, ARC-NUM-8, ARC-DB-5)', () => {
  it('every decimal column is declared TEXT and round-trips the accepted string exactly', () => {
    const raw = migratedRaw();
    const productId = product(raw, { margin_percent: '30.50', rounding_step: '0.50' });
    const versionId = version(raw, productId, { purchase_amount: '100.000000', rate_snapshot_cup_per_unit: '710.00' });
    insert(raw, 'product_additional_costs', costRow(productId, { amount: '20.10' }));
    const types = raw
      .prepare(
        `SELECT typeof(p.margin_percent) AS a, typeof(p.rounding_step) AS b, typeof(v.purchase_amount) AS c,
                typeof(v.rate_snapshot_cup_per_unit) AS d, typeof(c.amount) AS e,
                p.margin_percent AS mp, p.rounding_step AS rs, v.purchase_amount AS pa, v.rate_snapshot_cup_per_unit AS r, c.amount AS am
         FROM products p JOIN product_acquisition_versions v ON v.product_id = p.id JOIN product_additional_costs c ON c.product_id = p.id
         WHERE v.id = ?`,
      )
      .get(versionId);
    expect(types).toEqual({ a: 'text', b: 'text', c: 'text', d: 'text', e: 'text', mp: '30.50', rs: '0.50', pa: '100.000000', r: '710.00', am: '20.10' });
    const declared = (table: string, column: string) => columns(raw, table).find((c) => c[0] === column)?.[1];
    for (const [table, column] of [
      ['products', 'margin_percent'],
      ['products', 'rounding_step'],
      ['product_acquisition_versions', 'purchase_amount'],
      ['product_acquisition_versions', 'rate_snapshot_cup_per_unit'],
      ['product_additional_costs', 'amount'],
    ] as const) {
      expect(declared(table, column), `${table}.${column}`).toBe('TEXT');
    }
  });
});

describe('products CHECKs and NOT NULLs (ARC-ENT-8, ARC-NUM-3)', () => {
  it('accepts valid rows, including both margin modes at their bounds and the model limits', () => {
    const raw = migratedRaw();
    const owner = user(raw);
    for (const overrides of [
      {},
      { notes: 'n'.repeat(INVENTORY_LIMITS.productNotesMaxLength), quantity_on_hand: 0 },
      { name: 'x'.repeat(INVENTORY_LIMITS.productNameMaxLength), quantity_on_hand: INVENTORY_LIMITS.quantityOnHandMax },
      { margin_mode: 'MARKUP_ON_COST', margin_percent: '10000' },
      { margin_mode: 'MARKUP_ON_COST', margin_percent: '10000.0000' },
      { margin_mode: 'MARKUP_ON_COST', margin_percent: '0' },
      { margin_mode: 'MARGIN_ON_PRICE', margin_percent: '99.9999' },
      { margin_mode: 'MARGIN_ON_PRICE', margin_percent: '0.5' },
      { rounding_mode: 'HALF_EVEN', rounding_step: '0.000001' },
      { rounding_mode: 'UP', rounding_step: '999999999.999999' },
      { rounding_mode: 'DOWN', rounding_step: '50' },
      { deleted_at: T1, updated_at: T1 },
    ] as Row[]) {
      insert(raw, 'products', productRow(owner, overrides));
    }
    expect(count(raw, 'products')).toBe(12);
  });

  it('rejects each column outside its contract at the storage layer', () => {
    const raw = migratedRaw();
    const owner = user(raw);
    const rejected: Row[] = [
      { id: 'not-a-uuid' },
      { id: randomUUID().toUpperCase() },
      { name: '' },
      { name: ' padded' },
      { name: 'padded\n' },
      { name: 'x'.repeat(INVENTORY_LIMITS.productNameMaxLength + 1) },
      { notes: '' },
      { notes: 'n'.repeat(INVENTORY_LIMITS.productNotesMaxLength + 1) },
      { quantity_on_hand: -1 },
      { quantity_on_hand: INVENTORY_LIMITS.quantityOnHandMax + 1 },
      { margin_mode: 'markup' },
      { margin_percent: '-1' },
      { margin_percent: '1e3' },
      { margin_percent: '01' },
      { margin_percent: '30.12345' },
      { margin_percent: '10000.0001' },
      { margin_percent: '10001' },
      { margin_percent: '123456' },
      { margin_mode: 'MARGIN_ON_PRICE', margin_percent: '100' },
      { margin_mode: 'MARGIN_ON_PRICE', margin_percent: '100.0000' },
      { margin_mode: 'MARGIN_ON_PRICE', margin_percent: '150' },
      { rounding_mode: 'half_up' },
      { rounding_mode: 'CEILING' },
      { rounding_step: '0' },
      { rounding_step: '0.0000001' },
      { rounding_step: '1000000000' },
      { rounding_step: '.5' },
      { created_at: '2026-09-23T10:00:00Z' },
      { updated_at: '2026-09-23 10:00:00' },
      { deleted_at: 'yesterday' },
    ];
    for (const overrides of rejected) {
      expect(() => insert(raw, 'products', productRow(owner, overrides)), JSON.stringify(overrides)).toThrow(/CHECK constraint failed/);
    }
    for (const column of ['id', 'user_id', 'name', 'quantity_on_hand', 'margin_mode', 'margin_percent', 'rounding_mode', 'rounding_step', 'created_at', 'updated_at']) {
      expect(() => insert(raw, 'products', productRow(owner, { [column]: null })), column).toThrow(/NOT NULL constraint failed/);
    }
    expect(count(raw, 'products')).toBe(0);
  });
});

describe('product_acquisition_versions CHECKs (ARC-ENT-9, ARC-NUM-3, ARC-COST-7)', () => {
  it('accepts valid first versions, including CUP, PER_UNIT, a user-entered rate and the bounds', () => {
    const raw = migratedRaw();
    const cases: Row[] = [
      {},
      { purchase_currency: 'CUP', rate_snapshot_cup_per_unit: null, rate_snapshot_source: null, rate_snapshot_is_mock: 0 },
      { amount_basis: 'PER_UNIT', quantity_purchased: INVENTORY_LIMITS.quantityPurchasedMax },
      { rate_snapshot_source: USER_RATE_SNAPSHOT_SOURCE, rate_snapshot_is_mock: 0 },
      { rate_snapshot_source: 'eltoque', rate_snapshot_is_mock: 0, purchase_currency: 'ZELLE' },
      { purchase_amount: '999999999999.999999', rate_snapshot_cup_per_unit: '0.000001' },
      { purchase_amount: '0.000001', purchased_at: '2024-02-29' },
    ];
    for (const overrides of cases) version(raw, product(raw), overrides);
    expect(count(raw, 'product_acquisition_versions')).toBe(cases.length);
  });

  it('rejects each column outside its contract at the storage layer', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const rejected: Row[] = [
      { id: 'NOT-A-UUID' },
      { version: 0 },
      { version: -1 },
      { purchase_amount: '0' },
      { purchase_amount: '0.000000' },
      { purchase_amount: '1000000000000' },
      { purchase_amount: '1.1234567' },
      { purchase_amount: '1,5' },
      { purchase_amount: '+1' },
      { purchase_amount: 'NaN' },
      { purchase_currency: 'usd' },
      { purchase_currency: 'US' },
      { purchase_currency: 'US-D' },
      { amount_basis: 'per_lot' },
      { amount_basis: 'TOTAL' },
      { quantity_purchased: 0 },
      { quantity_purchased: INVENTORY_LIMITS.quantityPurchasedMax + 1 },
      { purchased_at: '2026-09-20T00:00:00.000Z' },
      { purchased_at: '2026-9-20' },
      { purchased_at: '2026-02-30' },
      { purchased_at: '2026-02-29' },
      { rate_snapshot_cup_per_unit: '0' },
      { rate_snapshot_cup_per_unit: '1000000000' },
      { rate_snapshot_cup_per_unit: '710.0000001' },
      { rate_snapshot_source: '' },
      { rate_snapshot_is_mock: 2 },
      { created_at: '2026-09-23' },
    ];
    for (const overrides of rejected) {
      expect(() => version(raw, productId, overrides), JSON.stringify(overrides)).toThrow(/CHECK constraint failed/);
    }
    for (const column of ['id', 'product_id', 'version', 'purchase_amount', 'purchase_currency', 'amount_basis', 'quantity_purchased', 'purchased_at', 'rate_snapshot_is_mock', 'created_at']) {
      expect(() => version(raw, productId, { [column]: null }), column).toThrow(/NOT NULL constraint failed/);
    }
    expect(count(raw, 'product_acquisition_versions')).toBe(0);
  });
});

describe('acquisition rate snapshot semantics (ARC-COST-5, ARC-COST-9, ARC-ENT-9)', () => {
  it('a NULL snapshot is stored as NULL (unavailable), never as zero, and zero is not a valid rate', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const id = version(raw, productId, { rate_snapshot_cup_per_unit: null, rate_snapshot_source: null, rate_snapshot_is_mock: 0 });
    expect(raw.prepare('SELECT rate_snapshot_cup_per_unit AS r, rate_snapshot_source AS s, typeof(rate_snapshot_cup_per_unit) AS t FROM product_acquisition_versions WHERE id = ?').get(id)).toEqual({
      r: null,
      s: null,
      t: 'null',
    });
    expect(() => version(raw, product(raw), { rate_snapshot_cup_per_unit: '0', rate_snapshot_source: 'user', rate_snapshot_is_mock: 0 })).toThrow(/CHECK constraint failed/);
  });

  it('rate and source are both NULL or both present; a CUP purchase has no snapshot; is_mock is 0 for NULL or user snapshots', () => {
    const raw = migratedRaw();
    const rejected: Row[] = [
      { rate_snapshot_cup_per_unit: null, rate_snapshot_source: 'mock', rate_snapshot_is_mock: 0 },
      { rate_snapshot_cup_per_unit: '710.00', rate_snapshot_source: null, rate_snapshot_is_mock: 0 },
      { purchase_currency: 'CUP', rate_snapshot_cup_per_unit: '1', rate_snapshot_source: 'user', rate_snapshot_is_mock: 0 },
      { purchase_currency: 'CUP', rate_snapshot_cup_per_unit: '1', rate_snapshot_source: 'mock', rate_snapshot_is_mock: 1 },
      { rate_snapshot_cup_per_unit: null, rate_snapshot_source: null, rate_snapshot_is_mock: 1 },
      { rate_snapshot_source: 'user', rate_snapshot_is_mock: 1 },
    ];
    for (const overrides of rejected) {
      expect(() => version(raw, product(raw), overrides), JSON.stringify(overrides)).toThrow(/CHECK constraint failed/);
    }
    // Accepted counterparts: an unavailable non-CUP snapshot, a mock snapshot flagged as mock, a user snapshot not flagged.
    version(raw, product(raw), { rate_snapshot_cup_per_unit: null, rate_snapshot_source: null, rate_snapshot_is_mock: 0 });
    version(raw, product(raw), { rate_snapshot_source: 'mock', rate_snapshot_is_mock: 1 });
    version(raw, product(raw), { rate_snapshot_source: 'user', rate_snapshot_is_mock: 0 });
    expect(count(raw, 'product_acquisition_versions')).toBe(3);
  });
});

describe('acquisition version chain (ARC-COST-8 refining)', () => {
  it('accepts v1 without link or reason, then v2 and v3 each superseding the previous version with a reason', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const v1 = version(raw, productId, { version: FIRST_ACQUISITION_VERSION });
    const v2 = version(raw, productId, { version: 2, supersedes_id: v1, correction_reason: 'Typo in the amount', purchase_amount: '110.00' });
    version(raw, productId, { version: 3, supersedes_id: v2, correction_reason: 'x'.repeat(INVENTORY_LIMITS.correctionReasonMaxLength) });
    expect(raw.prepare('SELECT version, supersedes_id, correction_reason FROM product_acquisition_versions ORDER BY version').all().map((r) => [r['version'], r['supersedes_id'] !== null, r['correction_reason'] !== null])).toEqual([
      [1, false, false],
      [2, true, true],
      [3, true, true],
    ]);
  });

  it('rejects v1 with a link or a reason, and a later version without a link or without a reason', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const v1 = version(raw, productId);
    const other = version(raw, product(raw));
    for (const overrides of [
      { version: 1, supersedes_id: other },
      { version: 1, correction_reason: 'not allowed on v1' },
      { version: 2, supersedes_id: v1, correction_reason: null },
      { version: 2, supersedes_id: v1, correction_reason: '' },
      { version: 2, supersedes_id: v1, correction_reason: ' padded' },
      { version: 2, supersedes_id: v1, correction_reason: 'x'.repeat(INVENTORY_LIMITS.correctionReasonMaxLength + 1) },
    ] as Row[]) {
      expect(() => version(raw, productId, overrides), JSON.stringify(overrides)).toThrow(/CHECK constraint failed/);
    }
    // Without a link the BEFORE INSERT chain trigger refuses the row even before the table CHECK is evaluated.
    expect(() => version(raw, productId, { version: 2, supersedes_id: null, correction_reason: 'missing link' })).toThrow(/chain: version n must supersede/);
    expect(count(raw, 'product_acquisition_versions')).toBe(2);
  });

  it('a later version must supersede version n − 1 of the SAME product (trigger)', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const otherProduct = product(raw);
    const v1 = version(raw, productId);
    const foreignV1 = version(raw, otherProduct);
    const v2 = version(raw, productId, { version: 2, supersedes_id: v1, correction_reason: 'first correction' });
    for (const overrides of [
      { version: 3, supersedes_id: v1, correction_reason: 'skips version 2' },
      { version: 4, supersedes_id: v2, correction_reason: 'gap in the chain' },
      { version: 3, supersedes_id: foreignV1, correction_reason: 'another product' },
      { version: 3, supersedes_id: randomUUID(), correction_reason: 'no such version' },
    ] as Row[]) {
      expect(() => version(raw, productId, overrides), JSON.stringify(overrides)).toThrow(/chain: version n must supersede version n - 1 of the same product/);
    }
    expect(() => version(raw, otherProduct, { version: 2, supersedes_id: v1, correction_reason: 'links across products' })).toThrow(/chain/);
    expect(count(raw, 'product_acquisition_versions')).toBe(3);
  });

  it('UNIQUE(product_id, version): a duplicate version of one product fails; the same number on another product is fine', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    version(raw, productId);
    expect(() => version(raw, productId)).toThrow(/UNIQUE constraint failed: product_acquisition_versions\.product_id, product_acquisition_versions\.version/);
    version(raw, product(raw));
    expect(count(raw, 'product_acquisition_versions')).toBe(2);
  });
});

describe('product_acquisition_versions is APPEND-ONLY (ARC-COST-3, ARC-ENT-9)', () => {
  it('every UPDATE and every DELETE fails and leaves the row byte-identical', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const id = version(raw, productId);
    const row = () => raw.prepare('SELECT * FROM product_acquisition_versions WHERE id = ?').get(id);
    const before = row();
    for (const assignment of [
      "purchase_amount = '120.00'",
      "purchase_currency = 'EUR'",
      "amount_basis = 'PER_UNIT'",
      'quantity_purchased = 5',
      "purchased_at = '2026-09-21'",
      'rate_snapshot_cup_per_unit = NULL, rate_snapshot_source = NULL, rate_snapshot_is_mock = 0',
      "rate_snapshot_cup_per_unit = '730.00'",
      'version = 1',
      "created_at = '2026-09-23T12:00:00.000Z'",
      'id = id',
    ]) {
      expect(() => raw.prepare(`UPDATE product_acquisition_versions SET ${assignment} WHERE id = ?`).run(id), assignment).toThrow(/append-only: UPDATE is not allowed/);
    }
    expect(() => raw.prepare('DELETE FROM product_acquisition_versions WHERE id = ?').run(id)).toThrow(/append-only: DELETE is not allowed/);
    expect(() => raw.prepare('DELETE FROM product_acquisition_versions').run()).toThrow(/append-only: DELETE is not allowed/);
    expect(row()).toEqual(before);
  });
});

describe('products and additional costs mutability (ARC-ENT-1(g), ARC-ENT-8/10, ARC-COST-6)', () => {
  it('products: MUTABLE fields update; id, user_id and created_at never change; deleted_at is set once; DELETE fails', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const otherUser = user(raw);
    raw.prepare("UPDATE products SET name = 'Renamed', notes = 'kept', quantity_on_hand = 3, margin_mode = 'MARGIN_ON_PRICE', margin_percent = '25', rounding_mode = 'DOWN', rounding_step = '5', updated_at = ? WHERE id = ?").run(T1, productId);
    for (const assignment of [`user_id = '${otherUser}'`, `id = '${randomUUID()}'`, `created_at = '${T1}'`]) {
      expect(() => raw.prepare(`UPDATE products SET ${assignment} WHERE id = ?`).run(productId), assignment).toThrow(/immutable/);
    }
    raw.prepare('UPDATE products SET deleted_at = ? WHERE id = ?').run(T1, productId);
    expect(() => raw.prepare('UPDATE products SET deleted_at = NULL WHERE id = ?').run(productId)).toThrow(/deleted_at is set once/);
    expect(() => raw.prepare("UPDATE products SET deleted_at = '2026-09-23T12:00:00.000Z' WHERE id = ?").run(productId)).toThrow(/deleted_at is set once/);
    expect(() => raw.prepare('DELETE FROM products WHERE id = ?').run(productId)).toThrow(/DELETE is not allowed/);
    expect(raw.prepare('SELECT name, deleted_at FROM products WHERE id = ?').get(productId)).toEqual({ name: 'Renamed', deleted_at: T1 });
  });

  it('additional costs: valid rows (zero amount allowed); CHECKs; never edited except a one-time removed_at; DELETE fails', () => {
    const raw = migratedRaw();
    const productId = product(raw);
    const accepted: Row[] = [{}, { amount: '0', currency: 'CUP', basis: 'PER_UNIT' }, { amount: '999999999999.999999', label: 'l'.repeat(INVENTORY_LIMITS.additionalCostLabelMaxLength) }];
    for (const overrides of accepted) insert(raw, 'product_additional_costs', costRow(productId, overrides));
    for (const overrides of [
      { id: 'x' },
      { label: '' },
      { label: ' padded' },
      { label: 'l'.repeat(INVENTORY_LIMITS.additionalCostLabelMaxLength + 1) },
      { amount: '-1' },
      { amount: '00' },
      { amount: '1.1234567' },
      { amount: '1000000000000' },
      { currency: 'eur' },
      { basis: 'LOT' },
      { created_at: 'later today' },
      { removed_at: '2026-09-23' },
    ] as Row[]) {
      expect(() => insert(raw, 'product_additional_costs', costRow(productId, overrides)), JSON.stringify(overrides)).toThrow(/CHECK constraint failed/);
    }
    for (const column of ['id', 'product_id', 'label', 'amount', 'currency', 'basis', 'created_at']) {
      expect(() => insert(raw, 'product_additional_costs', costRow(productId, { [column]: null })), column).toThrow(/NOT NULL constraint failed/);
    }
    const id = String(raw.prepare('SELECT id FROM product_additional_costs ORDER BY rowid LIMIT 1').get()?.['id']);
    for (const assignment of ["amount = '600'", "label = 'other'", "currency = 'USD'", "basis = 'PER_UNIT'", `removed_at = '${T1}', amount = '1'`]) {
      expect(() => raw.prepare(`UPDATE product_additional_costs SET ${assignment} WHERE id = ?`).run(id), assignment).toThrow(/immutable/);
    }
    raw.prepare('UPDATE product_additional_costs SET removed_at = ? WHERE id = ?').run(T1, id);
    expect(() => raw.prepare('UPDATE product_additional_costs SET removed_at = NULL WHERE id = ?').run(id)).toThrow(/immutable/);
    expect(() => raw.prepare('DELETE FROM product_additional_costs WHERE id = ?').run(id)).toThrow(/DELETE is not allowed/);
    expect(count(raw, 'product_additional_costs')).toBe(accepted.length);
  });
});

describe('foreign keys reject orphans (ARC-ENT-1(h), ARC-DB-1)', () => {
  it('raw SQL with foreign_keys ON: product→unknown user, version→unknown product, cost→unknown product all fail', () => {
    const raw = migratedRaw();
    expect(() => insert(raw, 'products', productRow(randomUUID()))).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => version(raw, randomUUID())).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => insert(raw, 'product_additional_costs', costRow(randomUUID()))).toThrow(/FOREIGN KEY constraint failed/);
    // supersedes_id to a nonexistent version is refused by the chain trigger before the FK check (see the chain test).
    expect(() => version(raw, product(raw), { version: 2, supersedes_id: randomUUID(), correction_reason: 'orphan link' })).toThrow(/chain/);
    expect(count(raw, 'products')).toBe(1);
    expect(count(raw, 'product_acquisition_versions')).toBe(0);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('the managed connection (foreign_keys = ON per ARC-DB-1) rejects an orphan product too', () => {
    const dir = dataDir();
    const db = openDatabase({ dataDir: dir });
    runMigrations(db);
    const exec = migrationExecutor(db);
    const row = productRow(randomUUID());
    const names = Object.keys(row);
    expect(() =>
      exec.run(`INSERT INTO products (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, ...(Object.values(row) as (string | number | null)[])),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(exec.all('SELECT count(*) AS n FROM products')).toEqual([{ n: 0 }]);
  });
});
