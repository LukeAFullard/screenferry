import { strToU8, zipSync } from 'fflate';
import type { LumaImage } from '../src/receiver.ts';
import { greyPng } from './png.ts';
import type { Capture } from './pools.ts';

/** A picture as the receiver was given it, when that was, and what came of it. */
export interface Shot {
  image: LumaImage;
  /** Milliseconds, from any starting point. */
  at: number;
  /** It came by way of a canvas, which stretches the contrast, and not straight from the camera. */
  copied: boolean;
  c: Pick<Capture, 'locked' | 'tried' | 'decoded' | 'pitch' | 'snr' | 'view'>;
}

/** Pictures of the static to keep at most, and of those where it was not found. */
const MOST = 12;
const MOST_BLANK = 4;
/** Milliseconds between pictures at first. Neighbours look too much alike to be worth keeping. */
const GAP = 150;

/** Picks a few pictures out of a transfer of any length, spread evenly over it. */
export class Footage {
  private found: Shot[] = [];
  private gap = GAP;
  /** Where the static was lost for a moment, and those since it was last seen. */
  private lost: Shot[] = [];
  private since: Shot[] = [];

  add(shot: Shot): void {
    const early = (list: Shot[], gap: number): boolean =>
      list.length > 0 && shot.at - list.at(-1)!.at < gap;
    if (!shot.c.locked) {
      if (!early(this.since, GAP)) this.since = [...this.since, shot].slice(-MOST_BLANK);
      return;
    }
    // What came before the first sight of it is only the way there.
    if (this.found.length > 0) this.lost = [...this.lost, ...this.since].slice(-MOST_BLANK);
    this.since = [];
    if (early(this.found, this.gap)) return;
    this.found.push(shot);
    if (this.found.length <= MOST) return;
    this.found = this.found.filter((_, i) => i % 2 === 0);
    this.gap *= 2;
  }

  /** True once there are as many as there will be. */
  get enough(): boolean {
    return this.found.length === MOST || this.gap > GAP;
  }

  /** The pictures to keep. If the static was never found, the latest ones may show why. */
  get shots(): Shot[] {
    if (this.found.length === 0) return this.since;
    return [...this.found, ...this.lost].sort((a, b) => a.at - b.at);
  }
}

const round = (v: number): number => Math.round(v * 100) / 100;

/** All of it in one file: the pictures, exactly as they were, and what is known about them. */
export async function packFootage(shots: Shot[], about: Record<string, unknown>): Promise<File> {
  const files: Record<string, Uint8Array> = {};
  const pictures = [];
  for (const [i, { image, at, copied, c }] of shots.entries()) {
    const name = `${String(i + 1).padStart(2, '0')}.png`;
    files[name] = new Uint8Array(await (await greyPng(image)).arrayBuffer());
    pictures.push({
      name,
      ms: Math.round(at - shots[0].at),
      copied,
      found: c.locked,
      blocksTried: c.tried,
      blocksRead: c.decoded,
      inView: round(c.view),
      pixelsPerDot: round(c.pitch),
      signal: round(c.snr),
    });
  }
  files['about.json'] = strToU8(JSON.stringify({ ...about, pictures }, null, 2));
  // Packed already, so there is nothing more to gain.
  const zip = zipSync(files, { level: 0 });
  return new File([zip as Uint8Array<ArrayBuffer>], 'snow-footage.zip', {
    type: 'application/zip',
  });
}

/** Width of a picture on the sheet, and the space around it. */
const [THUMB, SPACE] = [240, 8];

/** Draws all of them side by side, so that nobody passes on what they have not seen. */
export function drawSheet(canvas: HTMLCanvasElement, shots: Shot[]): void {
  const across = Math.min(4, shots.length);
  const scale = THUMB / shots[0].image.width;
  const tall = Math.round(Math.max(...shots.map((s) => s.image.height)) * scale);
  canvas.width = across * (THUMB + SPACE) - SPACE;
  canvas.height = Math.ceil(shots.length / across) * (tall + SPACE) - SPACE;
  const ctx = canvas.getContext('2d')!;
  shots.forEach(({ image }, i) => {
    const small = shrink(image, scale);
    ctx.putImageData(
      small,
      (i % across) * (THUMB + SPACE),
      Math.floor(i / across) * (tall + SPACE),
    );
  });
}

function shrink({ data, width, height }: LumaImage, scale: number): ImageData {
  const out = new ImageData(Math.round(width * scale), Math.round(height * scale));
  const step = 1 / scale;
  for (let y = 0; y < out.height; y++) {
    for (let x = 0; x < out.width; x++) {
      let [sum, n] = [0, 0];
      for (let v = Math.floor(y * step); v < Math.min(height, (y + 1) * step); v++)
        for (let u = Math.floor(x * step); u < Math.min(width, (x + 1) * step); u++, n++)
          sum += data[v * width + u];
      const grey = sum / Math.max(1, n);
      out.data.set([grey, grey, grey, 255], (y * out.width + x) * 4);
    }
  }
  return out;
}

/** What the camera says about itself. Not which camera it is: that could tell two people apart. */
export function cameraFacts(track: MediaStreamTrack | undefined): Record<string, unknown> {
  const all = (track?.getSettings() ?? {}) as Record<string, unknown>;
  const wanted = ['width', 'height', 'frameRate', 'facingMode', 'zoom', 'torch', 'iso'];
  wanted.push('exposureMode', 'exposureTime', 'focusMode', 'focusDistance', 'whiteBalanceMode');
  return Object.fromEntries(wanted.filter((k) => k in all).map((k) => [k, all[k]]));
}
