/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACQUISITION_BASIS_FIELDS,
  AdditionalCostNotFoundError,
  BasisFieldImmutableError,
  CorrectionReasonInvalidError,
  VersionConflictError,
} from '../../src/domain/inventory/mutations';
import type { InventoryIdGenerator, InventoryRepository, NewAcquisition, NewProduct, ProductPatch } from '../../src/domain/inventory/repository';
import { BUSY_TIMEOUT_MS, closeDatabase, DATABASE_FILE_NAME, migrationExecutor, openDatabase, type MigrationExecutor } from '../../src/server/db/connection';
import { createInventoryRepository } from '../../src/server/db/inventory-repository';
import { runMigrations } from '../../src/server/db/migrate';

/**
 * Inventory mutations that never rewrite history (ARC-COST-1/3/6/8, ARC-ENT-8/9/10, ARC-ID-6).
 * Each test applies the REAL migration set with the real runner to a fresh database and drives the real repository on
 * the managed connection. Ids and time are injected (E-TEST-1): ids are sequential synthetic UUIDv4s and the clock is
 * set explicitly. Two synthetic owners are inserted directly as rows; all data is synthetic. Raw reads use the DB
 * layer's internal executor only to observe what was stored (row hashes, counts).
 */

const T0 = '2026-09-23T10:00:00.000Z';
const T1 = '2026-09-23T11:00:00.000Z';
const T2 = '2026-09-23T12:00:00.000Z';
const T3 = '2026-09-23T13:00:00.000Z';

