/** Author: Roberto Martin — www.getconnection.us */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InventoryProduct, InventoryRepository, NewProduct } from '../../src/domain/inventory/repository';
import { INVENTORY_LIST_LIMITS } from '../../src/domain/inventory/repository';
import { closeDatabase, migrationExecutor, openDatabase, type MigrationExecutor } from '../../src/server/db/connection';
import { createInventoryRepository } from '../../src/server/db/inventory-repository';
import { runMigrations } from '../../src/server/db/migrate';

/**
 * Owner-scoped inventory repository (ARC-ID-6, ARC-ENT-1(a)/(h), ARC-ENT-8/9/10, ARC-COST-5/6/8, ARC-API-9,
 * ARC-NUM-8). Each test applies the REAL migration set with the real runner to a fresh database and drives the real
 * repository on the managed connection. Ids and time are injected (E-TEST-1): ids are sequential synthetic UUIDv4s
 * and the clock is set explicitly, so ordering ties are deliberate. Two synthetic owners are inserted directly as
 * rows (as in the schema test); all data is synthetic. Raw reads use the DB layer's internal executor only to
 * observe what was stored.
 */

const T0 = '2026-09-23T10:00:00.000Z';
const T1 = '2026-09-23T11:00:00.000Z';
const T2 = '2026-09-23T12:00:00.000Z';

