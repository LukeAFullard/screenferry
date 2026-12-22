import { CELL, layoutFor, MARGIN, MAX_CELLS, MIN_CELLS } from '../src/layout.ts';
import { Ldpc } from '../src/ldpc.ts';
import { symbolBytes } from '../src/encoder.ts';
import { ClipReader, demux, packetReader, type Source } from './demux.ts';
import { mp4, type Sample, type Track } from './mp4.ts';
import { FrameQueue } from './pools.ts';

/*
 * Puts a file inside a video. The clip is drawn frame by frame on a canvas,
 * the static on top, and the browser's own encoders compress the result.
 */

export type Look = 'panel' | 'grain' | 'card';

interface Style {
  /** Video pixels per dot, at 1080p. */
  dot: number;
  /** Video frames that show the same static. Fewer changes survive compression better. */
  hold: number;
  /** Code rate, see `RATES`. */
  rate: number;
  /** How strongly the static covers the footage. */
  cover: number;
  /** How many times the file goes by, at least, for viewers who miss some. */
  spare: number;
}

// Chosen by sending real clips through an upload-style second compression and the simulated camera.
export const STYLES: Record<Look, Style> = {
  panel: { dot: 4, hold: 2, rate: 3, cover: 1, spare: 1.5 },
  grain: { dot: 6, hold: 3, rate: 1, cover: 0.25, spare: 1.8 },
  card: { dot: 4, hold: 4, rate: 3, cover: 1, spare: 1.6 },
};

export const FPS = 30;
export const LONGEST = 180;
const BITRATE = 16e6;
const SMALLEST_DOT = 4;

/** Where the static goes, in video pixels, and what it carries. */
export interface Plan {
  look: Look;
  /** Video pixels per dot. */
  dot: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  x: number;
  y: number;
  /** Seconds of footage, then of full-screen static. */
  clip: number;
  card: number;
  bytesPerSecond: number;
}

const modules = (cells: number): number => cells * CELL + 2 * MARGIN;
const cellsIn = (pixels: number, dot: number): number =>
  Math.min(MAX_CELLS, Math.floor((pixels / dot - 2 * MARGIN) / CELL));
const even = (v: number): number => 2 * Math.round(v / 2);

/** The largest video of this shape that fits in 1080p, upright or on its side. */
export function sizeFor(width: number, height: number): { width: number; height: number } {
  const [long, short] = [Math.max(width, height), Math.min(width, height)];
  const s = Math.min(1920 / long, 1080 / short);
  return { width: even(width * s), height: even(height * s) };
}

/** `size` is the shape of the clip; `payload` the packed file, in bytes. */
export function planVideo(
  look: Look,
  size: { width: number; height: number },
  clip: number,
  payload: number,
): Plan {
  const { width, height } = sizeFor(size.width, size.height);
  const { hold, rate, spare } = STYLES[look];
  const edge = Math.round(Math.min(width, height) * 0.025);
  const grid = (dot: number): [cols: number, rows: number] => {
    const rows = cellsIn(height - 2 * edge, dot);
    if (look !== 'panel') return [cellsIn(width - 2 * edge, dot), rows];
    // Under half the width of a wide video, most of the width of a tall one. Never square: a camera's view is not.
    const cols = cellsIn(width > height ? width * 0.45 : width - 2 * edge, dot);
    return [cols, Math.min(rows, Math.max(MIN_CELLS, Math.round(cols * 0.58)))];
  };
  // Very wide or tall videos need smaller dots to fit the smallest grid.
  let { dot } = STYLES[look];
  while (dot > SMALLEST_DOT && Math.min(...grid(dot)) < MIN_CELLS) dot--;
  const [cols, rows] = grid(dot);
  if (Math.min(cols, rows) < MIN_CELLS) throw new Error('This video is too narrow.');
  const w = modules(cols) * dot;
  const h = modules(rows) * dot;
  const corner = look === 'panel' && width > height;
  const bytesPerSecond = (layoutFor(cols, rows).slots * symbolBytes(new Ldpc(rate)) * FPS) / hold;
  return {
    look,
    dot,
    width,
    height,
    cols,
    rows,
    x: corner ? width - w - edge : (width - w) >> 1,
    // Players and apps put their buttons along the bottom, and apps some at the very top of a tall video.
    y: look !== 'panel' ? (height - h) >> 1 : corner ? edge : Math.round(height * 0.14),
    clip,
    card: look === 'card' ? Math.max(2, Math.ceil((2 * spare * payload) / bytesPerSecond) / 2) : 0,
    bytesPerSecond,
  };
}

