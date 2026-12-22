// Makes a video in every look with the built page: node experiments/snow/tools/check-video.mjs [clip] [folder for the videos]
//
// Needs Playwright. Without a clip it uses the page's own background. The page reads each file back
// out of the video before it reports success; `sim/watch.ts` then tests a saved video more harshly.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [clip, folder] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const page = readFileSync(resolve(import.meta.dirname, '../../../examples/snow.html'));
const server = createServer((_, reply) => {
  reply.setHeader('content-type', 'text/html');
  reply.end(page);
});
await new Promise((ready) => server.listen(0, 'localhost', ready));
const browser = await chromium.launch();
if (folder) mkdirSync(folder, { recursive: true });

/** A file no compressor can shrink. */
const inside = Buffer.from(
  Uint32Array.from({ length: 7500 }, (_, i) => Math.imul(i + 1, 2654435761)).buffer,
);
if (folder) writeFileSync(join(folder, 'inside.bin'), inside);
let good = true;
async function make(look) {
  const tab = await browser.newPage({ acceptDownloads: true });
  let error = '';
  tab.on('pageerror', (e) => (error = e.message));
  await tab.goto(`http://localhost:${server.address().port}/#make`);
  if (clip) {
    await tab.setInputFiles('#clip', clip);
    await tab.waitForFunction(
      () => !document.getElementById('clip-chosen').textContent.startsWith('No video'),
    );
  }
  await tab.setInputFiles('#inside', {
    name: 'inside.bin',
    mimeType: 'application/octet-stream',
    buffer: inside,
  });
  await tab.click(`#look label:has([value=${look}])`);
  const start = Date.now();
  await tab.click('#build');
  const outcome = tab.locator('#outcome', { hasText: /^(Done|No video)/ });
  await outcome.waitFor({ timeout: 120_000 }).catch(() => undefined);
  const text = (await tab.textContent('#outcome')) + error;
  const ok = text.startsWith('Done') && !error;
  good &&= ok;
  console.log(
    `${ok ? 'ok   ' : 'WRONG'} ${look}, ${((Date.now() - start) / 1000).toFixed(0)} s: ${text}`,
  );
  if (ok && folder) {
    const [download] = await Promise.all([tab.waitForEvent('download'), tab.click('#keep')]);
    await download.saveAs(join(folder, `${look}.mp4`));
  }
  await tab.close();
}
await Promise.all(['panel', 'grain', 'card'].map(make));
await browser.close();
server.close();
console.log(good ? 'All good.' : 'Not good.');
process.exitCode = good ? 0 : 1;
