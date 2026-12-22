import { KERNEL_WASM } from './kernel-wasm.ts';
import { LDPC_SHIFTS } from './ldpc-tables.ts';
import { COLS, RATES } from './ldpc.ts';

interface Exports {
  memory: WebAssembly.Memory;
  heapBase(): number;
  init(): void;
  linearize(src: number, w: number, y0: number, y1: number, lut: number, dst: number): void;
  findRings(
    src: number,
    w: number,
    h: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    units: number,
    nu: number,
    sum: number,
    out: number,
    max: number,
  ): number;
  probe(
    lin: number,
    w: number,
    h: number,
    px: number,
    py: number,
    pil: number,
    n: number,
    jxx: number,
    jxy: number,
    jyx: number,
    jyy: number,
    step: number,
    side: number,
    score: number,
  ): void;
  equalizeAt(
    planes: number,
    pw: number,
    ph: number,
    at: number,
    n: number,
    taps: number,
    out: number,
  ): void;
  gather(soft: number, pw: number, origins: number, order: number, values: number): number;
  demap(
    values: number,
    a: number,
    b: number,
    noise: number,
    rival: number,
    flip: number,
    out: number,
  ): void;
  levelStats(values: number, a: number, levels: number, stats: number): void;
  demapGrey(
    values: number,
    a: number,
    b: number,
    noise: number,
    levels: number,
    spread: number,
    rival: number,
    fixed: number,
    layer: number,
    flip: number,
    out: number,
  ): void;
  rectify(
    img: number,
    w: number,
    h: number,
    grid: number,
    gw: number,
    step: number,
    pw: number,
    ph: number,
    y0: number,
    y1: number,
    planes: number,
  ): void;
  cellStats(
    planes: number,
    pw: number,
    ph: number,
    pad: number,
    cols: number,
    r0: number,
    r1: number,
    mean: number,
    power: number,
  ): void;
  normalize(
    planes: number,
    pw: number,
    ph: number,
    pad: number,
    cols: number,
    rows: number,
    mean: number,
    gain: number,
    y0: number,
    y1: number,
    row: number,
  ): void;
  equalize(
    planes: number,
    pw: number,
    ph: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    taps: number,
    out: number,
  ): void;
  accumulate(
    planes: number,
    pw: number,
    ph: number,
    at: number,
    target: number,
    n: number,
    A: number,
    b: number,
  ): void;
  ldpcDecode(post: number, code: number, layers: number, maxIterations: number): number;
}

function decodeBase64(s: string): Uint8Array<ArrayBuffer> {
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

let compiled: WebAssembly.Module | undefined;

/** The WebAssembly kernel plus a bump allocator. Allocate buffers once per size and keep them. */
export class Kernel {
  readonly fn: Exports;
  private top: number;
  private readonly codes: number[] = [];

  constructor() {
    compiled ??= new WebAssembly.Module(decodeBase64(KERNEL_WASM));
    this.fn = new WebAssembly.Instance(compiled, {}).exports as unknown as Exports;
    this.fn.init();
    this.top = (this.fn.heapBase() + 63) & ~63;
  }

  alloc(bytes: number): number {
    const at = this.top;
    this.top = (at + bytes + 63) & ~63;
    const short = this.top - this.fn.memory.buffer.byteLength;
    if (short > 0) this.fn.memory.grow(Math.ceil(short / 65536));
    return at;
  }
  /** Views are only valid until the next `alloc`: growing memory detaches them. */
  f32(at: number, n: number): Float32Array {
    return new Float32Array(this.fn.memory.buffer, at, n);
  }
  i32(at: number, n: number): Int32Array {
    return new Int32Array(this.fn.memory.buffer, at, n);
  }
  u32(at: number, n: number): Uint32Array {
    return new Uint32Array(this.fn.memory.buffer, at, n);
  }
  i16(at: number, n: number): Int16Array {
    return new Int16Array(this.fn.memory.buffer, at, n);
  }
  i8(at: number, n: number): Int8Array {
    return new Int8Array(this.fn.memory.buffer, at, n);
  }
  u8(at: number, n: number): Uint8Array {
    return new Uint8Array(this.fn.memory.buffer, at, n);
  }

  /** Pointer to the parity-check description `ldpcDecode` wants for a rate. */
  codeFor(rate: number): number {
    if (this.codes[rate] === undefined) {
      const flat: number[] = [];
      for (const row of LDPC_SHIFTS[rate]) {
        const used = [...Array(COLS).keys()].filter((j) => row[j] >= 0);
        flat.push(used.length);
        for (const j of used) flat.push(j, row[j]);
      }
      this.codes[rate] = this.alloc(flat.length * 4);
      this.i32(this.codes[rate], flat.length).set(flat);
    }
    return this.codes[rate];
  }
  ldpcDecode(post: number, rate: number, maxIterations: number): number {
    return this.fn.ldpcDecode(post, this.codeFor(rate), RATES[rate].rows, maxIterations);
  }
}
