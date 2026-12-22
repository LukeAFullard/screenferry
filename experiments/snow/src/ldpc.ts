import { LDPC_SHIFTS } from './ldpc-tables.ts';

/**
 * Quasi-cyclic LDPC code: every codeword is 24 blocks of `Z` bits. Parity is
 * dual-diagonal, so encoding is a handful of block XORs, and decoding is
 * layered normalized min-sum on soft inputs (log-likelihood ratios).
 *
 * Soft input is the point. A QR decoder is told "black" or "white" per module;
 * this one is told "black, but I would not bet on it", which is worth roughly
 * 2 dB and lets several weak looks at a block add up to one good one.
 */
export const Z = 168;
export const COLS = 24;
export const N = Z * COLS; // 4032 coded bits

/** Code rates selectable per transfer; the index is what travels in the header. */
export const RATES = [
  { name: '1/2', rows: 12 },
  { name: '2/3', rows: 8 },
  { name: '3/4', rows: 6 },
  { name: '5/6', rows: 4 },
] as const;

export const NORMALIZATION = 0.78;

export class Ldpc {
  readonly rateIndex: number;
  readonly rows: number;
  readonly infoCols: number;
  /** Information bits per codeword. */
  readonly k: number;
  readonly infoBytes: number;
  /** Per layer: participating columns and their shifts. */
  private readonly layers: { cols: Int32Array; shifts: Int32Array; offset: number }[] = [];
  private readonly messages: Float32Array;
  private readonly lambda: Uint8Array;
  private readonly shiftTable: number[][];

  constructor(rateIndex: number, table: number[][] = LDPC_SHIFTS[rateIndex]) {
    this.rateIndex = rateIndex;
    this.rows = RATES[rateIndex].rows;
    this.infoCols = COLS - this.rows;
    this.k = this.infoCols * Z;
    this.infoBytes = this.k >> 3;
    this.shiftTable = table;
    let edges = 0;
    for (let i = 0; i < this.rows; i++) {
      const cols: number[] = [];
      const shifts: number[] = [];
      for (let j = 0; j < COLS; j++) {
        if (table[i][j] >= 0) {
          cols.push(j * Z);
          shifts.push(table[i][j]);
        }
      }
      this.layers.push({
        cols: Int32Array.from(cols),
        shifts: Int32Array.from(shifts),
        offset: edges,
      });
      edges += cols.length * Z;
    }
    this.messages = new Float32Array(edges);
    this.lambda = new Uint8Array(this.rows * Z);
  }

  /** Expands `infoBytes` of data into `N` bits (one per byte, 0/1) in `out`. */
  encode(info: Uint8Array, out: Uint8Array): void {
    const { k, rows, infoCols } = this;
    for (let i = 0; i < k; i++) out[i] = (info[i >> 3] >> (7 - (i & 7))) & 1;
    const lambda = this.lambda.fill(0);
    /** to[at + r] ^= out[from + (r + shift) mod Z], without a modulo per bit. */
    const add = (to: Uint8Array, at: number, from: number, shift: number): void => {
      const wrap = Z - shift;
      for (let r = 0; r < wrap; r++) to[at + r] ^= out[from + shift + r];
      for (let r = wrap; r < Z; r++) to[at + r] ^= out[from - wrap + r];
    };
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < infoCols; j++) {
        const s = this.shiftTable[i][j];
        if (s >= 0) add(lambda, i * Z, j * Z, s);
      }
    }
    // Summing all rows cancels every parity block but the first.
    const p = k;
    out.fill(0, p, N);
    for (let i = 0; i < rows; i++) for (let r = 0; r < Z; r++) out[p + r] ^= lambda[i * Z + r];
    const mid = rows >> 1;
    for (let i = 0; i < rows - 1; i++) {
      const at = p + (i + 1) * Z;
      for (let r = 0; r < Z; r++) out[at + r] = lambda[i * Z + r];
      if (i === 0) add(out, at, p, this.shiftTable[0][infoCols]);
      else add(out, at, p + i * Z, 0);
      if (i === mid) add(out, at, p, 0);
    }
  }

  /**
   * Decodes LLRs (positive = bit 0) in place. Returns the iteration count on
   * success, or 0 if parity never converged. `llr` holds posteriors after.
   */
  decode(llr: Float32Array, maxIterations = 12): number {
    const msg = this.messages.fill(0);
    const v = new Float32Array(COLS);
    const before = new Float64Array(COLS);
    const idx = new Int32Array(COLS);
    for (let it = 1; it <= maxIterations; it++) {
      let bad = 0;
      for (const { cols, shifts, offset } of this.layers) {
        const d = cols.length;
        for (let r = 0; r < Z; r++) {
          const m = offset + r * d;
          // Each message is the smallest size among the *other* values in its
          // check: a running minimum from the left meets one from the right.
          let run = 1e30;
          let sign = 0;
          let hard = 0;
          for (let e = 0; e < d; e++) {
            let c = r + shifts[e];
            if (c >= Z) c -= Z;
            c += cols[e];
            idx[e] = c;
            const post = llr[c];
            if (post < 0) hard ^= 1;
            const x = post - msg[m + e];
            v[e] = x;
            if (x < 0) sign ^= 1;
            before[e] = run;
            run = Math.min(run, Math.abs(x));
          }
          bad |= hard;
          run = 1e30;
          for (let e = d - 1; e >= 0; e--) {
            const mag = Math.min(before[e], run) * NORMALIZATION;
            run = Math.min(run, Math.abs(v[e]));
            const neg = sign ^ (v[e] < 0 ? 1 : 0);
            const u = neg ? -mag : mag;
            msg[m + e] = u;
            llr[idx[e]] = v[e] + u;
          }
        }
      }
      if (!bad && this.check(llr)) return it;
    }
    return this.check(llr) ? maxIterations : 0;
  }

  private check(llr: Float32Array): boolean {
    for (const { cols, shifts } of this.layers) {
      for (let r = 0; r < Z; r++) {
        let x = 0;
        for (let e = 0; e < cols.length; e++) {
          let c = r + shifts[e];
          if (c >= Z) c -= Z;
          if (llr[cols[e] + c] < 0) x ^= 1;
        }
        if (x) return false;
      }
    }
    return true;
  }
}