const dirs: string[] = [];
afterEach(() => {
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const MISSING_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

interface Harness {
  readonly repo: InventoryRepository;
  readonly sql: MigrationExecutor;
  readonly alice: string;
  readonly bob: string;
  setNow(iso: string): void;
  /** Runs once, inside the next clock read (i.e. inside the mutation's transaction), to simulate a competing writer. */
  onNextNow(hook: () => void): void;
  newRepository(ids?: InventoryIdGenerator): InventoryRepository;
  /** The database file, for opening an independent second connection. */
  readonly file: string;
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-inventory-mutations-'));
  dirs.push(dir);
  const db = openDatabase({ dataDir: dir });
  expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  const sql = migrationExecutor(db);
  let next = 1;
  let now = T0;
  let hook: (() => void) | null = null;
  const owner = (): string => {
    const id = uuid(next++);
    sql.run("INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, 'ACTIVE')", id, T0, T0);
    return id;
  };
  const alice = owner();
  const bob = owner();
  const newRepository = (ids?: InventoryIdGenerator): InventoryRepository =>
    createInventoryRepository(db, {
      ids: ids ?? { newId: () => uuid(next++) },
      clock: {
        now: () => {
          const run = hook;
          hook = null;
          run?.();
          return new Date(now);
        },
      },
    });
  return {
    repo: newRepository(),
    sql,
    alice,
    bob,
    setNow: (iso) => (now = iso),
    onNextNow: (h) => (hook = h),
    newRepository,
    file: join(dir, DATABASE_FILE_NAME),
  };
}

const acquisition = (overrides: Partial<NewAcquisition> = {}): NewAcquisition => ({
  purchaseAmount: '100.00',
  purchaseCurrency: 'USD',
  amountBasis: 'PER_LOT',
  quantityPurchased: 4,
  purchasedAt: '2026-09-20',
  rateSnapshot: { cupPerUnit: '710.00', source: 'mock', isMock: true },
  ...overrides,
});

const input = (overrides: Partial<NewProduct> = {}): NewProduct => ({
  name: 'Synthetic widget',
  notes: null,
  quantityOnHand: 10,
  marginMode: 'MARKUP_ON_COST',
  marginPercent: '30',
  roundingMode: 'HALF_UP',
  roundingStep: '1',
  acquisition: acquisition(),
  additionalCosts: [
    { label: 'freight', amount: '500', currency: 'EUR', basis: 'PER_LOT' },
    { label: 'customs', amount: '2.500000', currency: 'CUP', basis: 'PER_UNIT' },
  ],
  ...overrides,
});

/** A deterministic digest of every row of a table: values AND SQLite storage classes, ordered by id. */
function tableHash(sql: MigrationExecutor, table: string): string {
  const rows = sql.all(`SELECT * FROM ${table} ORDER BY id`);
  const typed = rows.map((row) => Object.entries(row).map(([column, value]) => [column, value === null ? 'null' : typeof value, value]));
  return createHash('sha256').update(JSON.stringify(typed)).digest('hex');
}

const count = (sql: MigrationExecutor, table: string): unknown => sql.all(`SELECT count(*) AS n FROM ${table}`)[0]?.['n'];
const allCounts = (sql: MigrationExecutor): unknown[] => ['products', 'product_acquisition_versions', 'product_additional_costs'].map((t) => count(sql, t));
const allHashes = (sql: MigrationExecutor): string[] => ['products', 'product_acquisition_versions', 'product_additional_costs'].map((t) => tableHash(sql, t));

describe('update: non-basis fields only, acquisition rows untouched (ARC-ENT-8, ARC-COST-1/3)', () => {
  it('changes every MUTABLE product field, bumps updatedAt, keeps id/owner/createdAt, and leaves acquisition rows byte-identical', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const before = tableHash(sql, 'product_acquisition_versions');
    setNow(T1);
    const updated = repo.update(alice, created.product.id, {
      name: 'Renamed widget',
      notes: 'restocked',
      quantityOnHand: 7,
      marginMode: 'MARGIN_ON_PRICE',
      marginPercent: '25.5000',
      roundingMode: 'HALF_EVEN',
      roundingStep: '0.50',
    });
    expect(updated?.product).toEqual({
      ...created.product,
      name: 'Renamed widget',
      notes: 'restocked',
      quantityOnHand: 7,
      marginMode: 'MARGIN_ON_PRICE',
      marginPercent: '25.5000',
      roundingMode: 'HALF_EVEN',
      roundingStep: '0.50',
      updatedAt: T1,
    });
    expect(updated?.acquisition).toEqual(created.acquisition);
    expect(updated?.additionalCosts).toEqual(created.additionalCosts);
    expect(tableHash(sql, 'product_acquisition_versions')).toBe(before);
    expect(repo.getById(alice, created.product.id)).toEqual(updated);
    // Decimal strings are stored verbatim as TEXT (ARC-NUM-8).
    expect(sql.all("SELECT typeof(margin_percent) AS t, margin_percent AS v FROM products")[0]).toEqual({ t: 'text', v: '25.5000' });
  });

  it('a partial patch changes only the named fields; notes: null clears the notes; omitted fields keep their values', () => {
    const { repo, alice, setNow } = harness();
    const created = repo.create(alice, input({ notes: 'first' }));
    setNow(T1);
    const renamed = repo.update(alice, created.product.id, { name: 'Only the name' });
    expect(renamed?.product).toEqual({ ...created.product, name: 'Only the name', updatedAt: T1 });
    setNow(T2);
    const cleared = repo.update(alice, created.product.id, { notes: null });
    expect(cleared?.product).toEqual({ ...created.product, name: 'Only the name', notes: null, updatedAt: T2 });
  });

  it('an empty patch writes nothing (updatedAt unchanged)', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    setNow(T1);
    expect(repo.update(alice, created.product.id, {})).toEqual(created);
    expect(repo.update(alice, created.product.id, { addAdditionalCosts: [], removeAdditionalCostIds: [] })).toEqual(created);
    expect(allHashes(sql)).toEqual(hashes);
  });

  it('a patch naming any acquisition-basis field is rejected with BasisFieldImmutableError and writes nothing (ARC-COST-3)', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    for (const field of ACQUISITION_BASIS_FIELDS) {
      const patch = { name: 'would be renamed', [field]: field === 'acquisition' ? acquisition({ purchaseAmount: '1' }) : '1' } as unknown as ProductPatch;
      let caught: unknown;
      try {
        repo.update(alice, created.product.id, patch);
      } catch (error) {
        caught = error;
      }
      expect(caught, field).toBeInstanceOf(BasisFieldImmutableError);
      expect((caught as BasisFieldImmutableError).fields, field).toEqual([field]);
    }
    expect(allHashes(sql)).toEqual(hashes);
    expect(repo.getById(alice, created.product.id)).toEqual(created);
  });

  it('immutable or unknown product fields and null for non-nullable fields are rejected; nothing is written', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    for (const patch of [{ id: MISSING_ID }, { userId: MISSING_ID }, { createdAt: T1 }, { updatedAt: T1 }, { deletedAt: T1 }, { colour: 'red' }, { name: null }, { quantityOnHand: null }]) {
      expect(() => repo.update(alice, created.product.id, patch as unknown as ProductPatch), JSON.stringify(patch)).toThrow(TypeError);
    }
    expect(allHashes(sql)).toEqual(hashes);
  });

  it('a patch the storage rejects (margin percent invalid for the new mode) rolls back completely', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    setNow(T1);
    expect(() =>
      repo.update(alice, created.product.id, {
        name: 'Renamed',
        marginMode: 'MARGIN_ON_PRICE',
        marginPercent: '100',
        addAdditionalCosts: [{ label: 'packaging', amount: '3', currency: 'CUP', basis: 'PER_UNIT' }],
        removeAdditionalCostIds: [created.additionalCosts[0]!.id],
      }),
    ).toThrow(/CHECK constraint failed/);
    expect(allHashes(sql)).toEqual(hashes);
  });
});

