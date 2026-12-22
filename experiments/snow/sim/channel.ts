/**
 * A simulated screen filmed by a simulated phone. Everything is computed in
 * linear light and only turned into 8-bit camera luma at the very end, in the
 * order it happens physically:
 *
 *   screen refresh + pixel response -> perspective + lens distortion ->
 *   optical + motion blur -> vignette + glare -> shot/read noise ->
 *   ISP sharpening -> tone curve -> 8 bits
 *
 * with a rolling shutter, so different rows of one capture see different
 * moments. It is a model: it leaves out autofocus hunting, temporal noise
 * reduction, video stabilisation and reflections of actual objects.
 */
import { readFileSync } from 'node:fs';
import { xorshift32 } from '../src/prng.ts';

export interface Picture {
  /** 8-bit greys, row-major modules. */
  grid: Uint8Array;
  width: number;
  height: number;
  /** White margin around the grid, in modules. */
  margin: number;
}

export interface Luma {
  data: Uint8Array;
  width: number;
  height: number;
}

export interface ChannelOptions {
  width: number;
  height: number;
  /** Fraction of the camera frame that the picture (with margin) may span. */
  fill: number;
  cameraFps: number;
  /** Time to read the sensor top to bottom, ms. */
  readoutMs: number;
  exposureMs: number;
  /** Sender frame rate; frames change on the next 60 Hz (refreshHz) refresh. */
  displayFps: number;
  refreshHz: number;
  /** Pixel response time constant, ms (LCD ~4, OLED ~0.5). */
  responseMs: number;
  /** True when the phone is turned 90 degrees, so the shutter sweeps sideways. */
  sidewaysShutter: boolean;
  /** Optical blur sigma in camera pixels. */
  blur: number;
  /** Hand shake: rms speed in camera pixels per camera frame. */
  shake: number;
  tilt: number;
  yaw: number;
  pitch: number;
  lens: number;
  vignette: number;
  glare: number;
  /** White level as a fraction of sensor saturation. */
  exposureLevel: number;
  /** Noise at white level, and dark noise, relative to white. */
  shotNoise: number;
  readNoise: number;
  sharpen: number;
  /** Display transfer curve, and black level relative to white. */
  displayGamma: number;
  black: number;
  /** Strength of the camera's S-shaped contrast curve on top of sRGB. */
  contrast: number;
  /** Strength of the visible display pixel grid, and its pitch in modules. */
  pixelGrid: number;
  pixelsPerModule: number;
  oversample: number;
  /** Edge-preserving smoothing strength inside a frame, 0..1 (as phone ISPs do). */
  denoise: number;
  /** Blend towards the previous frame where the change looks like noise, 0..1. */
  temporalDenoise: number;
  /** JPEG quality of the capture (USB webcams deliver MJPEG); 0 = uncompressed. */
  jpeg: number;
  seed: number;
}

export const TYPICAL: ChannelOptions = {
  width: 1920,
  height: 1080,
  fill: 0.92,
  // Not 30: real clocks drift, and at 29 a one-second test sweeps every camera/screen phase once.
  cameraFps: 29,
  readoutMs: 20,
  exposureMs: 8,
  displayFps: 30,
  refreshHz: 60,
  responseMs: 4,
  sidewaysShutter: false,
  blur: 0.7,
  shake: 1.5,
  tilt: 2,
  yaw: 6,
  pitch: 4,
  lens: 0.012,
  vignette: 0.25,
  glare: 0.03,
  exposureLevel: 0.7,
  shotNoise: 0.015,
  readNoise: 0.005,
  sharpen: 0.4,
  displayGamma: 2.2,
  black: 0.004,
  contrast: 0.06,
  pixelGrid: 0.1,
  pixelsPerModule: 3,
  oversample: 2,
  denoise: 0.3,
  temporalDenoise: 0.3,
  jpeg: 0,
  seed: 1,
};

/** Steady hands or a stand, good light, sharp lens. */
export const GOOD: Partial<ChannelOptions> = {
  blur: 0.55,
  shake: 0.3,
  exposureMs: 5,
  shotNoise: 0.008,
  readNoise: 0.003,
  tilt: 0.7,
  yaw: 2,
  pitch: 2,
  lens: 0.005,
};
/** Dim room, older phone, unsteady hands, soft focus. */
export const HARD: Partial<ChannelOptions> = {
  blur: 1.1,
  shake: 4,
  exposureMs: 16,
  readoutMs: 28,
  shotNoise: 0.035,
  readNoise: 0.015,
  tilt: 5,
  yaw: 14,
  pitch: 10,
  denoise: 0.6,
  temporalDenoise: 0.6,
  lens: 0.03,
  vignette: 0.4,
  glare: 0.08,
  responseMs: 6,
  sharpen: 0.8,
};

