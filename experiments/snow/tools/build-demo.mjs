// Builds demo/ into one self-contained page: node experiments/snow/tools/build-demo.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '../demo');
const out = resolve(import.meta.dirname, '../../../examples/snow.html');
const [{ output }] = await build({
  root,
  configFile: false,
  logLevel: 'warn',
  worker: { format: 'iife' },
  build: {
    write: false,
    target: 'es2022',
    lib: { entry: resolve(root, 'main.ts'), name: 'snow', formats: ['iife'] },
  },
});
const script = output[0].code.replaceAll('</script', '<\\/script');
const page = readFileSync(resolve(root, 'index.html'), 'utf8').replace(
  '<!-- script -->',
  () => `<script>\n${script}</script>`,
);
writeFileSync(out, page);
console.log(`${out}: ${(page.length / 1000).toFixed(0)} KB`);
