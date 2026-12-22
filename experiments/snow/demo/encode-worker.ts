import { SnowEncoder } from '../src/encoder.ts';
import { MARGIN } from '../src/layout.ts';

export type EncodeRequest =
  | { payload: Uint8Array; cols: number; rows: number; rate: number; depth: 1 | 2 }
  | { frame: number };
/** A frame as RGBA pixels, one per module, white margin included. */
export interface EncodedFrame {
  frame: number;
  width: number;
  height: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}

let encoder: SnowEncoder | undefined;

self.onmessage = ({ data }: MessageEvent<EncodeRequest>) => {
  if ('payload' in data) {
    encoder = new SnowEncoder(data.payload, data);
    return;
  }
  if (!encoder) return;
  const { layout } = encoder;
  const grid = encoder.frame(data.frame);
  const width = layout.width + 2 * MARGIN;
  const height = layout.height + 2 * MARGIN;
  const pixels = new Uint32Array(width * height).fill(0xffffffff);
  for (let y = 0; y < layout.height; y++) {
    const from = y * layout.width;
    const to = (y + MARGIN) * width + MARGIN;
    for (let x = 0; x < layout.width; x++)
      pixels[to + x] = 0xff000000 | (grid[from + x] * 0x010101);
  }
  const reply: EncodedFrame = {
    frame: data.frame,
    width,
    height,
    pixels: new Uint8ClampedArray(pixels.buffer),
  };
  self.postMessage(reply, { transfer: [pixels.buffer] });
};
