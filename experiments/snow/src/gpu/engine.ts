import type { Warp } from '../geometry.ts';
import {
  CELL,
  CELL_DATA,
  CELLS_PER_SLOT,
  PHASES,
  PILOT_OFFSETS,
  pilotOf,
  type Layout,
} from '../layout.ts';
import { LDPC_SHIFTS } from '../ldpc-tables.ts';
import { N } from '../ldpc.ts';
import { MAX_PARTIALS, PAD } from '../front-end.ts';
import * as wgsl from './shaders.ts';

const { BLOCK_WORDS, CODE_VECTORS, JOB_WORDS, PARTIAL_WORDS, PATCH_WORDS, RING, STATE_HEAD } = wgsl;

/** Blocks whose weak evidence is kept, 8 KB each. */
export const PARTIALS = MAX_PARTIALS / 2;
/** Slots used to measure the greys. */
export const CLEAN_SLOTS = 12;
/** Each slot can be wanted in two frames, and in grey mode carries two blocks. */
const JOBS_PER_SLOT = 4;
/** Reads of a slot, in order; see `STEPS` in receiver.ts. */
const MAX_STEPS = 9;
const UNIFORM_STRIDE = 256;

// TypeScript's DOM library has the WebGPU interfaces, but not these constants.
declare const GPUBufferUsage: Record<
  'MAP_READ' | 'COPY_SRC' | 'COPY_DST' | 'UNIFORM' | 'STORAGE',
  number
>;
declare const GPUTextureUsage: Record<'COPY_DST' | 'TEXTURE_BINDING' | 'STORAGE_BINDING', number>;
declare const GPUMapMode: Record<'READ', number>;
declare const GPUShaderStage: Record<'COMPUTE', number>;

type Pass = keyof typeof SOURCES;
const SOURCES = {
  linearize: wgsl.LINEARIZE,
  probe: wgsl.PROBE,
  probeFine: wgsl.PROBE,
  fit: wgsl.FIT,
  rectify: wgsl.RECTIFY,
  cellStats: wgsl.CELL_STATS,
  lighting: wgsl.LIGHTING,
  normalize: wgsl.NORMALIZE,
  pick: wgsl.PICK,
  equalize: wgsl.EQUALIZE,
  greyStats: wgsl.GREY_STATS,
  greyLevels: wgsl.GREY_LEVELS,
  decode: wgsl.DECODE,
};

/** The two sweeps of the pilot search: positions tried each way, and modules between them. */
const CONSTANTS: Partial<Record<Pass, Record<string, number>>> = {
  probe: { side: 7, stride: 0.3 },
  probeFine: { side: 5, stride: 0.2 },
};
/** Cells on a side of a patch of pilots. */
const PATCH = 4;

export interface Job {
  slot: number;
  layer: number;
  wanted: number;
  /** Phase shining through, or -1. */
  other: number;
  frame: number;
  otherFrame: number;
  /** Where weak evidence about this block is kept. */
  partial: number;
  key: number;
}

export interface JobResult {
  /** Bit 0: decoded. Bit 1: with help from an earlier look. Bit 2: known from an earlier capture. */
  status: number;
  tries: number;
  /** Iterations the decoder took, or 0. */
  rounds: number;
  /** Decoded bits, most significant first. */
  bits: Uint8Array;
}

export interface DecodeRequest {
  depth: 1 | 2;
  rate: number;
  /** Equalizer: nine taps for each of the four planes, then the bias. */
  taps: Float32Array;
  /** Strength of each phase in each cell of each slot: [slot][phase][cell]. */
  amplitude: Float32Array;
  /** Noise per slot, for grey mode. */
  noise: Float32Array;
  /** Slots that show a single frame, with the phase that shows. */
  clean: [number, number][];
  greyRounds: number;
  jobs: Job[];
  /** Job numbers to run, one list after the other. */
  steps: number[][];
}