/** A 1080p USB webcam: fixed focus, soft, noisy, MJPEG. */
export const WEBCAM: Partial<ChannelOptions> = {
  blur: 0.95,
  shake: 0.5,
  exposureMs: 16,
  readoutMs: 30,
  shotNoise: 0.025,
  readNoise: 0.01,
  jpeg: 85,
  lens: 0.03,
  denoise: 0.6,
  temporalDenoise: 0.6,
  sharpen: 0.8,
};
export const PRESETS: Record<string, Partial<ChannelOptions>> = {
  good: GOOD,
  typical: {},
  hard: HARD,
  webcam: WEBCAM,
};

type Mat3 = number[];
function invert(m: Mat3): Mat3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h,
    B = f * g - d * i,
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    A,
    c * h - b * i,
    b * f - c * e,
    B,
    a * i - c * g,
    c * d - a * f,
    C,
    b * g - a * h,
    a * e - b * d,
  ].map((x) => x / det);
}

export class Channel {
  readonly o: ChannelOptions;
  private readonly rnd: () => number;
  private readonly start: number;
  private pos = { x: 0, y: 0, vx: 0, vy: 0, roll: 0 };
  /** Truth from the last capture, for diagnostics: module -> camera pixel. */
  truth: (mx: number, my: number) => [number, number] = () => [0, 0];
  pixelsPerModule = 0;

  constructor(o: Partial<ChannelOptions> = {}) {
    this.o = { ...TYPICAL, ...o };
    const next = xorshift32(this.o.seed * 7919 + 13);
    this.rnd = () => next() / 2 ** 32;
    this.start = 200 + this.rnd() * 100;
  }

  /** Fast noise for pixels: a shuffled walk through a table of true Gaussians. */
  private table?: Float32Array;
  private noise(): Float32Array {
    return (this.table ??= Float32Array.from({ length: 1 << 18 }, () => this.gauss()));
  }

  private gauss(): number {
    return Math.sqrt(-2 * Math.log(1 - this.rnd())) * Math.cos(6.283185307 * this.rnd());
  }

  private switchTime(frame: number): number {
    const { displayFps, refreshHz } = this.o;
    return (Math.ceil((frame * refreshHz) / displayFps - 1e-6) * 1000) / refreshHz;
  }

