import { crc32 } from './crc.ts';
import { findQuads, trackQuad, type Finder, type View } from './detect.ts';
import { CRC_BYTES, isSwapped } from './encoder.ts';
import { GenerationPlan } from './erasure.ts';
import { homography, solve, Warp } from './geometry.ts';
import { decodeHeader, FRAME_MODULUS, HEADER_CODED_BITS, type FrameHeader } from './header.ts';
import { Kernel } from './kernel.ts';
import {
  CELL,
  CELL_DATA,
  CELLS_PER_SLOT,
  FINDER_CENTER,
  layoutFor,
  MAX_CELLS,
  MIN_CELLS,
  PHASES,
  PILOT_OFFSETS,
  pilotBit,
  PILOTS_PER_CELL,
  scramble,
  scrambleSigns,
  sequenceFor,
  type Layout,
} from './layout.ts';
import { COLS, N, RATES, Z } from './ldpc.ts';
import { hash32 } from './prng.ts';

export interface LumaImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/** One verified piece of the file. */
export interface SnowSymbol {
  transferId: number;
  symbols: number;
  rate: number;
  generation: number;
  id: number;
  data: Uint8Array;
}

export interface CaptureReport {
  /** Whether the corner rings and grid were recognised. */
  locked: boolean;
  /** Sender frames visible in this capture (two when the shutter caught a change). */
  frames: number[];
  /** Codewords attempted and decoded in this capture. */
  tried: number;
  decoded: number;
  /** Of `decoded`: blocks that came from under or behind another frame. */
  unmixed: number;
  /** Of `decoded`: blocks that needed soft information from an earlier look. */
  combined: number;
  symbols: SnowSymbol[];
  pitch: number;
  /** Signal-to-noise ratio after equalization, dB. */
  snr: number;
}

export interface ReceiverOptions {
  /**
   * Share each capture between `parts` receivers: every one finds the frame for
   * itself, then handles only its own horizontal band of it.
   */
  part?: number;
  parts?: number;
  /** Switches for ablation experiments; all on by default. */
  equalize?: boolean;
  unmix?: boolean;
  combine?: boolean;
}

const PAD = 2;
const SCRATCH_BYTES = 1 << 17;
const MAX_RINGS = 4096;
const STEP = 8;
const TAPS = 37;
const LLR_SCALE = 32;
/** Weak evidence for blocks not decoded yet is kept for this many blocks (4 KB each). */
const MAX_PARTIALS = 8192;

interface Grid {
  layout: Layout;
  /** Pilot values as +-1: [phase][cell * 4 + pilot]. */
  pilots: Int8Array[];
  pw: number;
  ph: number;
  planes: number;
  soft: number;
  coords: number;
  mean: number;
  power: number;
  taps: number;
  /** This receiver's share: slots, and the rows of cells (plus one of context) they live in. */
  firstSlot: number;
  lastSlot: number;
  row0: number;
  row1: number;
  /** 1 for cells with pilots inside that share. */
  active: Uint8Array;
}

interface Lock {
  quad: Finder[];
  seen: boolean[];
  grid: Grid;
  bend: Float64Array;
  /** Just found: the bend is only a first guess. */
  fresh?: boolean;
}

/** Turns camera images into verified pieces of the file. Feed captures in order. */
export class SnowReceiver {
  private readonly k = new Kernel();
  private readonly opts: Required<ReceiverOptions>;
  private image = { width: 0, height: 0, src: 0, sum: 0, lin: 0 };
  private readonly scratch: number;
  private readonly lut: number;
  private readonly normalA: number;
  private readonly normalB: number;
  private readonly at: number;
  private readonly target: number;
  private readonly llr: number;
  /** Per-slot working buffers. */
  private readonly slot: Record<
    | 'origins'
    | 'order'
    | 'values'
    | 'amp'
    | 'rival'
    | 'flip'
    | 'fixed'
    | 'levels'
    | 'spread'
    | 'stats',
    number
  >;
  /** Where the four greys land after this camera's tone curve, and how noisy each is. */
  private grey: { levels: number[]; spread: number[] } | undefined;
  /** Equalized pilots of the current capture, by pilot number. */
  private atPilots = new Float32Array(0);
  private readonly grids = new Map<number, Grid>();
  private lock: Lock | undefined;
  private wholeImage = true;
  /** Consecutive captures in which a lock could not be confirmed by a readable header. */
  private misses = 0;
  private header: FrameHeader | undefined;
  private plan: GenerationPlan | undefined;
  /** Decoded codewords as displayed (+-1), by frame then slot: lets one frame be subtracted from another. */
  private known = new Map<number, Map<number, Int8Array>>();
  private partial = new Map<number, Int16Array>();
  private done = new Set<number>();
  /** Per-stage milliseconds of the last capture. */
  timing: Record<string, number> = {};
  /** Exposed for the test bench only. */
  debug: {
    warp?: Warp;
    soft?: Float32Array;
    pw?: number;
    amplitude?: Float32Array;
    phases?: number[];
    patches?: number;
    strength?: number[];
    scores?: number[];
    grey?: { levels: number[]; noise: number[] };
  } = {};

