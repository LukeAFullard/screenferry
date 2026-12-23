import { N } from './ldpc.ts';
import { hash32, permutation } from './prng.ts';

/**
 * Where everything goes in a frame. The grid is `cols` x `rows` cells of 16x16
 * modules. Corners hold finder rings, a few cells hold header copies, and the
 * rest is cut into *slots*: runs of 16 neighbouring cells, each carrying one
 * independently decodable codeword. Slots are kept local on purpose, so glare
 * or a torn frame spoils a few slots rather than the whole picture.
 *
 * Every cell also has 4 known "pilot" modules. Their values depend on the frame
 * counter mod 4, which is what lets the receiver tell, for each patch of the
 * image, which frame it is looking at and how much of the next one has bled in.
 *
 * Neither the pilots nor the main header cells depend on the size of the grid:
 * any fragment of a frame says by itself which part it is, and what of.
 */
export const CELL = 16;
export const PILOTS_PER_CELL = 4;
export const DATA_PER_CELL = CELL * CELL - PILOTS_PER_CELL; // 252
export const CELLS_PER_SLOT = N / DATA_PER_CELL; // 16
export const PHASES = 4;
/** White margin around the grid, in modules. */
export const MARGIN = 4;
/** Finder ring centre, in modules from the grid corner. */
export const FINDER_CENTER = 7;
export const MIN_CELLS = 8;
export const MAX_CELLS = 80;

/** Pilot offsets inside a cell: an 8-module lattice across the whole frame. */
export const PILOT_OFFSETS: readonly (readonly [number, number])[] = [
  [3, 3],
  [11, 3],
  [3, 11],
  [11, 11],
];

const isPilot = (x: number, y: number): boolean => x % 8 === 3 && y % 8 === 3;

/** Data-module positions within a cell (y * 16 + x), in a scrambled order. */
export const CELL_DATA: Uint8Array = (() => {
  const flat: number[] = [];
  for (let y = 0; y < CELL; y++)
    for (let x = 0; x < CELL; x++) if (!isPilot(x, y)) flat.push(y * CELL + x);
  const order = permutation(flat.length, 0x5a0e);
  return Uint8Array.from(order, (i) => flat[i]);
})();

/** Pilots each way across the largest grid. */
export const MAX_PILOTS = 2 * MAX_CELLS;
/**
 * Two sequences in which any 16 consecutive values, read in either direction,
 * occur only once. The seed is the best of 200 000 tried.
 */
const sequence = (which: number): Uint8Array =>
  Uint8Array.from({ length: MAX_PILOTS }, (_, i) => (hash32(i, 177465, which) >>> 9) & 1);
export const ACROSS = sequence(1);
export const DOWN = sequence(2);

/**
 * The known value (0 = black, 1 = white) of the pilot in column `u` and row `v`
 * of all pilots. It is a product of one value for the column and one for the
 * row, which makes places easy to recognise. The four phases flip every other
 * column, row or both: within any cell they cancel out against each other, and
 * two consecutive ones mixed together are still such a product.
 */
export function pilotBit(u: number, v: number, phase: number): number {
  const column = phase === 1 || phase === 2 ? u : 0;
  const row = phase >= 2 ? v : 0;
  return (ACROSS[u] ^ DOWN[v] ^ column ^ row) & 1;
}
/** The same by cell, and pilot within it. */
export const pilotOf = (cols: number, cell: number, pilot: number, phase: number): number =>
  pilotBit(2 * (cell % cols) + (pilot & 1), 2 * Math.floor(cell / cols) + (pilot >> 1), phase);

/** Header cells are at most this far apart, so a view of 8 x 8 cells always has one. */
const HEADER_EVERY = 8;
/** Whether there is a header at a place, whatever the size of the grid. */
export const isHeaderPlace = (cx: number, cy: number): boolean =>
  cy % HEADER_EVERY === 3 && (cx + (Math.floor(cy / HEADER_EVERY) & 1) * 4) % HEADER_EVERY === 3;
/** What scrambles the header at a place, so that copies differ and a wrong guess of the place shows. */
export const headerSalt = (cx: number, cy: number): number => cy * 256 + cx;

