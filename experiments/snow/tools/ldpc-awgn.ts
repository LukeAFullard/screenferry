// Block error rate on a plain Gaussian channel: the WebAssembly decoder next to the TypeScript reference.
//   node tools/ldpc-awgn.ts <rate index> [blocks per point]
import { Kernel } from '../src/kernel.ts';
import { Ldpc, N, RATES } from '../src/ldpc.ts';
const ri = Number(process.argv[2]);
const trials = Number(process.argv[3] ?? 200);
const code = new Ldpc(ri);
const K = new Kernel();
const at = K.alloc(N * 2);
K.codeFor(ri);
const g = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(6.283185307 * Math.random());
const info = new Uint8Array(code.infoBytes),
  bits = new Uint8Array(N),
  llr = new Float32Array(N);
const start = [0.9, 0.72, 0.64, 0.56][ri];
for (let s = start; s > start - 0.1; s -= 0.02) {
  const fail = { wasm: 0, ts: 0 };
  let wrong = 0,
    wasmMs = 0,
    tsMs = 0;
  for (let t = 0; t < trials; t++) {
    for (let i = 0; i < info.length; i++) info[i] = Math.random() * 256;
    code.encode(info, bits);
    for (let i = 0; i < N; i++) llr[i] = (2 * ((bits[i] ? -1 : 1) + s * g())) / (s * s);
    const q = K.i16(at, N);
    for (let i = 0; i < N; i++) q[i] = Math.round(llr[i] * 32);
    let t0 = performance.now();
    if (!K.ldpcDecode(at, ri, 16)) fail.wasm++;
    else
      for (let i = 0; i < N; i++)
        if ((q[i] < 0 ? 1 : 0) !== bits[i]) {
          wrong++;
          break;
        }
    wasmMs += performance.now() - t0;
    if (t % 4 === 0) {
      t0 = performance.now();
      if (!code.decode(llr, 16)) fail.ts += 4;
      tsMs += (performance.now() - t0) * 4;
    }
  }
  console.log(
    `rate ${RATES[ri].name} sigma ${s.toFixed(2)}  block errors: wasm ${(fail.wasm / trials).toFixed(3)} ts ${(fail.ts / trials).toFixed(3)}  undetected ${wrong}  ms/block: wasm ${(wasmMs / trials).toFixed(3)} ts ${(tsMs / trials).toFixed(2)}`,
  );
}
