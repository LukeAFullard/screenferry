// Lets the built page film a simulated sender, saves its test footage, and checks that:
//   node experiments/snow/tools/check-footage.mjs [folder for the footage]
//
// Needs Playwright, and Node 22.18 or newer. The simulated camera's pictures take 100 MB on disk for a while.
import { spawn } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { runnerImport } from 'vite';
import { MOVING_SAMPLE_BYTES, sampleFile } from '../demo/sample.ts';
import { SAMPLE_BYTES } from '../demo/still.ts';
import { Channel, PRESETS } from '../sim/channel.ts';
import { openGreyPng } from '../sim/png.ts';
import { SnowEncoder } from '../src/encoder.ts';
import { MARGIN } from '../src/layout.ts';
import { xorshift32 } from '../src/prng.ts';

const here = import.meta.dirname;
const { packFile } = (
  await runnerImport(resolve(here, '../src/file.ts'), { configFile: false, logLevel: 'error' })
).module;
const [folder] = process.argv.slice(2);
if (folder) mkdirSync(folder, { recursive: true });
const { chromium } = createRequire(import.meta.url)('playwright');
const page = readFileSync(resolve(here, '../../../examples/snow.html'));
const server = createServer((_, reply) => {
  reply.setHeader('content-type', 'text/html');
  reply.end(page);
});
await new Promise((ready) => server.listen(0, 'localhost', ready));
const url = `http://localhost:${server.address().port}/#receive`;
const scratch = mkdtempSync(join(tmpdir(), 'snow-footage-'));
/** The camera plays this many pictures over and over. */
const PICTURES = 14;

/** Writes what the camera sees to `path`, and returns the pictures. */
async function film(path, { bytes, cols, rows, depth, preset }) {
  let shoot = () => {
    const next = xorshift32(5);
    const data = Uint8Array.from({ length: 1920 * 1080 }, () => 90 + (next() >>> 28));
    return { data, width: 1920, height: 1080 };
  };
  if (bytes) {
    const encoder = new SnowEncoder(await packFile(sampleFile(bytes)), {
      cols,
      rows,
      rate: 3,
      depth,
    });
    const { width, height } = encoder.layout;
    const channel = new Channel({ ...PRESETS[preset], oversample: 1 });
    const picture = (n) => ({ grid: encoder.frame(n), width, height, margin: MARGIN });
    shoot = (k) => channel.capture(k, picture);
  }
  const shots = Array.from({ length: PICTURES }, (_, k) => shoot(k));
  const { width, height } = shots[0];
  const file = openSync(path, 'w');
  writeSync(file, `YUV4MPEG2 W${width} H${height} F30:1 Ip A1:1 C420jpeg\n`);
  const noColour = new Uint8Array((width * height) / 2).fill(128);
  for (const { data } of shots) {
    writeSync(file, 'FRAME\n');
    writeSync(file, data);
    writeSync(file, noColour);
  }
  closeSync(file);
  return shots.map(({ data }) => Buffer.from(data));
}

/** Whether `data` is what a canvas makes of the camera's `greys`: black at 16 and white at 235 become 0 and 255. */
const isStretched = (data, greys) =>
  data.every((v, i) => Math.abs(v - Math.max(0, Math.min(255, ((greys[i] - 16) * 255) / 219))) < 3);

const read = (zip) =>
  new Promise((done) => {
    let text = '';
    const child = spawn('node', ['--no-warnings', resolve(here, '../sim/footage.ts'), zip]);
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', () => done(text.trim()));
  });

let good = true;
async function run({ name, stopAfter, copied = false, expect, ...what }) {
  const video = join(scratch, `${name}.y4m`);
  const shown = await film(video, what);
  const browser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${video}`,
    ],
  });
  const problems = [];
  try {
    const tab = await browser.newPage();
    tab.on('pageerror', (e) => problems.push(e.message));
    // Some browsers do not hand over the camera's own pictures, only copies on a canvas.
    if (copied) await tab.addInitScript(() => delete globalThis.MediaStreamTrackProcessor);
    await tab.goto(url);
    await tab.selectOption('#chip', 'cpu');
    await tab.check('#film');
    await tab.click('#camera');
    if (stopAfter) {
      await tab.locator('#numbers div').first().waitFor();
      await tab.waitForTimeout(stopAfter);
      await tab.click('#camera');
    }
    const button = tab.locator('#keep-footage');
    await button.waitFor({ timeout: 30_000 });
    const [download] = await Promise.all([tab.waitForEvent('download'), button.click()]);
    const zip = join(folder ?? scratch, `${name.replaceAll(' ', '-')}.zip`);
    await download.saveAs(zip);
    if (folder) await tab.screenshot({ path: zip.replace('.zip', '.png'), fullPage: true });

    const files = unzipSync(readFileSync(zip));
    const about = JSON.parse(strFromU8(files['about.json']));
    const exact = about.pictures.filter(({ name, copied }) => {
      const { data } = openGreyPng(files[name]);
      return shown.some((s) => (copied ? isStretched(data, s) : s.equals(data)));
    }).length;
    const [status, note] = [
      await tab.textContent('#status'),
      await tab.textContent('#footage-note'),
    ];
    const report = await read(zip);
    const count = about.pictures.length;
    if (exact !== count) problems.push(`only ${exact} pictures are exactly what the camera gave`);
    if (copied && about.pictures.some((p) => !p.copied)) problems.push('not marked as copies');
    if (count < expect.pictures) problems.push('too few pictures');
    if (!status.includes(expect.status)) problems.push('wrong status');
    if (!note.startsWith(`${count} picture`)) problems.push('wrong note');
    if (!expect.report.test(report)) problems.push('footage not read as expected');
    if (/deviceId|groupId/.test(strFromU8(files['about.json']))) problems.push('names the camera');
    console.log(
      `${problems.length ? 'WRONG' : 'ok   '} ${name}: ${count} pictures, ${(readFileSync(zip).length / 1e6).toFixed(1)} MB, ${exact} as given${copied ? ', by canvas' : ''}. "${status}"\n      ${report.split('\n').at(-1)} ${problems.join('; ')}`,
    );
    if (problems.length) console.log(note, '\n', report);
  } catch (e) {
    problems.push(e.message);
    console.log(`WRONG ${name}: ${problems.join('; ')}`);
  } finally {
    await browser.close();
    rmSync(video);
  }
  good &&= problems.length === 0;
}

try {
  await Promise.all(
    [
      {
        name: 'whole file',
        ...{ bytes: SAMPLE_BYTES, cols: 40, rows: 22, depth: 1, preset: 'typical' },
        expect: { pictures: 7, status: 'arrived whole', report: /9\d\.\d+% right/ },
      },
      {
        name: 'stopped',
        ...{ bytes: MOVING_SAMPLE_BYTES, cols: 44, rows: 24, depth: 2, preset: 'typical' },
        stopAfter: 2500,
        copied: true,
        expect: { pictures: 7, status: 'Stopped.', report: /Every dot is known/ },
      },
      {
        name: 'nothing to see',
        stopAfter: 1200,
        expect: { pictures: 4, status: 'Stopped.', report: /Static in 0 of 4/ },
      },
    ].map(run),
  );
} finally {
  server.close();
  rmSync(scratch, { recursive: true });
}
console.log(good ? 'All good.' : 'Not good.');
process.exitCode = good ? 0 : 1;