describe('additional costs: append-only add, set-once removal, change = remove + add (ARC-ENT-10)', () => {
  it('adding inserts new rows and leaves every existing row byte-identical', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const existing = sql.all('SELECT * FROM product_additional_costs ORDER BY id');
    setNow(T1);
    const updated = repo.update(alice, created.product.id, {
      addAdditionalCosts: [{ label: 'packaging', amount: '0.000000', currency: 'CUP', basis: 'PER_UNIT' }],
    });
    expect(updated?.additionalCosts).toEqual([
      ...created.additionalCosts,
      { id: expect.any(String), productId: created.product.id, label: 'packaging', amount: '0.000000', currency: 'CUP', basis: 'PER_UNIT', createdAt: T1, removedAt: null },
    ]);
    expect(updated?.product.updatedAt).toBe(T1);
    expect(sql.all('SELECT * FROM product_additional_costs WHERE id IN (?, ?) ORDER BY id', ...created.additionalCosts.map((c) => c.id))).toEqual(existing);
    expect(count(sql, 'product_additional_costs')).toBe(3);
  });

  it('removing sets removed_at once and keeps the row; the row is otherwise unchanged; a second removal is rejected', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const freight = created.additionalCosts[0]!;
    setNow(T1);
    const updated = repo.update(alice, created.product.id, { removeAdditionalCostIds: [freight.id] });
    expect(updated?.additionalCosts).toEqual([{ ...freight, removedAt: T1 }, created.additionalCosts[1]]);
    expect(count(sql, 'product_additional_costs')).toBe(2);
    const afterRemoval = allHashes(sql);
    setNow(T2);
    expect(() => repo.update(alice, created.product.id, { removeAdditionalCostIds: [freight.id] })).toThrow(AdditionalCostNotFoundError);
    expect(allHashes(sql)).toEqual(afterRemoval);
  });

  it('a changed cost is a removal plus an addition in one patch: the old row keeps its amount and gains removed_at', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const freight = created.additionalCosts[0]!;
    setNow(T1);
    const updated = repo.update(alice, created.product.id, {
      removeAdditionalCostIds: [freight.id],
      addAdditionalCosts: [{ label: 'freight', amount: '650', currency: 'EUR', basis: 'PER_LOT' }],
    });
    expect(updated?.additionalCosts.map((c) => [c.label, c.amount, c.removedAt])).toEqual([
      ['freight', '500', T1],
      ['customs', '2.500000', null],
      ['freight', '650', null],
    ]);
    expect(sql.all('SELECT amount, removed_at FROM product_additional_costs WHERE id = ?', freight.id)).toEqual([{ amount: '500', removed_at: T1 }]);
    expect(count(sql, 'product_additional_costs')).toBe(3);
  });

  it('removing an unknown cost, or a cost of another product, fails with AdditionalCostNotFoundError and rolls the whole patch back', () => {
    const { repo, sql, alice, setNow } = harness();
    const first = repo.create(alice, input());
    const second = repo.create(alice, input({ name: 'Second' }));
    const hashes = allHashes(sql);
    setNow(T1);
    for (const ids of [[first.additionalCosts[0]!.id, MISSING_ID], [second.additionalCosts[0]!.id]]) {
      let caught: unknown;
      try {
        repo.update(alice, first.product.id, { name: 'Renamed', removeAdditionalCostIds: ids, addAdditionalCosts: [{ label: 'x', amount: '1', currency: 'CUP', basis: 'PER_LOT' }] });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AdditionalCostNotFoundError);
      expect((caught as AdditionalCostNotFoundError).costIds).toEqual(ids.filter((id) => id !== first.additionalCosts[0]!.id));
    }
    expect(allHashes(sql)).toEqual(hashes);
  });

  it('a failing added cost rolls back the removals and product changes of the same patch', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    setNow(T1);
    expect(() =>
      repo.update(alice, created.product.id, {
        name: 'Renamed',
        removeAdditionalCostIds: [created.additionalCosts[0]!.id],
        addAdditionalCosts: [{ label: 'ok', amount: '1', currency: 'CUP', basis: 'PER_LOT' }, { label: 'bad', amount: '1e3', currency: 'CUP', basis: 'PER_LOT' }],
      }),
    ).toThrow(/CHECK constraint failed/);
    expect(allHashes(sql)).toEqual(hashes);
  });

  it('duplicate removal ids are rejected before anything is written', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    const id = created.additionalCosts[0]!.id;
    expect(() => repo.update(alice, created.product.id, { removeAdditionalCostIds: [id, id] })).toThrow(RangeError);
    expect(allHashes(sql)).toEqual(hashes);
  });
});

