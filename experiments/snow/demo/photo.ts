import type { SnowAssembler } from '../src/assembler.ts';
import type { LumaImage } from '../src/receiver.ts';
import { Intake, toLuma } from './intake.ts';
import { DecodePool, type Capture } from './pools.ts';

/** Reading a photo of a still picture, or the picture itself from a file. */

/** Beyond this a photo has pixels to spare, and phones run short of memory. */
const MOST_PIXELS = 4096 * 3072;

/** The photo in greys, scaled down if it is huge. */
export async function openPhoto(file: Blob): Promise<LumaImage> {
  const url = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error('this browser cannot open it. A JPEG or a screenshot will do.');
    });
    const { naturalWidth: w, naturalHeight: h } = image;
    const scale = Math.min(1, Math.sqrt(MOST_PIXELS / (w * h)));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true })!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return toLuma(ctx.getImageData(0, 0, canvas.width, canvas.height));
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0; // some browsers hold on to the memory otherwise
  }
}

/** Reads one photo into `assembler`, taking its time over it. */
export async function readPhoto(image: LumaImage, assembler: SnowAssembler): Promise<Capture> {
  let failure: string | undefined;
  const pool = await DecodePool.open('cpu', (m) => (failure = m), true);
  try {
    const capture = await new Intake(pool, assembler).read(image);
    if (failure) throw new Error(failure);
    return capture;
  } finally {
    pool.stop();
  }
}

/** What to tell someone whose file is not whole after this photo. */
export function advisePhoto(c: Capture, isNew: boolean, progress: number): string {
  if (!c.locked)
    return 'No static found in this photo. Stand straight in front of the screen and fill the photo with it.';
  if (c.decoded < 0.4 * c.tried || c.decoded === 0)
    return c.pitch < 1.6
      ? 'The dots are too small in this photo. Move closer and take another.'
      : 'This photo is too soft to read all of it. Hold still, tap the screen to focus, and take another.';
  const have = `${Math.floor(100 * progress)}% of the file is here.`;
  if (isNew && c.view < 0.9)
    return `${have} This photo shows ${Math.round(100 * c.view)}% of the picture: photograph the rest of it, or the next one.`;
  return isNew
    ? `${have} Photograph the next picture on the sender too.`
    : `${have} This photo added nothing new. Photograph the next picture on the sender.`;
}