const dirs: string[] = [];
afterEach(() => {
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Sequential, valid lowercase UUIDv4 (ARC-ENT-1(a)): `…-4000-8000-<n in hex>`. */
const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const MISSING_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

interface Harness {
  readonly repo: InventoryRepository;
  readonly sql: MigrationExecutor;
  readonly alice: string;
  readonly bob: string;
  setNow(iso: string): void;
  /** The id the generator hands out next. */
  peekId(): string;
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-inventory-repo-'));
  dirs.push(dir);
  const db = openDatabase({ dataDir: dir });
  expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  const sql = migrationExecutor(db);
  let next = 1;
  let now = T0;
  const owner = (): string => {
    const id = uuid(next++);
    sql.run("INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, 'ACTIVE')", id, T0, T0);
    return id;
  };
  const alice = owner();
  const bob = owner();
  const repo = createInventoryRepository(db, {
    ids: { newId: () => uuid(next++) },
    clock: { now: () => new Date(now) },
  });
  return { repo, sql, alice, bob, setNow: (iso) => (now = iso), peekId: () => uuid(next) };
}

const input = (overrides: Partial<NewProduct> = {}): NewProduct => ({
  name: 'Synthetic widget',
  notes: null,
  quantityOnHand: 10,
  marginMode: 'MARKUP_ON_COST',
  marginPercent: '30',
  roundingMode: 'HALF_UP',
  roundingStep: '1',
  acquisition: {
    purchaseAmount: '100.00',
    purchaseCurrency: 'USD',
    amountBasis: 'PER_LOT',
    quantityPurchased: 4,
    purchasedAt: '2026-09-20',
    rateSnapshot: { cupPerUnit: '710.00', source: 'mock', isMock: true },
  },
  additionalCosts: [],
  ...overrides,
});

const count = (sql: MigrationExecutor, table: string, productId: string): unknown =>
  sql.all(`SELECT count(*) AS n FROM ${table} WHERE ${table === 'products' ? 'id' : 'product_id'} = ?`, productId)[0]?.['n'];

const rowCounts = (sql: MigrationExecutor): unknown[] =>
  ['products', 'product_acquisition_versions', 'product_additional_costs'].map((t) => sql.all(`SELECT count(*) AS n FROM ${t}`)[0]?.['n']);

const idsOf = (items: readonly InventoryProduct[]): string[] => items.map((item) => item.product.id);

describe('create: product + acquisition version 1 + additional costs, owned by userId (ARC-ENT-8/9/10, ARC-COST-8)', () => {
  it('stores and returns exactly the entered product, version 1 and costs, with injected ids and time (ARC-ENT-1(a)/(b))', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(
      alice,
      input({
        notes: 'bought at the fair',
        additionalCosts: [
          { label: 'freight', amount: '500', currency: 'EUR', basis: 'PER_LOT' },
          { label: 'customs', amount: '2.500000', currency: 'CUP', basis: 'PER_UNIT' },
        ],
      }),
    );
    // ids 1 and 2 are the owners; the product, its version and its two costs take 3, 4, 5, 6 in that order.
    expect(created).toEqual({
      product: {
        id: uuid(3),
        userId: alice,
        name: 'Synthetic widget',
        notes: 'bought at the fair',
        quantityOnHand: 10,
        marginMode: 'MARKUP_ON_COST',
        marginPercent: '30',
        roundingMode: 'HALF_UP',
        roundingStep: '1',
        createdAt: T0,
        updatedAt: T0,
        deletedAt: null,
      },
      acquisition: {
        id: uuid(4),
        productId: uuid(3),
        version: 1,
        purchase: 1,
        revision: 1,
        supersedesId: null,
        purchaseAmount: '100.00',
        purchaseCurrency: 'USD',
        amountBasis: 'PER_LOT',
        quantityPurchased: 4,
        purchasedAt: '2026-09-20',
        rateSnapshot: { cupPerUnit: '710.00', source: 'mock', isMock: true },
        correctionReason: null,
        createdAt: T0,
      },
      additionalCosts: [
        { id: uuid(5), productId: uuid(3), label: 'freight', amount: '500', currency: 'EUR', basis: 'PER_LOT', createdAt: T0, removedAt: null },
        { id: uuid(6), productId: uuid(3), label: 'customs', amount: '2.500000', currency: 'CUP', basis: 'PER_UNIT', createdAt: T0, removedAt: null },
      ],
    });
    expect(sql.all('SELECT id, user_id FROM products')).toEqual([{ id: uuid(3), user_id: alice }]);
    expect(sql.all('SELECT id, product_id, version, supersedes_id, correction_reason, rate_snapshot_is_mock FROM product_acquisition_versions')).toEqual([
      { id: uuid(4), product_id: uuid(3), version: 1, supersedes_id: null, correction_reason: null, rate_snapshot_is_mock: 1 },
    ]);
    expect(sql.all('SELECT id, product_id FROM product_additional_costs ORDER BY id')).toEqual([
      { id: uuid(5), product_id: uuid(3) },
      { id: uuid(6), product_id: uuid(3) },
    ]);
  });

  it('creates a product with zero additional costs', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(alice, input());
    expect(created.additionalCosts).toEqual([]);
    expect(count(sql, 'product_additional_costs', created.product.id)).toBe(0);
    expect(count(sql, 'product_acquisition_versions', created.product.id)).toBe(1);
  });

  it('stores a null snapshot as unavailable (ARC-COST-5) and a user snapshot as not mock', () => {
    const { repo, sql, alice } = harness();
    const cup = repo.create(alice, input({ acquisition: { ...input().acquisition, purchaseCurrency: 'CUP', rateSnapshot: null } }));
    expect(cup.acquisition.rateSnapshot).toBeNull();
    const typed = repo.create(alice, input({ acquisition: { ...input().acquisition, rateSnapshot: { cupPerUnit: '495.5', source: 'user', isMock: false } } }));
    expect(typed.acquisition.rateSnapshot).toEqual({ cupPerUnit: '495.5', source: 'user', isMock: false });
    expect(sql.all('SELECT product_id, rate_snapshot_cup_per_unit, rate_snapshot_source, rate_snapshot_is_mock FROM product_acquisition_versions ORDER BY product_id')).toEqual([
      { product_id: cup.product.id, rate_snapshot_cup_per_unit: null, rate_snapshot_source: null, rate_snapshot_is_mock: 0 },
      { product_id: typed.product.id, rate_snapshot_cup_per_unit: '495.5', rate_snapshot_source: 'user', rate_snapshot_is_mock: 0 },
    ]);
  });
});

