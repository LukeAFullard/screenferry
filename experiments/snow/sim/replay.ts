// Replays cached captures through the receiver and compares against the truth.
//   node sim/replay.ts <dir> [equalize=0] [unmix=0] [combine=0] [quiet=1]
import { readFileSync } from 'node:fs';
import { SnowReceiver } from '../src/receiver.ts';
const [dir, ...rest] = process.argv.slice(2);
const opt = Object.fromEntries(rest.map((kv) => kv.split('=')));
const meta = JSON.parse(readFileSync(`${dir}/meta.json`, 'utf8'));
const on = (k: string) => opt[k] !== '0';
const rx = new SnowReceiver({
  part: Number(opt.part ?? 0),
  parts: Number(opt.parts ?? 1),
  equalize: on('equalize'),
  unmix: on('unmix'),
  combine: on('combine'),
});
rx.debug.scores = [];
const seen = new Set<string>();
const time: Record<string, number> = {};
let bytes = 0;
for (let k = 0; k < meta.captures; k++) {
  const data = new Uint8Array(readFileSync(`${dir}/${String(k).padStart(4, '0')}.y`));
  const r = rx.process({ data, width: meta.width, height: meta.height });
  for (const [n, v] of Object.entries(rx.timing)) time[n] = (time[n] ?? 0) + v / meta.captures;
  for (const s of r.symbols) {
    seen.add(`${s.generation}/${s.id}`);
    bytes += s.data.length;
  }
  const out = new Float64Array(2);
  const [w, h] = [meta.cols * 16, meta.rows * 16];
  const err = rx.debug.warp
    ? [
        [7, 7],
        [w / 2, h / 2],
        [w / 2, 7],
        [w - 7, h - 7],
      ].map(([x, y], i) => {
        rx.debug.warp!.map(x, y, out);
        return Math.hypot(out[0] - meta.truth[k][i][0], out[1] - meta.truth[k][i][1]).toFixed(2);
      })
    : [];
  if (!opt.quiet)
    console.log(
      `#${k} locked ${r.locked} frames ${r.frames} decoded ${r.decoded}/${r.tried} (unmixed ${r.unmixed}, combined ${r.combined}) snr ${r.snr.toFixed(1)}dB pitch ${r.pitch.toFixed(2)} warp err px ${err} patches ${rx.debug.patches} header strength ${rx.debug.strength?.map((x) => x.toFixed(1))}${rx.debug.grey ? ` greys ${rx.debug.grey.levels.map((x) => x.toFixed(2))} noise ${rx.debug.grey.noise.map((x) => (10 * Math.log10(1 / x)).toFixed(1))}` : ''}`,
    );
}
const seconds = meta.captures / meta.cameraFps;
const top = rx.debug.scores.sort((a, b) => b - a);
console.log(
  `grid hypotheses: best score ${top[0]?.toFixed(2)}, runner-up ${top[1]?.toFixed(2)}, of ${top.length}`,
);
console.log(
  `${dir.split('/').pop()}  ${meta.pixelsPerModule.toFixed(2)} px/mod  unique blocks ${seen.size}  => ${(bytes / seconds / 1000).toFixed(0)} KB/s goodput; ms/capture: ${Object.entries(
    time,
  )
    .map(([n, v]) => `${n} ${v.toFixed(1)}`)
    .join(', ')}`,
);
