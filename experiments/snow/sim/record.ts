// Films a Snow sender with the simulated camera and caches the captures on disk, so that
// receiver experiments replay identical footage in seconds.
//   node sim/record.ts <outDir> <preset> <cols> <rows> <rate> <captures> [key=value ...]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { SnowEncoder } from '../src/encoder.ts';
import { MARGIN } from '../src/layout.ts';
import { xorshift32 } from '../src/prng.ts';
import { Channel, PRESETS, type ChannelOptions } from './channel.ts';

const [dir, preset, cols, rows, rate, captures, ...rest] = process.argv.slice(2);
const extra = Object.fromEntries<any>(
  rest.map((kv) => {
    const [k, v] = kv.split('=');
    return [k, v === 'true' ? true : Number(v)];
  }),
);
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
const next = xorshift32(99);
const payload = Uint8Array.from({ length: extra.bytes ?? 3000000 }, () => next() >>> 9);

const encoder = new SnowEncoder(payload, {
  cols: +cols,
  rows: +rows,
  rate: +rate,
  depth: extra.depth ?? 1,
});
delete extra.bytes;
delete extra.depth;
const base: Partial<ChannelOptions> = PRESETS[preset];
const channel = new Channel({ ...base, ...extra });
const grids = new Map<number, Uint8Array>();
const { width, height } = encoder.layout;
const t0 = performance.now();
const truth: unknown[] = [];
for (let k = 0; k < +captures; k++) {
  const shot = channel.capture(k, (n) => {
    if (!grids.has(n)) grids.set(n, encoder.frame(n));
    grids.delete(n - 12);
    return { grid: grids.get(n)!, width, height, margin: MARGIN };
  });
  writeFileSync(`${dir}/${String(k).padStart(4, '0')}.y`, shot.data);
  truth.push(
    [
      [7, 7],
      [width / 2, height / 2],
      [width / 2, 7],
      [width - 7, height - 7],
    ].map(([x, y]) => channel.truth(x, y)),
  );
}
writeFileSync(
  `${dir}/meta.json`,
  JSON.stringify({
    width: channel.o.width,
    height: channel.o.height,
    cols: +cols,
    rows: +rows,
    rate: +rate,
    captures: +captures,
    cameraFps: channel.o.cameraFps,
    displayFps: channel.o.displayFps,
    pixelsPerModule: channel.pixelsPerModule,
    truth,
    payload: payload.length,
  }),
);
console.log(
  `${dir}: ${channel.pixelsPerModule.toFixed(2)} px/module, ${((performance.now() - t0) / +captures).toFixed(0)} ms per capture`,
);
