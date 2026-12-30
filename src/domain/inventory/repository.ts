/** Author: Roberto Martin — www.getconnection.us */
import type { AmountBasis, MarginMode, RoundingMode } from '../calc';
import type { CurrencyCode } from '../rates/currencies';
import type { AcquisitionRateSnapshot, AcquisitionVersion, AdditionalCost, CalendarDate, EntityId, Product, VerbatimDecimal } from './model';

/**
 * Owner-scoped persistence port for the inventory tables (ARC-ID-6, ARC-ENT-1(h), ARC-DB-4, ARC-LAYER-2).
 * `src/server/db/inventory-repository.ts` implements it. Every method takes the owner's `userId` and sees only that
 * user's rows: a product owned by someone else reads exactly like a missing one (`null`, never an error). Ids and
 * timestamps come from the injected id generator and clock (ARC-ENT-1(a)/(b), ARC-LAYER-1); decimals travel as the
 * verbatim strings of the model (ARC-NUM-8), never as numbers. Create, read and list, plus the
 * mutations that never rewrite history (ARC-COST-1/3/6/8): `update` of the non-basis fields, `correctAcquisition`
 * (a new acquisition version), `softDelete` and `history`. A soft-deleted product cannot be mutated again (no
 * restore in the MVP, ARC-ENT-8): the mutations treat it like a missing one, while `getById` and `history` still
 * return it to its owner. Domain rules and errors of the mutations live in `./mutations`.
 */

/** Injected id source (ARC-ENT-1(a)): every call returns a new lowercase UUIDv4. */
export interface InventoryIdGenerator {
  newId(): string;
}

/** Injected time (ARC-LAYER-1: the domain never reads the system clock). */
export interface InventoryClock {
  now(): Date;
}

/** The acquisition entered at creation; it is stored as version 1 (ARC-COST-8). */
export interface NewAcquisition {
  readonly purchaseAmount: VerbatimDecimal;
  readonly purchaseCurrency: CurrencyCode;
  readonly amountBasis: AmountBasis;
  readonly quantityPurchased: number;
  readonly purchasedAt: CalendarDate;
  /** `null` = unavailable (ARC-COST-5); always `null` for a CUP purchase (ARC-COST-9). */
  readonly rateSnapshot: AcquisitionRateSnapshot | null;
}

/** One additional cost entered at creation (ARC-ENT-10). */
export interface NewAdditionalCost {
  readonly label: string;
  readonly amount: VerbatimDecimal;
  readonly currency: CurrencyCode;
  readonly basis: AmountBasis;
}

/** What `create` stores: the product, its first acquisition and zero or more additional costs. */
export interface NewProduct {
  readonly name: string;
  readonly notes: string | null;
  readonly quantityOnHand: number;
  readonly marginMode: MarginMode;
  readonly marginPercent: VerbatimDecimal;
  readonly roundingMode: RoundingMode;
  readonly roundingStep: VerbatimDecimal;
  readonly acquisition: NewAcquisition;
  readonly additionalCosts: readonly NewAdditionalCost[];
}

/**
 * A product with its current acquisition basis (the highest version, ARC-COST-8) and its additional-cost rows in
 * creation order (`created_at`, then `id`).
 */
export interface InventoryProduct {
  readonly product: Product;
  readonly acquisition: AcquisitionVersion;
  readonly additionalCosts: readonly AdditionalCost[];
}

/** Page request (ARC-API-9): `limit` defaults to 50, at most 100; `cursor` is an opaque `nextCursor` from a previous page. */
export interface InventoryListQuery {
  readonly limit?: number;
  readonly cursor?: string | null;
}

/** One page ordered by `(created_at DESC, id DESC)`; `nextCursor` is `null` on the last page (ARC-API-9). */
export interface InventoryPage {
  readonly items: readonly InventoryProduct[];
  readonly limit: number;
  readonly nextCursor: string | null;
}

/** ARC-API-9 list limits. */
export const INVENTORY_LIST_LIMITS = Object.freeze({ defaultLimit: 50, maxLimit: 100 });

/**
 * The non-basis changes `update` accepts (ARC-ENT-8 MUTABLE columns; ARC-ENT-10 costs are never edited, so a changed
 * cost is a removal plus an addition). An omitted field is unchanged; `notes: null` clears the notes. Acquisition-basis
 * fields are rejected (`BasisFieldImmutableError`): they change only through `correctAcquisition`.
 */
export interface ProductPatch {
  readonly name?: string;
  readonly notes?: string | null;
  readonly quantityOnHand?: number;
  readonly marginMode?: MarginMode;
  readonly marginPercent?: VerbatimDecimal;
  readonly roundingMode?: RoundingMode;
  readonly roundingStep?: VerbatimDecimal;
  /** New additional-cost rows, inserted after any removal. */
  readonly addAdditionalCosts?: readonly NewAdditionalCost[];
  /** Active additional costs of this product whose `removed_at` is set (once); the rows stay for audit. */
  readonly removeAdditionalCostIds?: readonly EntityId[];
}

/** The state of a product on which somebody decided. */
export interface SeenProduct {
  readonly version: number;
  readonly quantityOnHand: number;
}

export interface InventoryRepository {
  /** Inserts the product, acquisition version 1 and every additional cost in ONE transaction, owned by `userId`. */
  create(userId: EntityId, input: NewProduct): InventoryProduct;
  /** The caller's product, or `null` when it is missing OR owned by another user (indistinguishable, ARC-ID-6). */
  getById(userId: EntityId, id: EntityId): InventoryProduct | null;
  /** The caller's products that are not soft-deleted (ARC-COST-6), one page at a time. */
  list(userId: EntityId, query: InventoryListQuery): InventoryPage;
  /**
   * Applies a non-basis patch in ONE transaction and bumps `updatedAt`; acquisition rows are never touched. `null`
   * when the product is missing, owned by another user or soft-deleted.
   */
  update(userId: EntityId, id: EntityId, patch: ProductPatch): InventoryProduct | null;
  /**
   * Appends acquisition version n + 1 superseding version n, with the trimmed 1–500 character `reason`; earlier
   * versions stay byte-identical (ARC-COST-3/8). Returns the product with the new current version, or `null` as for
   * `update`. A lost race for version n + 1 throws `VersionConflictError` and writes nothing.
   */
  correctAcquisition(userId: EntityId, id: EntityId, input: NewAcquisition, reason: string): InventoryProduct | null;
  /**
   * Another purchase of the product: appends it to the history and adds what was bought to `quantityOnHand`, in ONE transaction. Nothing else of the
   * product changes. `seen` is what the caller based it on; if the product is no longer that, `VersionConflictError`, so that a purchase sent twice
   * enters once. `PurchaseRefusedError` as `restocked`; `null` as for `update`.
   */
  addPurchase(userId: EntityId, id: EntityId, input: NewAcquisition, seen: SeenProduct): InventoryProduct | null;
  /** What `addPurchase` would leave, without writing anything, and what the product is now. */
  previewPurchase(userId: EntityId, id: EntityId, input: NewAcquisition): { readonly after: InventoryProduct; readonly before: SeenProduct } | null;
  /** Sets `deletedAt` once (ARC-COST-6); the rows stay. Returns the deleted product, or `null` as for `update`. */
  softDelete(userId: EntityId, id: EntityId): InventoryProduct | null;
  /** Every acquisition version in version order, also after a soft delete; `null` when missing or not the caller's. */
  history(userId: EntityId, id: EntityId): readonly AcquisitionVersion[] | null;
}
