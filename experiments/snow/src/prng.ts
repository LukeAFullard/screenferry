/** Small deterministic generators. Sender and receiver must agree bit-for-bit, so no Math.random here. */

/** Mixes up to three integers into one well-distributed 32-bit seed. */
export function hash32(a: number, b = 0, c = 0): number {
  let h = 0x9e3779b9 ^ a;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13) ^ b, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16) ^ c, 0x27d4eb2f);
  h ^= h >>> 15;
  return h >>> 0;
}

/** xorshift32: returns a function yielding uniform 32-bit unsigned integers. */
export function xorshift32(seed: number): () => number {
  let s = seed >>> 0 || 0x1234567;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

/** Deterministic Fisher-Yates permutation of 0..n-1. */
export function permutation(n: number, seed: number): Uint16Array {
  const next = xorshift32(seed);
  const p = new Uint16Array(n);
  for (let i = 0; i < n; i++) p[i] = i;
  for (let i = n - 1; i > 0; i--) {
    const j = next() % (i + 1);
    const t = p[i];
    p[i] = p[j];
    p[j] = t;
  }
  return p;
}