/** Everything that depends on the grid size. */
interface Board {
  layout: Layout;
  pw: number;
  ph: number;
  count: number;
  setupWords: { noise: number; clean: number; order: number; total: number };
  buffers: Record<
    | 'planes'
    | 'patches'
    | 'shifts'
    | 'stats'
    | 'hasPilots'
    | 'lighting'
    | 'picks'
    | 'picked'
    | 'places'
    | 'setup'
    | 'values'
    | 'state'
    | 'jobs'
    | 'known'
    | 'bits',
    GPUBuffer
  >;
  groups: Partial<Record<Pass, GPUBindGroup>>;
}

/** Runs the receiver's heavy steps on the graphics chip. Knows nothing about files or frames. */
export class SnowGpu {
  /** Says why, if the chip stops working: a driver reset, no memory left. */
  readonly failed: Promise<string>;
  private readonly device: GPUDevice;
  private readonly pipelines: Record<Pass, GPUComputePipeline>;
  private photo: GPUTexture | undefined;
  private light: GPUTexture | undefined;
  private readonly camera: GPUBuffer;
  private readonly bend: GPUBuffer;
  private readonly tune: GPUBuffer;
  private readonly code: GPUBuffer;
  private readonly stepStarts: GPUBuffer;
  private readonly partials: GPUBuffer;
  private readonly greyStats: GPUBuffer;
  private board: Board | undefined;
  private spareReaders: GPUBuffer[] = [];
  private rate = -1;

  private constructor(device: GPUDevice, pipelines: Record<Pass, GPUComputePipeline>) {
    this.device = device;
    this.failed = new Promise((resolve) => {
      device.onuncapturederror = ({ error }) => resolve(error.message);
      void device.lost.then(({ reason, message }) => reason !== 'destroyed' && resolve(message));
    });
    this.pipelines = pipelines;
    const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    const store = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    this.camera = device.createBuffer({ size: 32 + 48 + 16, usage: uniform });
    this.bend = device.createBuffer({ size: 80, usage: store | GPUBufferUsage.COPY_SRC });
    this.tune = device.createBuffer({ size: 9 * 16 + 32, usage: uniform });
    this.code = device.createBuffer({ size: CODE_VECTORS * 16, usage: uniform });
    this.stepStarts = device.createBuffer({ size: MAX_STEPS * UNIFORM_STRIDE, usage: uniform });
    this.partials = device.createBuffer({ size: PARTIALS * PARTIAL_WORDS * 4, usage: store });
    this.greyStats = device.createBuffer({ size: CLEAN_SLOTS * 64, usage: store });
  }

  /** Compiles everything. Rejects where there is no usable WebGPU. */
  static async create(gpu: GPU | undefined = globalThis.navigator?.gpu): Promise<SnowGpu> {
    if (!gpu) throw new Error('This browser has no WebGPU.');
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('This browser offers no graphics chip.');
    const device = await adapter.requestDevice();
    const entries = await Promise.all(
      (Object.keys(SOURCES) as Pass[]).map(async (label) => {
        const module = device.createShaderModule({ label, code: SOURCES[label] });
        const layout = label === 'decode' ? decodeLayout(device) : 'auto';
        const compute = { module, entryPoint: 'main', constants: CONSTANTS[label] };
        return [
          label,
          await device.createComputePipelineAsync({ label, layout, compute }),
        ] as const;
      }),
    );
    return new SnowGpu(device, Object.fromEntries(entries) as Record<Pass, GPUComputePipeline>);
  }

  destroy(): void {
    this.device.destroy();
  }

  /** Forgets decoded frames and weak evidence, for a new transfer. */
  forget(): void {
    const encoder = this.device.createCommandEncoder();
    encoder.clearBuffer(this.partials);
    if (this.board) encoder.clearBuffer(this.board.buffers.known);
    this.device.queue.submit([encoder.finish()]);
  }

  /** Takes back a block that turned out to be wrong, although every parity check held. */
  retract(frame: number, block: number, depth: number): void {
    const { buffers, layout } = this.board!;
    const at = (frame % RING) * layout.slots * depth + block;
    this.device.queue.writeBuffer(buffers.known, at * 4, new Uint32Array(1));
  }