describe('correctAcquisition: append version n + 1, never rewrite a version (ARC-COST-3/8)', () => {
  it('keeps version 1 byte-identical and inserts version 2 superseding it, with the trimmed reason; product row untouched', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    const v1Row = sql.all('SELECT * FROM product_acquisition_versions WHERE id = ?', created.acquisition.id);
    const productRow = sql.all('SELECT * FROM products');
    setNow(T1);
    const corrected = repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '120.000000', rateSnapshot: null }), '  typo in the invoice total \n');
    expect(corrected?.acquisition).toEqual({
      id: expect.any(String),
      productId: created.product.id,
      version: 2,
      purchase: 1,
      revision: 2,
      supersedesId: created.acquisition.id,
      purchaseAmount: '120.000000',
      purchaseCurrency: 'USD',
      amountBasis: 'PER_LOT',
      quantityPurchased: 4,
      purchasedAt: '2026-09-20',
      rateSnapshot: null,
      correctionReason: 'typo in the invoice total',
      createdAt: T1,
    });
    expect(corrected?.product).toEqual(created.product);
    expect(sql.all('SELECT * FROM product_acquisition_versions WHERE id = ?', created.acquisition.id)).toEqual(v1Row);
    expect(sql.all('SELECT * FROM products')).toEqual(productRow);
    expect(sql.all('SELECT correction_reason, typeof(purchase_amount) AS t, purchase_amount FROM product_acquisition_versions WHERE version = 2')).toEqual([
      { correction_reason: 'typo in the invoice total', t: 'text', purchase_amount: '120.000000' },
    ]);
    // The current basis is the highest version for getById and list (ARC-COST-8).
    expect(repo.getById(alice, created.product.id)?.acquisition).toEqual(corrected?.acquisition);
    expect(repo.list(alice, {}).items[0]?.acquisition).toEqual(corrected?.acquisition);
  });

  it('successive corrections form the chain 1 ← 2 ← 3 and every earlier version stays byte-identical', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    setNow(T1);
    const v2 = repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '110' }), 'first fix')!.acquisition;
    const beforeThird = sql.all('SELECT * FROM product_acquisition_versions ORDER BY version');
    setNow(T2);
    const v3 = repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseCurrency: 'CUP', rateSnapshot: null, purchaseAmount: '78100' }), 'paid in CUP')!.acquisition;
    expect([v2.version, v2.supersedesId, v3.version, v3.supersedesId]).toEqual([2, created.acquisition.id, 3, v2.id]);
    expect(sql.all('SELECT * FROM product_acquisition_versions ORDER BY version').slice(0, 2)).toEqual(beforeThird);
  });

  it('an empty, whitespace-only, missing or over-long reason is rejected with CorrectionReasonInvalidError and writes nothing', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    for (const reason of ['', '   ', ' \t\n\r\u000b\f', '  ', 'x'.repeat(501), ` ${'y'.repeat(501)} `, undefined, null, 42]) {
      expect(() => repo.correctAcquisition(alice, created.product.id, acquisition(), reason as unknown as string), JSON.stringify(reason)).toThrow(CorrectionReasonInvalidError);
    }
    expect(allHashes(sql)).toEqual(hashes);
  });

  it('the 1–500 character boundary counts characters after trimming, as the storage CHECK does', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(alice, input());
    const accepted = ['r', 'x'.repeat(500), `  ${'z'.repeat(500)}\n`, '😀'.repeat(500)];
    for (const reason of accepted) repo.correctAcquisition(alice, created.product.id, acquisition(), reason);
    expect(sql.all('SELECT version, length(correction_reason) AS n FROM product_acquisition_versions ORDER BY version')).toEqual([
      { version: 1, n: null },
      { version: 2, n: 1 },
      { version: 3, n: 500 },
      { version: 4, n: 500 },
      { version: 5, n: 500 },
    ]);
    expect(() => repo.correctAcquisition(alice, created.product.id, acquisition(), '😀'.repeat(501))).toThrow(CorrectionReasonInvalidError);
  });

  it('a correction the storage rejects (invalid amount, CUP with a snapshot) writes nothing; the next correction is still version 2', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    expect(() => repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '0' }), 'zero')).toThrow(/CHECK constraint failed/);
    expect(() =>
      repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseCurrency: 'CUP', rateSnapshot: { cupPerUnit: '1', source: 'user', isMock: false } }), 'cup snapshot'),
    ).toThrow(/CHECK constraint failed/);
    expect(allHashes(sql)).toEqual(hashes);
    expect(repo.correctAcquisition(alice, created.product.id, acquisition(), 'valid')?.acquisition.version).toBe(2);
  });

  it('two writers correcting the same product: sequential corrections get consecutive versions', () => {
    const { repo, alice, newRepository } = harness();
    const created = repo.create(alice, input());
    const other = newRepository();
    const a = repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '101' }), 'writer A')!.acquisition;
    const b = other.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '102' }), 'writer B')!.acquisition;
    expect([a.version, a.supersedesId, b.version, b.supersedesId]).toEqual([2, created.acquisition.id, 3, a.id]);
    expect(repo.history(alice, created.product.id)?.map((v) => v.version)).toEqual([1, 2, 3]);
  });

  it('a writer that loses the race for version n + 1 gets a clean VERSION_CONFLICT; the chain is neither forked nor rewritten', () => {
    const { repo, sql, alice, onNextNow } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    // After this correction has read version 1 as the latest, a competing writer stores version 2 first.
    onNextNow(() =>
      sql.run(
        `INSERT INTO product_acquisition_versions (id, product_id, version, supersedes_id, purchase_amount, purchase_currency, amount_basis,
                                                   quantity_purchased, purchased_at, rate_snapshot_cup_per_unit, rate_snapshot_source,
                                                   rate_snapshot_is_mock, correction_reason, created_at)
         VALUES (?, ?, 2, ?, '99', 'USD', 'PER_LOT', 4, '2026-09-20', NULL, NULL, 0, 'competing writer', ?)`,
        MISSING_ID,
        created.product.id,
        created.acquisition.id,
        T1,
      ),
    );
    let caught: unknown;
    try {
      repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '120' }), 'late writer');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(VersionConflictError);
    expect((caught as VersionConflictError).code).toBe('VERSION_CONFLICT');
    // The losing transaction wrote nothing (the simulated competitor ran inside it, so it is rolled back too).
    expect(allHashes(sql)).toEqual(hashes);
    expect(sql.all('SELECT product_id, version, count(*) AS n FROM product_acquisition_versions GROUP BY product_id, version HAVING n > 1')).toEqual([]);
    expect(repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '120' }), 'retry')?.acquisition.version).toBe(2);
  });
});

