import { crc32 } from './crc.ts';
import { GenerationPlan, makeSymbol } from './erasure.ts';
import { encodeHeader, FRAME_MODULUS } from './header.ts';
import {
  CELL,
  CELL_DATA,
  CELLS_PER_SLOT,
  layoutFor,
  PILOT_OFFSETS,
  PHASES,
  pilotBit,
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
}

/** Turns bytes into an endless sequence of frames: `frame(n)` is a grid of 0 (black) / 1 (white). */
export class SnowEncoder {
  readonly layout: Layout;
  readonly rate: number;
  readonly symbols: number;
  readonly transferId: number;
  private readonly code: Ldpc;
  private readonly data: Uint8Array;
  private readonly plan: GenerationPlan;
  private readonly size: number;

  constructor(payload: Uint8Array, opts: SnowEncodeOptions) {
    this.layout = layoutFor(opts.cols, opts.rows);
    this.rate = opts.rate ?? 3;
    this.code = new Ldpc(this.rate);
    this.size = symbolBytes(this.code);
    this.symbols = Math.ceil((payload.length + LENGTH_BYTES) / this.size);
    if (this.symbols >= 1 << 18) throw new RangeError('SnowEncoder: payload too large');
    this.data = new Uint8Array(this.symbols * this.size);
    new DataView(this.data.buffer).setUint32(0, payload.length);
    this.data.set(payload, LENGTH_BYTES);
    this.plan = new GenerationPlan(this.symbols);
    this.transferId = crc32(this.data) & 1023;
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
    const grid = new Uint8Array(layout.width * layout.height).fill(1);
    drawFixedParts(grid, layout, frame % PHASES);
    const header = encodeHeader({
      transferId: this.transferId,
      frame,
      symbols: this.symbols,
      rate: this.rate,
    });
    layout.headerCells.forEach((cell) => {
      const bits = header.slice();
      scramble(bits, cell, 0xbeef);
      const origin = cellOrigin(layout, cell);
      for (let i = 0; i < CELL_DATA.length; i++)
        grid[moduleAt(layout, origin, CELL_DATA[i])] = 1 - bits[i];
    });
    const bits = new Uint8Array(N);
    for (let slot = 0; slot < layout.slots; slot++) {
      this.codeword(sequenceFor(frame, slot, layout.slots), bits);
      scramble(bits, frame, slot);
      drawSlot(grid, layout, slot, bits);
    }
    return grid;
  }
}

const cellOrigin = (l: Layout, cell: number): number =>
  Math.floor(cell / l.cols) * CELL * l.width + (cell % l.cols) * CELL;
const moduleAt = (l: Layout, origin: number, p: number): number =>
  origin + (p >> 4) * l.width + (p & 15);

/** Places a slot's coded bits: consecutive bits go to different cells, so local damage spreads thin. */
function drawSlot(grid: Uint8Array, l: Layout, slot: number, bits: Uint8Array): void {
  for (let c = 0; c < CELLS_PER_SLOT; c++) {
    const origin = cellOrigin(l, l.slotCells[slot * CELLS_PER_SLOT + c]);
    for (let i = 0; i < CELL_DATA.length; i++) {
      grid[moduleAt(l, origin, CELL_DATA[i])] = 1 - bits[i * CELLS_PER_SLOT + c];
    }
  }
}

function drawFixedParts(grid: Uint8Array, l: Layout, phase: number): void {
  for (let cell = 0; cell < l.cols * l.rows; cell++) {
    const origin = cellOrigin(l, cell);
    if (l.hasPilots[cell]) {
      // Harmless noise for the few cells that no slot or header claims.
      for (let i = 0; i < 256; i++)
        grid[moduleAt(l, origin, i)] = (hash32(cell, i, phase) >>> 9) & 1;
      PILOT_OFFSETS.forEach(
        ([x, y], p) => (grid[origin + y * l.width + x] = pilotBit(cell, p, phase)),
      );
    }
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
          grid[gy * l.width + gx] = dark ? 0 : 1;
        }
      }
    }
  }
}
