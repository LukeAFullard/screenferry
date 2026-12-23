import { symbolBytes } from '../src/encoder.ts';
import { CELL, layoutFor, MARGIN, MAX_CELLS, MIN_CELLS } from '../src/layout.ts';
import { Ldpc } from '../src/ldpc.ts';

/** Where the static goes in a video, and how long a file takes in it. Needs no browser. */

export type Look = 'panel' | 'grain' | 'card';

interface Style {
  /** Video pixels per dot, at 1080p. */
  dot: number;
  /** Video frames that show the same static. Fewer changes survive compression better. */
  hold: number;
  /** Code rate, see `RATES`. */
  rate: number;
  /** How strongly the static covers the footage. */
  cover: number;
  /** How many times the file goes by, at least, for viewers who miss some. */
  spare: number;
}

// Chosen by sending real clips through an upload-style second compression and the simulated camera.
export const STYLES: Record<Look, Style> = {
  panel: { dot: 4, hold: 2, rate: 3, cover: 1, spare: 1.5 },
  grain: { dot: 6, hold: 3, rate: 1, cover: 0.25, spare: 1.8 },
  card: { dot: 4, hold: 4, rate: 3, cover: 1, spare: 1.6 },
};

export const FPS = 30;
export const LONGEST = 180;
const SMALLEST_DOT = 4;

/** Where the static goes, in video pixels, and what it carries. */
export interface Plan {
  look: Look;
  /** Video pixels per dot. */
  dot: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  x: number;
  y: number;
  /** Seconds of footage, then of full-screen static. */
  clip: number;
  card: number;
  bytesPerSecond: number;
}

/** Dots along a side, with the white margin. */
export const modules = (cells: number): number => cells * CELL + 2 * MARGIN;
const cellsIn = (pixels: number, dot: number): number =>
  Math.min(MAX_CELLS, Math.floor((pixels / dot - 2 * MARGIN) / CELL));
const even = (v: number): number => 2 * Math.round(v / 2);

/** The largest video of this shape that fits in 1080p, upright or on its side. */
export function sizeFor(width: number, height: number): { width: number; height: number } {
  const [long, short] = [Math.max(width, height), Math.min(width, height)];
  const s = Math.min(1920 / long, 1080 / short);
  return { width: even(width * s), height: even(height * s) };
}

/** `size` is the shape of the clip; `payload` the packed file, in bytes. */
export function planVideo(
  look: Look,
  size: { width: number; height: number },
  clip: number,
  payload: number,
): Plan {
  const { width, height } = sizeFor(size.width, size.height);
  const { hold, rate, spare } = STYLES[look];
  const edge = Math.round(Math.min(width, height) * 0.025);
  const grid = (dot: number): [cols: number, rows: number] => {
    const rows = cellsIn(height - 2 * edge, dot);
    if (look !== 'panel') return [cellsIn(width - 2 * edge, dot), rows];
    // Under half the width of a wide video, most of the width of a tall one. Never square: a camera's view is not.
    const cols = cellsIn(width > height ? width * 0.45 : width - 2 * edge, dot);
    return [cols, Math.min(rows, Math.max(MIN_CELLS, Math.round(cols * 0.58)))];
  };
  // Very wide or tall videos need smaller dots to fit the smallest grid.
  let { dot } = STYLES[look];
  while (dot > SMALLEST_DOT && Math.min(...grid(dot)) < MIN_CELLS) dot--;
  const [cols, rows] = grid(dot);
  if (Math.min(cols, rows) < MIN_CELLS) throw new Error('This video is too narrow.');
  const w = modules(cols) * dot;
  const h = modules(rows) * dot;
  const corner = look === 'panel' && width > height;
  const bytesPerSecond = (layoutFor(cols, rows).slots * symbolBytes(new Ldpc(rate)) * FPS) / hold;
  return {
    look,
    dot,
    width,
    height,
    cols,
    rows,
    x: corner ? width - w - edge : (width - w) >> 1,
    // Players and apps put their buttons along the bottom, and apps some at the very top of a tall video.
    y: look !== 'panel' ? (height - h) >> 1 : corner ? edge : Math.round(height * 0.14),
    clip,
    card: look === 'card' ? Math.max(2, Math.ceil((2 * spare * payload) / bytesPerSecond) / 2) : 0,
    bytesPerSecond,
  };
}
