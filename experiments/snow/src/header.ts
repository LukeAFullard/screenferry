import { crc32 } from './crc.ts';

/**
 * The 64-bit frame header: enough for a receiver that has just walked up to
 * know which transfer and which frame it is looking at. Sent as a rate-1/4
 * tail-biting convolutional code (K=7) filling one 16x16 cell, repeated in
 * many cells per frame and soft-combined, so it survives long after the
 * payload does not.
 */
export interface FrameHeader {
  /** Low 10 bits of a hash of the file: tells two transfers apart. */
  transferId: number;
  /** Frame counter, modulo 2^17. */
  frame: number;
  /** Number of source symbols in the transfer, 1..2^18-1. */
  symbols: number;
  /** Index into `RATES`. */
  rate: number;
  /** Data bits per module: 1 = black and white, 2 = four grey levels. */
  depth: number;
}

export const HEADER_BITS = 64;
export const HEADER_CODED_BITS = 256;
export const FRAME_MODULUS = 1 << 17;

const POLYS = [0o133, 0o171, 0o145, 0o165];
const STATES = 64;

/** OUT[state << 1 | bit]: the four coded bits, packed. Register = bit then the previous six. */
const OUT = new Uint8Array(STATES * 2);
for (let s = 0; s < STATES; s++) {
  for (let b = 0; b < 2; b++) {
    const reg = (b << 6) | s;
    let o = 0;
    for (const p of POLYS) {
      let x = reg & p;
      x ^= x >> 4;
      x ^= x >> 2;
      x ^= x >> 1;
      o = (o << 1) | (x & 1);
    }
    OUT[(s << 1) | b] = o;
  }
}

function pack(h: FrameHeader): Uint8Array {
  const bits = new Uint8Array(HEADER_BITS);
  let at = 0;
  const put = (value: number, n: number): void => {
    for (let i = n - 1; i >= 0; i--) bits[at++] = (value >>> i) & 1;
  };
  put(h.transferId, 10);
  put(h.frame, 17);
  put(h.symbols, 18);
  put(h.rate, 2);
  put(h.depth - 1, 1);
  put(checksum(bits), 16);
  return bits;
}

function checksum(bits: Uint8Array): number {
  const c = crc32(bits, 48);
  return (c ^ (c >>> 16)) & 0xffff;
}

export function encodeHeader(h: FrameHeader): Uint8Array {
  const bits = pack(h);
  const out = new Uint8Array(HEADER_CODED_BITS);
  let state = 0;
  for (let i = HEADER_BITS - 6; i < HEADER_BITS; i++) state = (bits[i] << 5) | (state >> 1);
  for (let i = 0; i < HEADER_BITS; i++) {
    const o = OUT[(state << 1) | bits[i]];
    for (let j = 0; j < 4; j++) out[i * 4 + j] = (o >> (3 - j)) & 1;
    state = (bits[i] << 5) | (state >> 1);
  }
  return out;
}

/** Soft Viterbi, run twice around the tail-biting trellis. Null unless the CRC agrees. */
export function decodeHeader(llr: Float32Array): FrameHeader | null {
  const steps = HEADER_BITS * 3;
  let metric = new Float32Array(STATES);
  let next = new Float32Array(STATES);
  const from = new Uint8Array(steps * STATES);
  for (let t = 0; t < steps; t++) {
    const base = (t % HEADER_BITS) * 4;
    const branch = new Float32Array(16);
    for (let o = 0; o < 16; o++) {
      for (let j = 0; j < 4; j++) branch[o] += (o >> (3 - j)) & 1 ? -llr[base + j] : llr[base + j];
    }
    next.fill(-1e30);
    for (let s = 0; s < STATES; s++) {
      for (let b = 0; b < 2; b++) {
        const n = (b << 5) | (s >> 1);
        const m = metric[s] + branch[OUT[(s << 1) | b]];
        if (m > next[n]) {
          next[n] = m;
          from[t * STATES + n] = s;
        }
      }
    }
    [metric, next] = [next, metric];
  }
  let state = 0;
  for (let s = 1; s < STATES; s++) if (metric[s] > metric[state]) state = s;
  const bits = new Uint8Array(HEADER_BITS);
  // Read the middle lap: both ends of the traceback are settled there.
  for (let t = steps - 1; t >= HEADER_BITS; t--) {
    if (t < HEADER_BITS * 2) bits[t - HEADER_BITS] = state >> 5;
    state = from[t * STATES + state];
  }
  let at = 0;
  const get = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + bits[at++];
    return v;
  };
  const h = {
    transferId: get(10),
    frame: get(17),
    symbols: get(18),
    rate: get(2),
    depth: get(1) + 1,
  };
  return get(16) === checksum(bits) && h.symbols > 0 ? h : null;
}
