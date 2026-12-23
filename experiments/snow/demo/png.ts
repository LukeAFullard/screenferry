import { crc32 } from '../src/crc.ts';
import type { LumaImage } from '../src/receiver.ts';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function chunk(name: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** Every value less what its neighbours suggest (PNG's "Paeth" rule), which packs a noisy picture best. */
function differences({ data, width, height }: LumaImage): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(height * (width + 1));
  let [from, to] = [0, 0];
  for (let y = 0; y < height; y++) {
    out[to++] = 4;
    let [left, corner] = [0, 0];
    for (let x = 0; x < width; x++, from++) {
      const above = y > 0 ? data[from - width] : 0;
      const a = Math.abs(above - corner);
      const b = Math.abs(left - corner);
      const c = Math.abs(left + above - 2 * corner);
      const guess = a <= b && a <= c ? left : b <= c ? above : corner;
      out[to++] = data[from] - guess;
      left = data[from];
      corner = above;
    }
  }
  return out;
}

/**
 * A grey picture as a PNG with exactly these values. A canvas would do it too,
 * but some browsers alter what is read back from one, and it would keep three
 * colours of the same.
 */
export async function greyPng(image: LumaImage): Promise<Blob> {
  const packed = new Blob([differences(image)])
    .stream()
    .pipeThrough(new CompressionStream('deflate'));
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, image.width);
  view.setUint32(4, image.height);
  header[8] = 8; // bits, of grey alone
  const parts = [
    new Uint8Array(SIGNATURE),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(await new Response(packed).arrayBuffer())),
    chunk('IEND', new Uint8Array(0)),
  ];
  return new Blob(parts as BlobPart[], { type: 'image/png' });
}