export interface Layout {
  cols: number;
  rows: number;
  width: number;
  height: number;
  headerCells: Uint16Array;
  /** Cells of each slot, CELLS_PER_SLOT per slot. */
  slotCells: Uint16Array;
  slots: number;
  /** Cells left over: too few for another slot. They carry pilots and filler. */
  spareCells: Uint16Array;
  /** 1 for cells carrying slots or headers (i.e. with pilots). */
  hasPilots: Uint8Array;
}

const cache = new Map<number, Layout>();

export function layoutFor(cols: number, rows: number): Layout {
  const key = cols * 1000 + rows;
  const hit = cache.get(key);
  if (hit) return hit;

  const cellCount = cols * rows;
  const kind = new Uint8Array(cellCount); // 0 data, 1 finder, 2 header
  kind[0] = kind[cols - 1] = kind[(rows - 1) * cols] = kind[cellCount - 1] = 1;

  // Header copies are staggered, so a torn frame shows whole headers on both sides.
  const headerCells: number[] = [];
  const addHeader = (cell: number): void => {
    if (kind[cell] !== 0) return;
    kind[cell] = 2;
    headerCells.push(cell);
  };
  for (let cell = 0; cell < cellCount; cell++)
    if (isHeaderPlace(cell % cols, Math.floor(cell / cols))) addHeader(cell);
  // Small grids get some more, which only those who know the size can find.
  for (let r = 0; r < 4 && cellCount < 600; r++) {
    for (let c = 0; c < 2; c++) {
      const fx = (c + (r & 1 ? 0.7 : 0.3)) / 2;
      addHeader(Math.floor(((r + 0.5) / 4) * rows) * cols + Math.floor(fx * cols));
    }
  }

  // Snake through 4-cell-high bands so that consecutive cells stay neighbours.
  const path: number[] = [];
  const bands = Math.max(1, Math.round(rows / 4));
  let up = false;
  for (let b = 0; b < bands; b++) {
    const y0 = Math.floor((b * rows) / bands);
    const y1 = Math.floor(((b + 1) * rows) / bands);
    for (let i = 0; i < cols; i++) {
      const x = b & 1 ? cols - 1 - i : i;
      for (let j = y0; j < y1; j++) {
        const y = up ? y1 - 1 - (j - y0) : j;
        if (kind[y * cols + x] === 0) path.push(y * cols + x);
      }
      up = !up;
    }
  }
  const slots = Math.floor(path.length / CELLS_PER_SLOT);
  const layout: Layout = {
    cols,
    rows,
    width: cols * CELL,
    height: rows * CELL,
    headerCells: Uint16Array.from(headerCells),
    slotCells: Uint16Array.from(path.slice(0, slots * CELLS_PER_SLOT)),
    slots,
    spareCells: Uint16Array.from(path.slice(slots * CELLS_PER_SLOT)),
    hasPilots: Uint8Array.from(kind, (k) => (k === 1 ? 0 : 1)),
  };
  cache.set(key, layout);
  return layout;
}

/**
 * Which outer-code symbol a slot carries in a given frame. Slots rotate from
 * frame to frame, so a permanently bad spot on the screen (glare, a soft lens
 * corner) never starves the same part of the file.
 */
export function sequenceFor(frame: number, slot: number, slots: number): number {
  const stride = Math.max(1, Math.round(slots * 0.382));
  return frame * slots + ((slot + frame * stride) % slots);
}

/** Scrambles the bits of a block, so that equal data never looks equal on screen. */
export function scramble(bits: Uint8Array, frame: number, slot: number, n = bits.length): void {
  let word = 0;
  for (let i = 0; i < n; i++) {
    if ((i & 31) === 0) word = hash32(frame, slot, i >> 5);
    bits[i] ^= (word >>> (i & 31)) & 1;
  }
}

/** The same scrambling as signs: -1 where a bit is inverted, else 1. */
export function scrambleSigns(out: Int8Array, frame: number, slot: number): void {
  for (let i = 0; i < out.length; i += 32) {
    const word = hash32(frame, slot, i >> 5);
    for (let j = 0; j < 32; j++) out[i + j] = 1 - 2 * ((word >>> j) & 1);
  }
}
