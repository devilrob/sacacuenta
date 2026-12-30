/** Author: Roberto Martin — www.getconnection.us */
import { INVENTORY_LIMITS, type CalendarDate } from './model';
import type { ProductPatch } from './repository';

/**
 * Domain rules of the inventory mutations (ARC-COST-1/3/6/8, ARC-ENT-8/9/10). Pure: no I/O,
 * clock or randomness (ARC-LAYER-1). The repository applies them before it touches storage, so a rejected mutation
 * never reaches the database and never depends on whether the product exists (ARC-ID-6).
 *
 * - A product patch may change only the MUTABLE product columns and add/remove additional costs. The acquisition
 *   basis is APPEND-ONLY: a patch naming a basis field is rejected; the only way to change it is a correction.
 * - A correction reason is trimmed and must then be 1–500 characters (ARC-COST-8, ARC-ENT-9).
 * - A lost race between two corrections of the same product is a `VERSION_CONFLICT`; the history chain is
 *   never forked or rewritten.
 */

/** The patchable fields (ARC-ENT-8 MUTABLE columns, plus the ARC-ENT-10 "change = remove + add" cost operations). */
export const PRODUCT_PATCH_FIELDS: readonly (keyof ProductPatch)[] = Object.freeze([
  'name',
  'notes',
  'quantityOnHand',
  'marginMode',
  'marginPercent',
  'roundingMode',
  'roundingStep',
  'addAdditionalCosts',
  'removeAdditionalCostIds',
]);

/** Acquisition-basis fields (ARC-ENT-9). They are IMMUTABLE and change only through `correctAcquisition`. */
export const ACQUISITION_BASIS_FIELDS: readonly string[] = Object.freeze([
  'acquisition',
  'purchaseAmount',
  'purchaseCurrency',
  'amountBasis',
  'quantityPurchased',
  'purchasedAt',
  'rateSnapshot',
  'correctionReason',
  'version',
  'supersedesId',
]);

/** A patch named acquisition-basis fields; they change only through a correction (ARC-COST-3). */
export class BasisFieldImmutableError extends Error {
  readonly fields: readonly string[];
  constructor(fields: readonly string[]) {
    super(`acquisition basis fields cannot be patched (use a correction): ${fields.join(', ')}`);
    this.name = 'BasisFieldImmutableError';
    this.fields = Object.freeze([...fields]);
  }
}

/** The correction reason is missing, blank after trimming, or longer than 500 characters (ARC-COST-8). */
export class CorrectionReasonInvalidError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = 'CorrectionReasonInvalidError';
  }
}

/** A cost named for removal is not an active additional cost of this product (ARC-ENT-10). */
export class AdditionalCostNotFoundError extends Error {
  readonly costIds: readonly string[];
  constructor(costIds: readonly string[]) {
    super(`not an active additional cost of this product: ${costIds.join(', ')}`);
    this.name = 'AdditionalCostNotFoundError';
    this.costIds = Object.freeze([...costIds]);
  }
}

/** Another correction of the same product took the next version first (ARC-COST-8). Nothing was written. */
export class VersionConflictError extends Error {
  readonly code = 'VERSION_CONFLICT';
  constructor() {
    super('acquisition version conflict: another correction of this product was stored first');
    this.name = 'VersionConflictError';
  }
}

/**
 * Checks the shape of a product patch: basis fields → `BasisFieldImmutableError`; any other field that is not
 * patchable (ids, owner, timestamps, unknown names) or `null` where only `notes` may be `null` → `TypeError`;
 * duplicate removal ids → `RangeError`.
 */
export function assertProductPatch(patch: unknown): asserts patch is ProductPatch {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) throw new TypeError('a product patch must be an object');
  const keys = Object.keys(patch);
  const basis = keys.filter((key) => ACQUISITION_BASIS_FIELDS.includes(key));
  if (basis.length > 0) throw new BasisFieldImmutableError(basis);
  const unsupported = keys.filter((key) => !(PRODUCT_PATCH_FIELDS as readonly string[]).includes(key));
  if (unsupported.length > 0) throw new TypeError(`product fields that cannot be patched: ${unsupported.join(', ')}`);
  const nulls = keys.filter((key) => key !== 'notes' && (patch as Record<string, unknown>)[key] === null);
  if (nulls.length > 0) throw new TypeError(`product fields that cannot be null: ${nulls.join(', ')}`);
  const { addAdditionalCosts, removeAdditionalCostIds } = patch as ProductPatch;
  if (addAdditionalCosts !== undefined && !Array.isArray(addAdditionalCosts)) throw new TypeError('addAdditionalCosts must be an array');
  if (removeAdditionalCostIds !== undefined) {
    if (!Array.isArray(removeAdditionalCostIds) || removeAdditionalCostIds.some((id) => typeof id !== 'string')) {
      throw new TypeError('removeAdditionalCostIds must be an array of ids');
    }
    if (new Set(removeAdditionalCostIds).size !== removeAdditionalCostIds.length) throw new RangeError('removeAdditionalCostIds contains duplicates');
  }
}

/**
 * The stored form of a correction reason: trimmed (every Unicode whitespace), then 1–500 characters counted as code
 * points, which is how the SQLite `length()` backstop in `0004_inventory.sql` counts them.
 */
export function normalizeCorrectionReason(reason: unknown): string {
  if (typeof reason !== 'string') throw new CorrectionReasonInvalidError('a correction reason is required');
  const trimmed = reason.trim();
  const length = [...trimmed].length;
  if (length === 0) throw new CorrectionReasonInvalidError('a correction reason must not be empty');
  if (length > INVENTORY_LIMITS.correctionReasonMaxLength) {
    throw new CorrectionReasonInvalidError(`a correction reason is at most ${INVENTORY_LIMITS.correctionReasonMaxLength} characters`);
  }
  return trimmed;
}

/** `true` when the patch changes nothing: every field omitted (`undefined`) and every cost list empty. */
export function isEmptyPatch(patch: ProductPatch): boolean {
  return PRODUCT_PATCH_FIELDS.every((key) => {
    const value = patch[key];
    return value === undefined || (Array.isArray(value) && value.length === 0);
  });
}

/** A purchase, or a correction of one, that does not fit with the product; `field` is the one to change. */
export class PurchaseRefusedError extends RangeError {
  constructor(readonly field: 'quantityPurchased' | 'purchasedAt') {
    super(`The purchase does not fit with the product: ${field}`);
    this.name = 'PurchaseRefusedError';
  }
}

/**
 * The purchases of a product are in the order of their dates: today's price comes from the last one, and an old purchase entered late must not
 * bring back an old price.
 */
export function assertPurchaseOrder(purchasedAt: CalendarDate, previous: CalendarDate | null): void {
  if (previous !== null && purchasedAt < previous) throw new PurchaseRefusedError('purchasedAt');
}

/** What there is after buying more. */
export function restocked(quantityOnHand: number, quantityPurchased: number): number {
  const quantity = quantityOnHand + quantityPurchased;
  if (quantity > INVENTORY_LIMITS.quantityOnHandMax) throw new PurchaseRefusedError('quantityPurchased');
  return quantity;
}
