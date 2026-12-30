/** Author: Roberto Martin — www.getconnection.us */
import type { AmountBasis, MarginMode, RoundingMode } from '../../domain/calc';
import type { AcquisitionVersion, AdditionalCost, Product } from '../../domain/inventory/model';
import { FIRST_ACQUISITION_VERSION } from '../../domain/inventory/model';
import {
  AdditionalCostNotFoundError,
  assertProductPatch,
  assertPurchaseOrder,
  isEmptyPatch,
  normalizeCorrectionReason,
  restocked,
  VersionConflictError,
} from '../../domain/inventory/mutations';
import {
  INVENTORY_LIST_LIMITS,
  type InventoryClock,
  type InventoryIdGenerator,
  type InventoryListQuery,
  type InventoryPage,
  type InventoryProduct,
  type InventoryRepository,
  type NewAcquisition,
  type NewAdditionalCost,
  type NewProduct,
  type ProductPatch,
  type SeenProduct,
} from '../../domain/inventory/repository';
import type { CurrencyCode } from '../../domain/rates/currencies';
import { migrationExecutor, type Database, type MigrationExecutor, type SqlRow, type SqlValue } from './connection';

/**
 * SQLite adapter of the `InventoryRepository` port over `products`, `product_acquisition_versions` and
 * `product_additional_costs` (ARC-ID-6, ARC-ENT-8/9/10, ARC-API-9, ARC-DB-4, ARC-COST-1/3/6/8).
 * It runs on the ONE managed connection through the DB layer's internal executor and holds data manipulation only;
 * the schema, CHECKs and triggers belong to `migrations/0004_inventory.sql`. Ownership is a predicate of every product
 * query (`products.user_id = ?`), and child rows are read or changed only through a product that passed it, so
 * another user's product is never loaded and reads exactly like a missing one. Decimals are bound and read back as
 * TEXT, verbatim.
 *
 * History is never rewritten: acquisition versions are only INSERTed (a correction, or another purchase, is version n + 1); the
 * only UPDATEs are the MUTABLE product columns with `updated_at`, the set-once `products.deleted_at`, and the set-once
 * `product_additional_costs.removed_at`. Every mutation reads what it depends on and writes inside ONE
 * `BEGIN IMMEDIATE` transaction, so a failure leaves nothing behind and two writers are serialized.
 */
export interface InventoryRepositoryDeps {
  readonly ids: InventoryIdGenerator;
  readonly clock: InventoryClock;
}

/** The opaque list cursor is the last row's `(created_at, id)`, base64url-encoded (ARC-API-9). */
const CURSOR_SEPARATOR = '|';
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The reason that the table demands of a version that is another purchase (migration 0018). */
const NEW_PURCHASE = 'NEW_PURCHASE';
const LAST_START = `SELECT max(s.version) FROM product_acquisition_versions AS s WHERE s.product_id = v.product_id AND s.version <= v.version AND s.is_new_purchase = 1`;
/** A version `v`, with the purchase it belongs to and its place among the versions of that purchase. */
export const VERSION_COLUMNS = `v.*,
  1 + (SELECT count(*) FROM product_acquisition_versions AS s WHERE s.product_id = v.product_id AND s.version <= v.version AND s.is_new_purchase = 1) AS purchase,
  1 + v.version - coalesce((${LAST_START}), 1) AS revision`;
