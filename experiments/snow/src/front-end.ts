import { crc32 } from './crc.ts';
import { findQuads, trackQuad, type Finder, type View } from './detect.ts';
import { CRC_BYTES } from './encoder.ts';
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
  type Layout,
} from './layout.ts';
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
  /**
   * For photos, where there is no next picture: spends up to a second or so on
   * finding the frame, at angles that a live view would not put up with.
   */
  patient?: boolean;
  /** Switches for ablation experiments; all on by default. */
  equalize?: boolean;
  unmix?: boolean;
  combine?: boolean;
}

export const PAD = 2;
const SCRATCH_BYTES = 1 << 17;
const MAX_RINGS = 4096;
export const STEP = 8;
const ENOUGH_PILOTS = 4096;
/** Radial distortions worth trying. */
const LENSES = [0, 0.03, 0.055, -0.025];
const PATIENCE = 4;
export const TAPS = 37;
/** Weak evidence for blocks not decoded yet is kept for this many blocks (4 KB each). */
export const MAX_PARTIALS = 8192;

export interface Grid {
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
  /** Pilot number (cell * 4 + pilot) and position in the module planes of every active pilot. */
  which: Int32Array;
  at: number;
}

/** Four-plane samples around a list of modules: the whole picture, or just the parts that matter. */
export interface Samples {
  planes: number;
  pw: number;
  ph: number;
  /** Pointer to the modules of interest, one per entry of `which`. */
  at: number;
}

export interface Lock {
  quad: Finder[];
  seen: boolean[];
  grid: Grid;
  bend: Float64Array;
  /** Just found: the bend is only a first guess. */
  fresh?: boolean;
}

const pitchOf = ({ quad }: Lock): number => quad.reduce((s, f) => s + f.pitch, 0) / 4;

/** Averages blocks of `n` x `n` pixels. */
function average({ data, width, height }: LumaImage, n: number): LumaImage {
  const w = Math.floor(width / n),
    h = Math.floor(height / n);
  const out = new Uint8Array(w * h);
  const row = new Uint32Array(w);
  const scale = 1 / (n * n);
  for (let y = 0; y < h; y++) {
    row.fill(n * n * 0.5);
    for (let j = 0; j < n; j++) {
      let at = (y * n + j) * width;
      for (let x = 0; x < w; x++) for (let i = 0; i < n; i++) row[x] += data[at++];
    }
    const to = y * w;
    for (let x = 0; x < w; x++) out[to + x] = row[x] * scale;
  }
  return { data: out, width: w, height: h };
}

/**
 * What every receiver does first: find the picture, work out how it is bent,
 * learn what the lens did to it, and read its headers.
 */