  setGrey(levels: number[], spread: number[]): void {
    this.device.queue.writeBuffer(
      this.board!.buffers.state,
      0,
      Float32Array.from([...levels, ...spread]),
    );
  }

  private photoOf(width: number, height: number): GPUTexture {
    if (this.photo?.width === width && this.photo.height === height) return this.photo;
    this.photo?.destroy();
    this.light?.destroy();
    this.photo = this.device.createTexture({
      size: [width, height],
      format: 'r8uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.light = this.device.createTexture({
      size: [width, height],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    if (this.board) this.board.groups = {};
    return this.photo;
  }

  /** Prepares for a grid size, with the modules `picks` to be handed back from every capture. */
  private boardFor(layout: Layout, picks: Uint32Array): Board {
    if (this.board?.layout === layout) return this.board;
    const { device } = this;
    for (const b of Object.values(this.board?.buffers ?? {})) b.destroy();
    const pw = layout.width + 2 * PAD,
      ph = layout.height + 2 * PAD,
      { slots } = layout,
      cells = layout.cols * layout.rows,
      jobs = slots * JOBS_PER_SLOT;
    const S = GPUBufferUsage.STORAGE,
      from = GPUBufferUsage.COPY_SRC,
      to = GPUBufferUsage.COPY_DST;
    const buffer = (words: number, usage: number, data?: Uint32Array): GPUBuffer => {
      const b = device.createBuffer({ size: words * 4, usage });
      if (data) device.queue.writeBuffer(b, 0, data as Uint32Array<ArrayBuffer>);
      return b;
    };
    const places = new Uint32Array(CELL_DATA.length + slots * CELLS_PER_SLOT);
    CELL_DATA.forEach((o, i) => (places[i] = (o >> 4) * pw + (o & 15)));
    for (let i = 0; i < slots * CELLS_PER_SLOT; i++)
      places[CELL_DATA.length + i] = originOf(layout, layout.slotCells[i]);
    const patches = patchesOf(layout);
    const noise = slots * CELLS_PER_SLOT * PHASES,
      clean = noise + slots,
      order = clean + 2 * CLEAN_SLOTS,
      total = order + slots * MAX_STEPS;
    this.board = {
      layout,
      pw,
      ph,
      count: picks.length,
      setupWords: { noise, clean, order, total },
      buffers: {
        planes: buffer(pw * ph * 4, S),
        patches: buffer(patches.length, S | to, patches),
        shifts: buffer((patches.length / PATCH_WORDS) * 4, S),
        stats: buffer(cells * 2, S),
        hasPilots: buffer(cells, S | to, Uint32Array.from(layout.hasPilots)),
        lighting: buffer(cells * 2, S),
        picks: buffer(picks.length, S | to, picks),
        picked: buffer(picks.length * 36, S | from),
        places: buffer(places.length, S | to, places),
        setup: buffer(total, S | to),
        values: buffer(slots * N, S),
        state: buffer(STATE_HEAD + slots, S | from | to),
        jobs: buffer(jobs * JOB_WORDS, S | from | to),
        known: buffer(RING * slots * 2 * (1 + BLOCK_WORDS), S | to),
        bits: buffer(jobs * BLOCK_WORDS, S | from),
      },
      groups: {},
    };
    return this.board;
  }

  private group(board: Board, pass: Pass): GPUBindGroup {
    const hit = board.groups[pass];
    if (hit) return hit;
    const { planes, stats, hasPilots, lighting, picks, picked, places } = board.buffers;
    const { setup, values, state, jobs, known, bits } = board.buffers;
    const { patches, shifts } = board.buffers;
    const { camera, tune, bend } = this;
    const view = (t: GPUTexture): GPUTextureView => t.createView();
    const wanted: Record<Pass, () => (GPUBuffer | GPUTextureView | GPUBufferBinding)[]> = {
      linearize: () => [view(this.photo!), view(this.light!)],
      probe: () => [camera, view(this.light!), bend, patches, shifts],
      probeFine: () => [camera, view(this.light!), bend, patches, shifts],
      fit: () => [camera, patches, shifts, bend],
      rectify: () => [camera, view(this.light!), bend, planes],
      cellStats: () => [camera, planes, stats],
      lighting: () => [camera, stats, hasPilots, lighting],
      normalize: () => [camera, lighting, planes],
      pick: () => [camera, planes, picks, picked],
      equalize: () => [tune, planes, places, setup, values, state],
      greyStats: () => [tune, values, setup, state, this.greyStats],
      greyLevels: () => [this.greyStats, state],
      decode: () => [
        tune,
        values,
        setup,
        state,
        jobs,
        known,
        this.partials,
        bits,
        { buffer: this.stepStarts, size: 16 },
        this.code,
      ],
    };
    return (board.groups[pass] = this.device.createBindGroup({
      layout: this.pipelines[pass].getBindGroupLayout(0),
      entries: wanted[pass]().map((r, binding) => ({
        binding,
        resource: r instanceof GPUBuffer ? { buffer: r } : r,
      })),
    }));
  }

  /** Buffers for results come back into use once read. */
  private reader(bytes: number): GPUBuffer {
    const i = this.spareReaders.findIndex((b) => b.size >= bytes && b.size <= bytes * 4);
    if (i >= 0) return this.spareReaders.splice(i, 1)[0];
    return this.device.createBuffer({
      size: Math.ceil(bytes / 65536) * 65536,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
  }
  private async readBack<T>(b: GPUBuffer, bytes: number, use: (a: ArrayBuffer) => T): Promise<T> {
    await b.mapAsync(GPUMapMode.READ, 0, bytes);
    const result = use(b.getMappedRange(0, bytes));
    b.unmap();
    if (this.spareReaders.length < 8) this.spareReaders.push(b);
    else b.destroy();
    return result;
  }

  /**
   * Straightens a photo and hands back the samples around the modules `picks`:
   * four planes of 3 x 3 modules each, side by side (see `Samples`). First
   * corrects the bend of `warp` by the pilots, unless `seen` is left out;
   * otherwise it says which corner rings are in view. `active` marks the cells
   * with pilots in view.
   */
  straighten<T>(
    photo: { data: Uint8Array; width: number; height: number },
    warp: Warp,
    layout: Layout,
    picks: Uint32Array,
    active: Uint8Array,
    seen: boolean[] | undefined,
    use: (samples: Float32Array) => T,
  ): Promise<T> {
    const { device, pipelines } = this;
    const { width, height } = photo;
    device.queue.writeTexture(
      { texture: this.photoOf(width, height) },
      photo.data as Uint8Array<ArrayBuffer>,
      { bytesPerRow: width },
      [width, height],
    );
    const board = this.boardFor(layout, picks);
    const cam = new ArrayBuffer(this.camera.size);
    const { pw, ph, count } = board;
    new Uint32Array(cam, 0, 8).set([
      width,
      height,
      pw,
      ph,
      layout.cols,
      layout.rows,
      count,
      seen?.reduce((bits, on, i) => bits | (+on << i), 0) ?? 0,
    ]);
    const h = new Float32Array(cam, 32, 12);
    for (let i = 0; i < 9; i++) h[Math.floor(i / 3) * 4 + (i % 3)] = warp.h[i];
    new Float32Array(cam, 80, 4).set(warp.window);
    device.queue.writeBuffer(this.camera, 0, cam);
    device.queue.writeBuffer(this.bend, 0, Float32Array.from(warp.bend));
    device.queue.writeBuffer(board.buffers.hasPilots, 0, Uint32Array.from(active));

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    const run = (name: Pass, x: number, y = 1): void => {
      pass.setPipeline(pipelines[name]);
      pass.setBindGroup(0, this.group(board, name));
      pass.dispatchWorkgroups(x, y);
    };
    const cells = Math.ceil((layout.cols * layout.rows) / 64);
    run('linearize', Math.ceil(width / 8), Math.ceil(height / 8));
    if (seen) {
      const patches = board.buffers.shifts.size / 16;
      run('probe', patches);
      run('fit', 1);
      run('probeFine', patches);
      run('fit', 1);
    }
    run('rectify', Math.ceil(pw / 8), Math.ceil(ph / 8));
    run('cellStats', cells);
    run('lighting', cells);
    run('normalize', Math.ceil(pw / 8), Math.ceil(ph / 8));
    run('pick', Math.ceil(count / 64));
    pass.end();
    const bytes = count * 36 * 4;
    const reader = this.reader(80 + bytes);
    encoder.copyBufferToBuffer(this.bend, 0, reader, 0, 80);
    encoder.copyBufferToBuffer(board.buffers.picked, 0, reader, 80, bytes);
    device.queue.submit([encoder.finish()]);
    return this.readBack(reader, 80 + bytes, (a) => {
      warp.bend.set(new Float32Array(a, 0, 20));
      return use(new Float32Array(a, 80));
    });
  }

  /** Reads the blocks of the photo straightened last. */
  decode(request: DecodeRequest): Promise<{ results: JobResult[]; noise: Float32Array }> {
    const { device, pipelines } = this;
    const board = this.board!;
    const { slots } = board.layout;
    const { depth, taps, jobs, steps, clean, rate } = request;
    if (rate !== this.rate) {
      this.rate = rate;
      device.queue.writeBuffer(this.code, 0, codeTable(rate));
    }
    const tune = new ArrayBuffer(this.tune.size);
    const t = new Float32Array(tune);
    for (let k = 0; k < 4; k++) for (let i = 0; i < 9; i++) t[i * 4 + k] = taps[k * 9 + i];
    t[36] = taps[36];
    const w = board.setupWords;
    new Uint32Array(tune).set(
      [depth, slots, board.pw, LDPC_SHIFTS[rate].length, w.noise, w.clean, w.order],
      37,
    );
    device.queue.writeBuffer(this.tune, 0, tune);

    const setup = new Uint32Array(w.total);
    const setupF = new Float32Array(setup.buffer);
    setupF.set(request.amplitude, 0);
    setupF.set(request.noise, w.noise);
    clean.forEach((c, i) => setup.set(c, w.clean + i * 2));
    const starts = new Uint32Array((MAX_STEPS * UNIFORM_STRIDE) / 4);
    let at = 0;
    steps.forEach((step, i) => {
      starts[(i * UNIFORM_STRIDE) / 4] = at;
      setup.set(step, w.order + at);
      at += step.length;
    });
    device.queue.writeBuffer(board.buffers.setup, 0, setup, 0, w.order + at);
    device.queue.writeBuffer(this.stepStarts, 0, starts);
    const table = new Uint32Array(jobs.length * JOB_WORDS);
    jobs.forEach((j, i) =>
      table.set(
        [
          j.slot,
          j.layer,
          j.wanted,
          j.other < 0 ? PHASES : j.other,
          j.frame,
          j.otherFrame,
          j.partial,
          j.key,
        ],
        i * JOB_WORDS,
      ),
    );
    if (jobs.length > 0) device.queue.writeBuffer(board.buffers.jobs, 0, table);

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipelines.equalize);
    pass.setBindGroup(0, this.group(board, 'equalize'));
    pass.dispatchWorkgroups(slots);
    if (clean.length > 0) {
      for (let i = 0; i < request.greyRounds; i++) {
        pass.setPipeline(pipelines.greyStats);
        pass.setBindGroup(0, this.group(board, 'greyStats'));
        pass.dispatchWorkgroups(clean.length);
        pass.setPipeline(pipelines.greyLevels);
        pass.setBindGroup(0, this.group(board, 'greyLevels'));
        pass.dispatchWorkgroups(1);
      }
    }
    pass.setPipeline(pipelines.decode);
    steps.forEach((step, i) => {
      if (step.length === 0) return;
      pass.setBindGroup(0, this.group(board, 'decode'), [i * UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(step.length);
    });
    pass.end();
    const stateBytes = (STATE_HEAD + slots) * 4,
      jobBytes = jobs.length * JOB_WORDS * 4,
      bitBytes = jobs.length * BLOCK_WORDS * 4,
      bytes = stateBytes + jobBytes + bitBytes;
    const reader = this.reader(bytes);
    encoder.copyBufferToBuffer(board.buffers.state, 0, reader, 0, stateBytes);
    if (jobs.length > 0) {
      encoder.copyBufferToBuffer(board.buffers.jobs, 0, reader, stateBytes, jobBytes);
      encoder.copyBufferToBuffer(board.buffers.bits, 0, reader, stateBytes + jobBytes, bitBytes);
    }
    device.queue.submit([encoder.finish()]);
    return this.readBack(reader, bytes, (a) => {
      const state = new Float32Array(a, 0, STATE_HEAD + slots);
      const out = new Uint32Array(a, stateBytes, jobs.length * JOB_WORDS);
      const bits = new Uint8Array(a, stateBytes + jobBytes, bitBytes).slice();
      return {
        noise: state.slice(STATE_HEAD),
        grey: state.slice(0, STATE_HEAD),
        results: jobs.map((_, i) => ({
          status: out[i * JOB_WORDS + 9],
          tries: out[i * JOB_WORDS + 10],
          rounds: out[i * JOB_WORDS + 11],
          bits: bits.subarray(i * BLOCK_WORDS * 4, (i + 1) * BLOCK_WORDS * 4),
        })),
      };
    });
  }
}

/** Position of a cell's first module in the planes. */
export function originOf(layout: Layout, cell: number): number {
  const pw = layout.width + 2 * PAD;
  return (Math.floor(cell / layout.cols) * CELL + PAD) * pw + (cell % layout.cols) * CELL + PAD;
}

/** The pilots in blocks of cells, as the probe shader wants them. Leaves out blocks with too few. */
function patchesOf(layout: Layout): Uint32Array {
  const { cols, rows, width, height, hasPilots } = layout;
  const out: number[] = [];
  for (let by = 0; by < rows; by += PATCH) {
    for (let bx = 0; bx < cols; bx += PATCH) {
      const centre = [by, bx].map((b, i) => Math.min(i ? width : height, (b + PATCH / 2) * CELL));
      const words: number[] = [];
      for (let cy = by; cy < Math.min(rows, by + PATCH); cy++) {
        for (let cx = bx; cx < Math.min(cols, bx + PATCH); cx++) {
          const cell = cy * cols + cx;
          if (!hasPilots[cell]) continue;
          PILOT_OFFSETS.forEach(([x, y], p) => {
            let word = (cx * CELL + x) | ((cy * CELL + y) << 14);
            for (let f = 0; f < PHASES; f++) word |= pilotOf(cols, cell, p, f) << (28 + f);
            words.push(word >>> 0);
          });
        }
      }
      if (words.length < 24) continue;
      const patch = new Array<number>(PATCH_WORDS).fill(0);
      out.push(
        ...[words.length, centre[1] | (centre[0] << 14), ...words, ...patch].slice(0, PATCH_WORDS),
      );
    }
  }
  return Uint32Array.from(out);
}

function codeTable(rate: number): Uint32Array<ArrayBuffer> {
  const table = new Uint32Array(CODE_VECTORS * 4);
  let edge = 0;
  LDPC_SHIFTS[rate].forEach((row, l) => {
    const cols = [...row.keys()].filter((c) => row[c] >= 0);
    table.set([cols.length, edge], l * 2);
    for (const c of cols) table.set([c, row[c]], 24 + 2 * edge++);
  });
  return table;
}

/** Spelled out because one of its bindings moves between dispatches. */
function decodeLayout(device: GPUDevice): GPUPipelineLayout {
  const types: GPUBufferBindingType[] = [
    'uniform',
    'read-only-storage',
    'read-only-storage',
    'read-only-storage',
    'storage',
    'storage',
    'storage',
    'storage',
    'uniform',
    'uniform',
  ];
  const group = device.createBindGroupLayout({
    entries: types.map((type, binding) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type, hasDynamicOffset: binding === 8 },
    })),
  });
  return device.createPipelineLayout({ bindGroupLayouts: [group] });
}
