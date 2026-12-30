/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../../src/app/sha256';

const node = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const some = (length: number, seed = 7): Uint8Array => {
  let x = seed;
  return Uint8Array.from({ length }, () => (x = (x * 1_103_515_245 + 12_345) % 2_147_483_648) >> 16);
};

describe('SHA-256 of the copies, on every origin (milestone 3, R5)', () => {
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    ['a'.repeat(1_000_000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'],
  ])('the published examples of the standard: %.12s', (text, digest) => {
    expect(sha256(new TextEncoder().encode(text))).toBe(digest);
  });

  it('gives what Node gives for every length up to five blocks, and for large and partial buffers', () => {
    for (let length = 0; length <= 320; length += 1) expect(sha256(some(length, length + 1)), `${length}`).toBe(node(some(length, length + 1)));
    const large = some(2_000_003);
    expect(sha256(large)).toBe(node(large));
    for (const [from, to] of [[1, 200], [3, 1027], [65, 65]] as const) expect(sha256(large.subarray(from, to))).toBe(node(large.subarray(from, to)));
  });
});
