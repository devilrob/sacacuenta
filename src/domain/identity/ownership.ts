/** Author: Roberto Martin — www.getconnection.us */

/**
 * The minimal ownership guard for user-scoped work (ARC-ID-6). It is pure so repositories and future
 * services can reject a cross-user result without introducing database, HTTP, clock, or framework concerns here.
 */
export class OwnershipError extends Error {
  constructor() {
    super('Ownership mismatch');
    this.name = 'OwnershipError';
  }
}

/** Throws unless the authenticated anonymous user owns the requested user-scoped value. */
export function assertOwner(requestUserId: string, ownerUserId: string): void {
  if (requestUserId !== ownerUserId) throw new OwnershipError();
}
