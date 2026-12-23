import { inflateSync } from 'node:zlib';
import type { LumaImage } from '../src/receiver.ts';

/** Opens an 8-bit grey PNG, as the page's test footage has them. */
export function openGreyPng(file: Uint8Array): LumaImage {
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  const parts: Uint8Array[] = [];
  let [width, height] = [0, 0];
  for (let at = 8; at < file.length;) {
    const size = view.getUint32(at);
    const name = String.fromCharCode(...file.subarray(at + 4, at + 8));
    const body = file.subarray(at + 8, at + 8 + size);
    if (name === 'IHDR') {
      [width, height] = [view.getUint32(at + 8), view.getUint32(at + 12)];
      if (body[8] !== 8 || body[9] !== 0 || body[12] !== 0) throw new Error('not a plain grey PNG');
    }
    if (name === 'IDAT') parts.push(body);
    at += size + 12;
  }
  const packed = inflateSync(Buffer.concat(parts));
  const data = new Uint8Array(width * height);
  for (let y = 0, from = 0, to = 0; y < height; y++) {
    const rule = packed[from++];
    for (let x = 0; x < width; x++, from++, to++) {
      const left = x > 0 ? data[to - 1] : 0;
      const above = y > 0 ? data[to - width] : 0;
      const corner = x > 0 && y > 0 ? data[to - width - 1] : 0;
      data[to] = packed[from] + guess(rule, left, above, corner);
    }
  }
  return { data, width, height };
}

function guess(rule: number, left: number, above: number, corner: number): number {
  if (rule < 4) return [0, left, above, (left + above) >> 1][rule];
  const [a, b, c] = [above - corner, left - corner, left + above - 2 * corner].map(Math.abs);
  return a <= b && a <= c ? left : b <= c ? above : corner;
}