  /** Films camera frame `k`; `picture(n)` supplies the sender's n-th frame. */
  capture(k: number, picture: (n: number) => Picture): Luma {
    const { o } = this;
    const { width: W, height: H, oversample: S } = o;
    const t0 = this.start + (k * 1000) / o.cameraFps;

    // --- pose, with a hand tremor that is smooth in time ---
    const p = this.pos;
    p.vx = 0.8 * p.vx + 0.6 * o.shake * this.gauss();
    p.vy = 0.8 * p.vy + 0.6 * o.shake * this.gauss();
    p.x = 0.93 * p.x + p.vx;
    p.y = 0.93 * p.y + p.vy;
    p.roll = 0.95 * p.roll + 0.02 * o.shake * this.gauss();
    const rad = Math.PI / 180;

    const first = Math.max(0, Math.floor((t0 * o.displayFps) / 1000) - 3);
    const pics: Picture[] = [];
    const FRAMES = 9;
    for (let i = 0; i < FRAMES; i++) {
      const n = first + i;
      pics.push(
        this.switchTime(n) <= t0 + o.readoutMs + o.exposureMs ? picture(n) : pics[pics.length - 1],
      );
    }
    const pic = pics[0];
    const mw = pic.width + 2 * pic.margin;
    const mh = pic.height + 2 * pic.margin;
    const scale = Math.min((o.fill * W) / mw, (o.fill * H) / mh);
    this.pixelsPerModule = scale;

    const f = 1.3 * W;
    const cy = Math.cos(o.yaw * rad),
      sy = Math.sin(o.yaw * rad);
    const cp = Math.cos(o.pitch * rad),
      sp = Math.sin(o.pitch * rad);
    const cr = Math.cos((o.tilt + p.roll) * rad),
      sr = Math.sin((o.tilt + p.roll) * rad);
    const r1 = [cy * cr, cp * sr + sp * sy * cr, sp * sr - cp * sy * cr];
    const r2 = [-cy * sr, cp * cr - sp * sy * sr, sp * cr + cp * sy * sr];
    const D = f / scale;
    const M: Mat3 = [
      f * r1[0] + (W / 2 + p.x) * r1[2],
      f * r2[0] + (W / 2 + p.x) * r2[2],
      (W / 2 + p.x) * D,
      f * r1[1] + (H / 2 + p.y) * r1[2],
      f * r2[1] + (H / 2 + p.y) * r2[2],
      (H / 2 + p.y) * D,
      r1[2],
      r2[2],
      D,
    ];
    const I = invert(M);
    const hx = pic.width / 2,
      hy = pic.height / 2;
    const half2 = (W * W + H * H) / 4;
    this.truth = (mx, my) => {
      const X = mx - hx,
        Y = my - hy;
      const w = M[6] * X + M[7] * Y + M[8];
      const ux = (M[0] * X + M[1] * Y + M[2]) / w - W / 2,
        uy = (M[3] * X + M[4] * Y + M[5]) / w - H / 2;
      let x = ux,
        y = uy;
      for (let i = 0; i < 6; i++) {
        const q = 1 + (o.lens * (x * x + y * y)) / half2;
        x = ux / q;
        y = uy / q;
      }
      const row = o.sidewaysShutter ? (x + W / 2) / W : (y + H / 2) / H;
      const shift = ((row - 0.5) * o.readoutMs * o.cameraFps) / 1000;
      return [x + W / 2 + p.vx * shift, y + H / 2 + p.vy * shift];
    };

    // --- which mix of sender frames each (shutter line, screen row) sees ---
    const lines = o.sidewaysShutter ? W : H;
    const BINS = 64;
    const weights = new Float32Array(lines * BINS * FRAMES);
    const on = Array.from({ length: FRAMES }, (_, i) => this.switchTime(first + i));
    const STEPS = 12;
    for (let l = 0; l < lines; l++) {
      const open = t0 + (l / lines) * o.readoutMs;
      for (let b = 0; b < BINS; b++) {
        const at = (l * BINS + b) * FRAMES;
        const scan = ((b + 0.5) / BINS) * (950 / o.refreshHz);
        for (let s = 0; s < STEPS; s++) {
          const t = open + ((s + 0.5) / STEPS) * o.exposureMs - scan;
          let left = 1;
          for (let i = FRAMES - 1; i >= 0 && left > 1e-4; i--) {
            if (t < on[i]) continue;
            const w = i === 0 ? left : left * (1 - Math.exp(-(t - on[i]) / o.responseMs));
            weights[at + i] += w / STEPS;
            left -= w;
          }
        }
      }
    }

    // --- light arriving at the sensor, oversampled ---
    const K = kernel();
    const stride = pic.width * pic.height;
    const ripple = Float32Array.from(
      { length: 256 },
      (_, i) => 0.5 * o.pixelGrid * Math.cos((i / 256) * 6.283185307),
    );
    const from = new Uint8Array(lines * BINS),
      to = new Uint8Array(lines * BINS);
    for (let i = 0; i < from.length; i++) {
      let a = 0,
        b = FRAMES;
      while (a < FRAMES - 1 && weights[i * FRAMES + a] < 1e-4) a++;
      while (b > a + 1 && weights[i * FRAMES + b - 1] < 1e-4) b--;
      from[i] = a;
      to[i] = b;
    }
    K.reset();
    const params = new Float32Array(26);
    const rowShift = (o.readoutMs * o.cameraFps) / 1000;
    params.set([
      ...I,
      hx,
      hy,
      o.lens,
      half2,
      p.vx * rowShift,
      p.vy * rowShift,
      pic.margin,
      mh,
      256 * o.pixelsPerModule,
      o.black,
    ]);
    new Int32Array(params.buffer).set([W, H, S, pic.width, pic.height, lines, BINS], 19);
    const tail = new Float32Array(28);
    tail.set(params);
    new Int32Array(tail.buffer).set([FRAMES, o.sidewaysShutter ? 1 : 0], 26);
    const grids = K.alloc(stride * FRAMES);
    pics.forEach((q, i) => K.u8(grids, stride * FRAMES).set(q.grid, i * stride));
    const w2 = W * S,
      h2 = H * S;
    const lightAt = K.alloc(w2 * h2 * 4);
    K.exports.sense(
      K.put(tail),
      grids,
      K.put(weights),
      K.put(from),
      K.put(to),
      K.put(ripple),
      K.put(
        Float32Array.from(
          { length: 256 },
          (_, v) => o.black + (1 - o.black) * (v / 255) ** o.displayGamma,
        ),
      ),
      lightAt,
    );

    // --- blur: optics plus motion during the exposure, then down to sensor pixels ---
    const during = (o.exposureMs * o.cameraFps) / 1000;
    const sx = Math.sqrt(o.blur ** 2 + (p.vx * during) ** 2 / 12) * S;
    const syy = Math.sqrt(o.blur ** 2 + (p.vy * during) ** 2 / 12) * S;
    const sensor = downsample(K, lightAt, w2, h2, S, sx, syy);

    // --- vignette, glare, noise ---
    const gx = W * 0.7,
      gy = H * 0.25;
    const table = this.noise();
    for (let y = 0; y < H; y++) {
      let at = (this.rnd() * table.length) | 0;
      for (let x = 0; x < W; x++) {
        const dx = x - W / 2,
          dy = y - H / 2;
        const i = y * W + x;
        const g = o.glare / (1 + ((x - gx) * (x - gx) + (y - gy) * (y - gy)) / (0.05 * W * W));
        at = (at + 1) & (table.length - 1);
        const v = sensor[i] * (1 - (o.vignette * (dx * dx + dy * dy)) / half2) + g;
        sensor[i] = v + Math.sqrt(o.shotNoise ** 2 * v + o.readNoise ** 2) * table[at];
      }
    }

    // --- the phone's own processing: unsharp mask, tone curve, 8 bits ---
    if (o.sharpen > 0) {
      const soft = downsample(K, K.put(sensor), W, H, 1, 1, 1);
      for (let i = 0; i < sensor.length; i++) sensor[i] += o.sharpen * (sensor[i] - soft[i]);
    }
    const lut = new Uint8Array(4097);
    for (let i = 0; i <= 4096; i++) {
      const v = (i / 4096) * 1.5;
      const e = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
      const curve = e - o.contrast * Math.sin(6.283185307 * Math.min(1, e));
      lut[i] = Math.max(0, Math.min(255, Math.round(255 * curve)));
    }
    const data = new Uint8Array(W * H);
    for (let i = 0; i < data.length; i++) {
      const v = (sensor[i] * o.exposureLevel * 4096) / 1.5;
      data[i] = lut[v < 0 ? 0 : v > 4096 ? 4096 : v | 0];
    }
    if (o.denoise > 0) smoothFlat(data, W, H, o.denoise);
    if (o.temporalDenoise > 0) {
      const prev = this.previous;
      if (prev) {
        for (let i = 0; i < data.length; i++) {
          const d = prev[i] - data[i];
          const similar = 1 - Math.abs(d) / 24;
          if (similar > 0) data[i] = Math.round(data[i] + o.temporalDenoise * similar * d);
        }
      }
      this.previous = data.slice();
    }
    if (o.jpeg > 0) jpegRoundTrip(data, W, H, o.jpeg);
    return { data, width: W, height: H };
  }
  private previous: Uint8Array | undefined;
}