describe('decimals round-trip exactly as TEXT (ARC-NUM-8, ARC-ENT-1(c))', () => {
  it('keeps trailing zeros and scale in every decimal column through create, getById and list', () => {
    const { repo, sql, alice } = harness();
    const created = repo.create(
      alice,
      input({
        marginMode: 'MARGIN_ON_PRICE',
        marginPercent: '12.5000',
        roundingStep: '0.500000',
        acquisition: { ...input().acquisition, purchaseAmount: '100.000000', rateSnapshot: { cupPerUnit: '710.000000', source: 'mock', isMock: true } },
        additionalCosts: [
          { label: 'zero fee', amount: '0.000000', currency: 'USD', basis: 'PER_UNIT' },
          { label: 'large', amount: '999999999999.999999', currency: 'CUP', basis: 'PER_LOT' },
        ],
      }),
    );
    const decimals = (item: InventoryProduct | null | undefined) => [
      item?.product.marginPercent,
      item?.product.roundingStep,
      item?.acquisition.purchaseAmount,
      item?.acquisition.rateSnapshot?.cupPerUnit,
      ...(item?.additionalCosts.map((c) => c.amount) ?? []),
    ];
    const expected = ['12.5000', '0.500000', '100.000000', '710.000000', '0.000000', '999999999999.999999'];
    expect(decimals(created)).toEqual(expected);
    expect(decimals(repo.getById(alice, created.product.id))).toEqual(expected);
    expect(decimals(repo.list(alice, {}).items[0])).toEqual(expected);
    expect(
      sql.all(
        `SELECT typeof(p.margin_percent) AS a, typeof(p.rounding_step) AS b, typeof(v.purchase_amount) AS c, typeof(v.rate_snapshot_cup_per_unit) AS d,
                p.margin_percent, p.rounding_step, v.purchase_amount, v.rate_snapshot_cup_per_unit
         FROM products AS p JOIN product_acquisition_versions AS v ON v.product_id = p.id`,
      ),
    ).toEqual([{ a: 'text', b: 'text', c: 'text', d: 'text', margin_percent: '12.5000', rounding_step: '0.500000', purchase_amount: '100.000000', rate_snapshot_cup_per_unit: '710.000000' }]);
  });
});

describe('create is atomic: a failure anywhere leaves no partial product', () => {
  it('rolls back the product when acquisition version 1 violates a CHECK (purchase amount must be > 0)', () => {
    const { repo, sql, alice, peekId } = harness();
    const attempted = peekId();
    expect(() => repo.create(alice, input({ acquisition: { ...input().acquisition, purchaseAmount: '0' } }))).toThrow(/CHECK constraint failed/);
    expect([count(sql, 'products', attempted), count(sql, 'product_acquisition_versions', attempted), count(sql, 'product_additional_costs', attempted)]).toEqual([0, 0, 0]);
    expect(rowCounts(sql)).toEqual([0, 0, 0]);
  });

  it('rolls back the product, version 1 and earlier costs when a later additional cost violates a CHECK', () => {
    const { repo, sql, alice, peekId } = harness();
    const kept = repo.create(alice, input({ name: 'Kept' }));
    const attempted = peekId();
    const failing = input({
      additionalCosts: [
        { label: 'freight', amount: '5', currency: 'USD', basis: 'PER_LOT' },
        { label: 'packing', amount: '1.5', currency: 'USD', basis: 'PER_LOT' },
        { label: 'bad', amount: '-1', currency: 'USD', basis: 'PER_LOT' },
      ],
    });
    expect(() => repo.create(alice, failing)).toThrow(/CHECK constraint failed/);
    expect([count(sql, 'products', attempted), count(sql, 'product_acquisition_versions', attempted), count(sql, 'product_additional_costs', attempted)]).toEqual([0, 0, 0]);
    expect(rowCounts(sql)).toEqual([1, 1, 0]);
    expect(idsOf(repo.list(alice, {}).items)).toEqual([kept.product.id]);
    // The connection is left usable: no transaction stays open after the rollback.
    const after = repo.create(alice, input({ name: 'After' }));
    expect(repo.getById(alice, after.product.id)?.product.name).toBe('After');
    expect(rowCounts(sql)).toEqual([2, 2, 0]);
  });

  it('rolls back when the owner does not exist (foreign key to the owner row)', () => {
    const { repo, sql } = harness();
    expect(() => repo.create(MISSING_ID, input())).toThrow(/FOREIGN KEY constraint failed/);
    expect(rowCounts(sql)).toEqual([0, 0, 0]);
  });
});

