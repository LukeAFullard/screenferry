/**
 * The outer code: Reed-Solomon (Cauchy) erasure coding over GF(256), in
 * generations of up to 128 source symbols with 128 repair symbols each. Any
 * `k` distinct symbols of a generation rebuild it, exactly, with no overhead.
 */
export const MAX_SOURCE = 128;
export const GENERATION_SYMBOLS = 256;

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 256) x ^= 0x11d;
}
const inv = (a: number): number => EXP[255 - LOG[a]];

/** dst ^= c * src, over GF(256). */
function addMul(dst: Uint8Array, src: Uint8Array, c: number): void {
  if (c === 0) return;
  const n = dst.length;
  if (c === 1) {
    for (let i = 0; i < n; i++) dst[i] ^= src[i];
    return;
  }
  const lc = LOG[c];
  const row = new Uint8Array(256);
  for (let v = 1; v < 256; v++) row[v] = EXP[LOG[v] + lc];
  for (let i = 0; i < n; i++) dst[i] ^= row[src[i]];
}

/** Cauchy coefficient of source `i` in repair symbol `j` (j >= MAX_SOURCE > i). */
const coefficient = (j: number, i: number): number => inv(j ^ i);

/** How `symbols` source symbols are shared out over generations: sizes differ by at most one. */
export class GenerationPlan {
  readonly symbols: number;
  readonly generations: number;
  /** Symbols sent before the carousel repeats itself. */
  readonly cycle: number;
  constructor(symbols: number) {
    this.symbols = symbols;
    this.generations = Math.ceil(symbols / MAX_SOURCE);
    this.cycle = 0;
    for (let g = 0; g < this.generations; g++) this.cycle += this.size(g) + MAX_SOURCE;
  }
  size(g: number): number {
    return (
      Math.floor(this.symbols / this.generations) + (g < this.symbols % this.generations ? 1 : 0)
    );
  }
  start(g: number): number {
    const base = Math.floor(this.symbols / this.generations);
    return g * base + Math.min(g, this.symbols % this.generations);
  }
  /** Maps a running sequence number to (generation, symbol id). Id < 128: source; >= 128: repair. */
  locate(seq: number): { generation: number; id: number } {
    const G = this.generations;
    const small = Math.floor(this.symbols / G);
    const big = this.symbols % G;
    let s = seq % this.cycle;
    if (s < G * small) return { generation: s % G, id: Math.floor(s / G) };
    s -= G * small;
    if (s < big) return { generation: s, id: small };
    s -= big;
    return { generation: s % G, id: MAX_SOURCE + Math.floor(s / G) };
  }
}

export function makeSymbol(
  source: (i: number) => Uint8Array,
  k: number,
  id: number,
  size: number,
): Uint8Array {
  if (id < MAX_SOURCE) return source(id);
  const out = new Uint8Array(size);
  for (let i = 0; i < k; i++) addMul(out, source(i), coefficient(id, i));
  return out;
}

/** Collects symbols of one generation and solves for the missing sources once enough arrived. */
export class GenerationDecoder {
  readonly k: number;
  private readonly source: (Uint8Array | undefined)[];
  private readonly repair = new Map<number, Uint8Array>();
  private have = 0;
  constructor(k: number) {
    this.k = k;
    this.source = new Array(k);
  }
  get complete(): boolean {
    return this.have === this.k;
  }
  get received(): number {
    return Math.min(this.k, this.have + this.repair.size);
  }
  has(id: number): boolean {
    return this.complete || (id < MAX_SOURCE ? this.source[id] !== undefined : this.repair.has(id));
  }
  /** Returns true if the symbol was new. */
  add(id: number, data: Uint8Array): boolean {
    if (this.has(id)) return false;
    if (id < MAX_SOURCE) {
      this.source[id] = data;
      this.have++;
    } else this.repair.set(id, data);
    if (!this.complete && this.have + this.repair.size >= this.k) this.solve();
    return true;
  }
  symbol(i: number): Uint8Array {
    return this.source[i]!;
  }
  private solve(): void {
    const missing: number[] = [];
    for (let i = 0; i < this.k; i++) if (!this.source[i]) missing.push(i);
    const m = missing.length;
    const ids = [...this.repair.keys()].slice(0, m);
    const rhs = ids.map((id) => {
      const r = this.repair.get(id)!.slice();
      for (let i = 0; i < this.k; i++)
        if (this.source[i]) addMul(r, this.source[i]!, coefficient(id, i));
      return r;
    });
    const a = ids.map((id) => Uint8Array.from(missing, (i) => coefficient(id, i)));
    // Every square submatrix of a Cauchy matrix is invertible, so pivots are never zero.
    for (let c = 0; c < m; c++) {
      const scale = inv(a[c][c]);
      const row = new Uint8Array(m);
      addMul(row, a[c], scale);
      a[c] = row;
      const data = new Uint8Array(rhs[c].length);
      addMul(data, rhs[c], scale);
      rhs[c] = data;
      for (let r = 0; r < m; r++) {
        const f = a[r][c];
        if (r === c || f === 0) continue;
        addMul(a[r], a[c], f);
        addMul(rhs[r], rhs[c], f);
      }
    }
    missing.forEach((i, n) => (this.source[i] = rhs[n]));
    this.have = this.k;
    this.repair.clear();
  }
}
