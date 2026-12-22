// Runs codecs through identical simulated cameras, a few jobs at a time.
//   node sim/bench.ts qr:typical:40:10 snow:typical:25x25:3:30 "snow:hard:20x20:2:30:blur=1.4" ...
// qr:<preset>:<version>:<fps>[:overrides]     snow:<preset>:<cols>x<rows>:<rate>:<fps>[:overrides]
// file:... takes the same arguments as snow:..., but sends a whole file (bytes=N) and compares it at the end.
// Env: CAPTURES (default 29 = one second of camera, one full phase sweep), JOBS (default 4).
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { SnowAssembler } from '../src/assembler.ts';
import { SnowEncoder } from '../src/encoder.ts';
import { MARGIN } from '../src/layout.ts';
import { xorshift32 } from '../src/prng.ts';
import { SnowReceiver } from '../src/receiver.ts';
import { Channel, PRESETS, type ChannelOptions, type Picture } from './channel.ts';

const captures = Number(process.env.CAPTURES ?? 29);
const next = xorshift32(4242);
const random = (n: number): Uint8Array => Uint8Array.from({ length: n }, () => next() >>> 11);

function overrides(s?: string): Partial<ChannelOptions> & Record<string, unknown> {
  return Object.fromEntries(
    (s ?? '')
      .split(',')
      .filter(Boolean)
      .map((kv) => {
        const [k, v] = kv.split('=');
        return [k, v === 'true' ? true : v === 'false' ? false : Number(v)];
      }),
  );
}

function memo(make: (n: number) => Picture): (n: number) => Picture {
  const cache = new Map<number, Picture>();
  return (n) => {
    if (!cache.has(n)) cache.set(n, make(n));
    cache.delete(n - 12);
    return cache.get(n)!;
  };
}

/** One complete transfer: random file in, simulated camera, file out, compared byte for byte. */
function sendFile(job: string): string {
  const [, preset, size, rate, fps, extra] = job.split(':');
  const [cols, rows] = size.split('x').map(Number);
  const {
    bytes = 500_000,
    parts = 2,
    equalize = true,
    unmix = true,
    combine = true,
    depth = 1,
    ...rest
  } = overrides(extra);
  const file = random(Number(bytes));
  const encoder = new SnowEncoder(file, { cols, rows, rate: +rate, depth: depth as 1 | 2 });
  const { width, height } = encoder.layout;
  const channel = new Channel({ ...PRESETS[preset], ...rest, displayFps: +fps });
  const picture = memo((n) => ({ grid: encoder.frame(n), width, height, margin: MARGIN }));
  const rxs = Array.from(
    { length: Number(parts) },
    (_, part) =>
      new SnowReceiver({
        equalize: !!equalize,
        unmix: !!unmix,
        combine: !!combine,
        part,
        parts: Number(parts),
      }),
  );
  const assembler = new SnowAssembler();
  const limit = Number(process.env.LIMIT ?? 90);
  let k = 0,
    fresh = 0;
  for (; k < limit && !assembler.complete; k++) {
    const shot = channel.capture(k, picture);
    for (const s of rxs.flatMap((rx) => rx.process(shot).symbols)) {
      fresh++;
      if (assembler.add(s)) for (const rx of rxs) rx.markDone(s.generation, s.id);
    }
  }
  const seconds = k / channel.o.cameraFps;
  const extraSymbols = (100 * (fresh / encoder.symbols - 1)).toFixed(1);
  const perCapture = ((100 * fresh) / (k * encoder.layout.slots * encoder.depth)).toFixed(0);
  const px = `${channel.pixelsPerModule.toFixed(2)} px/module`;
  if (!assembler.complete)
    return `${job.padEnd(58)} ${px}  INCOMPLETE after ${seconds.toFixed(1)} s (${(100 * assembler.progress).toFixed(0)}%)`;
  const got = assembler.result();
  const same = got.length === file.length && got.every((b, i) => b === file[i]);
  return `${job.padEnd(58)} ${px}  ${same ? 'identical' : 'CORRUPT'}  ${seconds.toFixed(2)} s  ${(file.length / seconds / 1000).toFixed(0)} KB/s  (${k} captures, blocks per capture ${perCapture}%, code overhead ${extraSymbols}%)`;
}

