import { Channel, PRESETS, type ChannelOptions, type Luma } from '../sim/channel.ts';
import { SnowAssembler } from '../src/assembler.ts';
import { SnowEncoder } from '../src/encoder.ts';
import type { CaptureReport } from '../src/front-end.ts';
import { SnowGpu } from '../src/gpu/engine.ts';
import { SnowGpuReceiver } from '../src/gpu/receiver.ts';
import { MARGIN } from '../src/layout.ts';
import { xorshift32 } from '../src/prng.ts';
import { SnowReceiver } from '../src/receiver.ts';

/*
 * The checks of link.test.ts for the receiver on the graphics chip. They need a
 * browser with WebGPU: run them with tools/check-gpu.mjs.
 */

interface Link {
  bytes: number;
  cols?: number;
  rows?: number;
  depth?: 1 | 2;
  camera?: Partial<ChannelOptions>;
  spoil?: (shot: Luma, k: number) => void;
}

interface Tally {
  captures: number;
  /** Blocks decoded by the processor's receiver from the same captures. */
  cpu: number;
  gpu: number;
}

const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** Sends a file, two captures at a time as a live receiver would. */
async function send(receiver: SnowGpuReceiver, link: Link): Promise<Tally> {
  const { bytes, cols = 16, rows = 9, depth = 1, camera, spoil } = link;
  const next = xorshift32(bytes + depth);
  const file = Uint8Array.from({ length: bytes }, () => next() >>> 11);
  const encoder = new SnowEncoder(file, { cols, rows, depth });
  const { width, height } = encoder.layout;
  const channel = new Channel({ width: 960, height: 540, ...camera });
  const assembler = new SnowAssembler();
  const twin = new SnowReceiver();
  const tally: Tally = { captures: 0, cpu: 0, gpu: 0 };
  const waiting: Promise<CaptureReport>[] = [];
  const collect = async (): Promise<void> => {
    const { symbols } = await waiting.shift()!;
    tally.gpu += symbols.length;
    for (const s of symbols) if (assembler.add(s)) receiver.markDone(s.generation, s.id);
  };
  for (; tally.captures < 24 && !assembler.complete; tally.captures++) {
    const shot = channel.capture(tally.captures, (n) => ({
      grid: encoder.frame(n),
      width,
      height,
      margin: MARGIN,
    }));
    spoil?.(shot, tally.captures);
    tally.cpu += twin.process(shot).symbols.length;
    waiting.push(receiver.read(shot));
    if (waiting.length === 2) await collect();
  }
  while (waiting.length > 0) await collect();
  if (!assembler.complete)
    throw new Error(`only ${Math.round(100 * assembler.progress)}% in ${tally.captures} captures`);
  if (!same(assembler.result(), file)) throw new Error('the file arrived changed');
  return tally;
}

const LINKS: Record<string, Link> = {
  'black and white': { bytes: 15_000 },
  'four greys': { bytes: 30_000, depth: 2 },
  'poor conditions': { bytes: 24_000, cols: 13, rows: 8, camera: PRESETS.hard },
  'frames mixed by a slow camera': { bytes: 40_000, camera: { displayFps: 60, cameraFps: 29 } },
  'a barrel lens': { bytes: 6_000, camera: { lens: 0.03 } },
  'a pincushion lens': { bytes: 6_000, camera: { lens: -0.02 } },
  'large dots': { bytes: 6_000, cols: 10, rows: 8, camera: { width: 1920, height: 1080 } },
  'a close-up': {
    bytes: 12_000,
    cols: 24,
    rows: 14,
    camera: { width: 1280, height: 720, fill: 1.4 },
  },
  'a close-up on its side, in greys': {
    bytes: 12_000,
    cols: 20,
    rows: 16,
    depth: 2,
    camera: { width: 1280, height: 720, fill: 1.3, tilt: 90 },
  },
  'a covered corner': {
    bytes: 15_000,
    spoil: ({ data, width, height }, k) => {
      if (k < 2) return;
      for (let y = Math.floor(height * 0.6); y < height; y++)
        data.fill(90, y * width, y * width + width * 0.3);
    },
  },
};

async function matches(gpu: SnowGpu, link: Link): Promise<Tally> {
  const receiver = new SnowGpuReceiver(gpu);
  const tally = await send(receiver, link);
  // A different rounding here and there may tip a hopeless block either way, but no more than that.
  if (tally.gpu < 0.97 * tally.cpu)
    throw new Error(`read ${tally.gpu} blocks, the processor ${tally.cpu}`);
  return tally;
}

/** One receiver, while the sender and the lens change. */
async function startsOver(gpu: SnowGpu): Promise<void> {
  const receiver = new SnowGpuReceiver(gpu);
  for (const link of [
    { bytes: 6_000, camera: { lens: 0.03 } },
    { bytes: 6_000, camera: { lens: -0.02 } },
    { bytes: 12_000, cols: 13, rows: 8, depth: 2 },
    { bytes: 6_000 },
  ] satisfies Link[]) {
    const { captures } = await send(receiver, link);
    if (captures > 13) throw new Error(`took ${captures} captures`);
  }
}

async function findsNothing(gpu: SnowGpu): Promise<void> {
  const receiver = new SnowGpuReceiver(gpu);
  const next = xorshift32(5);
  for (const pixel of [() => 128, () => next() >>> 24, () => (next() >>> 31) * 255]) {
    const data = Uint8Array.from({ length: 640 * 360 }, pixel);
    const report = await receiver.read({ data, width: 640, height: 360 });
    if (report.locked || report.symbols.length > 0) throw new Error('saw a sender in noise');
  }
}

export async function run(log: (line: string) => void): Promise<boolean> {
  const gpu = await SnowGpu.create();
  let ok = true;
  const attempt = async (name: string, what: () => Promise<Tally | void>): Promise<void> => {
    try {
      const t = await what();
      log(
        `ok    ${name}${t ? `: ${t.captures} captures, blocks ${t.gpu} (processor ${t.cpu})` : ''}`,
      );
    } catch (e) {
      ok = false;
      log(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  for (const [name, link] of Object.entries(LINKS)) await attempt(name, () => matches(gpu, link));
  await attempt('a sender and a lens that change', () => startsOver(gpu));
  await attempt('no sender', () => findsNothing(gpu));
  gpu.destroy();
  return ok;
}
