import { CELL, MARGIN, MAX_CELLS, MIN_CELLS } from '../src/layout.ts';

export interface Fit {
  cols: number;
  rows: number;
  /** Device pixels per module: always whole, so every module is the same size. */
  scale: number;
}

/** Below this a module is a single dot, and dimming or LCD structure eats it. */
const MIN_SCALE = 2;

/** Largest frame with about `short` cells on its short side for a screen of `w` x `h` device pixels. */
export function fitScreen(w: number, h: number, short: number): Fit {
  const modules = (cells: number): number => cells * CELL + 2 * MARGIN;
  const side = Math.min(w, h);
  const most = Math.floor((side / MIN_SCALE - 2 * MARGIN) / CELL);
  const cells = Math.max(MIN_CELLS, Math.min(short, most));
  const scale = Math.max(1, Math.floor(side / modules(cells)));
  // No wider than 16:9, the shape a camera sees.
  const length = Math.min(Math.max(w, h), (modules(cells) * scale * 16) / 9);
  const long = Math.max(
    MIN_CELLS,
    Math.min(MAX_CELLS, Math.floor((length / scale - 2 * MARGIN) / CELL)),
  );
  return w >= h ? { cols: long, rows: cells, scale } : { cols: cells, rows: long, scale };
}