describe('ARC-ID-6: two owners are isolated; not-found and not-yours are indistinguishable', () => {
  function twoOwners() {
    const h = harness();
    const a1 = h.repo.create(h.alice, input({ name: 'Alice one', additionalCosts: [{ label: 'a-cost', amount: '1', currency: 'USD', basis: 'PER_LOT' }] }));
    h.setNow(T1);
    const b1 = h.repo.create(h.bob, input({ name: 'Bob one', additionalCosts: [{ label: 'b-cost', amount: '2', currency: 'EUR', basis: 'PER_UNIT' }] }));
    h.setNow(T2);
    const a2 = h.repo.create(h.alice, input({ name: 'Alice two' }));
    return { ...h, a1, b1, a2 };
  }

  it('each owner reads its own product with exactly its own child rows', () => {
    const { repo, alice, bob, a1, b1 } = twoOwners();
    expect(repo.getById(alice, a1.product.id)).toEqual(a1);
    expect(repo.getById(bob, b1.product.id)).toEqual(b1);
    expect(a1.product.userId).toBe(alice);
    expect(b1.product.userId).toBe(bob);
    expect(repo.getById(bob, b1.product.id)?.additionalCosts.map((c) => [c.productId, c.label])).toEqual([[b1.product.id, 'b-cost']]);
    expect(repo.getById(alice, a1.product.id)?.additionalCosts.map((c) => [c.productId, c.label])).toEqual([[a1.product.id, 'a-cost']]);
  });

  it('A cannot read B by a known id and B cannot read A; the result equals that of a missing id (null)', () => {
    const { repo, alice, bob, a1, a2, b1 } = twoOwners();
    const missingForAlice = repo.getById(alice, MISSING_ID);
    const foreignForAlice = repo.getById(alice, b1.product.id);
    expect(missingForAlice).toBeNull();
    expect(foreignForAlice).toBeNull();
    expect(foreignForAlice).toStrictEqual(missingForAlice);
    for (const id of [a1.product.id, a2.product.id]) {
      expect(repo.getById(bob, id)).toBeNull();
      expect(repo.getById(bob, id)).toStrictEqual(repo.getById(bob, MISSING_ID));
    }
    // The foreign read neither failed nor changed anything for the owner.
    expect(repo.getById(bob, b1.product.id)).toEqual(b1);
  });

  it('list returns only the caller\'s products, with only their child rows', () => {
    const { repo, alice, bob, a1, a2, b1 } = twoOwners();
    const alicePage = repo.list(alice, {});
    expect(alicePage.items).toEqual([a2, a1]);
    expect(alicePage.nextCursor).toBeNull();
    const bobPage = repo.list(bob, {});
    expect(bobPage.items).toEqual([b1]);
    expect(bobPage.items.flatMap((i) => i.additionalCosts.map((c) => c.productId))).toEqual([b1.product.id]);
  });

  it('every method requires a userId', () => {
    const { repo, a1 } = twoOwners();
    expect(() => repo.getById('', a1.product.id)).toThrow(TypeError);
    expect(() => repo.list('', {})).toThrow(TypeError);
    expect(() => repo.create('', input())).toThrow(TypeError);
    expect(() => repo.getById(undefined as unknown as string, a1.product.id)).toThrow(TypeError);
  });
});

describe('soft-deleted products (ARC-COST-6)', () => {
  it('are excluded from list; getById still returns the owner\'s row with deletedAt and stays null for others', () => {
    const { repo, sql, alice, bob, setNow } = harness();
    const kept = repo.create(alice, input({ name: 'Kept' }));
    setNow(T1);
    const gone = repo.create(alice, input({ name: 'Gone' }));
    // Deletion itself is tested separately; the row is marked here only to observe the read filter.
    sql.run('UPDATE products SET deleted_at = ? WHERE id = ?', T2, gone.product.id);
    expect(idsOf(repo.list(alice, {}).items)).toEqual([kept.product.id]);
    expect(repo.getById(alice, gone.product.id)?.product.deletedAt).toBe(T2);
    expect(repo.getById(bob, gone.product.id)).toBeNull();
  });
});

