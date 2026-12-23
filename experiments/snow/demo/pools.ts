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
type Reading = CaptureReport & { ms: number };

/** What does the reading: the graphics chip, or the processor. */
export type Chip = 'gpu' | 'cpu';

/** The pool could not start at all. */
export class Unavailable extends Error {}

/** A graphics chip that says nothing for this long is not coming back. */
const PATIENCE_MS = 5000;

/**
 * Reads camera images in the background. On the processor, several workers
 * split each image into horizontal bands; the graphics chip takes it whole.
 */
export class DecodePool {
  readonly chip: Chip;
  readonly size: number;
  /** Images handed out and not finished yet. */
  pending = 0;
  private readonly workers: Worker[];
  private readonly jobs: {
    replies: Reading[];
    resolve: (c: Capture) => void;
    timer: ReturnType<typeof setTimeout> | undefined;
  }[] = [];
  private readonly onError: (message: string) => void;
  private stopped = false;

  private constructor(
    chip: Chip,
    photo: boolean,
    onReady: () => void,
    onError: (message: string) => void,
  ) {
    this.chip = chip;
    this.onError = onError;
    // Every worker holds the whole image, and photos are large.
    this.size = chip === 'gpu' || photo ? 1 : Math.max(1, Math.min(4, cores - 1));
    let ready = 0;
    this.workers = Array.from({ length: this.size }, (_, part) => {
      const worker = new DecodeWorker();
      let turn = 0;
      worker.onmessage = ({ data }: MessageEvent<DecodeReply>) => {
        if ('failed' in data) this.fail(data.failed);
        else if (!('ready' in data)) this.collect(turn++, data);
        else if (++ready === this.size) onReady();
      };
      worker.onerror = (e) => this.fail(e.message || 'The decoder could not start.');
      const start = chip === 'gpu' ? chip : { part, parts: this.size, patient: photo };
      worker.postMessage({ start } satisfies DecodeRequest);
      return worker;
    });
  }

  /**
   * Resolves once it can take images. After that, `onError` hears of any trouble.
   * `photo` is for large single images, which may take a few seconds each.
   */
  static open(chip: Chip, onError: (message: string) => void, photo = false): Promise<DecodePool> {
    return new Promise((resolve, reject) => {
      let open = false;
      const pool: DecodePool = new DecodePool(
        chip,
        photo,
        () => {
          open = true;
          resolve(pool);
        },
        (message) => (open ? onError(message) : reject(new Unavailable(message))),
      );
    });
  }

  /** Never rejects: if the pool fails, the images still in it come back unread. */
  read(image: LumaImage): Promise<Capture> {
    this.pending++;
    return new Promise((resolve) => {
      const timer =
        this.chip === 'gpu'
          ? setTimeout(() => this.fail('The graphics chip stopped answering.'), PATIENCE_MS)
          : undefined;
      this.jobs.push({ replies: [], resolve, timer });
      if (this.stopped) this.stop();
      else for (const w of this.workers) w.postMessage({ image } satisfies DecodeRequest);
    });
  }

  markDone(done: { generation: number; id: number }[]): void {
    if (done.length === 0) return;
    for (const w of this.workers) w.postMessage({ done } satisfies DecodeRequest);
  }

  stop(): void {
    this.stopped = true;
    this.workers.forEach((w) => w.terminate());
    this.pending = 0;
    for (const { resolve, timer } of this.jobs.splice(0)) {
      clearTimeout(timer);
      resolve(combine([]));
    }
  }

  private fail(message: string): void {
    if (this.stopped) return;
    this.stop();
    this.onError(message);
  }

  private finished = 0;
  private collect(turn: number, reply: Reading): void {
    const job = this.jobs[turn - this.finished];
    if (!job) return;
    job.replies.push(reply);
    // Every worker answers in order, so jobs also finish in order.
    if (job.replies.length < this.size) return;
    clearTimeout(job.timer);
    this.jobs.shift();
    this.finished++;
    this.pending--;
    job.resolve(combine(job.replies));
  }
}

function combine(replies: Reading[]): Capture {
  const sum = (f: (r: Reading) => number): number => replies.reduce((s, r) => s + f(r), 0);
  const locked = replies.filter((r) => r.locked);
  const mean = (f: (r: Reading) => number): number =>
    locked.reduce((s, r) => s + f(r), 0) / Math.max(1, locked.length);
  return {
    locked: locked.length > 0,
    tried: sum((r) => r.tried),
    decoded: sum((r) => r.decoded),
    unmixed: sum((r) => r.unmixed),
    combined: sum((r) => r.combined),
    symbols: replies.flatMap((r): SnowSymbol[] => r.symbols),
    pitch: mean((r) => r.pitch),
    view: mean((r) => r.view),
    snr: mean((r) => r.snr),
    ms: Math.max(0, ...replies.map((r) => r.ms)),
  };
}