describe('correction contention between independent connections (ARC-COST-8)', () => {
  /** Version 2 of `productId` superseding `v1Id`, written by the independent connection (the winning writer). */
  const insertWinner = (other: DatabaseSync, productId: string, v1Id: string): void => {
    other
      .prepare(
        `INSERT INTO product_acquisition_versions (id, product_id, version, supersedes_id, purchase_amount, purchase_currency, amount_basis,
                                                   quantity_purchased, purchased_at, rate_snapshot_cup_per_unit, rate_snapshot_source,
                                                   rate_snapshot_is_mock, correction_reason, created_at)
         VALUES (?, ?, 2, ?, '99', 'USD', 'PER_LOT', 4, '2026-09-20', NULL, NULL, 0, 'winning writer', ?)`,
      )
      .run(MISSING_ID, productId, v1Id, T1);
  };

  it('a correction blocked by another connection holding the write lock past the busy timeout gets VERSION_CONFLICT, never raw SQLITE_BUSY, and writes nothing; the winner commits and the chain continues', () => {
    const { repo, sql, alice, file, setNow } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    // The managed connection is configured with the production busy timeout; this test shortens it on this
    // connection only, so SQLite's own busy handler gives up quickly. The contention path is the real one: a second,
    // independent connection owns the write lock (BEGIN IMMEDIATE) for the whole attempt, so no timing is involved.
    expect(sql.all('PRAGMA busy_timeout')[0]).toEqual({ timeout: BUSY_TIMEOUT_MS });
    sql.exec('PRAGMA busy_timeout = 200');
    const winner = new DatabaseSync(file);
    try {
      winner.exec('BEGIN IMMEDIATE');
      insertWinner(winner, created.product.id, created.acquisition.id);

      // Precondition: without the repository's mapping this exact situation is a raw SQLITE_BUSY (errcode 5).
      let raw: unknown;
      try {
        sql.transaction(() => undefined);
      } catch (error) {
        raw = error;
      }
      expect(raw).toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 5, message: 'database is locked' });

      setNow(T2);
      let caught: unknown;
      try {
        repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '120' }), 'losing writer');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(VersionConflictError);
      expect((caught as VersionConflictError).code).toBe('VERSION_CONFLICT');
      expect((caught as Error).message).not.toMatch(/database is locked/);
      expect(caught).not.toHaveProperty('errcode');

      // The loser wrote nothing; the winner's uncommitted version is invisible to it (WAL snapshot).
      expect(allHashes(sql)).toEqual(hashes);
      expect(repo.history(alice, created.product.id)).toEqual([created.acquisition]);

      winner.exec('COMMIT');
    } finally {
      if (winner.isTransaction) winner.exec('ROLLBACK');
      winner.close();
      sql.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }

    // The winner's version 2 is committed; the chain is 1 ← 2 with no duplicate version and no loser data.
    const history = repo.history(alice, created.product.id)!;
    expect(history.map((v) => [v.version, v.supersedesId, v.correctionReason])).toEqual([
      [1, null, null],
      [2, created.acquisition.id, 'winning writer'],
    ]);
    expect(sql.all("SELECT count(*) AS n FROM product_acquisition_versions WHERE correction_reason = 'losing writer'")).toEqual([{ n: 0 }]);
    expect(sql.all('SELECT product_id, version, count(*) AS n FROM product_acquisition_versions GROUP BY product_id, version HAVING n > 1')).toEqual([]);

    // The repository stays usable: a retry continues from the committed latest version.
    const retried = repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '120' }), 'retry after conflict')!.acquisition;
    expect([retried.version, retried.supersedesId]).toEqual([3, MISSING_ID]);
    expect(repo.history(alice, created.product.id)?.map((v) => v.version)).toEqual([1, 2, 3]);
  });

  it('without contention the independent connection does not interfere: a committed foreign version is picked up as the latest', () => {
    const { repo, alice, file } = harness();
    const created = repo.create(alice, input());
    const other = new DatabaseSync(file);
    try {
      other.exec('BEGIN IMMEDIATE');
      insertWinner(other, created.product.id, created.acquisition.id);
      other.exec('COMMIT');
    } finally {
      other.close();
    }
    const next = repo.correctAcquisition(alice, created.product.id, acquisition(), 'after the other writer')!.acquisition;
    expect([next.version, next.supersedesId]).toEqual([3, MISSING_ID]);
  });

  it('unrelated database errors are not reclassified as VERSION_CONFLICT (CHECK, primary-key collision) and write nothing', () => {
    const { repo, sql, alice, newRepository } = harness();
    const created = repo.create(alice, input());
    const hashes = allHashes(sql);
    const failures: unknown[] = [];
    try {
      repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '-1' }), 'bad amount');
    } catch (error) {
      failures.push(error);
    }
    // An id generator that repeats version 1's id: a primary-key (not a version) collision is a programming error.
    const repeating = newRepository({ newId: () => created.acquisition.id });
    try {
      repeating.correctAcquisition(alice, created.product.id, acquisition(), 'duplicate id');
    } catch (error) {
      failures.push(error);
    }
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 275 });
    expect(failures[1]).toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 1555 });
    for (const failure of failures) expect(failure).not.toBeInstanceOf(VersionConflictError);
    expect(allHashes(sql)).toEqual(hashes);
  });
});

