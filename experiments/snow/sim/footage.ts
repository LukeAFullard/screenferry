// Reads test footage saved by the page, and checks every dot in it:
//   node sim/footage.ts <snow-footage.zip>
//
// Each picture is read on its own. If the sender showed its own test file, every
// frame can be drawn again, so what each dot should have been is known even
// where the blocks could not be read. It needs Node 22.18 or newer.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { runnerImport } from 'vite';
import { MOVING_SAMPLE_BYTES, sampleFile } from '../demo/sample.ts';
import { SAMPLE_BYTES } from '../demo/still.ts';
import { SnowEncoder } from '../src/encoder.ts';
import { PAD } from '../src/front-end.ts';
import type { FrameHeader } from '../src/header.ts';
import { CELL, CELL_DATA, PHASES } from '../src/layout.ts';
import { SnowReceiver } from '../src/receiver.ts';
import { openGreyPng } from './png.ts';

// The library's own modules leave out file extensions, which plain Node does not take.
const { packFile } = (
  await runnerImport<typeof import('../src/file.ts')>(
    fileURLToPath(new URL('../src/file.ts', import.meta.url)),
    { configFile: false, logLevel: 'error' },
  )
).module;

const [path] = process.argv.slice(2);
const files = unzipSync(readFileSync(path));
const about = JSON.parse(strFromU8(files['about.json'])) as {
  browser: string;
  camera: Record<string, unknown>;
  numbers: Record<string, string>;
  pictures: { name: string; ms: number; found: boolean }[];
};
console.log(about.browser);
console.log('Camera:', JSON.stringify(about.camera));
console.log('On the page:', JSON.stringify(about.numbers));

class Reader extends SnowReceiver {
  get seen(): FrameHeader | undefined {
    return this.header;
  }
}

const samples = await Promise.all(
  [MOVING_SAMPLE_BYTES, SAMPLE_BYTES].map((bytes) => packFile(sampleFile(bytes))),
);
let encoder: SnowEncoder | undefined;
/** The encoder that made this frame, if it was sending one of the page's test files. */
function encoderFor(h: FrameHeader): SnowEncoder | undefined {
  const fits = (e: SnowEncoder): boolean =>
    e.transferId === h.transferId &&
    e.symbols === h.symbols &&
    e.rate === h.rate &&
    e.depth === h.depth &&
    e.layout.cols === h.cols &&
    e.layout.rows === h.rows;
  if (encoder && fits(encoder)) return encoder;
  const { cols, rows, rate } = h;
  return (encoder = samples
    .map((payload) => new SnowEncoder(payload, { cols, rows, rate, depth: h.depth as 1 | 2 }))
    .find(fits));
}

/**
 * Compares the reading with the frames that were on the screen, cell by cell, wherever one of
 * them clearly shows. Counts dots that came out on the right side of grey, before any correction.
 */
function compare(
  reader: Reader,
  frames: number[],
  truth: SnowEncoder,
): { dots: number; right: number } {
  const { amplitude, soft, pw } = reader.debug;
  const { cols, rows, width, slotCells } = truth.layout;
  const shown = Array.from({ length: PHASES }, (_, p) => {
    const frame = frames.find((f) => f % PHASES === p);
    return frame === undefined ? undefined : truth.frame(frame);
  });
  let [dots, right] = [0, 0];
  for (const cell of slotCells) {
    const strength = shown.map((s, p) => (s ? amplitude![p * cols * rows + cell] : 0));
    const p = strength.indexOf(Math.max(...strength));
    if (strength[p] < 0.6) continue;
    const [x, y] = [(cell % cols) * CELL, Math.floor(cell / cols) * CELL];
    for (const i of CELL_DATA) {
      const [u, v] = [x + (i & 15), y + (i >> 4)];
      dots++;
      if (soft![(v + PAD) * pw! + u + PAD] > 0 === shown[p]![v * width + u] > 160) right++;
    }
  }
  return { dots, right };
}

const all = { found: 0, tried: 0, decoded: 0, dots: 0, right: 0 };
for (const { name, ms, found } of about.pictures) {
  const image = openGreyPng(files[name]);
  const reader = new Reader({ patient: true });
  const r = reader.process(image);
  const line = [`${name}  ${(ms / 1000).toFixed(2).padStart(5)} s  ${image.width}x${image.height}`];
  if (!r.locked || !reader.seen) {
    console.log(line[0], found ? ' the page found the static, this did not' : ' no static found');
    continue;
  }
  const { cols, rows, depth } = reader.seen;
  all.found++;
  all.tried += r.tried;
  all.decoded += r.decoded;
  line.push(
    `${cols}x${rows} ${depth === 2 ? 'grey' : 'b/w'}`,
    `frames ${r.frames.join('+')}`,
    `${Math.round(100 * r.view)}% in view`,
    `${r.pitch.toFixed(2)} px a dot`,
    `${r.snr.toFixed(1)} dB`,
    `${r.decoded} of ${r.tried} blocks`,
  );
  const truth = encoderFor(reader.seen);
  if (truth) {
    const { dots, right } = compare(reader, r.frames, truth);
    all.dots += dots;
    all.right += right;
    line.push(`${((100 * right) / Math.max(1, dots)).toFixed(2)}% of ${dots} dots right`);
  }
  console.log(line.join('  '));
}
console.log(
  `Static in ${all.found} of ${about.pictures.length} pictures, ${all.decoded} of ${all.tried} blocks read.`,
  all.dots > 0
    ? `Every dot is known: ${all.dots} of them, ${((100 * all.right) / all.dots).toFixed(2)}% right before correction.`
    : all.found > 0
      ? 'Not one of the page’s test files, so only the blocks that could be read are known.'
      : '',
);