export abstract class FrontEnd {
  protected readonly k = new Kernel();
  protected readonly opts: Required<ReceiverOptions>;
  protected image = { width: 0, height: 0, src: 0, sum: 0, lin: 0 };
  /** One for every size images have come in: the kernel's memory only ever grows. */
  private readonly images = new Map<string, typeof this.image>();
  /** Camera pixels averaged into one, each way. */
  private bin = 1;
  private size = '';
  private readonly scratch: number;
  private readonly lut: number;
  private readonly normalA: number;
  private readonly normalB: number;
  private readonly target: number;
  /** Equalized pilots of the current capture, by pilot number. */
  protected atPilots = new Float32Array(0);
  /** False where the full-size sample planes live elsewhere (on the graphics chip). */
  protected readonly wholePlanes: boolean = true;
  private readonly grids = new Map<number, Grid>();
  protected lock: Lock | undefined;
  private wholeImage = true;
  /** Captures in a row that gave nothing, and how many to put up with before looking afresh. */
  private barren = 0;
  private patience = PATIENCE;
  private turn = 0;
  /** Consecutive captures in which a lock could not be confirmed by a readable header. */
  protected misses = 0;
  protected header: FrameHeader | undefined;
  protected plan: GenerationPlan | undefined;
  protected done = new Set<number>();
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
    this.opts = {
      part: 0,
      parts: 1,
      patient: false,
      equalize: true,
      unmix: true,
      combine: true,
      ...opts,
    };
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
    this.target = k.alloc(MAX_CELLS * MAX_CELLS * PILOTS_PER_CELL * 4);
  }

  /** Drops what is remembered of decoded frames: they no longer match what is on screen. */
  protected abstract forgetFrames(): void;

  /** Forget the transfer (e.g. after it completed). */
  reset(): void {
    this.header = undefined;
    this.plan = undefined;
    this.done.clear();
  }

  /** Tells this receiver that a symbol arrived elsewhere, so it will not be decoded again. */
  markDone(generation: number, id: number): void {
    this.done.add(generation * 256 + id);
  }

  /** Notes whether the blocks of a capture could be read. */
  protected judge({ tried, decoded }: CaptureReport): void {
    if (decoded > 0) {
      this.barren = 0;
      this.patience = PATIENCE;
    } else if (tried > 0) this.barren++;
  }

  /** Keeps or drops the lock after a capture. Returns whether its headers were readable. */
  protected settle(found: Lock, warp: Warp, frames: number[] | null, wasLocked: boolean): boolean {
    if (!frames) {
      this.barren++;
      // One unreadable capture (a blink, a smear) is no reason to start over; several are.
      if (!wasLocked || ++this.misses > 8) this.lock = undefined;
      // A fresh look that was no better than the old one changes nothing.
      else if (!found.fresh) this.lock = { ...found, bend: warp.bend };
      return false;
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
    return true;
  }

  protected stopwatch(): (name: string) => void {
    let last = performance.now();
    this.timing = {};
    return (name) => {
      const now = performance.now();
      this.timing[name] = now - last;
      last = now;
    };
  }

  /** Takes in a camera image. Returns it as the receiver will use it. */
  protected load(raw: LumaImage): LumaImage {
    const { k } = this;
    const size = `${raw.width}x${raw.height}`;
    if (size !== this.size) this.lock = undefined;
    this.size = size;
    this.chooseBin(Math.min(raw.width, raw.height));
    const img = this.bin === 1 ? raw : average(raw, this.bin);
    const { width: w, height: h } = img;
    const key = `${w}x${h}`;
    let image = this.images.get(key);
    if (!image) {
      image = {
        width: w,
        height: h,
        src: k.alloc(w * h),
        sum: k.alloc((w + 1) * (h + 1) * 4),
        lin: k.alloc(w * h * 2),
      };
      this.images.set(key, image);
    }
    this.image = image;
    k.u8(this.image.src, w * h).set(img.data.subarray(0, w * h));
    if (this.lock && !this.wholePlanes) {
      this.wholeImage = false; // `locate` lights the corners as it needs them
      return img;
    }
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
    return img;
  }

  /**
   * Dots need two or three pixels each way. Where they have far more, as when
   * the camera is close to a small sender, averages are less noisy, and less work.
   */
  private chooseBin(side: number): void {
    const { lock, bin } = this;
    const pitch = lock ? pitchOf(lock) : 0;
    let next = bin;
    if (!lock) next = 1;
    else if (pitch > 5 && side / (2 * bin) >= 240) next = 2 * bin;
    else if (pitch < 1.9 && bin > 1) next = bin / 2;
    if (next === bin) return;
    this.bin = next;
    if (!lock) return;
    const s = bin / next;
    const quad = lock.quad.map((f) => ({ ...f, x: f.x * s, y: f.y * s, pitch: f.pitch * s }));
    this.lock = { ...lock, quad, bend: lock.bend.map((v) => v * s) };
  }

  /** Dot size in the camera's own pixels. */
  protected cameraPitch(lock: Lock): number {
    return pitchOf(lock) * this.bin;
  }

  protected gridFor(cols: number, rows: number): Grid {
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
      const which: number[] = [];
      active.forEach((on, c) => on && which.push(c * 4, c * 4 + 1, c * 4 + 2, c * 4 + 3));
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
        which: Int32Array.from(which),
        at: k.alloc(which.length * 4),
        planes: this.wholePlanes ? k.alloc(pw * ph * 16) : 0,
        soft: this.wholePlanes ? k.alloc(pw * ph * 4) : 0,
        coords: k.alloc(coordsLen * 4),
        mean: k.alloc(cells * 4),
        power: k.alloc(cells * 4),
        taps: k.alloc(TAPS * 4),
      };
      k.i32(g.at, which.length).set(
        which.map((i) => {
          const c = i >> 2;
          const [x, y] = PILOT_OFFSETS[i & 3];
          return (Math.floor(c / cols) * CELL + y + PAD) * pw + (c % cols) * CELL + x + PAD;
        }),
      );
      this.grids.set(key, g);
    }
    return g;
  }

  // ---------------------------------------------------------------- where is it?

  /** Linear light in one search window, with room to measure a ring at its edge. */
  private lightAround(x0: number, y0: number, x1: number, y1: number, unit: number): void {
    const { width, height, src, lin } = this.image;
    const slack = Math.ceil(8 * unit);
    const left = Math.max(0, x0 - slack),
      right = Math.min(width, x1 + slack);
    if (right <= left) return;
    for (let y = Math.max(0, y0 - slack); y < Math.min(height, y1 + slack); y++) {
      const at = y * width + left;
      this.k.fn.linearize(src + at, right - left, 0, 1, this.lut, lin + at * 2);
    }
  }

  protected locate(): Lock | null {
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
        if (this.lock && !this.wholePlanes && !this.wholeImage)
          this.lightAround(x0, y0, x1, y1, Math.max(...units));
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
    let tracked: Lock | null = null;
    if (this.lock) {
      const { quad, seen } = trackQuad(view(), this.lock.quad);
      if (seen.some(Boolean) || this.misses <= 2) tracked = { ...this.lock, quad, seen };
      if (tracked && !(this.barren >= this.patience && seen.every(Boolean))) return tracked;
      // The corners are there but nothing can be read. Perhaps this is another sender by now, or the
      // bend went astray: look afresh, less and less often if that does not help either.
      this.barren = 0;
      this.patience = Math.min(64, this.patience * 2);
    }
    if (!this.wholeImage) k.fn.linearize(src, width, 0, height, this.lut, lin);
    this.wholeImage = true;
    for (const quad of findQuads(view())) {
      const lock = this.identify(quad);
      if (lock) return lock;
    }
    if (this.opts.patient) {
      // The likeliest corners may still be the wrong ones: try a plain lens on all of them first.
      const quads = findQuads(view(), true);
      for (const lens of LENSES)
        for (const quad of quads) {
          const lock = this.identifyWith(quad, lens);
          if (lock) return lock;
        }
    }
    return tracked;
  }

  /**
   * Works out orientation and grid size by checking which hypothesis makes the
   * pilots line up. If none does with a perfect lens, tries curved ones: a few
   * per cent of distortion moves the edge of a wide picture by several modules.
   */
  private identify(quad: Finder[]): Lock | null {
    for (const lens of LENSES) {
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
      // Seen from the side, a frame looks narrower than it is.
      const doubt = this.opts.patient ? 0.16 : 0.08;
      const dc = 1 + Math.round(c0 * doubt),
        dr = 1 + Math.round(r0 * doubt);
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

  protected warpFor(quad: Finder[], cols: number, rows: number, bend?: Float64Array): Warp | null {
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
  protected straighten(lock: Lock): Warp {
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

  /** Box average over neighbouring cells that carry data: along the rows, then across them. */
  protected smooth(grid: Grid, v: Float32Array, r: number): Float32Array {
    const { active, row0, row1 } = grid;
    const { cols } = grid.layout;
    const sum = new Float64Array(v.length),
      count = new Uint16Array(v.length),
      out = new Float32Array(v.length);
    for (let y = row0; y < row1; y++) {
      const row = y * cols;
      for (let x = 0; x < cols; x++) {
        if (!active[row + x]) continue;
        for (let a = Math.max(0, x - r); a <= Math.min(cols - 1, x + r); a++) {
          sum[row + a] += v[row + x];
          count[row + a]++;
        }
      }
    }
    for (let y = row0; y < row1; y++) {
      const top = Math.max(row0, y - r),
        end = Math.min(row1 - 1, y + r);
      for (let x = 0; x < cols; x++) {
        let s = 0,
          n = 0;
        for (let b = top; b <= end; b++) {
          s += sum[b * cols + x];
          n += count[b * cols + x];
        }
        out[y * cols + x] = n ? s / n : 0;
      }
    }
    return out;
  }

  /**
   * Trains the equalizer on the pilots, and measures how strongly each of the
   * four frame phases shows in each cell. Returns amplitudes [phase * cells + cell].
   */
  protected adapt({ grid, fresh }: Lock, from: Samples): Float32Array {
    const { k } = this;
    const { layout, pilots, which } = grid;
    const cells = layout.cols * layout.rows;
    const plane = from.pw * from.ph;
    const n = which.length;
    const at = k.i32(from.at, n);
    // First look: the plain average of the four samples inside each pilot module.
    const planes = k.f32(from.planes, plane * 4);
    const value = new Float32Array(cells * 4);
    for (let i = 0; i < n; i++) {
      const a = at[i];
      value[which[i]] =
        (planes[a] + planes[plane + a] + planes[2 * plane + a] + planes[3 * plane + a]) / 4;
    }
    const target = k.f32(this.target, n);
    const taps = k.f32(grid.taps, TAPS);
    // The lens hardly changes between captures: start from last time's equalizer when there is one.
    const warm = this.opts.equalize && !fresh && this.misses === 0;
    let amplitude = warm
      ? this.phaseAmplitudes(grid, this.applyAt(grid, from), 0.08)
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
        this.train(from, n, taps, warm);
        const v = this.applyAt(grid, from);
        amplitude = this.phaseAmplitudes(grid, v, 0.08);
      }
    } else {
      taps.fill(0);
      for (const t of [4, 13, 22, 31]) taps[t] = 0.25;
    }
    return amplitude;
  }

  private train(from: Samples, n: number, taps: Float32Array, warm: boolean): void {
    const { k } = this;
    // Statistics fade rather than reset, so a band with few pilots still learns from recent captures.
    const keep = warm ? 0.6 : 0;
    const A = k.f32(this.normalA, TAPS * 40);
    const b = k.f32(this.normalB, TAPS);
    for (let i = 0; i < A.length; i++) A[i] *= keep;
    for (let i = 0; i < TAPS; i++) b[i] *= keep;
    // A few thousand pilots settle 37 numbers. On big grids, take turns through them.
    const every = Math.max(1, Math.floor(n / ENOUGH_PILOTS));
    let at = from.at,
      used = n;
    if (every > 1) {
      const all = k.i32(from.at, n),
        some = k.i32(this.scratch, 2 * ENOUGH_PILOTS),
        target = k.f32(this.target, n);
      used = 0;
      for (let i = this.turn++ % every; i < n; i += every, used++) {
        some[used] = all[i];
        target[used] = target[i];
      }
      at = this.scratch;
    }
    k.fn.accumulate(
      from.planes,
      from.pw,
      from.ph,
      at,
      this.target,
      used,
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

  /** Equalizer output at the pilots, stored by pilot number. */
  private applyAt(grid: Grid, from: Samples): Float32Array {
    const { k } = this;
    const { which, layout } = grid;
    const n = which.length;
    k.fn.equalizeAt(from.planes, from.pw, from.ph, from.at, n, grid.taps, this.target);
    const v = k.f32(this.target, n);
    const out = new Float32Array(layout.cols * layout.rows * 4);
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
  protected readHeaders(
    grid: Grid,
    amplitude: Float32Array,
    /** Equalized value of data module `i` in header cell number `h`. */
    soft: (h: number, i: number) => number,
  ): number[] | null {
    const { layout } = grid;
    const cells = layout.cols * layout.rows;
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
      for (let c = 0; c < layout.headerCells.length; c++) {
        const cell = layout.headerCells[c];
        const a = amplitude[p * cells + cell];
        if (a <= 0) continue;
        mask.fill(0);
        scramble(mask, cell, 0xbeef);
        for (let i = 0; i < CELL_DATA.length; i++) {
          const s = soft(c, i);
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
      if (h.depth !== this.header?.depth) this.forgetFrames();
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

  protected origin(grid: Grid, cell: number): number {
    const { cols } = grid.layout;
    return (Math.floor(cell / cols) * CELL + PAD) * grid.pw + (cell % cols) * CELL + PAD;
  }

  /** Attempts one codeword: frame phase `p` in a slot, with phase `other` possibly bleeding through. */
  /** Noise at the pilots of a slot: what is left after all visible frames are accounted for. */
  protected pilotNoise(grid: Grid, amplitude: Float32Array, slot: number): number {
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
  /** Checks a decoded block's CRC and, if it holds, adds the block to the report. */
  protected verify(
    bytes: Uint8Array,
    header: FrameHeader,
    generation: number,
    id: number,
    key: number,
    report: CaptureReport,
  ): boolean {
    const size = bytes.length - CRC_BYTES;
    const crc = new DataView(bytes.buffer, bytes.byteOffset).getUint32(size);
    if (crc !== crc32(bytes, size, hash32(generation, id))) return false;
    this.done.add(key);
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
