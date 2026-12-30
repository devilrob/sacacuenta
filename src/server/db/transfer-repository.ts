/** Author: Roberto Martin — www.getconnection.us */
import type { EntityId } from '../../domain/inventory/model';
import type { OwnedProduct, PortableProduct } from '../../domain/inventory/portable';
import type { Database } from './connection';
import { migrationExecutor } from './connection';
import { VERSION_COLUMNS, insertAcquisition, insertAdditionalCost, toAcquisitionVersion, toAdditionalCost, toProduct, type InventoryRepositoryDeps } from './inventory-repository';

/**
 * Reading and writing whole products, with their history, for the copies of a visitor. As in the inventory repository, the owner is a predicate of every
 * query and history is only added to: replacing a product marks the old one deleted, with all its versions, and inserts the other as a new one.
 */
export interface TransferChanges {
  readonly add: readonly PortableProduct[];
  /** Live products of the visitor that something in `add` replaces. */
  readonly remove: readonly EntityId[];
}

export interface TransferRepository {
  /** The live products, newest first, as the list has them. */
  owned(userId: EntityId): readonly OwnedProduct[];
  /** Reads the products, asks what to change and writes it, all in ONE transaction. If `decide` throws, nothing changes. */
  apply(userId: EntityId, decide: (owned: readonly OwnedProduct[]) => TransferChanges): TransferChanges;
}

export function createTransferRepository(db: Database, { ids, clock }: InventoryRepositoryDeps): TransferRepository {
  const sql = migrationExecutor(db);

  const owned = (userId: EntityId): readonly OwnedProduct[] => {
    if (typeof userId !== 'string' || userId === '') throw new TypeError('transfer repository methods require a userId');
    const LIVE = 'JOIN products AS p ON p.id = x.product_id WHERE p.user_id = ? AND p.deleted_at IS NULL';
    const versions = Map.groupBy(sql.all(`SELECT ${VERSION_COLUMNS} FROM product_acquisition_versions AS v ${LIVE.replace('x.', 'v.')} ORDER BY v.version`, userId).map(toAcquisitionVersion), ({ productId }) => productId);
    const costs = Map.groupBy(sql.all(`SELECT x.* FROM product_additional_costs AS x ${LIVE} ORDER BY x.created_at, x.id`, userId).map(toAdditionalCost), ({ productId }) => productId);
    return sql.all('SELECT * FROM products WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC', userId).map((row) => {
      const product = toProduct(row);
      const portableId = row['portable_id'];
      return {
        productId: product.id,
        portable: {
          id: typeof portableId === 'string' ? portableId : product.id,
          name: product.name,
          notes: product.notes,
          quantityOnHand: product.quantityOnHand,
          marginMode: product.marginMode,
          marginPercent: product.marginPercent,
          roundingMode: product.roundingMode,
          roundingStep: product.roundingStep,
          createdAt: product.createdAt,
          purchases: (versions.get(product.id) ?? []).map(({ purchaseAmount, purchaseCurrency, amountBasis, quantityPurchased, purchasedAt, rateSnapshot, correctionReason, createdAt }) => ({
            purchaseAmount, purchaseCurrency, amountBasis, quantityPurchased, purchasedAt, rateSnapshot, correctionReason, recordedAt: createdAt,
          })),
          additionalCosts: (costs.get(product.id) ?? []).map(({ label, amount, currency, basis, createdAt, removedAt }) => ({ label, amount, currency, basis, addedAt: createdAt, removedAt })),
        },
      };
    });
  };

  const insert = (userId: EntityId, product: PortableProduct, now: string): void => {
    const productId = ids.newId();
    sql.run(
      `INSERT INTO products (id, user_id, name, notes, quantity_on_hand, margin_mode, margin_percent, rounding_mode,
                             rounding_step, created_at, updated_at, deleted_at, portable_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      productId, userId, product.name, product.notes, product.quantityOnHand, product.marginMode, product.marginPercent, product.roundingMode, product.roundingStep, product.createdAt, now, product.id,
    );
    let previous: string | null = null;
    product.purchases.forEach((purchase, index) => {
      const id = ids.newId();
      insertAcquisition(sql, id, productId, index + 1, previous, purchase, purchase.correctionReason, purchase.recordedAt);
      previous = id;
    });
    for (const cost of product.additionalCosts) insertAdditionalCost(sql, ids.newId(), productId, cost, cost.addedAt, cost.removedAt);
  };

  return {
    owned,
    apply: (userId, decide) =>
      sql.transaction(() => {
        const changes = decide(owned(userId));
        const now = clock.now().toISOString();
        for (const id of changes.remove) sql.run('UPDATE products SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL', now, now, id, userId);
        for (const product of changes.add) insert(userId, product, now);
        return changes;
      }),
  };
}