async function run(job: string): Promise<string> {
  const [codec, preset, ...f] = job.split(':');
  const base = PRESETS[preset];
  if (codec === 'file') return sendFile(job);
  let bytes = 0,
    full = 0,
    hits = 0,
    ms = 0,
    possible = 0;
  let channel: Channel;
  if (codec === 'qr') {
    const [version, fps, extra] = f;
    const { encode } = await import('uqr');
    const { prepareZXingModule, readBarcodes } = await import('zxing-wasm/reader');
    const wasm = readFileSync(
      new URL('../../../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url),
    );
    prepareZXingModule({
      overrides: {
        wasmBinary: wasm.buffer.slice(
          wasm.byteOffset,
          wasm.byteOffset + wasm.byteLength,
        ) as ArrayBuffer,
      },
    });
    // Byte-mode capacity at ECC L, minus the 22 bytes of framing qr-bin-lt spends per frame.
    const capacity = { 20: 858, 25: 1273, 30: 1732, 35: 2303, 40: 2953 }[+version]!;
    const picture = memo((n) => {
      const data = random(capacity);
      new DataView(data.buffer).setUint32(0, n);
      const q = encode(
        [...data] as never,
        { ecc: 'L', maskPattern: 0, border: 0, minVersion: +version, maxVersion: 40 } as never,
      );
      return {
        grid: Uint8Array.from(q.data.flat(), (d) => (d ? 0 : 255)),
        width: q.size,
        height: q.size,
        margin: 4,
      };
    });
    channel = new Channel({ ...base, ...overrides(extra), displayFps: +fps });
    const seen = new Set<number>();
    for (let k = 0; k < captures; k++) {
      const shot = channel.capture(k, picture);
      const rgba = new Uint8ClampedArray(shot.data.length * 4);
      for (let i = 0; i < shot.data.length; i++)
        ((rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = shot.data[i]), (rgba[i * 4 + 3] = 255));
      const t = performance.now();
      const r = await readBarcodes(
        { data: rgba, width: shot.width, height: shot.height } as never,
        { formats: ['QRCode'], maxNumberOfSymbols: 1 },
      );
      ms += performance.now() - t;
      const ok = r.find((x) => x.isValid);
      if (ok) {
        hits++;
        seen.add(new DataView(ok.bytes.buffer, ok.bytes.byteOffset).getUint32(0));
      }
    }
    bytes = seen.size * (capacity - 22);
    full = hits / captures;
  } else {
    const [size, rate, fps, extra] = f;
    const [cols, rows] = size.split('x').map(Number);
    const {
      equalize = true,
      unmix = true,
      combine = true,
      parts = 1,
      depth = 1,
      ...rest
    } = overrides(extra);
    const encoder = new SnowEncoder(random(3_000_000), {
      cols,
      rows,
      rate: +rate,
      depth: depth as 1 | 2,
    });
    const { width, height } = encoder.layout;
    channel = new Channel({ ...base, ...rest, displayFps: +fps });
    const picture = memo((n) => ({ grid: encoder.frame(n), width, height, margin: MARGIN }));
    const rxs = Array.from(
      { length: Number(parts) },
      (_, part) =>
        new SnowReceiver({
          equalize: !!equalize,
          unmix: !!unmix,
          combine: !!combine,
          part,
          parts: Number(parts),
        }),
    );
    const seen = new Set<string>();
    for (let k = 0; k < captures; k++) {
      const shot = channel.capture(k, picture);
      const reports = rxs.map((rx) => {
        const t = performance.now();
        const r = rx.process(shot);
        ms += (performance.now() - t) / rxs.length;
        return r;
      });
      if (reports.every((r) => r.locked)) hits++;
      for (const s of reports.flatMap((r) => r.symbols)) {
        const id = `${s.generation}/${s.id}`;
        if (!seen.has(id)) bytes += s.data.length;
        seen.add(id);
      }
      possible += encoder.layout.slots * encoder.depth;
    }
    full = seen.size / possible;
  }
  const kbps = bytes / (captures / channel.o.cameraFps) / 1000;
  return `${job.padEnd(46)} ${channel.pixelsPerModule.toFixed(2)} px/module  ${kbps.toFixed(0).padStart(5)} KB/s  ${codec === 'qr' ? 'captures read' : 'blocks per capture'} ${(100 * full).toFixed(0)}%  ${codec === 'snow' ? `locked ${hits}/${captures}  ` : ''}${(ms / captures).toFixed(0)} ms/capture${codec === 'snow' ? ' per worker' : ''}`;
}

if (isMainThread) {
  const jobs = process.argv.slice(2);
  const results: string[] = new Array(jobs.length);
  let at = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: Math.min(jobs.length, Number(process.env.JOBS ?? 4)) }, async () => {
      while (at < jobs.length) {
        const i = at++;
        results[i] = await new Promise((done) => {
          const w = new Worker(new URL(import.meta.url), { workerData: jobs[i] });
          w.on('message', done);
          w.on('error', (e) => done(`${jobs[i]}  FAILED: ${(e as Error).message}`));
        });
      }
    }),
  );
  console.log(results.join('\n'));
  console.log(`(${captures} captures each, ${((performance.now() - t0) / 1000).toFixed(0)} s)`);
} else {
  parentPort!.postMessage(await run(workerData as string));
}