/** Draws static over whatever is on the canvas. */
export function drawStatic(
  ctx: CanvasRenderingContext2D,
  small: HTMLCanvasElement,
  { look, dot, x, y, cols, rows }: Plan,
): void {
  const { cover } = STYLES[look];
  const part = (mx: number, my: number, w: number, h: number): void =>
    ctx.drawImage(small, mx, my, w, h, x + mx * dot, y + my * dot, w * dot, h * dot);
  const w = modules(cols),
    h = modules(rows);
  ctx.imageSmoothingEnabled = false;
  if (cover === 1) part(0, 0, w, h);
  else {
    ctx.globalAlpha = cover;
    part(MARGIN, MARGIN, w - 2 * MARGIN, h - 2 * MARGIN);
    ctx.globalAlpha = 1;
    // The corner rings stay solid: that is how a camera finds the rest.
    const c = CELL + MARGIN;
    for (const mx of [0, w - c]) for (const my of [0, h - c]) part(mx, my, c, c);
  }
  ctx.imageSmoothingEnabled = true;
}

/** Shows a video element one moment at a time. */
export async function seek(video: HTMLVideoElement, time: number): Promise<void> {
  const to = Math.min(time, Math.max(0, video.duration - 0.01));
  if (Math.abs(video.currentTime - to) < 1e-4 && video.readyState >= 2) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The video stopped responding.')), 10_000);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    video.addEventListener('seeked', done, { once: true });
    video.currentTime = to;
  });
}

export async function openVideo(url: string): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  await new Promise<void>((resolve, reject) => {
    video.onloadeddata = () => resolve();
    video.onerror = () => reject(new Error('This browser cannot play that video.'));
    video.src = url;
    video.load();
  });
  if (!video.videoWidth) throw new Error('This browser finds no picture it can show in that file.');
  return video;
}

/** What fills the frame below the static. */
type Backdrop = (ctx: CanvasRenderingContext2D, plan: Plan, time: number) => Promise<void>;

/** What to put the file in. Without a video it is the built-in background. */
export interface Clip {
  video?: HTMLVideoElement;
  file?: File;
  width: number;
  height: number;
  seconds: number;
}

/** Any moment of the clip, in any order, but slowly. */
const seeking =
  (video: HTMLVideoElement): Backdrop =>
  async (ctx, { width, height }, time) => {
    await seek(video, time);
    ctx.drawImage(video, 0, 0, width, height);
  };

/**
 * How the browser reads the clip's colours. Files often do not say, and
 * the decoder on its own guesses differently from the player.
 */
function colourOf(video: HTMLVideoElement): VideoColorSpaceInit | undefined {
  try {
    const frame = new VideoFrame(video, { timestamp: 0 });
    const colour = frame.colorSpace.toJSON();
    frame.close();
    return colour;
  } catch {
    return undefined;
  }
}

/** One frame after the other. */
const reading =
  (clip: ClipReader, turn: number): Backdrop =>
  async (ctx, { width, height }, time) => {
    const frame = await clip.frameAt(time);
    // Phones film upright by noting that the picture lies on its side.
    const [w, h] = turn % 180 ? [height, width] : [width, height];
    ctx.save();
    ctx.translate(width / 2, height / 2);
    ctx.rotate((turn * Math.PI) / 180);
    ctx.drawImage(frame, -w / 2, -h / 2, w, h);
    ctx.restore();
  };

