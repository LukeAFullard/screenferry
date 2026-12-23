import { layoutFor, MARGIN } from '../src/layout.ts';
import type { Fit } from './fit.ts';
import type { EncodedFrame } from './encode-worker.ts';

/**
 * Sets up the canvas for a grid, in the middle of `w` x `h` device pixels, and
 * returns what draws a frame on it. One canvas pixel per device pixel, enlarged
 * by a whole number: modules stay crisp and equal.
 */
export function setStage(
  canvas: HTMLCanvasElement,
  { cols, rows, scale }: Fit,
  w: number,
  h: number,
): (frame: EncodedFrame) => void {
  const dpr = devicePixelRatio;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const small = document.createElement('canvas');
  const smallCtx = small.getContext('2d', { alpha: false })!;
  const layout = layoutFor(cols, rows);
  small.width = layout.width + 2 * MARGIN;
  small.height = layout.height + 2 * MARGIN;
  canvas.width = small.width * scale;
  canvas.height = small.height * scale;
  canvas.style.width = `${canvas.width / dpr}px`;
  canvas.style.height = `${canvas.height / dpr}px`;
  canvas.style.left = `${Math.max(0, Math.floor((w - canvas.width) / 2)) / dpr}px`;
  canvas.style.top = `${Math.max(0, Math.floor((h - canvas.height) / 2)) / dpr}px`;
  ctx.imageSmoothingEnabled = false;
  return ({ pixels, width, height }) => {
    smallCtx.putImageData(new ImageData(pixels, width, height), 0, 0);
    ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
  };
}