describe('ARC-API-9 pagination: (created_at DESC, id DESC), cursor after the last (created_at, id)', () => {
  it('traverses every live row exactly once in order, ties broken by id DESC, unaffected by another owner and soft deletes', () => {
    const { repo, sql, alice, bob, setNow } = harness();
    const plan = [T1, T0, T2, T1, T0, T1, T2, T0];
    const created: InventoryProduct[] = [];
    for (const [i, at] of plan.entries()) {
      setNow(at);
      created.push(repo.create(alice, input({ name: `Alice ${i}` })));
      repo.create(bob, input({ name: `Bob ${i}` }));
    }
    sql.run('UPDATE products SET deleted_at = ? WHERE id = ?', T2, created[3]!.product.id);
    const expected = created
      .filter((_, i) => i !== 3)
      .map((c) => [c.product.createdAt, c.product.id] as const)
      .sort((x, y) => (x[0] === y[0] ? (x[1] < y[1] ? 1 : -1) : x[0] < y[0] ? 1 : -1))
      .map(([, id]) => id);
    // Spelled out: T2 ties (products 6, 2), then T1 (5, 0; 3 is deleted), then T0 (7, 4, 1), each tie by id DESC.
    expect(expected).toEqual([6, 2, 5, 0, 7, 4, 1].map((i) => created[i]!.product.id));

    const pages: string[][] = [];
    let cursor: string | null = null;
    do {
      const page = repo.list(alice, { limit: 3, cursor });
      expect(page.limit).toBe(3);
      pages.push(idsOf(page.items));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(pages).toEqual([expected.slice(0, 3), expected.slice(3, 6), expected.slice(6)]);
    expect(pages.flat()).toEqual(expected);
    expect(new Set(pages.flat()).size).toBe(expected.length);
  });

  it('an exact final page has nextCursor null; a cursor only positions, never widens ownership', () => {
    const { repo, alice, bob, setNow } = harness();
    const a = [0, 1, 2, 3].map((i) => {
      setNow([T0, T1, T2, T2][i]!);
      return repo.create(alice, input({ name: `A${i}` }));
    });
    setNow(T0);
    const bobItem = repo.create(bob, input({ name: 'B' }));
    setNow(T2);
    const bobNewer = repo.create(bob, input({ name: 'B newer' }));
    const first = repo.list(alice, { limit: 2 });
    expect(idsOf(first.items)).toEqual([a[3]!.product.id, a[2]!.product.id]);
    const second = repo.list(alice, { limit: 2, cursor: first.nextCursor });
    expect(idsOf(second.items)).toEqual([a[1]!.product.id, a[0]!.product.id]);
    expect(second.nextCursor).toBeNull();
    // Bob presenting Alice's cursor (after A2 at T2) gets only his own rows after that position: his T2 row has a
    // higher id than A2, so it sorts before the cursor and is not returned; his T0 row is.
    expect(idsOf(repo.list(bob, {}).items)).toEqual([bobNewer.product.id, bobItem.product.id]);
    expect(idsOf(repo.list(bob, { cursor: first.nextCursor }).items)).toEqual([bobItem.product.id]);
    expect(repo.list(alice, { limit: 4 }).nextCursor).toBeNull();
  });

  it('limit defaults to 50, accepts up to 100, and rejects anything else (RangeError)', () => {
    const { repo, alice } = harness();
    for (let i = 0; i < 101; i++) repo.create(alice, input({ name: `P${i}` }));
    const byDefault = repo.list(alice, {});
    expect(INVENTORY_LIST_LIMITS).toEqual({ defaultLimit: 50, maxLimit: 100 });
    expect([byDefault.limit, byDefault.items.length]).toEqual([50, 50]);
    expect(byDefault.nextCursor).not.toBeNull();
    const max = repo.list(alice, { limit: 100 });
    expect([max.limit, max.items.length]).toEqual([100, 100]);
    const rest = repo.list(alice, { limit: 100, cursor: max.nextCursor });
    expect([rest.items.length, rest.nextCursor]).toEqual([1, null]);
    expect(repo.list(alice, { limit: 1 }).items).toHaveLength(1);
    for (const limit of [0, -1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => repo.list(alice, { limit }), String(limit)).toThrow(RangeError);
    }
  });

  it('rejects a malformed or non-canonical cursor (RangeError)', () => {
    const { repo, alice } = harness();
    repo.create(alice, input());
    const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
    for (const cursor of ['', 'not a cursor', b64('x|y'), b64(`${T0}|not-a-uuid`), b64(`2026-09-23|${MISSING_ID}`), b64(`${T0}|${MISSING_ID}|extra`), `${b64(`${T0}|${MISSING_ID}`)}=`]) {
      expect(() => repo.list(alice, { cursor }), cursor).toThrow(RangeError);
    }
    expect(repo.list(alice, { cursor: b64(`${T0}|${MISSING_ID}`) }).items).toHaveLength(1);
  });
});
