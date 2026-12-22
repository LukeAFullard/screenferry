// Runs test/gpu-link.ts in a browser: node experiments/snow/tools/check-gpu.mjs
//
// Where Playwright is installed, it uses Chromium's software WebGPU: that checks results, not speed,
// and needs no graphics chip. Otherwise it serves the page, to open in a browser of your own.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'vite';

/** The simulated camera reads its WebAssembly from disk; carry it along instead. */
const wasm = readFileSync(resolve(import.meta.dirname, '../sim/kernel.wasm'), 'base64');
const carryWasm = {
  name: 'carry-wasm',
  enforce: 'pre',
  transform: (code, id) =>
    id.endsWith('sim/channel.ts')
      ? code
          .replace(/import .* from 'node:fs';/, '')
          .replace(/^.*import\.meta\.url.*$/m, '')
          .replace('readFileSync(file)', `Uint8Array.from(atob('${wasm}'), (c) => c.charCodeAt(0))`)
      : undefined,
};

const [{ output }] = await build({
  configFile: false,
  logLevel: 'warn',
  plugins: [carryWasm],
  build: {
    write: false,
    target: 'es2022',
    lib: {
      entry: resolve(import.meta.dirname, '../test/gpu-link.ts'),
      name: 'link',
      formats: ['iife'],
    },
  },
});
const page = `<!doctype html><meta charset="utf-8"><title>Snow on the graphics chip</title><pre id="log"></pre>
<script>${output[0].code.replaceAll('</script', '<\\/script')}
const log = (line) => { console.log(line); document.getElementById('log').textContent += line + '\\n'; };
link.run(log).catch((e) => (log(String(e)), false)).then((ok) => log(ok ? 'All good.' : 'Not good.'));
</script>`;
// WebGPU needs a secure page, and localhost counts as one.
const server = createServer((_, reply) => {
  reply.setHeader('content-type', 'text/html');
  reply.end(page);
});
await new Promise((ready) => server.listen(0, 'localhost', ready));
const url = `http://localhost:${server.address().port}/`;

let playwright;
try {
  playwright = createRequire(import.meta.url)('playwright');
} catch {
  console.log(`Playwright is not installed. Open ${url} in a browser with WebGPU.`);
}
if (playwright) {
  const browser = await playwright.chromium.launch({
    args: [
      '--enable-unsafe-webgpu',
      '--use-webgpu-adapter=swiftshader',
      '--enable-features=Vulkan',
    ],
  });
  const tab = await browser.newPage();
  const verdict = new Promise((done) => {
    tab.on('pageerror', (e) => done(String(e)));
    tab.on('console', (m) =>
      m.text().endsWith(' good.') ? done(m.text()) : console.log(m.text()),
    );
  });
  await tab.goto(url);
  const said = await verdict;
  console.log(said);
  process.exitCode = said === 'All good.' ? 0 : 1;
  await browser.close();
  server.close();
}
