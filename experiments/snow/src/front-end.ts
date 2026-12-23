import { crc32 } from './crc.ts';
import { findQuads, trackQuad, type Finder, type View } from './detect.ts';
import { CRC_BYTES } from './encoder.ts';
import { GenerationPlan } from './erasure.ts';
import { findFragment, type Fragment } from './fragment.ts';
import {
  fitHomography,
  homography,
  homographyAt,
  similarity,
  solve,
  Warp,
  type Move,
  type Window,
} from './geometry.ts';
import { decodeHeader, FRAME_MODULUS, HEADER_CODED_BITS, type FrameHeader } from './header.ts';
import { Kernel } from './kernel.ts';
import {
  CELL,
  CELL_DATA,
  CELLS_PER_SLOT,
  FINDER_CENTER,
  headerSalt,
  layoutFor,
  MAX_CELLS,
  MIN_CELLS,
  PHASES,
  PILOT_OFFSETS,
  pilotOf,
  PILOTS_PER_CELL,
  scramble,
  type Layout,
} from './layout.ts';
import { COLS, RATES } from './ldpc.ts';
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
  /** Whether the picture was recognised, or some part of it. */
  locked: boolean;
  /** Share of its blocks that were in view. */
  view: number;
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
  /** Pilot number (cell * 4 + pilot) and position in the module planes of every pilot. */
  which: Int32Array;
  at: number;
  /** Room for some of those positions. */
  some: number;
  /** What to do when the whole frame is in view. */
  whole: Share;
}

/** What a receiver takes on of a capture: its share of what is in view. */
export interface Share {
  slots: number[];
  /** Share of all slots that are in view, for whichever receiver. */
  view: number;
  /** The rows of cells (plus one of context) they live in. */
  row0: number;
  row1: number;
  /** 1 for cells with pilots that are in view and in those rows. */
  active: Uint8Array;
  /** The pilots in them, as indices into `Grid.which`. */
  chosen: Int32Array;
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
  /**
   * No corner in sight: it is followed by its pilots alone. `quad` then says
   * where the corners would be, and is only good for the part in view.
   */
  loose?: boolean;
  /** Then the bend describes that part only. */
  window?: Window;
  /** How it moved last. Hands do not stop and turn at once. */
  drift?: Move;
}

