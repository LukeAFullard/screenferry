import { SnowAssembler } from '../src/assembler.ts';
import type { LumaImage } from '../src/receiver.ts';
import type { Capture, DecodePool } from './pools.ts';

/** Feeds captures through the workers and rebuilds the payload. */
export class Intake {
  readonly assembler: SnowAssembler;
  pool: DecodePool;
  readonly totals = { captures: 0, locked: 0, tried: 0, decoded: 0, ms: 0 };
  private readonly finished = new Set<number>();
  private readonly known: { generation: number; id: number }[] = [];
  /** When the first and the latest piece arrived. */
  first = 0;
  last = 0;

  constructor(pool: DecodePool, assembler = new SnowAssembler()) {
    this.assembler = assembler;
    this.pool = pool;
  }

  /** Carries on with another pool, from what has arrived so far. */
  switchTo(pool: DecodePool): void {
    this.pool.stop();
    this.pool = pool;
    pool.markDone(this.known);
  }

  async read(image: LumaImage): Promise<Capture> {
    const c = await this.pool.read(image);
    const { totals } = this;
    totals.captures++;
    totals.ms += c.ms;
    if (c.locked) totals.locked++;
    totals.tried += c.tried;
    totals.decoded += c.decoded;
    const done: { generation: number; id: number }[] = [];
    for (const s of c.symbols) {
      if (this.assembler.complete) break;
      this.assembler.add(s);
      done.push({ generation: s.generation, id: s.id });
      if (!this.assembler.finished(s.generation) || this.finished.has(s.generation)) continue;
      this.finished.add(s.generation);
      for (let id = 0; id < 256; id++) done.push({ generation: s.generation, id });
    }
    if (done.length > 0) {
      this.first ||= performance.now();
      this.last = performance.now();
      this.known.push(...done);
      this.pool.markDone(done);
    }
    return c;
  }
}

/** Luma of an RGBA picture, for browsers that will not hand over the camera's own. */
export function toLuma({ data, width, height }: ImageData): LumaImage {
  const luma = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4)
    luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  return { data: luma, width, height };
}
