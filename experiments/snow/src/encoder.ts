import { crc32 } from './crc.ts';
import { GenerationPlan, makeSymbol } from './erasure.ts';
import { encodeHeader, FRAME_MODULUS } from './header.ts';
import {
  CELL,
  CELL_DATA,
  CELLS_PER_SLOT,
  headerSalt,
  layoutFor,
  MAX_CELLS,
  MIN_CELLS,
  PILOT_OFFSETS,
  PHASES,
  pilotOf,
  scramble,
  sequenceFor,
  type Layout,
} from './layout.ts';
import { Ldpc, N } from './ldpc.ts';
import { hash32 } from './prng.ts';

export const CRC_BYTES = 4;
const LENGTH_BYTES = 4;

/** Payload bytes per slot at a rate. */
export const symbolBytes = (code: Ldpc): number => code.infoBytes - CRC_BYTES;

export interface SnowEncodeOptions {
  /** Grid size in 16-module cells. */
  cols: number;
  rows: number;
  /** Index into `RATES`: 0 = 1/2 (sturdiest) .. 3 = 5/6 (fastest). */
  rate?: number;
  /**
   * Data bits per module. 1: black and white. 2: four grey levels, twice the
   * data in the same space, for cameras that see the picture cleanly.
   */
  depth?: 1 | 2;
}

/**
 * Pixel values of the four levels. Equal steps in light, not in pixel value,
 * because light is what blurs and mixes on its way to the sensor.
 */
export const LEVELS = [0, 155, 212, 255] as const;

/** Turns bytes into an endless sequence of frames: `frame(n)` is a grid of 8-bit greys, one per module. */
export class SnowEncoder {
  readonly layout: Layout;
  readonly rate: number;
  readonly depth: number;
  readonly symbols: number;
  readonly transferId: number;
  private readonly code: Ldpc;
  private readonly data: Uint8Array;
  private readonly plan: GenerationPlan;
  private readonly size: number;

  constructor(payload: Uint8Array, opts: SnowEncodeOptions) {
    for (const cells of [opts.cols, opts.rows])
      if (!(cells >= MIN_CELLS && cells <= MAX_CELLS))
        throw new RangeError(`SnowEncoder: a side needs ${MIN_CELLS} to ${MAX_CELLS} cells`);
    this.layout = layoutFor(opts.cols, opts.rows);
    this.rate = opts.rate ?? 3;
    this.depth = opts.depth ?? 1;
    this.code = new Ldpc(this.rate);
    this.size = symbolBytes(this.code);
    this.symbols = Math.ceil((payload.length + LENGTH_BYTES) / this.size);
    if (this.symbols >= 1 << 18) throw new RangeError('SnowEncoder: payload too large');
    this.data = new Uint8Array(this.symbols * this.size);
    new DataView(this.data.buffer).setUint32(0, payload.length);
    this.data.set(payload, LENGTH_BYTES);
    this.plan = new GenerationPlan(this.symbols);
    this.transferId = crc32(this.data) & 4095;
  }

  /** The codeword (before scrambling) for an outer-code sequence number. */
  codeword(seq: number, out: Uint8Array): void {
    const { generation, id } = this.plan.locate(seq);
    const start = this.plan.start(generation);
    const info = new Uint8Array(this.code.infoBytes);
    info.set(
      makeSymbol(
        (i) => this.data.subarray((start + i) * this.size, (start + i + 1) * this.size),
        this.plan.size(generation),
        id,
        this.size,
      ),
    );
    new DataView(info.buffer).setUint32(this.size, crc32(info, this.size, hash32(generation, id)));
    this.code.encode(info, out);
  }