  constructor(opts: ReceiverOptions = {}) {
    this.opts = { part: 0, parts: 1, equalize: true, unmix: true, combine: true, ...opts };
    const { k } = this;
    this.lut = k.alloc(256 * 2);
    // Undo the display/camera tone curve, so that blur and frame mixing become (nearly) linear.
    k.i16(this.lut, 256).set(
      Int16Array.from({ length: 256 }, (_, i) => ((i / 255 + 0.055) / 1.055) ** 2.4 * 8192),
    );
    // Shared scratch: pilot patches, ring candidates, per-slot values.
    this.scratch = k.alloc(SCRATCH_BYTES);
    this.normalA = k.alloc(TAPS * 40 * 4);
    this.normalB = k.alloc(TAPS * 4);
    this.at = k.alloc(MAX_CELLS * MAX_CELLS * PILOTS_PER_CELL * 4);
    this.target = k.alloc(MAX_CELLS * MAX_CELLS * PILOTS_PER_CELL * 4);
    this.llr = k.alloc(N * 2);
    this.slot = {
      origins: k.alloc(CELLS_PER_SLOT * 4),
      order: k.alloc(CELL_DATA.length),
      values: k.alloc(N * 4),
      amp: k.alloc(5 * CELLS_PER_SLOT * 4),
      rival: k.alloc(N),
      flip: k.alloc(N),
      fixed: k.alloc(N),
      levels: k.alloc(16),
      spread: k.alloc(16),
      stats: k.alloc(48),
    };
    k.u8(this.slot.order, CELL_DATA.length).set(CELL_DATA);
    RATES.forEach((_, r) => k.codeFor(r));
  }

  /** Forget the transfer (e.g. after it completed). */
  reset(): void {
    this.header = undefined;
    this.plan = undefined;
    this.known.clear();
    this.partial.clear();
    this.done.clear();
  }

  /** Tells this receiver that a symbol arrived elsewhere, so it will not be decoded again. */
  markDone(generation: number, id: number): void {
    const key = generation * 256 + id;
    this.done.add(key);
    this.partial.delete(key);
  }

  process(img: LumaImage): CaptureReport {
    const report: CaptureReport = {
      locked: false,
      frames: [],
      tried: 0,
      decoded: 0,
      unmixed: 0,
      combined: 0,
      symbols: [],
      pitch: 0,
      snr: 0,
    };
    const clock = this.stopwatch();
    this.load(img);
    clock('load');
    const found = this.locate();
    clock('locate');
    if (!found) {
      this.lock = undefined;
      return report;
    }
    const wasLocked = this.lock !== undefined;
    const { grid } = found;
    const warp = this.straighten(found);
    clock('warp');
    this.rectify(grid, warp);
    clock('rectify');
    const amplitude = this.learnChannel(grid);
    clock('equalize');
    this.debug = {
      ...this.debug,
      warp,
      pw: grid.pw,
      amplitude,
      phases: [],
      soft: this.k.f32(grid.soft, grid.pw * grid.ph),
    };
    const frames = this.readHeaders(grid, amplitude);
    clock('header');
    if (!frames) {
      // One unreadable capture (a blink, a smear) is no reason to start over; several are.
      if (wasLocked && ++this.misses <= 8) this.lock = { ...found, bend: warp.bend, fresh: false };
      else this.lock = undefined;
      return report;
    }
    this.misses = 0;
    // Corners as the pilots see them, so that a predicted corner stays accurate over many captures.
    const xy = new Float64Array(2);
    const c = FINDER_CENTER;
    const quad = found.quad.map((f, i) => {
      if (found.seen[i]) return f;
      warp.map(i === 1 || i === 2 ? warp.width - c : c, i >= 2 ? warp.height - c : c, xy);
      return { ...f, x: xy[0], y: xy[1] };
    });
    this.lock = {
      ...found,
      quad,
      bend: found.seen.every(Boolean) ? warp.bend : (this.lock?.bend ?? warp.bend),
      fresh: false,
    };
    report.locked = true;
    report.pitch = found.quad.reduce((s, f) => s + f.pitch, 0) / 4;
    report.frames = frames.filter((f) => f >= 0);
    this.readSlots(grid, amplitude, frames, report);
    clock('decode');
    return report;
  }

  private stopwatch(): (name: string) => void {
    let last = performance.now();
    this.timing = {};
    return (name) => {
      const now = performance.now();
      this.timing[name] = now - last;
      last = now;
    };
  }

  private load(img: LumaImage): void {
    const { k } = this;
    const { width: w, height: h } = img;
    if (this.image.width !== w || this.image.height !== h) {
      this.image = {
        width: w,
        height: h,
        src: k.alloc(w * h),
        sum: k.alloc((w + 1) * (h + 1) * 4),
        lin: k.alloc(w * h * 2),
      };
      this.lock = undefined;
    }
    k.u8(this.image.src, w * h).set(img.data.subarray(0, w * h));
    // While tracking, only the rows the frame spans are needed.
    let y0 = 0,
      y1 = h;
    if (this.lock) {
      const ys = this.lock.quad.map((f) => f.y),
        slack = 24 * this.lock.quad[0].pitch;
      y0 = Math.max(0, Math.floor(Math.min(...ys) - slack));
      y1 = Math.min(h, Math.ceil(Math.max(...ys) + slack));
    }
    k.fn.linearize(this.image.src, w, y0, y1, this.lut, this.image.lin);
    this.wholeImage = y0 === 0 && y1 === h;
  }

  private gridFor(cols: number, rows: number): Grid {
    const key = cols * 1000 + rows;
    let g = this.grids.get(key);
    if (!g) {
      const layout = layoutFor(cols, rows);
      const { k } = this;
      const pw = layout.width + 2 * PAD,
        ph = layout.height + 2 * PAD;
      const cells = cols * rows;
      const coordsLen = (Math.ceil(pw / STEP) + 1) * (Math.ceil(ph / STEP) + 1) * 2;
      const { part, parts } = this.opts;
      const firstSlot = Math.floor((layout.slots * part) / parts),
        lastSlot = Math.floor((layout.slots * (part + 1)) / parts);
      let row0 = rows,
        row1 = 0;
      for (let i = firstSlot * CELLS_PER_SLOT; i < lastSlot * CELLS_PER_SLOT; i++) {
        const r = Math.floor(layout.slotCells[i] / cols);
        row0 = Math.min(row0, r);
        row1 = Math.max(row1, r + 1);
      }
      row0 = parts === 1 ? 0 : Math.max(0, row0 - 1);
      row1 = parts === 1 ? rows : Math.min(rows, Math.max(row1, row0 + 2) + 1);
      const active = layout.hasPilots.map((x, c) => (c >= row0 * cols && c < row1 * cols ? x : 0));
      g = {
        layout,
        pw,
        ph,
        firstSlot,
        lastSlot,
        row0,
        row1,
        active,
        pilots: Array.from({ length: PHASES }, (_, p) =>
          Int8Array.from({ length: cells * PILOTS_PER_CELL }, (_, i) =>
            pilotBit(i >> 2, i & 3, p) ? 1 : -1,
          ),
        ),
        planes: k.alloc(pw * ph * 16),
        soft: k.alloc(pw * ph * 4),
        coords: k.alloc(coordsLen * 4),
        mean: k.alloc(cells * 4),
        power: k.alloc(cells * 4),
        taps: k.alloc(TAPS * 4),
      };
      this.grids.set(key, g);
    }
    return g;
  }