describe('softDelete: set-once deleted_at, no physical delete, history kept (ARC-COST-6, ARC-ENT-8)', () => {
  it('sets deletedAt once, excludes the product from list, keeps every row, and keeps history for the owner', () => {
    const { repo, sql, alice, setNow } = harness();
    const kept = repo.create(alice, input({ name: 'Kept' }));
    const gone = repo.create(alice, input({ name: 'Gone' }));
    setNow(T1);
    repo.correctAcquisition(alice, gone.product.id, acquisition({ purchaseAmount: '90' }), 'fix');
    const historyBefore = repo.history(alice, gone.product.id);
    const counts = allCounts(sql);
    const acquisitions = tableHash(sql, 'product_acquisition_versions');
    setNow(T2);
    const deleted = repo.softDelete(alice, gone.product.id);
    expect(deleted?.product).toEqual({ ...gone.product, deletedAt: T2, updatedAt: T2 });
    expect(repo.list(alice, {}).items.map((item) => item.product.id)).toEqual([kept.product.id]);
    expect(allCounts(sql)).toEqual(counts);
    expect(tableHash(sql, 'product_acquisition_versions')).toBe(acquisitions);
    expect(repo.history(alice, gone.product.id)).toEqual(historyBefore);
    expect(historyBefore?.map((v) => v.version)).toEqual([1, 2]);
    // Behavior is unchanged: the owner can still read the deleted product with its deletedAt.
    expect(repo.getById(alice, gone.product.id)?.product.deletedAt).toBe(T2);
  });

  it('a deleted product is not mutable: softDelete again, update and correction return null and deleted_at never changes', () => {
    const { repo, sql, alice, setNow } = harness();
    const created = repo.create(alice, input());
    setNow(T1);
    repo.softDelete(alice, created.product.id);
    const hashes = allHashes(sql);
    setNow(T2);
    expect(repo.softDelete(alice, created.product.id)).toBeNull();
    expect(repo.update(alice, created.product.id, { name: 'Resurrected', removeAdditionalCostIds: [created.additionalCosts[0]!.id] })).toBeNull();
    expect(repo.correctAcquisition(alice, created.product.id, acquisition(), 'too late')).toBeNull();
    expect(allHashes(sql)).toEqual(hashes);
    expect(sql.all('SELECT deleted_at FROM products')).toEqual([{ deleted_at: T1 }]);
  });
});

