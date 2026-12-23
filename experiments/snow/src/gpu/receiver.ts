import {
  FrontEnd,
  type CaptureReport,
  type Grid,
  type Lock,
  type LumaImage,
  type Samples,
} from '../front-end.ts';
import type { Warp } from '../geometry.ts';
import type { FrameHeader } from '../header.ts';
import { CELL_DATA, CELLS_PER_SLOT, PHASES, sequenceFor, type Layout } from '../layout.ts';
import { COLS, RATES, Z } from '../ldpc.ts';
import { CLEAN_SLOTS, originOf, PARTIALS, SnowGpu, type Job, type JobResult } from './engine.ts';

/** What the graphics chip hands back for each capture: every pilot, then the header modules. */
interface Picks {
  modules: Uint32Array;
  pilots: number;
  /** The same samples as the processor's kernels expect them. */
  from: Samples;
  headerAt: number;
  header: number;
}

interface Task extends Job {
  strength: number;
  block: number;
  generation: number;
  id: number;
}

/**
 * The receiver with its heavy steps on the graphics chip. The processor still
 * finds the picture and learns the lens, from about a tenth of the samples.
 *
 * `read` may be called again before the last capture is finished: captures are
 * started in order, and overlap on the chip.
 */
export class SnowGpuReceiver extends FrontEnd {
  protected override readonly wholePlanes = false;
  private readonly gpu: SnowGpu;
  private readonly picks = new Map<Layout, Picks>();
  private greyOn: Layout | undefined;
  private greyKnown = false;
  /** Where the weak evidence of each block is kept, by block key; oldest first. */
  private partialOf = new Map<number, number>();
  private freePartials: number[] = [];
  /** Counts transfers, so that late results of the last one are dropped. */
  private transfer = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(gpu: SnowGpu) {
    super();
    this.gpu = gpu;
    this.reset();
  }

  static async create(): Promise<SnowGpuReceiver> {
    return new SnowGpuReceiver(await SnowGpu.create());
  }

  /** Settles, with the reason, if the chip stops working. Start afresh on the processor then. */
  get failed(): Promise<string> {
    return this.gpu.failed;
  }

  stop(): void {
    this.gpu.destroy();
  }

  protected override forgetFrames(): void {
    this.gpu.forget();
  }

  override reset(): void {
    super.reset();
    this.transfer++;
    this.gpu.forget();
    this.partialOf.clear();
    this.freePartials = Array.from({ length: PARTIALS }, (_, i) => PARTIALS - 1 - i);
  }

  /** Reads one capture. Feed them in order; the reports come back in order too. */
  async read(img: LumaImage): Promise<CaptureReport> {
    const started = this.queue.then(() => this.start(img));
    this.queue = started.catch(() => {});
    return (await started).report;
  }

  /** Everything that depends on the capture before; resolves once the chip has the rest in hand. */
  private async start(raw: LumaImage): Promise<{ report: Promise<CaptureReport> }> {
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
    const nothing = { report: Promise.resolve(report) };
    const clock = this.stopwatch();
    const img = this.load(raw);
    clock('load');
    let found = this.locate();
    clock('locate');
    if (!found) {
      this.lock = undefined;
      return nothing;
    }
    const wasLocked = this.lock !== undefined;
    let look = await this.study(found, img, clock);
    const right = this.resized(found, look.frames);
    if (right) look = await this.study((found = right), img, clock);
    const { warp, amplitude, frames } = look;
    if (!this.settle(found, warp, frames, wasLocked)) return nothing;
    report.locked = true;
    report.view = this.share.view;
    report.pitch = this.cameraPitch(found);
    report.frames = frames!.filter((f) => f >= 0);
    const done = this.decode(found.grid, amplitude, frames!, report);
    clock('submit');
    return { report: done };
  }