/** Pilots in a group to follow a loose frame by, and how sure of a match to be. Chance gets to about 4. */
const LEADS = 96;
const SURE = 4.8;
/** The same for one that is right next to where it is expected. */
const LIKELY = 4;
/** And for a single group. They get to 9 if the picture is clear. */
const CERTAIN = 6.5;
/** Share of the patches in view that should fit. A right lock gets past 0.7, a wrong one to 0.2. */
const FITS = 0.6;
/** Where to look for those groups, as fractions of the picture. */
const LEAD_PLACES = [
  [0.5, 0.5],
  [0.25, 0.25],
  [0.75, 0.75],
  [0.75, 0.25],
  [0.25, 0.75],
];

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
  /** What this capture shows, and which part of it is this receiver's. Set by `look`. */
  protected share!: Share;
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
  /** Captures since most of the picture was where it should be, and how many to accept before looking afresh. */
  private doubts = 0;
  private trust = 1;
  /** Captures without a sign of a sender. */
  private idle = 0;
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

  /**
   * The headers can be read even when the size of the grid was guessed wrong,
   * and they say how large it is. Returns the lock to try instead, if any.
   */
  protected resized(found: Lock, frames: number[] | null): Lock | undefined {
    const { layout } = found.grid;
    const { cols, rows } = this.header ?? layout;
    if (!frames || found.loose || (cols === layout.cols && rows === layout.rows)) return undefined;
    if (Math.min(cols, rows) < MIN_CELLS || Math.max(cols, rows) > MAX_CELLS) return undefined;
    return { ...found, grid: this.gridFor(cols, rows), bend: new Float64Array(20), fresh: true };
  }

  /** Keeps or drops the lock after a capture. Returns whether its headers were readable. */
  protected settle(found: Lock, warp: Warp, frames: number[] | null, wasLocked: boolean): boolean {
    if (found.loose) found = this.rebase(found, warp);
    if (!frames) {
      this.barren++;
      // One unreadable capture (a blink, a smear) is no reason to start over; several are.
      if (!wasLocked || ++this.misses > 8) this.lock = undefined;
      // A fresh look that was no better than the old one changes nothing.
      else if (!found.fresh) this.lock = found.loose ? found : { ...found, bend: warp.bend };
      return false;
    }
    this.misses = 0;
    if (found.loose) {
      this.lock = { ...found, fresh: false };
      return true;
    }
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
    if (this.lock && !this.lock.loose) {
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
    const { drift } = lock;
    this.lock = {
      ...lock,
      quad,
      bend: lock.bend.map((v) => v * s),
      drift:
        drift &&
        ((p) => {
          const { x, y } = drift({ x: p.x / s, y: p.y / s });
          return { x: x * s, y: y * s };
        }),
    };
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
      const which: number[] = [];
      layout.hasPilots.forEach((on, c) => {
        if (on) which.push(c * 4, c * 4 + 1, c * 4 + 2, c * 4 + 3);
      });
      g = {
        layout,
        pw,
        ph,
        whole: this.shareOf(layout, Int32Array.from(which)),
        pilots: Array.from({ length: PHASES }, (_, p) =>
          Int8Array.from({ length: cells * PILOTS_PER_CELL }, (_, i) =>
            pilotOf(cols, i >> 2, i & 3, p) ? 1 : -1,
          ),
        ),
        which: Int32Array.from(which),
        at: k.alloc(which.length * 4),
        some: k.alloc(which.length * 4),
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

  /** This receiver's part of the slots in view, and what it needs to read them. */
  private shareOf(layout: Layout, which: Int32Array, inView?: Uint8Array): Share {
    const { cols, rows, slotCells, headerCells, hasPilots } = layout;
    const { part, parts } = this.opts;
    // The code can fill in what is out of view, up to the share of a block that is there for that.
    const { rows: checks } = RATES[this.header?.rate ?? 0];
    const enough = Math.ceil(CELLS_PER_SLOT * (1 - checks / COLS));
    const all: number[] = [];
    for (let slot = 0; slot < layout.slots; slot++) {
      let n = inView ? 0 : CELLS_PER_SLOT;
      if (inView)
        for (let c = 0; c < CELLS_PER_SLOT; c++) n += inView[slotCells[slot * CELLS_PER_SLOT + c]];
      if (n >= enough) all.push(slot);
    }
    const slots = all.slice(
      Math.floor((all.length * part) / parts),
      Math.floor((all.length * (part + 1)) / parts),
    );
    const rowOf = (cell: number): number => Math.floor(cell / cols);
    let row0 = 0,
      row1 = rows;
    if (parts > 1 || inView) {
      const wanted = slots.flatMap((s) =>
        Array.from(slotCells.subarray(s * CELLS_PER_SLOT, (s + 1) * CELLS_PER_SLOT), rowOf),
      );
      const headers = Array.from(headerCells)
        .filter((c) => !inView || inView[c])
        .map(rowOf);
      if (wanted.length === 0) wanted.push(headers[0] ?? 0);
      row0 = Math.max(0, Math.min(...wanted) - 1);
      row1 = Math.min(rows, Math.max(...wanted) + 2);
      // Without a header there is no telling which frame this is: reach for the nearest.
      if (headers.length > 0 && !headers.some((r) => r >= row0 && r < row1)) {
        const away = (r: number): number => (r < row0 ? row0 - r : r - row1 + 1);
        const nearest = headers.reduce((a, b) => (away(b) < away(a) ? b : a));
        row0 = Math.min(row0, nearest);
        row1 = Math.max(row1, nearest + 1);
      }
    }
    const active = hasPilots.map((on, c) =>
      c >= row0 * cols && c < row1 * cols && (!inView || inView[c]) ? on : 0,
    );
    const chosen: number[] = [];
    which.forEach((w, i) => active[w >> 2] && chosen.push(i));
    const view = all.length / layout.slots;
    return { slots, view, row0, row1, active, chosen: Int32Array.from(chosen) };
  }

  /** Works out which cells the camera sees, and with that this receiver's share of the capture. */
  protected look(grid: Grid, warp: Warp): void {
    const { cols, rows } = grid.layout;
    const { width, height } = this.image;
    const xy = new Float64Array(2);
    const inside = new Uint8Array((cols + 1) * (rows + 1));
    let all = true;
    for (let y = 0; y <= rows; y++) {
      for (let x = 0; x <= cols; x++) {
        warp.map(x * CELL, y * CELL, xy);
        const on = xy[0] >= 2 && xy[1] >= 2 && xy[0] <= width - 3 && xy[1] <= height - 3;
        inside[y * (cols + 1) + x] = +on;
        all &&= on;
      }
    }
    if (all) {
      this.share = grid.whole;
      return;
    }
    const inView = new Uint8Array(cols * rows);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = y * (cols + 1) + x;
        inView[y * cols + x] =
          inside[i] & inside[i + 1] & inside[i + cols + 1] & inside[i + cols + 2];
      }
    }
    this.share = this.shareOf(grid.layout, grid.which, inView);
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
    // One photo says nothing about where to look in the next.
    const lock = this.opts.patient ? undefined : this.lock;
    if (lock) {
      const { quad, seen } = lock.loose
        ? { quad: lock.quad, seen: [false, false, false, false] }
        : trackQuad(view(), lock.quad);
      // Three corners give away the fourth. With fewer, the pilots know better.
      const rings = seen.filter(Boolean).length;
      if (rings > 2) {
        const moved = quad.map((f, i) => [lock.quad[i].x, lock.quad[i].y, f.x, f.y]);
        const drift = similarity(
          moved.filter((_, i) => seen[i]),
          4 * pitchOf(lock),
          (p) => p,
        )!;
        tracked = { ...lock, quad, seen, drift };
      } else {
        tracked = this.follow(lock);
        if (tracked) tracked = this.regain(tracked, view());
        // One capture may just be blurred.
        else if (this.misses < 1 || rings === 2) tracked = { ...lock, quad, seen };
      }
      // It is there but nothing can be read: perhaps this is another sender by now, or the bend went
      // astray. Or most of it does not fit: something is in the way, or it slipped. Look afresh, less
      // and less often if that does not help either.
      const barren = this.barren >= this.patience && (tracked?.loose || seen.every(Boolean));
      const slipped = this.doubts >= this.trust && !seen.every(Boolean);
      if (tracked && !barren && !slipped) return tracked;
      if (barren || !tracked) [this.barren, this.patience] = [0, Math.min(64, this.patience * 2)];
      if (slipped) [this.doubts, this.trust] = [0, Math.min(64, this.trust * 2)];
    }
    if (!this.wholeImage) k.fn.linearize(src, width, 0, height, this.lut, lin);
    this.wholeImage = true;
    for (const quad of findQuads(view())) {
      const lock = this.identify(quad);
      if (lock) return lock;
    }
    const part = findFragment(
      {
        width,
        height,
        src: k.u8(src, width * height),
        lin: k.i16(lin, width * height),
      },
      { patient: this.opts.patient, turn: lock ? undefined : this.idle++ },
    );
    const loose = part && this.lockOnto(part);
    if (loose) this.idle = 0;
    if (loose) return { ...loose, drift: this.driftSince(lock, loose) };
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

  /** A lock from a fragment. The corners are only where they would be if the rest were like it. */
  private lockOnto({ header, points, pitch }: Fragment): Lock | null {
    const grid = this.gridFor(header.cols, header.rows);
    return this.looseLock(grid, points, pitch);
  }

  private looseLock(grid: Grid, points: number[][], pitch: number): Lock | null {
    const { width: w, height: h, cols, rows } = grid.layout;
    const c = FINDER_CENTER;
    const corners = [
      [c, c],
      [w - c, c],
      [w - c, h - c],
      [c, h - c],
    ];
    const range = (i: number): [number, number] => {
      const all = points.map((p) => p[i]);
      return [Math.min(...all) - CELL / 2, Math.max(...all) + CELL / 2];
    };
    const [[x0, x1], [y0, y1]] = [range(0), range(1)];
    const window: Window = [x0, y0, x1, y1];
    // A small part says little about perspective. If it puts a corner behind the camera, do without.
    for (const flat of [1e-4, 1e-2, 1e4]) {
      const H = fitHomography(points, flat);
      if (!H) return null;
      const depth = corners.map(([x, y]) => H[6] * x + H[7] * y + H[8]);
      const near = points.map(([x, y]) => H[6] * x + H[7] * y + H[8]);
      const typical = near.reduce((s, z) => s + z, 0) / near.length;
      if (depth.some((z) => z / typical < 0.25)) continue;
      const quad = corners.map(([mx, my]): Finder => {
        const [x, y] = homographyAt(H, mx, my);
        return { x, y, pitch, score: 0 };
      });
      const warp = this.warpFor(quad, cols, rows, undefined, window);
      if (!warp) return null;
      const xy = new Float64Array(2);
      warp.fit(
        points.map(([mx, my, x, y]) => {
          warp.map(mx, my, xy);
          return [mx, my, x - xy[0], y - xy[1], 1];
        }),
        1e-3,
      );
      const seen = [false, false, false, false];
      return { quad, seen, grid, bend: warp.bend, window, fresh: true, loose: true };
    }
    return null;
  }

  /** How the middle of the picture moved between two locks. */
  private driftSince(last: Lock | undefined, now: Lock): Move | undefined {
    if (last?.grid !== now.grid) return undefined;
    const [from, to] = [this.warpOf(last), this.warpOf(now)];
    if (!from || !to) return undefined;
    const [x0, y0, x1, y1] = to.window;
    const [a, b] = [new Float64Array(2), new Float64Array(2)];
    const points = [0.3, 0.7].flatMap((v) =>
      [0.3, 0.7].map((u) => {
        const m = [x0 + u * (x1 - x0), y0 + v * (y1 - y0)];
        from.map(m[0], m[1], a);
        to.map(m[0], m[1], b);
        return [a[0], a[1], b[0], b[1]];
      }),
    );
    return similarity(points, Infinity, (p) => p) ?? undefined;
  }

  /** Expresses a loose lock afresh by what is in view now, so that small errors do not add up. */
  private rebase(lock: Lock, warp: Warp): Lock {
    const { grid } = lock;
    const { cols, rows } = grid.layout;
    const { active } = this.share;
    const points: number[][] = [];
    const a = new Float64Array(2),
      b = new Float64Array(2);
    let pitch = 0;
    const step = Math.max(1, Math.floor(Math.sqrt((cols * rows) / 400)));
    for (let y = 0; y < rows; y += step) {
      for (let x = 0; x < cols; x += step) {
        if (!active[y * cols + x]) continue;
        const mx = (x + 0.5) * CELL,
          my = (y + 0.5) * CELL;
        warp.map(mx, my, a);
        warp.map(mx + 1, my + 1, b);
        pitch += Math.hypot(b[0] - a[0], b[1] - a[1]) / Math.SQRT2;
        points.push([mx, my, a[0], a[1]]);
      }
    }
    if (points.length < 12) return { ...lock, bend: warp.bend };
    const next = this.looseLock(grid, points, pitch / points.length);
    return next ? { ...next, fresh: lock.fresh, drift: lock.drift } : { ...lock, bend: warp.bend };
  }

  /**
   * Finds out how the picture moved since the last capture by its pilots, for
   * want of corners. A few small groups of them, because zooming and rolling
   * would blur a large one; together they show that too.
   */
  private follow(lock: Lock): Lock | null {
    const { k } = this;
    const { grid } = lock;
    const { layout, pilots } = grid;
    const { cols, rows } = layout;
    const { width, height } = this.image;
    const warp = this.warpOf(lock);
    if (!warp) return null;
    const pitch = pitchOf(lock);
    const xy = new Float64Array(2);
    const cells: { cell: number; x: number; y: number }[] = [];
    for (let cell = 0; cell < cols * rows; cell++) {
      if (!layout.hasPilots[cell]) continue;
      warp.map(((cell % cols) + 0.5) * CELL, (Math.floor(cell / cols) + 0.5) * CELL, xy);
      const [x, y] = xy;
      if (x > 0 && y > 0 && x < width && y < height) cells.push({ cell, x, y });
    }
    const n = LEADS;
    if (cells.length * 4 < n) return null;
    const groups = LEAD_PLACES.map(([fx, fy]) => {
      const away = (c: { x: number; y: number }): number =>
        Math.hypot(c.x - fx * width, c.y - fy * height);
      const near = [...cells].sort((a, b) => away(a) - away(b)).slice(0, n / 4);
      const mean = (f: 'x' | 'y'): number => near.reduce((sum, c) => sum + c[f], 0) / near.length;
      return { near, x: mean('x'), y: mean('y') };
    });
    const pxAt = this.scratch,
      pyAt = pxAt + n * 4,
      pilAt = pyAt + n * 4,
      scoreAt = pilAt + n * 16;
    const px = k.f32(pxAt, n),
      py = k.f32(pyAt, n),
      pil = k.f32(pilAt, n * PHASES);
    /** Looks for each group around where `move` would take it, the surest first. */
    const search = (move: Move, reach: number, step: number, sure: number) => {
      const side = 2 * Math.round(reach / step) + 1;
      const found: number[][] = [];
      let best = 0;
      for (const { near, x: cx, y: cy } of groups) {
        let [x0, y0, x1, y1] = [Infinity, Infinity, 0, 0];
        for (let i = 0; i < n; i++) {
          const { cell } = near[i >> 2];
          const [ox, oy] = PILOT_OFFSETS[i & 3];
          warp.map((cell % cols) * CELL + ox + 0.5, Math.floor(cell / cols) * CELL + oy + 0.5, xy);
          const to = move({ x: xy[0], y: xy[1] });
          px[i] = to.x - 0.5;
          py[i] = to.y - 0.5;
          x0 = Math.min(x0, px[i]);
          y0 = Math.min(y0, py[i]);
          x1 = Math.max(x1, px[i]);
          y1 = Math.max(y1, py[i]);
          for (let f = 0; f < PHASES; f++) pil[i * PHASES + f] = pilots[f][cell * 4 + (i & 3)];
        }
        if (!this.wholePlanes && !this.wholeImage) {
          const [l, t, r, b] = [x0, y0, x1, y1].map(Math.round);
          this.lightAround(l, t, r, b, (reach * pitch) / 6);
        }
        // Steps along the picture's own axes do as well as along the grid's.
        k.fn.probe(this.image.lin, width, height, pxAt, pyAt, pilAt, n, pitch, 0, 0, pitch, step, side, scoreAt); // prettier-ignore
        const score = k.f32(scoreAt, side * side);
        let top = 0;
        for (let i = 1; i < score.length; i++) if (score[i] > score[top]) top = i;
        if (score[top] < sure) continue;
        const { x, y } = move({ x: cx, y: cy });
        const at = [
          cx,
          cy,
          x + ((top % side) - (side >> 1)) * step * pitch,
          y + (Math.floor(top / side) - (side >> 1)) * step * pitch,
        ];
        if (score[top] > best) found.unshift(at);
        else found.push(at);
        best = Math.max(best, score[top]);
      }
      return { found, best };
    };

    // First where it was heading. If it is not there: all around, perhaps moving in or out, or rolling.
    const turn = (c: number, s: number): Move => {
      const [mx, my] = [width / 2, height / 2];
      return ({ x, y }) => ({
        x: mx + (x - mx) * c - (y - my) * s,
        y: my + (x - mx) * s + (y - my) * c,
      });
    };
    const guesses = [turn(1, 0), turn(1, 0.04), turn(1, -0.04), turn(1.05, 0), turn(0.95, 0)].map(
      (move) => ({ move, reach: 24, step: 0.75 }),
    );
    if (lock.drift) guesses.unshift({ move: lock.drift, reach: 8, step: 0.6 });
    for (const { move, reach, step } of guesses) {
      // Shifted by a few pilots a group can look much like itself, so they all have a say.
      const first = similarity(search(move, reach, step, SURE).found, 2 * pitch, move);
      // One group is enough to know where to expect the others, and all of them to be exact.
      const second = first && similarity(search(first, 8, 0.6, LIKELY).found, 1.5 * pitch, first);
      const last = second && search(second, 2, 0.4, LIKELY);
      const drift = last && similarity(last.found, pitch, second);
      // Chance finds one group somewhere, but not the others next to it.
      if (!drift || (last.found.length < 3 && last.best < CERTAIN)) continue;
      const quad = lock.quad.map((f) => ({ ...f, ...drift(f) }));
      return { ...lock, quad, seen: [false, false, false, false], loose: true, drift };
    }
    return null;
  }

  /** Corners do better than pilots once they are all in view again. */
  private regain(lock: Lock, view: View): Lock {
    const { width, height } = this.image;
    const far = 8 * pitchOf(lock);
    const inside = ({ x, y }: Finder): boolean =>
      x > far && y > far && x < width - far && y < height - far;
    if (!lock.quad.every(inside)) return lock;
    const { quad, seen } = trackQuad(view, lock.quad);
    return seen.every(Boolean)
      ? { quad, seen, grid: lock.grid, bend: new Float64Array(20), fresh: true, drift: lock.drift }
      : lock;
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
    type Guess = { score: number; quad: Finder[]; cols: number; rows: number };
    const guesses: Guess[] = [];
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
          guesses.push({ score, quad: q, cols, rows });
        }
      }
    }
    let best = guesses.reduce((a, b) => (b.score > a.score ? b : a), guesses[0]);
    if (!best || best.score < 1.6) return null;
    // Pilots repeat over short distances, so a wrong size can look right. See more of each corner then.
    const rivals = guesses.filter((g) => g.score > 0.8 * best.score);
    if (rivals.length > 1) {
      for (const g of rivals) g.score = this.cornerScore(g.quad, g.cols, g.rows, lens, 7);
      best = rivals.reduce((a, b) => (b.score > a.score ? b : a));
    }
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

  protected warpOf({ quad, grid, bend, window }: Lock): Warp | null {
    return this.warpFor(quad, grid.layout.cols, grid.layout.rows, bend.slice(), window);
  }

  protected warpFor(
    quad: Finder[],
    cols: number,
    rows: number,
    bend?: Float64Array,
    window?: Window,
  ): Warp | null {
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
    return H && new Warp(H, w, h, bend, window);
  }

  private cornerScore(quad: Finder[], cols: number, rows: number, lens: number, side = 4): number {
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
      for (let a = 0; a < side; a++) {
        for (let b = 0; b < side; b++) {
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
            (corr[ph] += ((values[i] - mean) / sd) * (pilotOf(cols, id >> 2, id & 3, ph) ? 1 : -1)),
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
    const warp = this.warpOf(lock)!;
    const { fresh } = lock;
    const B = 4;
    const xy = new Float64Array(2),
      ex = new Float64Array(2),
      ey = new Float64Array(2);
    // Patches near the corners are reliable from the start; the rest follow as the bend is learned.
    const passes = lock.loose
      ? [
          { reach: 1.6, step: 0.4, near: 2 },
          { reach: 0.8, step: 0.2, near: 2 },
        ]
      : fresh
        ? [
            { reach: 1.6, step: 0.4, near: 0.45 },
            { reach: 1.6, step: 0.4, near: 2 },
            { reach: 0.8, step: 0.2, near: 2 },
          ]
        : [
            { reach: 0.9, step: 0.3, near: 2 },
            { reach: 0.4, step: 0.2, near: 2 },
          ];
    // A close-up shows few of them: let them overlap.
    const [x0, y0, x1, y1] = warp.window;
    const few = (x1 - x0) * (y1 - y0) < 0.6 * layout.width * layout.height;
    const hop = few ? B / 2 : B;
    const most = B * B * PILOTS_PER_CELL;
    const pxAt = this.scratch,
      pyAt = pxAt + most * 4,
      pilAt = pyAt + most * 4,
      scoreAt = pilAt + most * 16;
    const px = k.f32(pxAt, most),
      py = k.f32(pyAt, most),
      pil = k.f32(pilAt, most * PHASES);
    let fits = 0;
    for (const { reach, step, near } of passes) {
      const side = 2 * Math.round(reach / step) + 1;
      const points: number[][] = [];
      let looked = 0;
      for (let by = 0; by < layout.rows; by += hop) {
        for (let bx = 0; bx < layout.cols; bx += hop) {
          let mx = Math.min(layout.width, (bx + B / 2) * CELL),
            my = Math.min(layout.height, (by + B / 2) * CELL);
          const cornerDistance = Math.hypot(
            Math.min(mx, layout.width - mx) / layout.width,
            Math.min(my, layout.height - my) / layout.height,
          );
          if (cornerDistance > near) continue;
          let n = 0,
            sx = 0,
            sy = 0;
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
                if (xy[0] < 1 || xy[1] < 1 || xy[0] > w - 2 || xy[1] > h - 2) continue;
                px[n] = xy[0] - 0.5;
                py[n] = xy[1] - 0.5;
                for (let f = 0; f < PHASES; f++) pil[n * PHASES + f] = pilots[f][cell * 4 + p];
                sx += cx * CELL + PILOT_OFFSETS[p][0] + 0.5;
                sy += cy * CELL + PILOT_OFFSETS[p][1] + 0.5;
                n++;
              }
            }
          }
          if (n < 24) continue;
          looked++;
          // Of a patch that is partly in view, only that part counts.
          if (lock.loose) [mx, my] = [sx / n, sy / n];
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
          const ix = bestAt % side,
            iy = Math.floor(bestAt / side);
          if (ix === 0 || iy === 0 || ix === side - 1 || iy === side - 1) continue;
          const peak = (l: number, m: number, r: number): number =>
            Math.max(-0.5, Math.min(0.5, (l - r) / (2 * (l - 2 * m + r) || -1)));
          const u =
            (ix - (side >> 1) + peak(score[bestAt - 1], score[bestAt], score[bestAt + 1])) * step;
          const v =
            (iy - (side >> 1) + peak(score[bestAt - side], score[bestAt], score[bestAt + side])) *
            step;
          points.push([mx, my, u * jx[0] + v * jy[0], u * jx[1] + v * jy[1], score[bestAt] ** 2]);
        }
      }
      this.debug.patches = points.length;
      fits = points.length / Math.max(1, looked);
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
    if (fits < FITS) this.doubts++;
    else [this.doubts, this.trust] = [0, 1];
    return warp;
  }

  /** Box average over neighbouring cells that carry data: along the rows, then across them. */
  protected smooth(grid: Grid, v: Float32Array, r: number): Float32Array {
    const { active, row0, row1 } = this.share;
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
    const { layout, pilots } = grid;
    const cells = layout.cols * layout.rows;
    const plane = from.pw * from.ph;
    // Only the pilots in view, and in this receiver's rows.
    const { chosen } = this.share;
    const n = chosen.length;
    const which = Int32Array.from(chosen, (i) => grid.which[i]);
    if (n < grid.which.length) {
      const all = k.i32(from.at, grid.which.length);
      k.i32(grid.some, n).set(Int32Array.from(chosen, (i) => all[i]));
      from = { ...from, at: grid.some };
    }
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
      ? this.phaseAmplitudes(grid, this.applyAt(grid, which, from), 0.08)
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
        const v = this.applyAt(grid, which, from);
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
  private applyAt(grid: Grid, which: Int32Array, from: Samples): Float32Array {
    const { k } = this;
    const { layout } = grid;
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
    const { active } = this.share;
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
        if (!active[c] || out[p * cells + c] < Math.max(floor, 0.1 * peak[c]))
          out[p * cells + c] = 0;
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
        scramble(mask, headerSalt(cell % layout.cols, Math.floor(cell / layout.cols)), 0xbeef);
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
    const { active } = this.share;
    let sum = 0,
      seen = 0;
    for (let c = 0; c < CELLS_PER_SLOT; c++) {
      const cell = layout.slotCells[slot * CELLS_PER_SLOT + c];
      if (!active[cell]) continue;
      seen++;
      for (let i = cell * 4; i < cell * 4 + 4; i++) {
        let v = this.atPilots[i];
        for (let p = 0; p < PHASES; p++) v -= amplitude[p * cells + cell] * pilots[p][i];
        sum += v * v;
      }
    }
    return Math.max(0.002, sum / Math.max(1, seen * PILOTS_PER_CELL));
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
