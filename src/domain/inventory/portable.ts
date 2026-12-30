/** Author: Roberto Martin — www.getconnection.us */
import type { EntityId, Timestamp } from './model';
import type { NewAcquisition, NewAdditionalCost, NewProduct } from './repository';

/**
 * A product as it travels in a copy that its owner downloads and brings back: here, in another browser or, one day, in an account. It has everything that
 * the owner entered, with the whole history of the purchase, and nothing about who the owner is. Pure rules: what is the same product, and what changed.
 */

export interface PortablePurchase extends NewAcquisition {
  /** `null` for a purchase, the first one or another; a correction of the purchase before it always has its reason. */
  readonly correctionReason: string | null;
  readonly recordedAt: Timestamp;
}

export interface PortableCost extends NewAdditionalCost {
  readonly addedAt: Timestamp;
  readonly removedAt: Timestamp | null;
}

export interface PortableProduct extends Omit<NewProduct, 'acquisition' | 'additionalCosts'> {
  /** The same in every copy of this product, wherever it lives. */
  readonly id: EntityId;
  readonly createdAt: Timestamp;
  /** Every version in order: each purchase and, after it, its corrections. */
  readonly purchases: readonly PortablePurchase[];
  readonly additionalCosts: readonly PortableCost[];
}

/** The end of a product whose beginning came in the part before: more of its history. */
export interface ProductRest {
  readonly purchases: readonly PortablePurchase[];
  readonly additionalCosts: readonly PortableCost[];
}

/** A checked part of a copy that is too large for one request. `rest` belongs to the last product of the parts before it. */
export interface CopyPart {
  readonly rest: ProductRest | null;
  readonly products: readonly PortableProduct[];
  readonly unconfirmedRates: number;
}

/** A product that the visitor has now. */
export interface OwnedProduct {
  readonly productId: EntityId;
  readonly portable: PortableProduct;
}

/** `SAME_NAME`: not one of the visitor's, but called like one of them, as when it was typed twice. */
export type IncomingState = 'NEW' | 'SAME' | 'DIFFERENT' | 'SAME_NAME';
export interface Incoming {
  readonly product: PortableProduct;
  readonly state: IncomingState;
  /** The one it matches; for `SAME` and `DIFFERENT`. */
  readonly productId: EntityId | null;
}

const nameKey = (name: string): string => name.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Everything the owner would notice, as text. The origin of a rate is left out: a server that cannot confirm it is not a change of the product, and
 * must not offer to replace a product that has the origin by one that lost it. The extras have no order of their own.
 */
export function contentOf(product: PortableProduct): string {
  const { name, notes, quantityOnHand, marginMode, marginPercent, roundingMode, roundingStep, createdAt } = product;
  return JSON.stringify([
    [name, notes, quantityOnHand, marginMode, marginPercent, roundingMode, roundingStep, createdAt],
    product.purchases.map((purchase) => [purchase.purchaseAmount, purchase.purchaseCurrency, purchase.amountBasis, purchase.quantityPurchased, purchase.purchasedAt, purchase.rateSnapshot?.cupPerUnit ?? null, purchase.correctionReason, purchase.recordedAt]),
    product.additionalCosts.map((cost) => JSON.stringify([cost.label, cost.amount, cost.currency, cost.basis, cost.addedAt, cost.removedAt])).sort(),
  ]);
}

/** What each product of a copy is for this visitor. Only their own products are looked at. */
export function classify(incoming: readonly PortableProduct[], owned: readonly OwnedProduct[]): readonly Incoming[] {
  const byId = new Map(owned.map((item) => [item.portable.id, item]));
  const names = new Set(owned.map(({ portable }) => nameKey(portable.name)));
  return incoming.map((product) => {
    const match = byId.get(product.id);
    if (match === undefined) return { product, state: names.has(nameKey(product.name)) ? 'SAME_NAME' : 'NEW', productId: null };
    return { product, state: contentOf(product) === contentOf(match.portable) ? 'SAME' : 'DIFFERENT', productId: match.productId };
  });
}