/** Averages each pixel with those neighbours that look like it (a small bilateral filter). */
function smoothFlat(d: Uint8Array, w: number, h: number, strength: number): void {
  const src = d.slice();
  const weight = Float32Array.from(
    { length: 256 },
    (_, i) => strength * Math.exp(-((i / 14) ** 2)),
  );
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x,
        c = src[i];
      let s = c,
        n = 1;
      for (const o of [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1]) {
        const v = src[i + o],
          k = weight[v > c ? v - c : c - v];
        s += k * v;
        n += k;
      }
      d[i] = s / n + 0.5;
    }
  }
}

const JPEG_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113,
  92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
/** What JPEG does to the luma plane: quantize each 8x8 block's cosine coefficients. */
function jpegRoundTrip(d: Uint8Array, w: number, h: number, quality: number): void {
  const scale = quality < 50 ? 5000 / quality : 200 - 2 * quality;
  const q = JPEG_LUMA.map((v) => Math.max(1, Math.min(255, Math.floor((v * scale + 50) / 100))));
  const C = new Float32Array(64);
  for (let u = 0; u < 8; u++)
    for (let x = 0; x < 8; x++)
      C[u * 8 + x] = (u ? 0.5 : Math.SQRT1_2 / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  const a = new Float32Array(64),
    t = new Float32Array(64);
  for (let by = 0; by + 8 <= h; by += 8) {
    for (let bx = 0; bx + 8 <= w; bx += 8) {
      for (let y = 0; y < 8; y++)
        for (let u = 0; u < 8; u++) {
          let s = 0;
          for (let x = 0; x < 8; x++) s += C[u * 8 + x] * (d[(by + y) * w + bx + x] - 128);
          t[y * 8 + u] = s;
        }
      for (let v = 0; v < 8; v++)
        for (let u = 0; u < 8; u++) {
          let s = 0;
          for (let y = 0; y < 8; y++) s += C[v * 8 + y] * t[y * 8 + u];
          a[v * 8 + u] = Math.round(s / q[v * 8 + u]) * q[v * 8 + u];
        }
      for (let y = 0; y < 8; y++)
        for (let u = 0; u < 8; u++) {
          let s = 0;
          for (let v = 0; v < 8; v++) s += C[v * 8 + y] * a[v * 8 + u];
          t[y * 8 + u] = s;
        }
      for (let y = 0; y < 8; y++)
        for (let x = 0; x < 8; x++) {
          let s = 128.5;
          for (let u = 0; u < 8; u++) s += C[u * 8 + x] * t[y * 8 + u];
          d[(by + y) * w + bx + x] = s < 0 ? 0 : s > 255 ? 255 : s;
        }
    }
  }
}

/** Separable Gaussian blur (sigma in source samples), keeping every `S`-th sample. */
function downsample(
  K: Kernel,
  src: number,
  w: number,
  h: number,
  S: number,
  sx: number,
  sy: number,
): Float32Array {
  // A box of S samples is the sensor pixel's own aperture.
  const taps = (sigma: number): Float32Array => {
    const r = Math.ceil(3 * sigma + S / 2);
    const k = new Float32Array(2 * r + S);
    let sum = 0;
    for (let i = 0; i < k.length; i++) {
      for (let b = 0; b < S; b++) k[i] += Math.exp(-((i - r - b) ** 2) / (2 * sigma * sigma));
      sum += k[i];
    }
    return k.map((x) => x / sum);
  };
  const kx = taps(sx),
    ky = taps(sy);
  const tmp = K.alloc((w / S) * h * 4);
  const out = K.alloc((w / S) * (h / S) * 4);
  K.exports.blur(src, w, h, S, K.put(kx), kx.length, K.put(ky), ky.length, tmp, out);
  return K.f32(out, (w / S) * (h / S)).slice();
}

/** Bump allocator over the simulator's WebAssembly memory. */
class Kernel {
  exports: any;
  private memory: WebAssembly.Memory;
  private top = 0;
  constructor() {
    const file = new URL('./kernel.wasm', import.meta.url);
    this.exports = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(file))).exports;
    this.memory = this.exports.memory;
    this.reset();
  }
  reset(): void {
    this.top = (this.exports.heapBase() + 63) & ~63;
  }
  alloc(bytes: number): number {
    const at = this.top;
    this.top = (at + bytes + 63) & ~63;
    const short = this.top - this.memory.buffer.byteLength;
    if (short > 0) this.memory.grow(Math.ceil(short / 65536));
    return at;
  }
  put(a: Float32Array | Uint8Array): number {
    const at = this.alloc(a.byteLength);
    new Uint8Array(this.memory.buffer, at, a.byteLength).set(
      new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
    );
    return at;
  }
  u8(at: number, n: number): Uint8Array {
    return new Uint8Array(this.memory.buffer, at, n);
  }
  f32(at: number, n: number): Float32Array {
    return new Float32Array(this.memory.buffer, at, n);
  }
}
let shared: Kernel | undefined;
const kernel = (): Kernel => (shared ??= new Kernel());

/** Writes a luma image as PGM, for looking at. */
export function toPgm(l: Luma): Uint8Array {
  const head = new TextEncoder().encode(`P5\n${l.width} ${l.height}\n255\n`);
  const out = new Uint8Array(head.length + l.data.length);
  out.set(head);
  out.set(l.data, head.length);
  return out;
}
