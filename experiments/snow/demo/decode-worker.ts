import { SnowReceiver, type CaptureReport, type LumaImage } from '../src/receiver.ts';

export type DecodeRequest =
  | { start: { part: number; parts: number } }
  | { image: LumaImage }
  /** Blocks other workers (or the outer code) already have. */
  | { done: { generation: number; id: number }[] };
export type DecodeReply = CaptureReport & { ms: number };

let receiver = new SnowReceiver();

self.onmessage = ({ data }: MessageEvent<DecodeRequest>) => {
  if ('start' in data) {
    receiver = new SnowReceiver(data.start);
  } else if ('done' in data) {
    for (const d of data.done) receiver.markDone(d.generation, d.id);
  } else {
    const started = performance.now();
    const report = receiver.process(data.image);
    const reply: DecodeReply = { ...report, ms: performance.now() - started };
    self.postMessage(reply);
  }
};