/** For trying the page without a video at hand: soft shapes that drift. */
const drifting: Backdrop = (ctx, { width, height }, time) => {
  ctx.fillStyle = '#24505c';
  ctx.fillRect(0, 0, width, height);
  ['#d98f4e', '#3f8f83', '#e8d9b0', '#8c3f4d', '#5f7fb0'].forEach((colour, i) => {
    const r = height * (0.28 + 0.06 * i);
    const cx = width * (0.5 + 0.42 * Math.sin(time * 0.35 + i * 1.9));
    const cy = height * (0.5 + 0.38 * Math.cos(time * 0.27 + i * 2.6));
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, colour);
    g.addColorStop(1, `${colour}00`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
  });
  return Promise.resolve();
};

/** The clip at one moment. */
export const still = (clip: Clip): Backdrop => (clip.video ? seeking(clip.video) : drifting);

export interface Made {
  blob: Blob;
  /** Things worth knowing about the result. */
  notes: string[];
}

export const canMakeVideo = (): boolean => typeof VideoEncoder === 'function';

/** `progress` goes from 0 to 1. Throws an AbortError when `signal` says so. */
export async function makeVideo(
  plan: Plan,
  clip: Clip,
  payload: Uint8Array,
  progress: (done: number) => void,
  signal: AbortSignal,
): Promise<Made> {
  const { width, height, cols, rows, look } = plan;
  const { hold, rate } = STYLES[look];
  const notes: string[] = [];
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const small = Object.assign(document.createElement('canvas'), {
    width: modules(cols),
    height: modules(rows),
  });
  const smallCtx = small.getContext('2d', { alpha: false })!;

  const config = await videoConfig(width, height);
  if (!config.codec.startsWith('avc1'))
    notes.push('This browser cannot write H.264, so some sites may not take the video.');
  let failure: Error | undefined;
  const picture: Track = { timescale: FPS, samples: [], codec: config.codec };
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const { description, colorSpace } = meta?.decoderConfig ?? {};
      if (description) picture.description = bytesOf(description);
      if (!picture.video) picture.video = { width, height, colour: colorSpace ?? undefined };
      picture.samples.push(sampleOf(chunk, 1));
    },
    error: (e) => (failure = e),
  });
  encoder.configure(config);

  const source = clip.file && (await demux(clip.file));
  if (source) source.video.config.colorSpace = colourOf(clip.video!);
  const reader = source && new ClipReader(source);
  const backdrop = reader ? reading(reader, source.video.turn) : still(clip);
  let trouble: string | undefined;
  const queue = new FrameQueue(payload, { cols, rows, rate, depth: 1 }, (m) => (trouble = m));
  try {
    const clipFrames = Math.round(plan.clip * FPS);
    const frames = clipFrames + Math.round(plan.card * FPS);
    for (let i = 0; i < frames; i++) {
      signal.throwIfAborted();
      if (failure || trouble) throw failure ?? new Error(trouble);
      const carries = look !== 'card' || i >= clipFrames;
      if (i < clipFrames) await backdrop(ctx, plan, (i + 0.5) / FPS);
      else {
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, width, height);
      }
      if (carries) {
        if ((i - (look === 'card' ? clipFrames : 0)) % hold === 0) {
          const { pixels, width: w, height: h } = await queue.wait();
          smallCtx.putImageData(new ImageData(pixels, w, h), 0, 0);
        }
        drawStatic(ctx, small, plan);
      }
      const frame = new VideoFrame(canvas, {
        timestamp: Math.round((i * 1e6) / FPS),
        duration: Math.round(1e6 / FPS),
      });
      // A cut to full-screen static deserves a fresh start, too.
      encoder.encode(frame, { keyFrame: i % FPS === 0 || i === clipFrames });
      frame.close();
      while (encoder.encodeQueueSize > 3 && !failure) await dequeued(encoder);
      if (i % 5 === 0) progress(i / frames);
    }
    await encoder.flush();
    if (failure) throw failure;
  } finally {
    queue.stop();
    reader?.close();
    if (encoder.state !== 'closed') encoder.close();
  }
  const tracks = [picture];
  if (clip.file) {
    const copy = source?.audio && copySound(source, plan.clip);
    const sound = await (copy ?? soundOf(clip.file, plan.clip)).catch((e: unknown) => {
      notes.push(`The sound was left out: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    if (sound) {
      tracks.push(sound);
      if (sound.codec === 'opus')
        notes.push('Its sound is in Opus format, which a few players skip.');
    } else if (!notes.some((n) => n.startsWith('The sound')))
      notes.push('No sound was found in the video.');
  }
  progress(1);
  return { blob: mp4(tracks), notes };
}

/** Waits for the encoder to take a frame. Not by the clock alone: hidden tabs have slow ones. */
const dequeued = (encoder: VideoEncoder): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      encoder.removeEventListener('dequeue', done);
      resolve();
    };
    const timer = setTimeout(done, 50); // for browsers without the event
    encoder.addEventListener('dequeue', done);
  });

function bytesOf(source: AllowSharedBufferSource): Uint8Array<ArrayBuffer> {
  const view = ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
  return new Uint8Array(view);
}
function sampleOf(chunk: EncodedVideoChunk | EncodedAudioChunk, duration: number): Sample {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  return { data, duration, key: chunk.type === 'key' };
}

/** The best this browser can write. Sites like H.264 best. */
async function videoConfig(width: number, height: number): Promise<VideoEncoderConfig> {
  for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42e028', 'vp09.00.40.08']) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      framerate: FPS,
      bitrate: BITRATE,
      ...(codec.startsWith('avc1') ? { avc: { format: 'avc' as const } } : {}),
    };
    if ((await VideoEncoder.isConfigSupported(config).catch(() => undefined))?.supported)
      return config;
  }
  throw new Error('This browser cannot write video at this size.');
}

/** The clip's sound, exactly as it is. */
async function copySound({ file, audio }: Source, seconds: number): Promise<Track> {
  const { packets, timescale, entry, skip } = audio!;
  const read = packetReader(file);
  const samples: Sample[] = [];
  for (const p of packets) {
    if (p.time >= seconds) break;
    samples.push({ data: await read(p), duration: p.duration, key: true });
  }
  return { codec: 'mp4a', timescale, entry, skip, samples };
}

/** The clip's sound, compressed again, or nothing if it is silent. */
async function soundOf(source: File, seconds: number): Promise<Track | undefined> {
  const sampleRate = 48000;
  let sound: AudioBuffer;
  try {
    const audio = new OfflineAudioContext(2, 1, sampleRate);
    sound = await audio.decodeAudioData(await source.arrayBuffer());
  } catch {
    return undefined; // no sound track
  }
  if (typeof AudioEncoder !== 'function') throw new Error('this browser cannot write sound.');
  const channels = Math.min(2, sound.numberOfChannels);
  const base = { sampleRate, numberOfChannels: channels, bitrate: 160_000 };
  let codec: string | undefined;
  for (const c of ['mp4a.40.2', 'opus'])
    if (!codec && (await AudioEncoder.isConfigSupported({ ...base, codec: c })).supported)
      codec = c;
  if (!codec) throw new Error('this browser cannot write sound.');

  const track: Track = {
    timescale: sampleRate,
    samples: [],
    codec,
    audio: { channels, sampleRate },
  };
  let failure: Error | undefined;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const { description } = meta?.decoderConfig ?? {};
      if (description) track.description = bytesOf(description);
      const length = codec === 'opus' ? ((chunk.duration ?? 20_000) * sampleRate) / 1e6 : 1024;
      track.samples.push(sampleOf(chunk, Math.round(length)));
    },
    error: (e) => (failure = e),
  });
  encoder.configure({ ...base, codec });
  const total = Math.min(sound.length, Math.round(seconds * sampleRate));
  const block = 4800;
  for (let at = 0; at < total && !failure; at += block) {
    const n = Math.min(block, total - at);
    const planar = new Float32Array(n * channels);
    for (let c = 0; c < channels; c++)
      planar.set(sound.getChannelData(c).subarray(at, at + n), c * n);
    const data = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: n,
      numberOfChannels: channels,
      timestamp: Math.round((at * 1e6) / sampleRate),
      data: planar,
    });
    encoder.encode(data);
    data.close();
  }
  if (!failure) await encoder.flush();
  if (failure) throw failure;
  encoder.close();
  return track.samples.length > 0 ? track : undefined;
}
