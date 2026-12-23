// Films a finished video with the simulated phone, after compressing it again as a video site would.
// Needs ffmpeg.
//   node sim/watch.ts <video> <file inside> [mbps=5] [height=720] [camera=typical] [from=1] [seconds=4] [fill=0.92]
// `mbps=0` plays the video as it is. `height` counts the short side.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runnerImport } from 'vite';
import { SnowAssembler } from '../src/assembler.ts';
import { SnowReceiver } from '../src/receiver.ts';
import { Channel, PRESETS, type Picture } from './channel.ts';

// The library's own modules leave out file extensions, which plain Node does not take.
const { unpackFile } = (
  await runnerImport<typeof import('../src/file.ts')>(
    fileURLToPath(new URL('../src/file.ts', import.meta.url)),
    { configFile: false, logLevel: 'error' },
  )
).module;

const [video, inside, ...rest] = process.argv.slice(2);
const opt = Object.fromEntries(rest.map((kv) => kv.split('=')));
const number = (name: string, otherwise: number): number => Number(opt[name] ?? otherwise);
const [mbps, from, seconds] = [number('mbps', 5), number('from', 1), number('seconds', 4)];
const FPS = 30;

function run(program: string, ...args: string[]): Buffer {
  const { status, stdout, stderr } = spawnSync(program, args, { maxBuffer: 2 ** 31 });
  if (status !== 0) throw new Error(`${program}: ${stderr}`);
  return stdout;
}

const [width, height] = run(
  'ffprobe',
  ...'-v error -select_streams v -show_entries stream=width,height -of csv=p=0'.split(' '),
  video,
)
  .toString()
  .split(',')
  .map(Number);
const short = number('height', Math.min(width, height));

const folder = mkdtempSync(join(tmpdir(), 'snow-watch-'));
let watched = video;
let shown: Buffer;
try {
  if (mbps > 0) {
    watched = join(folder, 'again.mp4');
    const size = width > height ? `scale=-2:${short}` : `scale=${short}:-2`;
    const rate = `-c:v libx264 -preset fast -b:v ${mbps}M -maxrate ${1.5 * mbps}M -bufsize ${2 * mbps}M`;
    const range = 'in_range=auto:out_range=tv,format=yuv420p';
    const how = `-an -vf ${size}:${range} ${rate} -g 60 -y`.split(' ');
    run('ffmpeg', '-v', 'error', '-i', video, ...how, watched);
  }
  const grey = `-v error -ss ${from} -t ${seconds} -i`.split(' ');
  // Full-screen playback stretches the video to the display.
  const out = `-vf scale=${width}:${height}:out_range=pc,format=gray -f rawvideo -`.split(' ');
  shown = run('ffmpeg', ...grey, watched, ...out);
} finally {
  rmSync(folder, { recursive: true });
}
const frames = shown.length / (width * height);
const pictures = Array.from({ length: frames }, (_, i): Picture => ({
  grid: shown.subarray(i * width * height, (i + 1) * width * height),
  width,
  height,
  margin: 0,
}));

const upright = height > width;
const channel = new Channel({
  ...PRESETS[opt.camera ?? 'typical'],
  ...(upright ? { width: 1080, height: 1920, sidewaysShutter: true } : {}),
  displayFps: FPS,
  fill: number('fill', 0.92),
  pixelGrid: 0,
});
const receiver = new SnowReceiver();
const assembler = new SnowAssembler();
let [captures, locked, snr, pitch] = [0, 0, 0, 0];
// The channel starts a few frames in, so stop before it would run off the end.
const last = Math.floor((frames / FPS - 0.35) * channel.o.cameraFps);
while (captures < last && !assembler.complete) {
  const report = receiver.process(
    channel.capture(captures++, (i) => pictures[Math.min(i, frames - 1)]),
  );
  if (report.locked) {
    locked++;
    snr += report.snr;
    pitch = report.pitch;
  }
  for (const s of report.symbols) if (assembler.add(s)) receiver.markDone(s.generation, s.id);
}
const time = captures / channel.o.cameraFps;
const same = assembler.complete
  ? Buffer.compare(
      Buffer.from(await (await unpackFile(assembler.result())).arrayBuffer()),
      readFileSync(inside),
    ) === 0
  : false;
const size = statSync(inside).size;
console.log(
  [
    `${mbps > 0 ? `again at ${mbps} Mbps, ${short}p` : 'as made'}`,
    `corners found in ${locked} of ${captures} pictures`,
    `dots ${pitch.toFixed(1)} px, SNR ${(snr / Math.max(1, locked)).toFixed(1)} dB`,
    assembler.complete
      ? `${size} bytes ${same ? 'IDENTICAL' : 'DIFFERENT'} after ${time.toFixed(2)} s (${(size / 1000 / time).toFixed(0)} KB/s)`
      : `NOT COMPLETE: ${(100 * assembler.progress).toFixed(0)}% after ${time.toFixed(2)} s`,
  ].join('; '),
);
process.exitCode = same ? 0 : 1;
