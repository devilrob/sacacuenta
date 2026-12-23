/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { assertOwner, OwnershipError } from '../../src/domain/identity/ownership';

/** / ARC-ID-6: the pure ownership guard accepts only the exact owning user id. */
describe('assertOwner (ARC-ID-6)', () => {
  it('accepts the owner and rejects a distinct anonymous user without disclosing either id', () => {
    expect(() => assertOwner('user-a', 'user-a')).not.toThrow();
    expect(() => assertOwner('user-a', 'user-b')).toThrow(OwnershipError);
    expect(() => assertOwner('user-a', 'user-b')).toThrow('Ownership mismatch');
  });
});