  /** Straightens the picture, learns the channel, and reads which frames it shows. */
  private async study(
    found: Lock,
    img: LumaImage,
    clock: (name: string) => void,
  ): Promise<{ warp: Warp; amplitude: Float32Array; frames: number[] | null }> {
    const { grid } = found;
    const { layout } = grid;
    // The first look at a picture needs a wider search, and one without corners a finer one: they stay
    // on the processor.
    const here = found.fresh || found.loose || found.seen.filter(Boolean).length < 3;
    const warp = here ? this.straighten(found) : this.warpOf(found)!;
    this.look(grid, warp);
    clock('warp');
    const picks = this.picksFor(grid);
    const seen = here ? undefined : found.seen;
    await this.gpu.straighten(
      img,
      warp,
      layout,
      picks.modules,
      this.share.active,
      seen,
      (samples) => this.k.f32(picks.from.planes, samples.length).set(samples),
    );
    clock('straighten');
    const amplitude = this.adapt(found, picks.from);
    clock('learn');
    const { k } = this;
    k.fn.equalizeAt(
      picks.from.planes,
      picks.from.pw,
      picks.from.ph,
      picks.headerAt,
      picks.modules.length - picks.pilots,
      grid.taps,
      picks.header,
    );
    const soft = k.f32(picks.header, picks.modules.length - picks.pilots);
    const frames = this.readHeaders(grid, amplitude, (h, i) => soft[h * CELL_DATA.length + i]);
    clock('header');
    return { warp, amplitude, frames };
  }

  private picksFor(grid: Grid): Picks {
    const { layout, which } = grid;
    let picks = this.picks.get(layout);
    if (!picks) {
      const { k } = this;
      const pw = layout.width + 4;
      const pilots = which.length;
      const n = pilots + layout.headerCells.length * CELL_DATA.length;
      const modules = new Uint32Array(n);
      modules.set(k.i32(grid.at, pilots));
      layout.headerCells.forEach((cell, h) =>
        CELL_DATA.forEach((o, i) => {
          modules[pilots + h * CELL_DATA.length + i] =
            originOf(layout, cell) + (o >> 4) * pw + (o & 15);
        }),
      );
      const at = k.alloc(n * 4);
      k.i32(at, n).set(Int32Array.from({ length: n }, (_, i) => 3 * n + 3 * i + 1));
      picks = {
        modules,
        pilots,
        from: { planes: k.alloc(n * 36 * 4), pw: 3 * n, ph: 3, at },
        headerAt: at + pilots * 4,
        header: k.alloc((n - pilots) * 4),
      };
      this.picks.set(layout, picks);
    }
    return picks;
  }

  /** A place for a block's weak evidence. The one unused for longest makes room if need be. */
  private partialFor(key: number): number {
    let at = this.partialOf.get(key);
    if (at !== undefined) this.partialOf.delete(key);
    else at = this.freePartials.pop();
    if (at === undefined) {
      const [oldest, place] = this.partialOf.entries().next().value!;
      this.partialOf.delete(oldest);
      at = place;
    }
    this.partialOf.set(key, at);
    return at;
  }

  private release(key: number): void {
    const at = this.partialOf.get(key);
    if (at === undefined) return;
    this.partialOf.delete(key);
    this.freePartials.push(at);
  }

  override markDone(generation: number, id: number): void {
    super.markDone(generation, id);
    this.release(generation * 256 + id);
  }