describe('history: every version in version order (ARC-COST-8)', () => {
  it('returns versions 1..n ascending with their exact stored fields', () => {
    const { repo, alice, setNow } = harness();
    const created = repo.create(alice, input());
    setNow(T1);
    const v2 = repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '0.000001' }), 'two')!.acquisition;
    setNow(T2);
    const v3 = repo.correctAcquisition(alice, created.product.id, acquisition({ rateSnapshot: { cupPerUnit: '715.5', source: 'user', isMock: false } }), 'three')!.acquisition;
    expect(repo.history(alice, created.product.id)).toEqual([created.acquisition, v2, v3]);
    expect(v2.purchaseAmount).toBe('0.000001');
    expect(v3.rateSnapshot).toEqual({ cupPerUnit: '715.5', source: 'user', isMock: false });
  });
});

describe('ownership isolation of every mutation (ARC-ID-6, ARC-ENT-1(h))', () => {
  it("another user's product is indistinguishable from a missing one for update, correction, softDelete and history; nothing changes", () => {
    const { repo, sql, alice, bob, setNow } = harness();
    const created = repo.create(alice, input());
    setNow(T1);
    repo.correctAcquisition(alice, created.product.id, acquisition({ purchaseAmount: '90' }), 'fix');
    repo.softDelete(alice, repo.create(alice, input({ name: 'deleted' })).product.id);
    const hashes = allHashes(sql);
    setNow(T3);
    for (const id of [created.product.id, MISSING_ID]) {
      expect(repo.update(bob, id, { name: 'stolen' }), id).toBeNull();
      expect(repo.update(bob, id, { removeAdditionalCostIds: [created.additionalCosts[0]!.id] }), id).toBeNull();
      expect(repo.correctAcquisition(bob, id, acquisition({ purchaseAmount: '1' }), 'not mine'), id).toBeNull();
      expect(repo.softDelete(bob, id), id).toBeNull();
      expect(repo.history(bob, id), id).toBeNull();
    }
    const deletedId = sql.all('SELECT id FROM products WHERE deleted_at IS NOT NULL')[0]?.['id'] as string;
    expect(repo.history(bob, deletedId)).toBeNull();
    expect(repo.history(alice, deletedId)?.length).toBe(1);
    expect(allHashes(sql)).toEqual(hashes);
    expect(repo.getById(alice, created.product.id)?.product.name).toBe('Synthetic widget');
  });

  it("a user cannot remove another user's cost through their own product", () => {
    const { repo, sql, alice, bob } = harness();
    const alices = repo.create(alice, input());
    const bobs = repo.create(bob, input({ additionalCosts: [] }));
    const hashes = allHashes(sql);
    expect(() => repo.update(bob, bobs.product.id, { removeAdditionalCostIds: [alices.additionalCosts[0]!.id] })).toThrow(AdditionalCostNotFoundError);
    expect(allHashes(sql)).toEqual(hashes);
  });

  it('every new method requires a userId', () => {
    const { repo, alice } = harness();
    const created = repo.create(alice, input());
    for (const userId of ['', undefined, null]) {
      const u = userId as unknown as string;
      expect(() => repo.update(u, created.product.id, { name: 'x' })).toThrow(TypeError);
      expect(() => repo.correctAcquisition(u, created.product.id, acquisition(), 'x')).toThrow(TypeError);
      expect(() => repo.softDelete(u, created.product.id)).toThrow(TypeError);
      expect(() => repo.history(u, created.product.id)).toThrow(TypeError);
    }
  });
});

