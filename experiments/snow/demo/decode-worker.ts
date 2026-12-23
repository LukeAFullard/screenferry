import { SnowGpuReceiver } from '../src/gpu/receiver.ts';
import { SnowReceiver, type CaptureReport, type LumaImage } from '../src/receiver.ts';

export type DecodeRequest =
  /** Read a share of every image on the processor, or all of it on the graphics chip. */
  | { start: { part: number; parts: number; patient?: boolean } | 'gpu' }
  | { image: LumaImage }
  /** Blocks other workers (or the outer code) already have. */
  | { done: { generation: number; id: number }[] };
export type DecodeReply = (CaptureReport & { ms: number }) | { ready: true } | { failed: string };

let receiver: SnowReceiver | SnowGpuReceiver;
let finished = 0;

const reply = (message: DecodeReply): void => self.postMessage(message);
const fail = (e: unknown): void => reply({ failed: e instanceof Error ? e.message : String(e) });

async function startGpu(): Promise<void> {
  const gpu = await SnowGpuReceiver.create();
  void gpu.failed.then(fail);
  receiver = gpu;
  reply({ ready: true });
}

async function read(image: LumaImage): Promise<void> {
  const started = performance.now();
  const report =
    receiver instanceof SnowReceiver ? receiver.process(image) : await receiver.read(image);
  // Images overlap on the graphics chip. What counts is how much later each one finishes.
  const ms = performance.now() - Math.max(started, finished);
  finished = performance.now();
  reply({ ...report, ms });
}

self.onmessage = ({ data }: MessageEvent<DecodeRequest>) => {
  if ('start' in data) {
    if (data.start === 'gpu') startGpu().catch(fail);
    else {
      receiver = new SnowReceiver(data.start);
      reply({ ready: true });
    }
  } else if ('done' in data) {
    for (const d of data.done) receiver.markDone(d.generation, d.id);
  } else read(data.image).catch(fail);
};