  // ---------------------------------------------------------------- where is it?

  private locate(): Lock | null {
    const { k } = this;
    const { width, height, src, lin } = this.image;
    const view = (): View => ({
      width,
      height,
      lin: k.i16(lin, width * height),
      rings: (x0, y0, x1, y1, units) => {
        const u = this.scratch,
          out = u + 256;
        k.f32(u, units.length).set(units);
        const n = k.fn.findRings(
          src,
          width,
          height,
          x0,
          y0,
          x1,
          y1,
          u,
          units.length,
          this.image.sum,
          out,
          MAX_RINGS,
        );
        return k.f32(out, n * 4).slice();
      },
    });
    if (this.lock) {
      const { quad, seen } = trackQuad(view(), this.lock.quad);
      if (seen.some(Boolean) || this.misses <= 2) return { ...this.lock, quad, seen };
    }
    if (!this.wholeImage) k.fn.linearize(src, width, 0, height, this.lut, lin);
    for (const quad of findQuads(view())) {
      const lock = this.identify(quad);
      if (lock) return lock;
    }
    return null;
  }

  /**
   * Works out orientation and grid size by checking which hypothesis makes the
   * pilots line up. If none does with a perfect lens, tries curved ones: a few
   * per cent of distortion moves the edge of a wide picture by several modules.
   */
  private identify(quad: Finder[]): Lock | null {
    for (const lens of [0, 0.03, 0.055, -0.025]) {
      const lock = this.identifyWith(quad, lens);
      if (lock) return lock;
    }
    return null;
  }

  private identifyWith(quad: Finder[], lens: number): Lock | null {
    let best: { score: number; quad: Finder[]; cols: number; rows: number } | undefined;
    const length = (a: Finder, b: Finder): number =>
      (Math.hypot(a.x - b.x, a.y - b.y) / Math.sqrt(a.pitch * b.pitch) + 2 * FINDER_CENTER) / CELL;
    for (let turn = 0; turn < 4; turn++) {
      const q = [0, 1, 2, 3].map((i) => quad[(i + turn) % 4]);
      const c0 = Math.round((length(q[0], q[1]) + length(q[3], q[2])) / 2);
      const r0 = Math.round((length(q[1], q[2]) + length(q[0], q[3])) / 2);
      const dc = 1 + Math.round(c0 * 0.08),
        dr = 1 + Math.round(r0 * 0.08);
      for (let cols = Math.max(MIN_CELLS, c0 - dc); cols <= Math.min(MAX_CELLS, c0 + dc); cols++) {
        for (
          let rows = Math.max(MIN_CELLS, r0 - dr);
          rows <= Math.min(MAX_CELLS, r0 + dr);
          rows++
        ) {
          const score = this.cornerScore(q, cols, rows, lens);
          this.debug.scores?.push(score);
          if (!best || score > best.score) best = { score, quad: q, cols, rows };
        }
      }
    }
    if (!best || best.score < 1.6) return null;
    return {
      quad: best.quad,
      seen: [true, true, true, true],
      grid: this.gridFor(best.cols, best.rows),
      bend: this.bendOf(best.quad, best.cols, best.rows, lens),
      fresh: true,
    };
  }

  /** Module -> pixel map through a lens with radial distortion, pinned to the four rings. */
  private lensMap(
    quad: Finder[],
    cols: number,
    rows: number,
    lens: number,
  ): ((mx: number, my: number, out: Float64Array) => void) | null {
    const cx = this.image.width / 2,
      cy = this.image.height / 2;
    const k = lens / (cx * cx + cy * cy);
    const flat = quad.map((f) => {
      const x = f.x - cx,
        y = f.y - cy,
        q = 1 + k * (x * x + y * y);
      return { x: x * q, y: y * q };
    });
    const w = cols * CELL,
      h = rows * CELL,
      c = FINDER_CENTER;
    const H = homography(
      [
        [c, c],
        [w - c, c],
        [w - c, h - c],
        [c, h - c],
      ],
      flat,
    );
    if (!H) return null;
    return (mx, my, out) => {
      const z = 1 / (H[6] * mx + H[7] * my + H[8]);
      const u = (H[0] * mx + H[1] * my + H[2]) * z,
        v = (H[3] * mx + H[4] * my + H[5]) * z;
      let q = 1;
      if (k !== 0) for (let i = 0; i < 4; i++) q = 1 / (1 + k * q * q * (u * u + v * v));
      out[0] = u * q + cx;
      out[1] = v * q + cy;
    };
  }

  /** The same distortion as a correction on top of the plain homography. */
  private bendOf(quad: Finder[], cols: number, rows: number, lens: number): Float64Array {
    const warp = this.warpFor(quad, cols, rows)!;
    const curved = lens !== 0 && this.lensMap(quad, cols, rows, lens);
    if (!curved) return warp.bend;
    const points: number[][] = [];
    const a = new Float64Array(2),
      b = new Float64Array(2);
    for (let i = 0; i <= 8; i++) {
      for (let j = 0; j <= 8; j++) {
        const mx = (i / 8) * warp.width,
          my = (j / 8) * warp.height;
        warp.map(mx, my, a);
        curved(mx, my, b);
        points.push([mx, my, b[0] - a[0], b[1] - a[1], 1]);
      }
    }
    warp.fit(points, 1e-6);
    return warp.bend;
  }

