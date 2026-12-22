import type { CaptureReport, LumaImage, SnowSymbol } from '../src/receiver.ts';
import DecodeWorker from './decode-worker.ts?worker&inline';
import type { DecodeReply, DecodeRequest } from './decode-worker.ts';
import EncodeWorker from './encode-worker.ts?worker&inline';
import type { EncodedFrame, EncodeRequest } from './encode-worker.ts';

const cores = navigator.hardwareConcurrency || 4;

/** Encodes frames ahead of time, on a few workers, and hands them out in order. */
export class FrameQueue {
  private readonly workers: Worker[];
  private readonly ready = new Map<number, EncodedFrame>();
  private waiting: (() => void) | undefined;
  private next = 0;
  private asked = 0;
  private readonly depth: number;

  constructor(
    payload: Uint8Array,
    opts: { cols: number; rows: number; rate: number; depth: 1 | 2 },
    onError: (message: string) => void,
  ) {
    const count = Math.max(1, Math.min(3, cores - 1));
    this.depth = count * 3;
    this.workers = Array.from({ length: count }, () => {
      const worker = new EncodeWorker();
      worker.onmessage = ({ data }: MessageEvent<EncodedFrame>) => {
        this.ready.set(data.frame, data);
        this.waiting?.();
      };
      worker.onerror = (e) => onError(e.message || 'The encoder could not start.');
      worker.postMessage({ payload, ...opts } satisfies EncodeRequest);
      return worker;
    });
    this.refill();
  }

  /** The next frame, or undefined if the encoder has fallen behind. */
  take(): EncodedFrame | undefined {
    const frame = this.ready.get(this.next);
    if (!frame) return undefined;
    this.ready.delete(this.next++);
    this.refill();
    return frame;
  }

  async wait(): Promise<EncodedFrame> {
    for (;;) {
      const frame = this.take();
      if (frame) return frame;
      await new Promise<void>((resolve) => (this.waiting = resolve));
    }
  }

  stop(): void {
    this.workers.forEach((w) => w.terminate());
  }

  private refill(): void {
    for (; this.asked < this.next + this.depth; this.asked++)
      this.workers[this.asked % this.workers.length].postMessage({
        frame: this.asked,
      } satisfies EncodeRequest);
  }
}

export type Capture = Omit<CaptureReport, 'frames'> & { ms: number };

/** Splits each camera image between several workers, one horizontal band each. */
export class DecodePool {
  readonly size: number;
  /** Images handed out and not finished yet. */
  pending = 0;
  private readonly workers: Worker[];
  private readonly jobs: { replies: DecodeReply[]; resolve: (c: Capture) => void }[] = [];

  constructor(onError: (message: string) => void) {
    this.size = Math.max(1, Math.min(4, cores - 1));
    this.workers = Array.from({ length: this.size }, (_, part) => {
      const worker = new DecodeWorker();
      let turn = 0;
      worker.onmessage = ({ data }: MessageEvent<DecodeReply>) => this.collect(turn++, data);
      worker.onerror = (e) => onError(e.message || 'The decoder could not start.');
      worker.postMessage({ start: { part, parts: this.size } } satisfies DecodeRequest);
      return worker;
    });
  }

  read(image: LumaImage): Promise<Capture> {
    this.pending++;
    return new Promise((resolve) => {
      this.jobs.push({ replies: [], resolve });
      for (const w of this.workers) w.postMessage({ image } satisfies DecodeRequest);
    });
  }

  markDone(done: { generation: number; id: number }[]): void {
    if (done.length === 0) return;
    for (const w of this.workers) w.postMessage({ done } satisfies DecodeRequest);
  }

  stop(): void {
    this.workers.forEach((w) => w.terminate());
  }

  private finished = 0;
  private collect(turn: number, reply: DecodeReply): void {
    const job = this.jobs[turn - this.finished];
    job.replies.push(reply);
    // Every worker answers in order, so jobs also finish in order.
    if (job.replies.length < this.size) return;
    this.jobs.shift();
    this.finished++;
    this.pending--;
    const sum = (f: (r: DecodeReply) => number): number =>
      job.replies.reduce((s, r) => s + f(r), 0);
    const locked = job.replies.filter((r) => r.locked);
    const mean = (f: (r: DecodeReply) => number): number =>
      locked.reduce((s, r) => s + f(r), 0) / Math.max(1, locked.length);
    job.resolve({
      locked: locked.length > 0,
      tried: sum((r) => r.tried),
      decoded: sum((r) => r.decoded),
      unmixed: sum((r) => r.unmixed),
      combined: sum((r) => r.combined),
      symbols: job.replies.flatMap((r): SnowSymbol[] => r.symbols),
      pitch: mean((r) => r.pitch),
      snr: mean((r) => r.snr),
      ms: Math.max(...job.replies.map((r) => r.ms)),
    });
  }
}
