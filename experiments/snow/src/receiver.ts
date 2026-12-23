import { isSwapped } from './encoder.ts';
import {
  FrontEnd,
  MAX_PARTIALS,
  PAD,
  STEP,
  type CaptureReport,
  type Grid,
  type Lock,
  type LumaImage,
  type ReceiverOptions,
} from './front-end.ts';
import { Warp } from './geometry.ts';
import type { FrameHeader } from './header.ts';
import {
  CELL,
  CELL_DATA,
  CELLS_PER_SLOT,
  PHASES,
  PILOTS_PER_CELL,
  scrambleSigns,
  sequenceFor,
} from './layout.ts';
import { COLS, N, RATES, Z } from './ldpc.ts';

export type { CaptureReport, LumaImage, ReceiverOptions, SnowSymbol } from './front-end.ts';

/** Turns camera images into verified pieces of the file. Feed captures in order. */
export class SnowReceiver extends FrontEnd {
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
  /** Decoded codewords as displayed (+-1), by frame then slot: lets one frame be subtracted from another. */
  private known = new Map<number, Map<number, Int8Array>>();
  private partial = new Map<number, Int16Array>();

  constructor(opts: ReceiverOptions = {}) {
    super(opts);
    const { k } = this;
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

  protected override forgetFrames(): void {
    this.known.clear();
  }

  override reset(): void {
    super.reset();
    this.known.clear();
    this.partial.clear();
  }

  override markDone(generation: number, id: number): void {
    super.markDone(generation, id);
    this.partial.delete(generation * 256 + id);
  }

  process(img: LumaImage): CaptureReport {
    const report: CaptureReport = {
      locked: false,
      view: 0,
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
    let found = this.locate();
    clock('locate');
    if (!found) {
      this.lock = undefined;
      return report;
    }
    const wasLocked = this.lock !== undefined;
    let look = this.study(found, clock);
    const right = this.resized(found, look.frames);
    if (right) look = this.study((found = right), clock);
    const { grid } = found;
    const { warp, amplitude, frames } = look;
    if (!this.settle(found, warp, frames, wasLocked)) return report;
    report.locked = true;
    report.view = this.share.view;
    report.pitch = this.cameraPitch(found);
    report.frames = frames!.filter((f) => f >= 0);
    this.readSlots(grid, amplitude, frames!, report);
    this.judge(report);
    clock('decode');
    return report;
  }

  /** Everything up to the headers, which say which frames these are. */
  private study(
    found: Lock,
    clock: (name: string) => void,
  ): { warp: Warp; amplitude: Float32Array; frames: number[] | null } {
    const { grid } = found;
    const warp = this.straighten(found);
    this.look(grid, warp);
    clock('warp');
    this.rectify(grid, warp);
    clock('rectify');
    const amplitude = this.learnChannel(found);
    clock('equalize');
    const soft = this.k.f32(grid.soft, grid.pw * grid.ph);
    this.debug = { ...this.debug, warp, pw: grid.pw, amplitude, phases: [], soft };
    const frames = this.readHeaders(grid, amplitude, (h, i) => {
      const at = this.origin(grid, grid.layout.headerCells[h]);
      return soft[at + (CELL_DATA[i] >> 4) * grid.pw + (CELL_DATA[i] & 15)];
    });
    clock('header');
    return { warp, amplitude, frames };
  }

  private rectify(grid: Grid, warp: Warp): void {
    const { k } = this;
    const { pw, ph, layout } = grid;
    const { row0, row1 } = this.share;
    const y0 = row0 * CELL,
      y1 = row1 * CELL + 2 * PAD;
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
    k.fn.cellStats(grid.planes, pw, ph, PAD, layout.cols, row0, row1, grid.mean, grid.power);
    const mean = k.f32(grid.mean, cells),
      power = k.f32(grid.power, cells);
    const m = this.smooth(grid, mean, 1),
      q = this.smooth(grid, power, 1);
    // Rows just outside this receiver's band repeat its edge, since interpolation reaches for them.
    for (let y = 0; y < layout.rows; y++) {
      const from = Math.max(row0, Math.min(row1 - 1, y)) * layout.cols;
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

  // ---------------------------------------------------------------- what did the lens do to it?

  private learnChannel(found: Lock): Float32Array {
    const { grid } = found;
    const { row0, row1 } = this.share;
    const amplitude = this.adapt(found, grid);
    this.k.fn.equalize(
      grid.planes,
      grid.pw,
      grid.ph,
      PAD,
      row0 * CELL + PAD,
      grid.pw - PAD,
      row1 * CELL + PAD,
      grid.taps,
      grid.soft,
    );
    return amplitude;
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
    const { slots, active } = this.share;
    for (const slot of slots) {
      let signal = 0,
        whole = true;
      const strength = [0, 0, 0, 0];
      for (let c = 0; c < CELLS_PER_SLOT; c++) {
        const cell = layout.slotCells[slot * CELLS_PER_SLOT + c];
        origins[c] = this.origin(grid, cell);
        if (!active[cell]) whole = false;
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
        depth === 1 && whole
          ? Math.max(0.004, power - signal)
          : this.pilotNoise(grid, amplitude, slot);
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
      for (const slot of this.share.slots) {
        if (used === 12) break;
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
    if (!this.verify(bytes, header, generation, id, key, report)) return false;
    this.partial.delete(key);
    return true;
  }
}