/** The same for whole histories, in one pass: with the queries above, reading one of ten thousand versions takes seconds. Only without a condition on the version. */
export const HISTORY_COLUMNS = `v.*,
  1 + sum(v.is_new_purchase) OVER (PARTITION BY v.product_id ORDER BY v.version) AS purchase,
  1 + v.version - coalesce(max(CASE WHEN v.is_new_purchase = 1 THEN v.version END) OVER (PARTITION BY v.product_id ORDER BY v.version), 1) AS revision`;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createInventoryRepository(db: Database, deps: InventoryRepositoryDeps): InventoryRepository {
  const sql = migrationExecutor(db);

  const getById = (userId: string, id: string): InventoryProduct | null => {
    requireUserId(userId);
    const row = sql.all('SELECT * FROM products WHERE id = ? AND user_id = ?', id, userId)[0];
    return row === undefined ? null : materialize(sql, userId, [toProduct(row)])[0] ?? null;
  };

  /** The caller's product when it exists and is not soft-deleted: the only products a mutation may touch. */
  const liveProduct = (userId: string, id: string): Product | null => {
    const row = sql.all('SELECT * FROM products WHERE id = ? AND user_id = ? AND deleted_at IS NULL', id, userId)[0];
    return row === undefined ? null : toProduct(row);
  };

  /** Every version of the caller's product, in order. */
  const versionsOf = (userId: string, id: string): readonly AcquisitionVersion[] =>
    sql
      .all(
        `SELECT ${HISTORY_COLUMNS} FROM product_acquisition_versions AS v
         JOIN products AS p ON p.id = v.product_id
         WHERE p.user_id = ? AND v.product_id = ?
         ORDER BY v.version`,
        userId,
        id,
      )
      .map(toAcquisitionVersion);

  /** The product as another purchase would leave it: the one rule for the preview and for the writing. */
  const plannedPurchase = (userId: string, id: string, input: NewAcquisition): { before: SeenProduct; after: InventoryProduct; supersedes: string } | null => {
    const item = getById(userId, id);
    if (item === null || item.product.deletedAt !== null) return null;
    const { product, acquisition: current } = item;
    assertPurchaseOrder(input.purchasedAt, current.purchasedAt);
    const quantityOnHand = restocked(product.quantityOnHand, input.quantityPurchased);
    const acquisition: AcquisitionVersion = { ...input, id: '', productId: id, version: current.version + 1, purchase: current.purchase + 1, revision: 1, supersedesId: current.id, correctionReason: null, createdAt: deps.clock.now().toISOString() };
    return { before: { version: current.version, quantityOnHand: product.quantityOnHand }, after: { ...item, product: { ...product, quantityOnHand }, acquisition }, supersedes: current.id };
  };

  /** `getById` for a product this transaction just wrote; it must exist. */
  const reload = (userId: string, id: string): InventoryProduct => {
    const product = getById(userId, id);
    if (product === null) throw new Error('inventory mutation lost the product it wrote');
    return product;
  };

  return {
    create(userId: string, input: NewProduct): InventoryProduct {
      requireUserId(userId);
      const now = deps.clock.now().toISOString();
      const productId = deps.ids.newId();
      return sql.transaction(() => {
        sql.run(
          `INSERT INTO products (id, user_id, name, notes, quantity_on_hand, margin_mode, margin_percent, rounding_mode,
                                 rounding_step, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          productId,
          userId,
          input.name,
          input.notes,
          input.quantityOnHand,
          input.marginMode,
          input.marginPercent,
          input.roundingMode,
          input.roundingStep,
          now,
          now,
        );
        insertAcquisition(sql, deps.ids.newId(), productId, FIRST_ACQUISITION_VERSION, null, input.acquisition, null, now);
        for (const cost of input.additionalCosts) insertAdditionalCost(sql, deps.ids.newId(), productId, cost, now);
        const created = getById(userId, productId);
        if (created === null) throw new Error('inventory create did not persist the product');
        return created;
      });
    },

    getById,

    list(userId: string, query: InventoryListQuery): InventoryPage {
      requireUserId(userId);
      const limit = pageLimit(query.limit);
      const after = query.cursor === undefined || query.cursor === null ? null : decodeCursor(query.cursor);
      const params: SqlValue[] = [userId];
      let position = '';
      if (after !== null) {
        position = 'AND (created_at < ? OR (created_at = ? AND id < ?))';
        params.push(after.createdAt, after.createdAt, after.id);
      }
      const rows = sql.all(
        `SELECT * FROM products
         WHERE user_id = ? AND deleted_at IS NULL ${position}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
        ...params,
        limit + 1,
      );
      const products = rows.slice(0, limit).map(toProduct);
      const last = products[products.length - 1];
      return {
        items: materialize(sql, userId, products),
        limit,
        nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last.createdAt, last.id) : null,
      };
    },

    update(userId: string, id: string, patch: ProductPatch): InventoryProduct | null {
      requireUserId(userId);
      assertProductPatch(patch);
      const removals = patch.removeAdditionalCostIds ?? [];
      const additions = patch.addAdditionalCosts ?? [];
      return sql.transaction(() => {
        const current = liveProduct(userId, id);
        if (current === null) return null;
        if (isEmptyPatch(patch)) return reload(userId, id);
        const now = deps.clock.now().toISOString();
        if (removals.length > 0) {
          const marks = removals.map(() => '?').join(', ');
          const active = sql
            .all(
              `SELECT c.id FROM product_additional_costs AS c
               JOIN products AS p ON p.id = c.product_id
               WHERE p.user_id = ? AND c.product_id = ? AND c.removed_at IS NULL AND c.id IN (${marks})`,
              userId,
              id,
              ...removals,
            )
            .map((row) => row['id']);
          const unknown = removals.filter((costId) => !active.includes(costId));
          if (unknown.length > 0) throw new AdditionalCostNotFoundError(unknown);
          for (const costId of removals) {
            sql.run('UPDATE product_additional_costs SET removed_at = ? WHERE id = ? AND product_id = ? AND removed_at IS NULL', now, costId, id);
          }
        }
        for (const cost of additions) insertAdditionalCost(sql, deps.ids.newId(), id, cost, now);
        sql.run(
          `UPDATE products SET name = ?, notes = ?, quantity_on_hand = ?, margin_mode = ?, margin_percent = ?,
                               rounding_mode = ?, rounding_step = ?, updated_at = ?
           WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
          patch.name ?? current.name,
          patch.notes === undefined ? current.notes : patch.notes,
          patch.quantityOnHand ?? current.quantityOnHand,
          patch.marginMode ?? current.marginMode,
          patch.marginPercent ?? current.marginPercent,
          patch.roundingMode ?? current.roundingMode,
          patch.roundingStep ?? current.roundingStep,
          now,
          id,
          userId,
        );
        return reload(userId, id);
      });
    },

    correctAcquisition(userId: string, id: string, input: NewAcquisition, reason: string): InventoryProduct | null {
      requireUserId(userId);
      const correctionReason = normalizeCorrectionReason(reason);
      try {
        return sql.transaction(() => {
          if (liveProduct(userId, id) === null) return null;
          const history = versionsOf(userId, id);
          const current = history[history.length - 1] as AcquisitionVersion;
          assertPurchaseOrder(input.purchasedAt, history.findLast(({ purchase }) => purchase < current.purchase)?.purchasedAt ?? null);
          const now = deps.clock.now().toISOString();
          insertAcquisition(sql, deps.ids.newId(), id, current.version + 1, current.id, input, correctionReason, now);
          return reload(userId, id);
        });
      } catch (error) {
        // A lost correction race is a clean VERSION_CONFLICT (ARC-COST-8); the transaction wrote nothing.
        if (isCorrectionConflict(error)) throw new VersionConflictError();
        throw error;
      }
    },

    addPurchase(userId: string, id: string, input: NewAcquisition, seen: SeenProduct): InventoryProduct | null {
      requireUserId(userId);
      try {
        return sql.transaction(() => {
          const planned = plannedPurchase(userId, id, input);
          if (planned === null) return null;
          const { before, after, supersedes } = planned;
          if (before.version !== seen.version || before.quantityOnHand !== seen.quantityOnHand) throw new VersionConflictError();
          const now = deps.clock.now().toISOString();
          insertAcquisition(sql, deps.ids.newId(), id, before.version + 1, supersedes, input, null, now);
          sql.run('UPDATE products SET quantity_on_hand = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL', after.product.quantityOnHand, now, id, userId);
          return reload(userId, id);
        });
      } catch (error) {
        if (isCorrectionConflict(error)) throw new VersionConflictError();
        throw error;
      }
    },

    previewPurchase(userId: string, id: string, input: NewAcquisition) {
      requireUserId(userId);
      const planned = plannedPurchase(userId, id, input);
      return planned === null ? null : { after: planned.after, before: planned.before };
    },

    softDelete(userId: string, id: string): InventoryProduct | null {
      requireUserId(userId);
      return sql.transaction(() => {
        if (liveProduct(userId, id) === null) return null;
        const now = deps.clock.now().toISOString();
        sql.run('UPDATE products SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL', now, now, id, userId);
        return reload(userId, id);
      });
    },

    history(userId: string, id: string): readonly AcquisitionVersion[] | null {
      requireUserId(userId);
      const versions = versionsOf(userId, id);
      // Every product has version 1, so no rows means the product is missing or not the caller's (ARC-ID-6).
      return versions.length === 0 ? null : versions;
    },
  };
}

/** `node:sqlite` errors carry `code: 'ERR_SQLITE_ERROR'` and the SQLite extended result code in `errcode`. */
const SQLITE_BUSY = 5;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const VERSION_UNIQUE = 'UNIQUE constraint failed: product_acquisition_versions.product_id, product_acquisition_versions.version';

/**
 * True only for the two ways a concurrent correction loses:
 * - SQLITE_BUSY (primary result code 5, any extended form): another connection held the write lock past the busy
 *   timeout, so `BEGIN IMMEDIATE` (or a later write) failed and the transaction wrote nothing;
 * - SQLITE_CONSTRAINT_UNIQUE on exactly `(product_id, version)`: version n + 1 of this product already exists.
 * Everything else stays visible as it is: other constraints (CHECK, primary key, foreign key), SQLITE_LOCKED (same
 * connection misuse, not contention between connections), I/O, read-only, schema and SQL errors.
 */
function isCorrectionConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, errcode } = error as Error & { code?: unknown; errcode?: unknown };
  if (code !== 'ERR_SQLITE_ERROR' || typeof errcode !== 'number') return false;
  if ((errcode & 0xff) === SQLITE_BUSY) return true;
  return errcode === SQLITE_CONSTRAINT_UNIQUE && error.message === VERSION_UNIQUE;
}

/** Inserts one acquisition version: version 1, a correction with its reason, or, without one, another purchase (ARC-COST-8, migration 0018). */
export function insertAcquisition(
  sql: MigrationExecutor,
  id: string,
  productId: string,
  version: number,
  supersedesId: string | null,
  acquisition: NewAcquisition,
  correctionReason: string | null,
  now: string,
): void {
  const another = version > FIRST_ACQUISITION_VERSION && correctionReason === null;
  sql.run(
    `INSERT INTO product_acquisition_versions (id, product_id, version, supersedes_id, purchase_amount,
                                               purchase_currency, amount_basis, quantity_purchased, purchased_at,
                                               rate_snapshot_cup_per_unit, rate_snapshot_source,
                                               rate_snapshot_is_mock, rate_snapshot_observed_at,
                                               correction_reason, created_at, is_new_purchase)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    productId,
    version,
    supersedesId,
    acquisition.purchaseAmount,
    acquisition.purchaseCurrency,
    acquisition.amountBasis,
    acquisition.quantityPurchased,
    acquisition.purchasedAt,
    acquisition.rateSnapshot?.cupPerUnit ?? null,
    acquisition.rateSnapshot?.source ?? null,
    acquisition.rateSnapshot?.isMock === true ? 1 : 0,
    acquisition.rateSnapshot?.observedAt ?? null,
    another ? NEW_PURCHASE : correctionReason,
    now,
    another ? 1 : 0,
  );
}

/** Inserts one additional cost (ARC-ENT-10): active, unless it comes from a copy where it was already removed. */
export function insertAdditionalCost(sql: MigrationExecutor, id: string, productId: string, cost: NewAdditionalCost, now: string, removedAt: string | null = null): void {
  sql.run(
    `INSERT INTO product_additional_costs (id, product_id, label, amount, currency, basis, created_at, removed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    productId,
    cost.label,
    cost.amount,
    cost.currency,
    cost.basis,
    now,
    removedAt,
  );
}

/** Loads the current acquisition version and the additional costs of products already read for `userId`. */
function materialize(sql: MigrationExecutor, userId: string, products: readonly Product[]): InventoryProduct[] {
  if (products.length === 0) return [];
  const ids = products.map((p) => p.id);
  const marks = ids.map(() => '?').join(', ');
  const versions = sql
    .all(
      `SELECT ${VERSION_COLUMNS} FROM product_acquisition_versions AS v
       JOIN products AS p ON p.id = v.product_id
       WHERE p.user_id = ? AND v.product_id IN (${marks})
         AND v.version = (SELECT max(latest.version) FROM product_acquisition_versions AS latest
                          WHERE latest.product_id = v.product_id)`,
      userId,
      ...ids,
    )
    .map(toAcquisitionVersion);
  const costs = sql
    .all(
      `SELECT c.* FROM product_additional_costs AS c
       JOIN products AS p ON p.id = c.product_id
       WHERE p.user_id = ? AND c.product_id IN (${marks})
       ORDER BY c.created_at, c.id`,
      userId,
      ...ids,
    )
    .map(toAdditionalCost);
  return products.map((product) => {
    const acquisition = versions.find((v) => v.productId === product.id);
    if (acquisition === undefined) throw new Error('inventory product has no acquisition version');
    return { product, acquisition, additionalCosts: costs.filter((c) => c.productId === product.id) };
  });
}

function requireUserId(userId: unknown): void {
  if (typeof userId !== 'string' || userId === '') throw new TypeError('inventory repository methods require a userId');
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined) return INVENTORY_LIST_LIMITS.defaultLimit;
  if (!Number.isInteger(limit) || limit < 1 || limit > INVENTORY_LIST_LIMITS.maxLimit) {
    throw new RangeError(`inventory list limit must be an integer from 1 to ${INVENTORY_LIST_LIMITS.maxLimit}`);
  }
  return limit;
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}${CURSOR_SEPARATOR}${id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const [createdAt, id, extra] = text.split(CURSOR_SEPARATOR);
  if (
    createdAt === undefined
    || id === undefined
    || extra !== undefined
    || !TIMESTAMP.test(createdAt)
    || !UUID_V4.test(id)
    || encodeCursor(createdAt, id) !== cursor
  ) {
    throw new RangeError('inventory list cursor is invalid');
  }
  return { createdAt, id };
}

export function toProduct(row: SqlRow): Product {
  const {
    id,
    user_id: userId,
    name,
    notes,
    quantity_on_hand: quantityOnHand,
    margin_mode: marginMode,
    margin_percent: marginPercent,
    rounding_mode: roundingMode,
    rounding_step: roundingStep,
    created_at: createdAt,
    updated_at: updatedAt,
    deleted_at: deletedAt,
  } = row;
  if (
    typeof id !== 'string'
    || typeof userId !== 'string'
    || typeof name !== 'string'
    || (notes !== null && typeof notes !== 'string')
    || typeof quantityOnHand !== 'number'
    || typeof marginMode !== 'string'
    || typeof marginPercent !== 'string'
    || typeof roundingMode !== 'string'
    || typeof roundingStep !== 'string'
    || typeof createdAt !== 'string'
    || typeof updatedAt !== 'string'
    || (deletedAt !== null && typeof deletedAt !== 'string')
  ) {
    throw new TypeError('products returned an unexpected row shape');
  }
  return {
    id,
    userId,
    name,
    notes,
    quantityOnHand,
    marginMode: marginMode as MarginMode,
    marginPercent,
    roundingMode: roundingMode as RoundingMode,
    roundingStep,
    createdAt,
    updatedAt,
    deletedAt,
  };
}

export function toAcquisitionVersion(row: SqlRow): AcquisitionVersion {
  const {
    id,
    product_id: productId,
    version,
    purchase,
    revision,
    supersedes_id: supersedesId,
    purchase_amount: purchaseAmount,
    purchase_currency: purchaseCurrency,
    amount_basis: amountBasis,
    quantity_purchased: quantityPurchased,
    purchased_at: purchasedAt,
    rate_snapshot_cup_per_unit: cupPerUnit,
    rate_snapshot_source: source,
    rate_snapshot_is_mock: isMock,
    rate_snapshot_observed_at: observedAt,
    correction_reason: correctionReason,
    created_at: createdAt,
  } = row;
  if (
    typeof id !== 'string'
    || typeof productId !== 'string'
    || typeof version !== 'number'
    || typeof purchase !== 'number'
    || typeof revision !== 'number'
    || (supersedesId !== null && typeof supersedesId !== 'string')
    || typeof purchaseAmount !== 'string'
    || typeof purchaseCurrency !== 'string'
    || typeof amountBasis !== 'string'
    || typeof quantityPurchased !== 'number'
    || typeof purchasedAt !== 'string'
    || (cupPerUnit !== null && typeof cupPerUnit !== 'string')
    || (source !== null && typeof source !== 'string')
    || (isMock !== 0 && isMock !== 1)
    || (observedAt !== null && typeof observedAt !== 'string')
    || (correctionReason !== null && typeof correctionReason !== 'string')
    || typeof createdAt !== 'string'
  ) {
    throw new TypeError('product_acquisition_versions returned an unexpected row shape');
  }
  return {
    id,
    productId,
    version,
    purchase,
    revision,
    supersedesId,
    purchaseAmount,
    purchaseCurrency: purchaseCurrency as CurrencyCode,
    amountBasis: amountBasis as AmountBasis,
    quantityPurchased,
    purchasedAt,
    rateSnapshot: cupPerUnit === null || source === null ? null : { cupPerUnit, source, isMock: isMock === 1, ...(observedAt === null ? {} : { observedAt }) },
    correctionReason: revision === 1 ? null : correctionReason,
    createdAt,
  };
}

export function toAdditionalCost(row: SqlRow): AdditionalCost {
  const {
    id,
    product_id: productId,
    label,
    amount,
    currency,
    basis,
    created_at: createdAt,
    removed_at: removedAt,
  } = row;
  if (
    typeof id !== 'string'
    || typeof productId !== 'string'
    || typeof label !== 'string'
    || typeof amount !== 'string'
    || typeof currency !== 'string'
    || typeof basis !== 'string'
    || typeof createdAt !== 'string'
    || (removedAt !== null && typeof removedAt !== 'string')
  ) {
    throw new TypeError('product_additional_costs returned an unexpected row shape');
  }
  return {
    id,
    productId,
    label,
    amount,
    currency: currency as CurrencyCode,
    basis: basis as AmountBasis,
    createdAt,
    removedAt,
  };
}
