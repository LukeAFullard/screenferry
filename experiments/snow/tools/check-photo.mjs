// Photographs the page's still pictures with the simulated phone, and gives the photos back to the page:
//   node experiments/snow/tools/check-photo.mjs [folder for the photos]
//
// Needs Playwright, and Node 22.18 or newer. The photos are JPEGs of 12 megapixels, as phones take them.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { Channel, PRESETS } from '../sim/channel.ts';

const [folder] = process.argv.slice(2);
if (folder) mkdirSync(folder, { recursive: true });
const { chromium } = createRequire(import.meta.url)('playwright');
const page = readFileSync(resolve(import.meta.dirname, '../../../examples/snow.html'));
const server = createServer((_, reply) => {
  reply.setHeader('content-type', 'text/html');
  reply.end(page);
});
await new Promise((ready) => server.listen(0, 'localhost', ready));
const url = `http://localhost:${server.address().port}/`;
const browser = await chromium.launch();

/** A file no compressor can shrink. */
const random = (bytes) =>
  Buffer.from(
    Uint32Array.from({ length: bytes / 4 }, (_, i) => Math.imul(i + 1, 2654435761)).buffer,
  );

/** What the screen shows, in greys. */
const shown = async (tab) => {
  const { width, height, data } = await tab.evaluate(() => {
    const { width, height } = document.getElementById('screen');
    const rgba = document
      .getElementById('screen')
      .getContext('2d')
      .getImageData(0, 0, width, height);
    let text = '';
    for (let i = 0; i < rgba.data.length; i += 4) text += String.fromCharCode(rgba.data[i]);
    return { width, height, data: btoa(text) };
  });
  return { width, height, grid: Uint8Array.from(Buffer.from(data, 'base64')), margin: 0 };
};
/** Saves a grey picture as a JPEG, with the browser's own encoder. */
const jpeg = async (tab, { data, width, height }) => {
  const text = await tab.evaluate(
    async ({ text, width, height }) => {
      const grey = atob(text);
      const canvas = new OffscreenCanvas(width, height);
      const image = new ImageData(width, height);
      for (let i = 0; i < grey.length; i++) {
        const v = grey.charCodeAt(i);
        image.data.set([v, v, Math.min(255, v * 1.05), 255], i * 4); // screens look a little blue
      }
      canvas.getContext('2d').putImageData(image, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.88 });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let out = '';
      for (const b of bytes) out += String.fromCharCode(b);
      return btoa(out);
    },
    { text: Buffer.from(data).toString('base64'), width, height },
  );
  return Buffer.from(text, 'base64');
};

/** What a photo shows that takes in only some of the width, from one share of it to another. */
function crop({ data, width, height }, [from, to]) {
  const [x0, x1] = [from, to].map((v) => Math.round(v * width));
  const out = new Uint8Array((x1 - x0) * height);
  for (let y = 0; y < height; y++)
    out.set(data.subarray(y * width + x0, y * width + x1), y * (x1 - x0));
  return { data: out, width: x1 - x0, height };
}

let good = true;
async function run({
  name,
  bytes,
  depth = 1,
  screen,
  camera = {},
  preset = 'typical',
  skip = [],
  parts,
}) {
  const start = Date.now();
  const file = random(bytes);
  const [w, h, deviceScaleFactor = 1] = screen;
  const context = await browser.newContext({
    viewport: { width: w, height: h },
    screen: { width: w, height: h },
    deviceScaleFactor,
  });
  const [sender, taker] = [await context.newPage(), await context.newPage()];
  let error = '';
  for (const tab of [sender, taker]) tab.on('pageerror', (e) => (error = e.message));
  await sender.goto(url);
  await sender.click('#way label:has([value=still])');
  await sender.click(`#depth label:has([value="${depth}"])`);
  await sender.setInputFiles('#file', { name: 'inside.bin', mimeType: '', buffer: file });
  await sender.locator('#plan', { hasText: 'photo' }).waitFor();
  const plan = await sender.textContent('#plan');
  await sender.click('#show');
  const count = +(/(\d+) photos/.exec(plan)?.[1] ?? 1);
  await taker.goto(`${url}#receive`);
  await taker.waitForTimeout(200);
  let said = '';
  let taken = 0;
  const most = parts?.length ?? count + skip.length + 1;
  for (let i = 0; taken < most && !said.includes('arrived'); i++) {
    await sender.locator('#which', { hasText: /\S/ }).waitFor();
    if (!skip.includes(i)) {
      const picture = await shown(sender);
      const channel = new Channel({
        ...PRESETS[preset],
        width: 4032,
        height: 3024,
        oversample: 1,
        pixelGrid: 0,
        seed: i + 1,
        ...camera,
      });
      const shot = channel.capture(0, () => picture);
      const photo = await jpeg(taker, parts ? crop(shot, parts[taken]) : shot);
      if (folder) writeFileSync(join(folder, `${name.replaceAll(' ', '-')}-${i + 1}.jpg`), photo);
      await taker.setInputFiles('#photos', {
        name: 'photo.jpg',
        mimeType: 'image/jpeg',
        buffer: photo,
      });
      await taker.waitForFunction(() => !document.getElementById('photo').disabled);
      said = await taker.textContent('#status');
      taken++;
    }
    if (parts) continue; // all of the same picture
    const before = await sender.textContent('#which');
    await sender.click('#next');
    await sender.waitForFunction((t) => document.getElementById('which').textContent !== t, before);
  }
  const ok = said.startsWith(`inside.bin arrived whole`) && !error;
  good &&= ok;
  const numbers = (await taker.locator('#numbers div').allTextContents()).slice(3).join(', ');
  console.log(
    `${ok ? 'ok   ' : 'WRONG'} ${name}, ${bytes / 1000} KB, "${plan}" Took ${taken}: ${said} ${error} (${numbers}; ${((Date.now() - start) / 1000).toFixed(0)} s)`,
  );
  await context.close();
}

const laptop = [1512, 982, 2];
const cases = [
  { name: 'one photo', bytes: 30_000, screen: laptop },
  { name: 'small laptop', bytes: 15_000, screen: [1366, 768] },
  { name: 'grey', bytes: 80_000, depth: 2, screen: laptop },
  {
    name: 'from the side',
    bytes: 20_000,
    screen: [1920, 1080],
    camera: { yaw: 22, tilt: 8, fill: 0.75 },
  },
  {
    name: 'in two parts',
    bytes: 30_000,
    screen: laptop,
    parts: [
      [0, 0.6],
      [0.4, 1],
    ],
  },
  { name: 'several, one missed', bytes: 120_000, screen: laptop, skip: [1] },
];
const lanes = [cases.slice(0, 3), cases.slice(3, 5), cases.slice(5)];
await Promise.all(
  lanes.map(async (lane) => {
    for (const c of lane) await run(c);
  }),
);
await browser.close();
server.close();
console.log(good ? 'All good.' : 'Not good.');
process.exitCode = good ? 0 : 1;