  private async decode(
    grid: Grid,
    amplitude: Float32Array,
    frames: number[],
    report: CaptureReport,
  ): Promise<CaptureReport> {
    const { layout } = grid;
    const { slots } = layout;
    const cells = layout.cols * layout.rows;
    const header = this.header!;
    const { transfer, plan } = this;
    const depth = header.depth as 1 | 2;
    const bySlot = new Float32Array(slots * PHASES * CELLS_PER_SLOT);
    const noise = new Float32Array(slots);
    const clean: [number, number][] = [];
    const tasks: Task[] = [];
    // Reading order. The strongest frame first; then what it covers, now that it can be taken away; then
    // the strongest again, in case only the other one was readable. In grey mode each read is its first
    // codeword, its second, and the first again with help from the second. The chip skips any repeat
    // that could learn nothing new.
    const steps: number[][] = Array.from({ length: depth === 1 ? 3 : 9 }, () => []);
    let signal = 0;

    const { slots: inView, active } = this.share;
    for (const slot of inView) {
      const strength = [0, 0, 0, 0];
      let single = depth === 2 && clean.length < CLEAN_SLOTS;
      let shows = 0,
        whole = true;
      for (let c = 0; c < CELLS_PER_SLOT; c++) {
        const cell = layout.slotCells[slot * CELLS_PER_SLOT + c];
        let best = 0,
          visible = 0;
        for (let p = 0; p < PHASES; p++) {
          const a = amplitude[p * cells + cell];
          bySlot[(slot * PHASES + p) * CELLS_PER_SLOT + c] = a;
          strength[p] += a / CELLS_PER_SLOT;
          signal += (a * a) / CELLS_PER_SLOT;
          if (a > 0) visible++;
          if (a > amplitude[best * cells + cell]) best = p;
        }
        if (!active[cell]) whole = false;
        if (c === 0) shows = best;
        if (visible !== 1 || best !== shows || amplitude[best * cells + cell] < 0.6) single = false;
      }
      if (depth === 2 || !whole) noise[slot] = this.pilotNoise(grid, amplitude, slot);
      if (single) clean.push([slot, shows]);

      const [p, q] = [0, 1, 2, 3]
        .filter((f) => frames[f] >= 0 && strength[f] > (depth === 1 ? 0.05 : 0.2))
        .sort((a, b) => strength[b] - strength[a]);
      const add = (wanted: number, other: number, layer: number, at: number[]): void => {
        const frame = frames[wanted];
        const block = slot + layer * slots;
        const { generation, id } = plan!.locate(sequenceFor(frame, block, slots * depth));
        const key = generation * 256 + id;
        if (this.done.has(key)) return;
        for (const s of at) steps[s].push(tasks.length);
        tasks.push({
          slot,
          layer,
          wanted,
          other,
          frame,
          otherFrame: other < 0 ? 0 : frames[other],
          partial: this.partialFor(key),
          key,
          strength: strength[wanted],
          block,
          generation,
          id,
        });
      };
      if (p === undefined) continue;
      const mixed = q !== undefined;
      if (depth === 1) {
        add(p, q ?? -1, 0, mixed ? [0, 2] : [0]);
        if (mixed) add(q, p, 0, [1]);
      } else {
        add(p, q ?? -1, 0, mixed ? [0, 2, 6, 8] : [0, 2]);
        add(p, q ?? -1, 1, mixed ? [1, 7] : [1]);
        if (mixed) {
          add(q, p, 0, [3, 5]);
          add(q, p, 1, [4]);
        }
      }
    }
    if (depth === 2 && this.greyOn !== layout) {
      this.gpu.setGrey([-1, -1 / 3, 1 / 3, 1], [1, 1, 1, 1]);
      this.greyOn = layout;
      this.greyKnown = false;
    }
    const answer = this.gpu.decode({
      depth,
      rate: header.rate,
      taps: this.k.f32(grid.taps, 37),
      amplitude: bySlot,
      noise,
      clean,
      greyRounds: this.greyKnown ? 2 : 3,
      jobs: tasks,
      steps,
    });
    this.greyKnown ||= clean.length > 0;

    const { results, noise: measured } = await answer;
    report.snr =
      10 *
      Math.log10(
        signal /
          Math.max(
            1e-9,
            inView.reduce((s, slot) => s + measured[slot], 0),
          ),
      );
    if (transfer !== this.transfer) return report;
    results.forEach((r, i) => this.collect(tasks[i], r, header, report));
    this.judge(report);
    return report;
  }

  private collect(task: Task, r: JobResult, header: FrameHeader, report: CaptureReport): void {
    report.tried += r.tries;
    if (!(r.status & 1) || this.done.has(task.key)) return;
    const infoBytes = ((COLS - RATES[header.rate].rows) * Z) >> 3;
    const { generation, id, key } = task;
    if (!this.verify(r.bits.subarray(0, infoBytes), header, generation, id, key, report)) {
      this.gpu.retract(task.frame, task.block, header.depth);
      return;
    }
    this.release(key);
    report.decoded++;
    if (r.status & 2) report.combined++;
    if (task.strength < 0.45) report.unmixed++;
  }
}
