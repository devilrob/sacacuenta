/** Author: Roberto Martin — www.getconnection.us */
import type { AmountBasis, MarginMode, RoundingMode } from '../calc';
import type { CurrencyCode } from '../rates/currencies';

/**
 * Inventory domain model (ARC-ENT-8/9/10, ARC-COST-2/3/5/6/7/8). Read-model shapes of the three
 * inventory tables created by `migrations/0004_inventory.sql`, in the API's camelCase (ARC-API-9). The acquisition
 * basis is APPEND-ONLY: a correction, or another purchase of the same product, is a new `AcquisitionVersion` with
 * `version ≥ 2`, never an edit (ARC-COST-3/8).
 *
 * Decimals are the verbatim strings accepted at the boundary (ARC-NUM-3/ARC-NUM-8: `710.00` stays `710.00`), not
 * engine `Decimal` values, because normalizing would rewrite history (ARC-COST-1). Timestamps are UTC ISO-8601 with
 * milliseconds and `Z`; `purchasedAt` is the only `YYYY-MM-DD` date (ARC-ENT-1). Ids are lowercase UUIDv4 from the
 * injected id generator and time comes from the injected clock (ARC-LAYER-1); this module reads neither. Persistence
 * (repository port and SQL), mutations, corrections and valuation live in their own modules.
 */

/** A lowercase UUIDv4 (ARC-ENT-1(a)). */
export type EntityId = string;
/** UTC ISO-8601 with milliseconds and `Z` (ARC-DB-5). */
export type Timestamp = string;
/** `YYYY-MM-DD` (ARC-ENT-1(b)); only `purchasedAt` uses it. */
export type CalendarDate = string;
/** A decimal string exactly as accepted by its ARC-NUM-3 grammar (ARC-NUM-8 verbatim form). */
export type VerbatimDecimal = string;

/** ARC-ENT-8 `products`: owner-scoped; `deletedAt` is the soft delete (ARC-COST-6). */
export interface Product {
  readonly id: EntityId;
  readonly userId: EntityId;
  readonly name: string;
  readonly notes: string | null;
  /** Stock now; NOT the purchased lot size (that is `AcquisitionVersion.quantityPurchased`). */
  readonly quantityOnHand: number;
  readonly marginMode: MarginMode;
  /** Percent grammar; its range depends on `marginMode` (ARC-NUM-3). */
  readonly marginPercent: VerbatimDecimal;
  readonly roundingMode: RoundingMode;
  /** Rounding-step grammar, CUP, `> 0`. */
  readonly roundingStep: VerbatimDecimal;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
  readonly deletedAt: Timestamp | null;
}

/**
 * The acquisition exchange-rate snapshot (ARC-ENT-9). `null` on the version means UNAVAILABLE, never zero
 * (ARC-COST-5); a CUP purchase never has one (ARC-COST-9).
 */
export interface AcquisitionRateSnapshot {
  /** CUP per unit of `purchaseCurrency` at acquisition; rate grammar. */
  readonly cupPerUnit: VerbatimDecimal;
  /** The source of a rate of the site that the server verified, `personal` for the reader's own, or `user` when the origin is unknown. */
  readonly source: string;
  /** Always `false` for a `user` or `personal` snapshot. */
  readonly isMock: boolean;
  /** When its source dates it; only for a verified rate of the site. */
  readonly observedAt?: Timestamp;
}

/** ARC-ENT-9 `product_acquisition_versions`: the historical basis, APPEND-ONLY (ARC-COST-3/8). */
export interface AcquisitionVersion {
  readonly id: EntityId;
  readonly productId: EntityId;
  /** Position in the history of the product, from `1`. */
  readonly version: number;
  /** Which purchase of the product it belongs to, from `1`. */
  readonly purchase: number;
  /** `1` for the purchase as it was entered; more for each correction of it. */
  readonly revision: number;
  /** `null` iff `version = 1`; otherwise the id of version `n − 1` of the same product. */
  readonly supersedesId: EntityId | null;
  /** Purchase-amount grammar, `> 0`. */
  readonly purchaseAmount: VerbatimDecimal;
  /** Registry code; `CUP` allowed. */
  readonly purchaseCurrency: CurrencyCode;
  readonly amountBasis: AmountBasis;
  /** Lot size, `1 … 1 000 000`. */
  readonly quantityPurchased: number;
  readonly purchasedAt: CalendarDate;
  readonly rateSnapshot: AcquisitionRateSnapshot | null;
  /** `null` iff `revision = 1`; otherwise trimmed, 1–500 characters. */
  readonly correctionReason: string | null;
  readonly createdAt: Timestamp;
}

/** ARC-ENT-10 `product_additional_costs`: never edited ("change = remove + add"); `removedAt` is set once. */
export interface AdditionalCost {
  readonly id: EntityId;
  readonly productId: EntityId;
  readonly label: string;
  /** Additional-cost-amount grammar, `≥ 0`; converted at the CURRENT rate. */
  readonly amount: VerbatimDecimal;
  /** Registry code; `CUP` allowed. */
  readonly currency: CurrencyCode;
  readonly basis: AmountBasis;
  readonly createdAt: Timestamp;
  readonly removedAt: Timestamp | null;
}

/** The first acquisition version number (ARC-COST-8). */
export const FIRST_ACQUISITION_VERSION = 1;
/** `rate_snapshot_source` of a rate whose origin nobody verified, as every one saved before origins were recorded. */
export const USER_RATE_SNAPSHOT_SOURCE = 'user';
/** `rate_snapshot_source` of the reader's own rate, when they said that it is theirs. */
export const PERSONAL_RATE_SNAPSHOT_SOURCE = 'personal';

/** Storage limits shared with the `0004_inventory.sql` CHECK constraints (ARC-ENT-8/9/10, ARC-NUM-3). */
export const INVENTORY_LIMITS = Object.freeze({
  productNameMaxLength: 120,
  productNotesMaxLength: 2000,
  quantityOnHandMax: 1_000_000,
  quantityPurchasedMax: 1_000_000,
  correctionReasonMaxLength: 500,
  additionalCostLabelMaxLength: 80,
});