  frame(index: number): Uint8Array {
    const { layout } = this;
    const frame = index % FRAME_MODULUS;
    const grid = new Uint8Array(layout.width * layout.height).fill(255);
    drawFixedParts(grid, layout, frame % PHASES);
    const header = encodeHeader({
      transferId: this.transferId,
      frame,
      symbols: this.symbols,
      rate: this.rate,
      depth: this.depth,
      cols: layout.cols,
      rows: layout.rows,
    });
    layout.headerCells.forEach((cell) => {
      const bits = header.slice();
      scramble(bits, headerSalt(cell % layout.cols, Math.floor(cell / layout.cols)), 0xbeef);
      const origin = cellOrigin(layout, cell);
      for (let i = 0; i < CELL_DATA.length; i++)
        grid[moduleAt(layout, origin, CELL_DATA[i])] = bits[i] ? 0 : 255;
    });
    const blocks = layout.slots * this.depth;
    const layers = Array.from({ length: this.depth }, () => new Uint8Array(N));
    const level = new Uint8Array(N);
    for (let slot = 0; slot < layout.slots; slot++) {
      layers.forEach((bits, layer) => {
        const block = slot + layer * layout.slots;
        this.codeword(sequenceFor(frame, block, blocks), bits);
        scramble(bits, frame, block);
      });
      const [a, b] = layers;
      for (let i = 0; i < N; i++) {
        if (!b) level[i] = a[i] ? 0 : 255;
        else {
          // The two codewords take turns at the easy bit (light or dark) and the hard one (which light, which dark).
          const swap = isSwapped(i);
          const dark = swap ? b[i] : a[i];
          const inner = swap ? a[i] : b[i];
          level[i] = LEVELS[dark ? inner : 3 - inner];
        }
      }
      drawSlot(grid, layout, slot, level);
    }
    return grid;
  }
}

const cellOrigin = (l: Layout, cell: number): number =>
  Math.floor(cell / l.cols) * CELL * l.width + (cell % l.cols) * CELL;
const moduleAt = (l: Layout, origin: number, p: number): number =>
  origin + (p >> 4) * l.width + (p & 15);

/** Whether at module `i` of a slot the second codeword has the light/dark bit. */
export const isSwapped = (i: number): boolean => ((i ^ (i >> 4)) & 1) === 1;

/** Places a slot's modules: consecutive ones go to different cells, so local damage spreads thin. */
function drawSlot(grid: Uint8Array, l: Layout, slot: number, level: Uint8Array): void {
  for (let c = 0; c < CELLS_PER_SLOT; c++) {
    const origin = cellOrigin(l, l.slotCells[slot * CELLS_PER_SLOT + c]);
    for (let i = 0; i < CELL_DATA.length; i++) {
      grid[moduleAt(l, origin, CELL_DATA[i])] = level[i * CELLS_PER_SLOT + c];
    }
  }
}

function drawFixedParts(grid: Uint8Array, l: Layout, phase: number): void {
  for (let cell = 0; cell < l.cols * l.rows; cell++) {
    if (!l.hasPilots[cell]) continue;
    const origin = cellOrigin(l, cell);
    PILOT_OFFSETS.forEach(([x, y], p) => {
      grid[origin + y * l.width + x] = pilotOf(l.cols, cell, p, phase) * 255;
    });
  }
  for (const cell of l.spareCells) {
    const origin = cellOrigin(l, cell);
    for (const p of CELL_DATA)
      grid[moduleAt(l, origin, p)] = hash32(cell, p, phase) & 512 ? 255 : 0;
  }
  // Finder: concentric 1:1:3:1:1 squares in 2-module units, tucked into the outer corner of its cell.
  for (const right of [0, 1]) {
    for (const bottom of [0, 1]) {
      for (let y = 0; y < 14; y++) {
        for (let x = 0; x < 14; x++) {
          const ring = Math.max(Math.abs(x - 6.5), Math.abs(y - 6.5));
          const dark = ring > 5 || ring < 3;
          const gx = right ? l.width - 1 - x : x;
          const gy = bottom ? l.height - 1 - y : y;
          grid[gy * l.width + gx] = dark ? 0 : 255;
        }
      }
    }
  }
}