describe('Compatibility after mutations (ARC-ID-6, ARC-API-9)', () => {
  it('create, getById and list still behave as accepted: list excludes soft-deleted rows and shows the current version and all cost rows', () => {
    const { repo, alice, bob, setNow } = harness();
    const a = repo.create(alice, input({ name: 'A' }));
    setNow(T1);
    const b = repo.create(alice, input({ name: 'B' }));
    setNow(T2);
    const c = repo.create(alice, input({ name: 'C' }));
    repo.create(bob, input({ name: 'Bob' }));
    setNow(T3);
    const renamed = repo.update(alice, a.product.id, { name: 'A2', removeAdditionalCostIds: [a.additionalCosts[1]!.id] });
    const corrected = repo.correctAcquisition(alice, b.product.id, acquisition({ purchaseAmount: '5' }), 'b fix');
    repo.softDelete(alice, c.product.id);
    const page = repo.list(alice, { limit: 1 });
    expect(page.items).toEqual([corrected]);
    const rest = repo.list(alice, { limit: 1, cursor: page.nextCursor });
    expect(rest.items).toEqual([renamed]);
    expect(rest.nextCursor).toBeNull();
    expect(repo.getById(bob, a.product.id)).toBeNull();
    expect(repo.getById(alice, a.product.id)).toEqual(renamed);
    expect(renamed?.additionalCosts.map((cost) => cost.removedAt)).toEqual([null, T3]);
  });
});