  private warpFor(quad: Finder[], cols: number, rows: number, bend?: Float64Array): Warp | null {
    const w = cols * CELL,
      h = rows * CELL,
      c = FINDER_CENTER;
    const H = homography(
      [
        [c, c],
        [w - c, c],
        [w - c, h - c],
        [c, h - c],
      ],
      quad,
    );
    return H && new Warp(H, w, h, bend);
  }

  private cornerScore(quad: Finder[], cols: number, rows: number, lens: number): number {
    const map = this.lensMap(quad, cols, rows, lens);
    if (!map) return 0;
    const { width: w, height: h } = this.image;
    const lin = this.k.i16(this.image.lin, w * h);
    const xy = new Float64Array(2);
    let total = 0;
    for (let corner = 0; corner < 4; corner++) {
      const right = corner === 1 || corner === 2,
        bottom = corner >= 2;
      const corr = new Float64Array(PHASES);
      const values: number[] = [],
        ids: number[] = [];
      for (let a = 0; a < 4; a++) {
        for (let b = 0; b < 4; b++) {
          if (a + b === 0) continue;
          const cx = right ? cols - 1 - a : a,
            cy = bottom ? rows - 1 - b : b;
          for (let p = 0; p < PILOTS_PER_CELL; p++) {
            map(cx * CELL + PILOT_OFFSETS[p][0] + 0.5, cy * CELL + PILOT_OFFSETS[p][1] + 0.5, xy);
            const x = Math.round(xy[0] - 0.5),
              y = Math.round(xy[1] - 0.5);
            if (x < 0 || y < 0 || x >= w || y >= h) return 0;
            values.push(lin[y * w + x]);
            ids.push((cy * cols + cx) * 4 + p);
          }
        }
      }
      const mean = values.reduce((s, v) => s + v, 0) / values.length;
      const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length) + 1e-6;
      for (let ph = 0; ph < PHASES; ph++) {
        ids.forEach(
          (id, i) =>
            (corr[ph] += ((values[i] - mean) / sd) * (pilotBit(id >> 2, id & 3, ph) ? 1 : -1)),
        );
      }
      total += Math.max(...corr) / values.length;
      // Chance alone gives about 0.2 per corner: do not finish hopeless cases.
      if (corner === 1 && total < 0.6) return total;
    }
    return total;
  }

  // ---------------------------------------------------------------- how is it bent?

  /** Slides each patch of pilots around to find where it really sits, and bends the warp to match. */
  private straighten(lock: Lock): Warp {
    const { grid } = lock;
    const { layout, pilots } = grid;
    const { width: w, height: h } = this.image;
    const { k } = this;
    const warp = this.warpFor(lock.quad, layout.cols, layout.rows, lock.bend.slice())!;
    const { fresh } = lock;
    const B = 4;
    const xy = new Float64Array(2),
      ex = new Float64Array(2),
      ey = new Float64Array(2);
    // Patches near the corners are reliable from the start; the rest follow as the bend is learned.
    const passes = fresh
      ? [
          { reach: 1.6, step: 0.4, near: 0.45 },
          { reach: 1.6, step: 0.4, near: 2 },
          { reach: 0.8, step: 0.2, near: 2 },
        ]
      : [
          { reach: 0.9, step: 0.3, near: 2 },
          { reach: 0.4, step: 0.2, near: 2 },
        ];
    const most = B * B * PILOTS_PER_CELL;
    const pxAt = this.scratch,
      pyAt = pxAt + most * 4,
      pilAt = pyAt + most * 4,
      scoreAt = pilAt + most * 16;
    const px = k.f32(pxAt, most),
      py = k.f32(pyAt, most),
      pil = k.f32(pilAt, most * PHASES);
    for (const { reach, step, near } of passes) {
      const side = 2 * Math.round(reach / step) + 1;
      const points: number[][] = [];
      for (let by = 0; by < layout.rows; by += B) {
        for (let bx = 0; bx < layout.cols; bx += B) {
          const mx = Math.min(layout.width, (bx + B / 2) * CELL),
            my = Math.min(layout.height, (by + B / 2) * CELL);
          const cornerDistance = Math.hypot(
            Math.min(mx, layout.width - mx) / layout.width,
            Math.min(my, layout.height - my) / layout.height,
          );
          if (cornerDistance > near) continue;
          let n = 0;
          for (let cy = by; cy < Math.min(layout.rows, by + B); cy++) {
            for (let cx = bx; cx < Math.min(layout.cols, bx + B); cx++) {
              const cell = cy * layout.cols + cx;
              if (!layout.hasPilots[cell]) continue;
              for (let p = 0; p < PILOTS_PER_CELL; p++) {
                warp.map(
                  cx * CELL + PILOT_OFFSETS[p][0] + 0.5,
                  cy * CELL + PILOT_OFFSETS[p][1] + 0.5,
                  xy,
                );
                px[n] = xy[0] - 0.5;
                py[n] = xy[1] - 0.5;
                for (let f = 0; f < PHASES; f++) pil[n * PHASES + f] = pilots[f][cell * 4 + p];
                n++;
              }
            }
          }
          if (n < 24) continue;
          warp.map(mx, my, xy);
          warp.map(mx + 1, my, ex);
          warp.map(mx, my + 1, ey);
          const jx = [ex[0] - xy[0], ex[1] - xy[1]],
            jy = [ey[0] - xy[0], ey[1] - xy[1]];
          k.fn.probe(
            this.image.lin,
            w,
            h,
            pxAt,
            pyAt,
            pilAt,
            n,
            jx[0],
            jx[1],
            jy[0],
            jy[1],
            step,
            side,
            scoreAt,
          );
          const score = k.f32(scoreAt, side * side);
          let bestAt = 0;
          for (let i = 1; i < score.length; i++) if (score[i] > score[bestAt]) bestAt = i;
          if (score[bestAt] < 3.2) continue;
          const sx = bestAt % side,
            sy = Math.floor(bestAt / side);
          if (sx === 0 || sy === 0 || sx === side - 1 || sy === side - 1) continue;
          const peak = (l: number, m: number, r: number): number =>
            Math.max(-0.5, Math.min(0.5, (l - r) / (2 * (l - 2 * m + r) || -1)));
          const u =
            (sx - (side >> 1) + peak(score[bestAt - 1], score[bestAt], score[bestAt + 1])) * step;
          const v =
            (sy - (side >> 1) + peak(score[bestAt - side], score[bestAt], score[bestAt + side])) *
            step;
          points.push([mx, my, u * jx[0] + v * jy[0], u * jx[1] + v * jy[1], score[bestAt] ** 2]);
        }
      }
      this.debug.patches = points.length;
      if (points.length >= 4) {
        // The corner rings are precise: pin them.
        const c = FINDER_CENTER;
        const rings = [
          [c, c],
          [layout.width - c, c],
          [layout.width - c, layout.height - c],
          [c, layout.height - c],
        ];
        for (const [mx, my] of rings.filter((_, i) => lock.seen[i])) {
          warp.map(mx, my, xy);
          const hOnly = new Warp(warp.h, warp.width, warp.height);
          hOnly.map(mx, my, ex);
          points.push([mx, my, ex[0] - xy[0], ex[1] - xy[1], 60]);
        }
        warp.fit(points);
      }
    }
    return warp;
  }

  private rectify(grid: Grid, warp: Warp): void {
    const { k } = this;
    const { pw, ph, layout } = grid;
    const y0 = grid.row0 * CELL,
      y1 = grid.row1 * CELL + 2 * PAD;
    const gw = Math.ceil(pw / STEP) + 1,
      gh = Math.ceil(ph / STEP) + 1;
    const coords = k.f32(grid.coords, gw * gh * 2);
    const xy = new Float64Array(2);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        warp.map(x * STEP - PAD, y * STEP - PAD, xy);
        coords[(y * gw + x) * 2] = xy[0];
        coords[(y * gw + x) * 2 + 1] = xy[1];
      }
    }
    k.fn.rectify(
      this.image.lin,
      this.image.width,
      this.image.height,
      grid.coords,
      gw,
      STEP,
      pw,
      ph,
      y0,
      y1,
      grid.planes,
    );
    // Flatten lighting: every neighbourhood of random data has the same true mean and contrast.
    const cells = layout.cols * layout.rows;
    k.fn.cellStats(
      grid.planes,
      pw,
      ph,
      PAD,
      layout.cols,
      grid.row0,
      grid.row1,
      grid.mean,
      grid.power,
    );
    const mean = k.f32(grid.mean, cells),
      power = k.f32(grid.power, cells);
    const m = this.smooth(grid, mean, 1),
      q = this.smooth(grid, power, 1);
    // Rows just outside this receiver's band repeat its edge, since interpolation reaches for them.
    for (let y = 0; y < layout.rows; y++) {
      const from = Math.max(grid.row0, Math.min(grid.row1 - 1, y)) * layout.cols;
      for (let x = 0; x < layout.cols; x++) {
        const i = y * layout.cols + x,
          j = from + x;
        mean[i] = m[j];
        power[i] = 1 / Math.sqrt(Math.max(1e-3, q[j] - m[j] * m[j]));
      }
    }
    k.fn.normalize(
      grid.planes,
      pw,
      ph,
      PAD,
      layout.cols,
      layout.rows,
      grid.mean,
      grid.power,
      y0,
      y1,
      grid.soft,
    );
  }

  /** Box average over neighbouring cells that carry data. */
  private smooth(grid: Grid, v: Float32Array, r: number): Float32Array {
    const { layout: l, active, row0, row1 } = grid;
    const out = new Float32Array(v.length);
    for (let y = row0; y < row1; y++) {
      for (let x = 0; x < l.cols; x++) {
        let s = 0,
          n = 0;
        for (let b = Math.max(row0, y - r); b <= Math.min(row1 - 1, y + r); b++) {
          for (let a = Math.max(0, x - r); a <= Math.min(l.cols - 1, x + r); a++) {
            const c = b * l.cols + a;
            if (active[c]) {
              s += v[c];
              n++;
            }
          }
        }
        out[y * l.cols + x] = n ? s / n : 0;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- what did the lens do to it?

  /**
   * Trains the equalizer on the pilots, and measures how strongly each of the
   * four frame phases shows in each cell. Returns amplitudes [phase * cells + cell].
   */
  private learnChannel(grid: Grid): Float32Array {
    const { k } = this;
    const { layout, pilots, pw, ph } = grid;
    const cells = layout.cols * layout.rows;
    const plane = pw * ph;
    const at = k.i32(this.at, cells * 4);
    let n = 0;
    const which = new Int32Array(cells * 4);
    for (let c = 0; c < cells; c++) {
      if (!grid.active[c]) continue;
      for (let p = 0; p < PILOTS_PER_CELL; p++) {
        const x = (c % layout.cols) * CELL + PILOT_OFFSETS[p][0] + PAD;
        const y = Math.floor(c / layout.cols) * CELL + PILOT_OFFSETS[p][1] + PAD;
        which[n] = c * 4 + p;
        at[n++] = y * pw + x;
      }
    }
    // First look: the plain average of the four samples inside each pilot module.
    const planes = k.f32(grid.planes, plane * 4);
    const value = new Float32Array(cells * 4);
    for (let i = 0; i < n; i++) {
      const a = at[i];
      value[which[i]] =
        (planes[a] + planes[plane + a] + planes[2 * plane + a] + planes[3 * plane + a]) / 4;
    }
    const target = k.f32(this.target, n);
    const taps = k.f32(grid.taps, TAPS);
    // The lens hardly changes between captures: start from last time's equalizer when there is one.
    const warm = this.opts.equalize && this.lock?.grid === grid && this.misses === 0;
    let amplitude = warm
      ? this.phaseAmplitudes(grid, this.applyAt(grid, n, which), 0.08)
      : this.phaseAmplitudes(grid, value, 0.16);
    if (this.opts.equalize) {
      for (let pass = warm ? 1 : 0; pass < 2; pass++) {
        for (let i = 0; i < n; i++) {
          const c = which[i] >> 2;
          let total = 0,
            t = 0;
          for (let p = 0; p < PHASES; p++) {
            total += amplitude[p * cells + c];
            t += amplitude[p * cells + c] * pilots[p][which[i]];
          }
          target[i] = total > 0 ? t / total : 0;
        }
        this.train(grid, n, taps, warm);
        const v = this.applyAt(grid, n, which);
        amplitude = this.phaseAmplitudes(grid, v, 0.08);
      }
    } else {
      taps.fill(0);
      for (const t of [4, 13, 22, 31]) taps[t] = 0.25;
    }
    k.fn.equalize(
      grid.planes,
      pw,
      ph,
      PAD,
      grid.row0 * CELL + PAD,
      pw - PAD,
      grid.row1 * CELL + PAD,
      grid.taps,
      grid.soft,
    );
    return amplitude;
  }

  private train(grid: Grid, n: number, taps: Float32Array, warm: boolean): void {
    const { k } = this;
    // Statistics fade rather than reset, so a band with few pilots still learns from recent captures.
    const keep = warm ? 0.6 : 0;
    const A = k.f32(this.normalA, TAPS * 40);
    const b = k.f32(this.normalB, TAPS);
    for (let i = 0; i < A.length; i++) A[i] *= keep;
    for (let i = 0; i < TAPS; i++) b[i] *= keep;
    k.fn.accumulate(
      grid.planes,
      grid.pw,
      grid.ph,
      this.at,
      this.target,
      n,
      this.normalA,
      this.normalB,
    );
    const w = TAPS + 1;
    const m = new Float64Array(TAPS * w);
    for (let r = 0; r < TAPS; r++) {
      for (let c = r; c < TAPS; c++) m[r * w + c] = m[c * w + r] = A[r * 40 + c];
      m[r * w + TAPS] = b[r];
    }
    for (let r = 0; r < TAPS; r++) m[r * w + r] += 0.004 * A[36 * 40 + 36];
    if (solve(m, TAPS, 1)) for (let r = 0; r < TAPS; r++) taps[r] = m[r * w + TAPS];
  }

  /** Equalizer output at the `n` pilots listed in `this.at`, stored by pilot number. */
  private applyAt(grid: Grid, n: number, which: Int32Array): Float32Array {
    const { k } = this;
    k.fn.equalizeAt(grid.planes, grid.pw, grid.ph, this.at, n, grid.taps, this.target);
    const v = k.f32(this.target, n);
    const out = new Float32Array(which.length);
    for (let i = 0; i < n; i++) out[which[i]] = v[i];
    this.atPilots = out;
    return out;
  }

  private phaseAmplitudes(grid: Grid, value: Float32Array, floor: number): Float32Array {
    const { layout, pilots } = grid;
    const cells = layout.cols * layout.rows;
    const out = new Float32Array(PHASES * cells);
    const raw = new Float32Array(cells);
    const peak = new Float32Array(cells);
    for (let p = 0; p < PHASES; p++) {
      for (let c = 0; c < cells; c++) {
        let s = 0;
        for (let i = c * 4; i < c * 4 + 4; i++) s += value[i] * pilots[p][i];
        raw[c] = s / 4;
      }
      const a = this.smooth(grid, raw, 2);
      out.set(a, p * cells);
      for (let c = 0; c < cells; c++) peak[c] = Math.max(peak[c], a[c]);
    }
    for (let p = 0; p < PHASES; p++) {
      for (let c = 0; c < cells; c++)
        if (out[p * cells + c] < Math.max(floor, 0.1 * peak[c])) out[p * cells + c] = 0;
    }
    return out;
  }

  // ---------------------------------------------------------------- which frames are these?

  /** Returns the sender frame number behind each phase, or -1; null if no header could be read. */
  private readHeaders(grid: Grid, amplitude: Float32Array): number[] | null {
    const { layout, pw, ph } = grid;
    const cells = layout.cols * layout.rows;
    const soft = this.k.f32(grid.soft, pw * ph);
    const frames = new Array<number>(PHASES).fill(-1);
    let anchor = -1;
    const strength = [0, 1, 2, 3].map((p) =>
      layout.headerCells.reduce((s, c) => s + amplitude[p * cells + c], 0),
    );
    this.debug.strength = strength;
    const order = [0, 1, 2, 3].sort((a, b) => strength[b] - strength[a]);
    for (const p of order) {
      if (strength[p] <= 0) continue;
      const llr = new Float32Array(HEADER_CODED_BITS);
      const mask = new Uint8Array(HEADER_CODED_BITS);
      for (const cell of layout.headerCells) {
        const a = amplitude[p * cells + cell];
        if (a <= 0) continue;
        const origin = this.origin(grid, cell);
        mask.fill(0);
        scramble(mask, cell, 0xbeef);
        for (let i = 0; i < CELL_DATA.length; i++) {
          const s = soft[origin + (CELL_DATA[i] >> 4) * pw + (CELL_DATA[i] & 15)];
          llr[i] += mask[i] ? -a * s : a * s;
        }
      }
      const h = decodeHeader(llr);
      if (!h || h.frame % PHASES !== p) continue;
      if (
        !this.header ||
        h.transferId !== this.header.transferId ||
        h.symbols !== this.header.symbols ||
        h.rate !== this.header.rate
      ) {
        this.reset();
        this.plan = new GenerationPlan(h.symbols);
      }
      if (h.depth !== this.header?.depth) this.known.clear();
      this.header = h;
      frames[p] = h.frame;
      anchor = p;
      break;
    }
    if (anchor < 0) return null;
    // Neighbouring phases are neighbouring frames.
    for (const d of [-1, 1]) {
      const p = (anchor + d + PHASES) % PHASES;
      let visible = false;
      for (let c = 0; c < cells && !visible; c++) visible = amplitude[p * cells + c] > 0;
      if (visible) frames[p] = (frames[anchor] + d + FRAME_MODULUS) % FRAME_MODULUS;
    }
    return frames;
  }

  private origin(grid: Grid, cell: number): number {
    const { cols } = grid.layout;
    return (Math.floor(cell / cols) * CELL + PAD) * grid.pw + (cell % cols) * CELL + PAD;
  }

  // ---------------------------------------------------------------- reading the data

  private readSlots(
    grid: Grid,
    amplitude: Float32Array,
    frames: number[],
    report: CaptureReport,
  ): void {
    const { k } = this;
    const { layout, pw } = grid;
    const cells = layout.cols * layout.rows;
    const { unmix } = this.opts;
    for (const f of this.known.keys())
      if (!frames.some((g) => g >= 0 && Math.abs(g - f) < 4)) this.known.delete(f);

    const origins = k.i32(this.slot.origins, CELLS_PER_SLOT);
    const amp = [0, 1, 2, 3].map((p) =>
      k.f32(this.slot.amp + p * CELLS_PER_SLOT * 4, CELLS_PER_SLOT),
    );
    const depth = this.header!.depth;
    let noiseSum = 0,
      signalSum = 0;
    if (depth === 2) this.learnGreys(grid, amplitude);
    for (let slot = grid.firstSlot; slot < grid.lastSlot; slot++) {
      let signal = 0;
      const strength = [0, 0, 0, 0];
      for (let c = 0; c < CELLS_PER_SLOT; c++) {
        const cell = layout.slotCells[slot * CELLS_PER_SLOT + c];
        origins[c] = this.origin(grid, cell);
        for (let p = 0; p < PHASES; p++) {
          const a = amplitude[p * cells + cell];
          amp[p][c] = a;
          strength[p] += a / CELLS_PER_SLOT;
          signal += (a * a) / CELLS_PER_SLOT;
        }
      }
      const power = k.fn.gather(
        grid.soft,
        pw,
        this.slot.origins,
        this.slot.order,
        this.slot.values,
      );
      const noise =
        depth === 1 ? Math.max(0.004, power - signal) : this.pilotNoise(grid, amplitude, slot);
      noiseSum += noise;
      signalSum += signal;

      const present = [0, 1, 2, 3]
        .filter((p) => frames[p] >= 0 && strength[p] > (depth === 1 ? 0.05 : 0.2))
        .sort((a, b) => strength[b] - strength[a]);
      if (present.length === 0) continue;
      const [p, q] = present;
      const read = (wanted: number, other: number): boolean => {
        const one = (layer: number): boolean =>
          this.readBlock(
            slot,
            layer,
            layout.slots,
            strength[wanted],
            noise,
            wanted,
            other,
            frames,
            report,
          );
        if (depth === 1) return one(0);
        const a = one(0);
        const b = one(1);
        // Either codeword, once known, makes the other one easier.
        return b && !a ? one(0) : a && b;
      };
      if (!unmix || q === undefined) {
        read(p, -1);
        continue;
      }
      const first = read(p, q);
      const second = read(q, p);
      if (!first && second) read(p, q);
    }
    report.snr = 10 * Math.log10(signalSum / Math.max(1e-9, noiseSum));
  }

  /** Attempts one codeword: frame phase `p` in a slot, with phase `other` possibly bleeding through. */
  /** Noise at the pilots of a slot: what is left after all visible frames are accounted for. */
  private pilotNoise(grid: Grid, amplitude: Float32Array, slot: number): number {
    const { layout, pilots } = grid;
    const cells = layout.cols * layout.rows;
    let sum = 0;
    for (let c = 0; c < CELLS_PER_SLOT; c++) {
      const cell = layout.slotCells[slot * CELLS_PER_SLOT + c];
      for (let i = cell * 4; i < cell * 4 + 4; i++) {
        let v = this.atPilots[i];
        for (let p = 0; p < PHASES; p++) v -= amplitude[p * cells + cell] * pilots[p][i];
        sum += v * v;
      }
    }
    return Math.max(0.002, sum / (CELLS_PER_SLOT * PILOTS_PER_CELL));
  }

  /** Finds where the four greys land, from the slots in which only one frame is visible. */
  private learnGreys(grid: Grid, amplitude: Float32Array): void {
    const { k } = this;
    const { layout, pw } = grid;
    const cells = layout.cols * layout.rows;
    const origins = k.i32(this.slot.origins, CELLS_PER_SLOT);
    const amp = k.f32(this.slot.amp, CELLS_PER_SLOT);
    const levels = k.f32(this.slot.levels, 4);
    const spread = k.f32(this.slot.spread, 4);
    const stats = k.f32(this.slot.stats, 12);
    let now = this.grey ?? { levels: [-1, -1 / 3, 1 / 3, 1], spread: [1, 1, 1, 1] };
    for (let round = this.grey ? 1 : 0; round < 3; round++) {
      levels.set(now.levels);
      stats.fill(0);
      let used = 0;
      for (let slot = grid.firstSlot; slot < grid.lastSlot && used < 12; slot++) {
        let clean = true;
        for (let c = 0; c < CELLS_PER_SLOT; c++) {
          const cell = layout.slotCells[slot * CELLS_PER_SLOT + c];
          const a = [0, 1, 2, 3].map((p) => amplitude[p * cells + cell]).sort((x, y) => y - x);
          if (a[0] < 0.6 || a[1] > 0) clean = false;
          origins[c] = this.origin(grid, cell);
          amp[c] = a[0];
        }
        if (!clean) continue;
        used++;
        k.fn.gather(grid.soft, pw, this.slot.origins, this.slot.order, this.slot.values);
        k.fn.levelStats(this.slot.values, this.slot.amp, this.slot.levels, this.slot.stats);
      }
      if (used === 0) break;
      const mean = [0, 1, 2, 3].map((l) => stats[l * 3 + 1] / Math.max(1, stats[l * 3]));
      const variance = mean.map((m, l) =>
        Math.max(1e-4, stats[l * 3 + 2] / Math.max(1, stats[l * 3]) - m * m),
      );
      // The pilots are the two outer levels, so noise is quoted relative to those.
      const outer = (variance[0] + variance[3]) / 2;
      now = {
        levels: mean,
        spread: variance.map((v) => Math.min(4, Math.max(0.25, v / outer))),
      };
      this.grey = now;
      this.debug.grey = { levels: mean, noise: variance };
    }
    levels.set(now.levels);
    spread.set(now.spread);
  }

  private readBlock(
    slot: number,
    layer: number,
    slots: number,
    strength: number,
    noise: number,
    p: number,
    other: number,
    frames: number[],
    report: CaptureReport,
  ): boolean {
    const { k } = this;
    const header = this.header!;
    const frame = frames[p];
    const { depth } = header;
    const block = slot + layer * slots;
    if (this.known.get(frame)?.has(block)) return true;
    const { generation, id } = this.plan!.locate(sequenceFor(frame, block, slots * depth));
    const key = generation * 256 + id;
    if (this.done.has(key)) return false;

    const flip = k.i8(this.slot.flip, N);
    scrambleSigns(flip, frame, block);
    const rival = other >= 0 ? this.modulesOf(frames[other], slot, slots, depth) : undefined;
    if (rival) k.i8(this.slot.rival, N).set(rival);
    const row = CELLS_PER_SLOT * 4;
    // Row 4 of the amplitude table is all zeros: "no other frame".
    const wanted = this.slot.amp + p * row;
    const behind = this.slot.amp + (other >= 0 ? other : 4) * row;
    const rivalAt = rival ? this.slot.rival : 0;
    if (depth === 1) {
      // White (+1) is a 0 bit, before scrambling.
      k.fn.demap(this.slot.values, wanted, behind, noise, rivalAt, this.slot.flip, this.llr);
    } else {
      const partner = this.known.get(frame)?.get(slot + (1 - layer) * slots);
      if (partner) k.i8(this.slot.fixed, N).set(partner);
      k.fn.demapGrey(
        this.slot.values,
        wanted,
        behind,
        noise,
        this.slot.levels,
        this.slot.spread,
        rivalAt,
        partner ? this.slot.fixed : 0,
        layer,
        this.slot.flip,
        this.llr,
      );
    }
    const llr = k.i16(this.llr, N);
    const { combine } = this.opts;
    const fresh = combine ? llr.slice() : undefined;
    const attempt = (): boolean => {
      report.tried++;
      return (
        k.ldpcDecode(this.llr, header.rate, 16) > 0 &&
        this.accept(llr, header, generation, id, key, report)
      );
    };
    let combined = false;
    let ok = attempt();
    if (!ok && fresh) {
      // Not readable on its own. Add up everything ever seen of this block, and keep the sum for next time.
      const earlier = this.partial.get(key);
      if (earlier) {
        for (let i = 0; i < N; i++)
          llr[i] = fresh[i] = Math.max(-4000, Math.min(4000, fresh[i] + earlier[i]));
        ok = combined = attempt();
      }
      if (!ok) {
        this.partial.set(key, fresh);
        if (this.partial.size > MAX_PARTIALS)
          this.partial.delete(this.partial.keys().next().value!);
      }
    }
    if (!ok) return false;
    report.decoded++;
    if (combined) report.combined++;
    if (strength < 0.45) report.unmixed++;
    const shown = new Int8Array(N);
    for (let i = 0; i < N; i++) shown[i] = llr[i] < 0 ? -flip[i] : flip[i];
    let bySlot = this.known.get(frame);
    if (!bySlot) this.known.set(frame, (bySlot = new Map()));
    bySlot.set(block, shown);
    return true;
  }

  /** What a decoded slot of a frame looks like: +-1 per module, or levels 0..3 in grey mode. */
  private modulesOf(
    frame: number,
    slot: number,
    slots: number,
    depth: number,
  ): Int8Array | undefined {
    const blocks = this.known.get(frame);
    const a = blocks?.get(slot);
    if (depth === 1 || !a) return a;
    const b = blocks!.get(slot + slots);
    if (!b) return undefined;
    const levels = new Int8Array(N);
    for (let i = 0; i < N; i++) {
      const light = isSwapped(i) ? b[i] : a[i];
      const outer = isSwapped(i) ? a[i] : b[i];
      levels[i] = light > 0 ? (outer > 0 ? 3 : 2) : outer > 0 ? 0 : 1;
    }
    return levels;
  }

  private accept(
    llr: Int16Array,
    header: FrameHeader,
    generation: number,
    id: number,
    key: number,
    report: CaptureReport,
  ): boolean {
    const infoBytes = ((COLS - RATES[header.rate].rows) * Z) >> 3;
    const bytes = new Uint8Array(infoBytes);
    for (let i = 0; i < infoBytes * 8; i++) if (llr[i] < 0) bytes[i >> 3] |= 128 >> (i & 7);
    const size = infoBytes - CRC_BYTES;
    const crc = new DataView(bytes.buffer).getUint32(size);
    if (crc !== crc32(bytes, size, hash32(generation, id))) return false;
    this.done.add(key);
    this.partial.delete(key);
    report.symbols.push({
      transferId: header.transferId,
      symbols: header.symbols,
      rate: header.rate,
      generation,
      id,
      data: bytes.subarray(0, size),
    });
    return true;
  }
}
