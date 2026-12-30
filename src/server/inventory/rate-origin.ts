/** Author: Roberto Martin — www.getconnection.us */
import type { AcquisitionVersion, EntityId } from '../../domain/inventory/model';
import type { InventoryClock, InventoryRepository } from '../../domain/inventory/repository';
import { verifiedSnapshot } from '../rates/reference';
import type { RateVerifier } from './schemas';

/**
 * Who verifies the origin that a purchase claims for its rate (`RateVerifier`). Nothing here compares a figure with the rates of now: a claim holds by the
 * reference that the server signed, or by the acquisition version, of the same product and the same visitor, that already recorded that rate.
 */

/** A rate that this server offered, by the reference it gave with it. */
export const offeredRate = (clock: InventoryClock): RateVerifier => (claim, purchase) =>
  claim.kind === 'reference' ? verifiedSnapshot({ reference: claim.reference, ...purchase }, { now: clock.now() }) : null;

/** Also the rate that a version of this product recorded, for the same currency, value and date: a correction that keeps the rate keeps its origin. */
export function offeredOrRecordedRate(clock: InventoryClock, repository: Pick<InventoryRepository, 'history'>, userId: EntityId, productId: EntityId): RateVerifier {
  const offered = offeredRate(clock);
  return (claim, purchase) => {
    if (claim.kind !== 'recordedIn') return offered(claim, purchase);
    const version: AcquisitionVersion | undefined = repository.history(userId, productId)?.find(({ id }) => id === claim.acquisitionId);
    if (version === undefined || version.purchaseCurrency !== purchase.currency || version.purchasedAt !== purchase.purchasedAt) return null;
    return version.rateSnapshot?.cupPerUnit === purchase.cupPerUnit ? version.rateSnapshot : null;
  };
}
