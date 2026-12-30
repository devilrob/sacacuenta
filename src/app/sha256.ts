/** Author: Roberto Martin — www.getconnection.us */

/**
 * SHA-256 (FIPS 180-4), in hexadecimal. Browsers have it only on HTTPS and `localhost`, and an installation on a private network over HTTP has to check its
 * copies as well. It is the same on every origin, so there is one way to test. For finding damage in a copy, not for secrets.
 */
const K = Uint32Array.of(
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
);
const BLOCK = 64;

export function sha256(message: Uint8Array): string {
  const state = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
  const w = new Uint32Array(BLOCK);
  const turn = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  const take = (view: DataView, offset: number): void => {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < BLOCK; i += 1) {
      const [x, y] = [w[i - 15] as number, w[i - 2] as number];
      w[i] = (w[i - 16] as number) + (turn(x, 7) ^ turn(x, 18) ^ (x >>> 3)) + (w[i - 7] as number) + (turn(y, 17) ^ turn(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < BLOCK; i += 1) {
      const one = (h + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + ((e & f) ^ (~e & g)) + (K[i] as number) + (w[i] as number)) | 0;
      const two = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + one) | 0;
      d = c;
      c = b;
      b = a;
      a = (one + two) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((value, i) => (state[i] = (state[i] as number) + value));
  };
  // Whole blocks, and then the end: what is left, a 1 bit, zeros, and the length in bits as 64 bits.
  const whole = message.length - (message.length % BLOCK);
  const body = new DataView(message.buffer, message.byteOffset, message.length);
  for (let offset = 0; offset < whole; offset += BLOCK) take(body, offset);
  const left = message.subarray(whole);
  const end = new Uint8Array(left.length < BLOCK - 8 ? BLOCK : 2 * BLOCK);
  end.set(left);
  end[left.length] = 0x80;
  const tail = new DataView(end.buffer);
  tail.setUint32(end.length - 8, Math.floor(message.length / 2 ** 29));
  tail.setUint32(end.length - 4, message.length * 8);
  for (let offset = 0; offset < end.length; offset += BLOCK) take(tail, offset);
  return [...state].map((word) => word.toString(16).padStart(8, '0')).join('');
}
