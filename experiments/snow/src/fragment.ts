import { fitHomography, homographyAt, solve, Warp, type Homography } from './geometry.ts';
import { decodeHeader, HEADER_CODED_BITS, type FrameHeader } from './header.ts';
import {
  ACROSS,
  CELL,
  CELL_DATA,
  DOWN,
  headerSalt,
  isHeaderPlace,
  MAX_CELLS,
  MAX_PILOTS,
  MIN_CELLS,
  PHASES,
  pilotBit,
  scramble,
} from './layout.ts';

/*
 * Finds the grid in any fragment of a frame, with no corner in sight.
 *
 *  1. Edges between modules can only be where the grid lines are, so the
 *     strength of edges has a rhythm: a Fourier transform shows the size and
 *     direction of the modules, however random they are.
 *  2. Followed outwards from there like a radio follows a carrier, the phase of
 *     that rhythm says where every grid line is, lens and perspective included.
 *  3. The pilots, one module in 64, are products of a value for the column and
 *     one for the row. Of the 64 places they could be, only the right one has
 *     that structure, and the two sequences of values say which part it is.
 *  4. A header cell, never far away, confirms this and gives the size of the grid.
 */

export interface Photo {
  width: number;
  height: number;
  /** Greys as the camera gave them, and in linear light. */
  src: Uint8Array;
  lin: Int16Array;
}

export interface Fragment {
  header: FrameHeader;
  /** Matching places: module x and y, then pixel x and y. */
  points: number[][];
  /** Pixels per module. */
  pitch: number;
}

/** A vector of the rhythm: cycles per pixel. */
type Wave = [number, number];

const SIZE = 256; // a power of two
/** A window that fades towards its edges. */
const hann = (n: number): Float64Array =>
  Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n));
const COS = Float64Array.from({ length: SIZE / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / SIZE));
const SIN = Float64Array.from({ length: SIZE / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / SIZE));

/** In-place FFT of SIZE values, `step` apart from `at`. */
function fft(re: Float64Array, im: Float64Array, at: number, step: number): void {
  for (let i = 1, j = 0; i < SIZE; i++) {
    let bit = SIZE >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const a = at + i * step,
        b = at + j * step;
      const r = re[a],
        m = im[a];
      re[a] = re[b];
      im[a] = im[b];
      re[b] = r;
      im[b] = m;
    }
  }
  for (let len = 2; len <= SIZE; len <<= 1) {
    const half = len >> 1,
      turn = SIZE / len;
    for (let i = 0; i < SIZE; i += len) {
      for (let k = 0; k < half; k++) {
        const a = at + (i + k) * step,
          b = a + half * step;
        const c = COS[k * turn],
          s = SIN[k * turn];
        const r = re[b] * c - im[b] * s,
          m = re[b] * s + im[b] * c;
        re[b] = re[a] - r;
        im[b] = im[a] - m;
        re[a] += r;
        im[a] += m;
      }
    }
  }
}

const HANN = hann(SIZE);

/** Squared contrast between neighbours: large at the edges of modules. */
function edges({ src, width, height }: Photo): Float32Array {
  const out = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    for (let i = y * width + 1; i < (y + 1) * width - 1; i++) {
      const dx = src[i + 1] - src[i - 1],
        dy = src[i + width] - src[i - width];
      out[i] = dx * dx + dy * dy;
    }
  }
  return out;
}

/** Share of the contrast of pilots that their product has to explain. Other modules get to 0.3. */
const LEAST_SHARE = 0.4;

/** Two circles around a line in the spectrum, to compare it with. */
const AROUND = Array.from({ length: 32 }, (_, k) => {
  const a = (k * Math.PI) / 16,
    d = k & 1 ? 5 : 8;
  return [Math.round(d * Math.cos(a)), Math.round(d * Math.sin(a))];
});

/** How far above its surroundings a line in the spectrum has to be. Chance gets to 15, real grids past 60. */
const STANDS_OUT = 25;

/** The two strongest rhythms at right angles in a square of the picture, if there are any. */
function rhythm(photo: Photo, scale: number, x0: number, y0: number): [Wave, Wave] | null {
  const width = SIZE + 2;
  const edge = edges(shrink(photo, scale, x0 - 1, y0 - 1, width, width));
  const re = new Float64Array(SIZE * SIZE),
    im = new Float64Array(SIZE * SIZE);
  let mean = 0;
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) mean += edge[(y + 1) * width + x + 1];
  mean /= SIZE * SIZE;
  if (mean < 20) return null; // nothing here but a blank wall
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++)
      re[y * SIZE + x] = (edge[(y + 1) * width + x + 1] - mean) * HANN[x] * HANN[y];
  for (let y = 0; y < SIZE; y++) fft(re, im, y * SIZE, 1);
  for (let x = 0; x < SIZE; x++) fft(re, im, x, SIZE);
  const power = new Float64Array(SIZE * SIZE);
  for (let i = 0; i < power.length; i++) power[i] = re[i] * re[i] + im[i] * im[i];
  const at = (x: number, y: number): number => power[(y & (SIZE - 1)) * SIZE + (x & (SIZE - 1))];

  let typical = 0;
  for (const p of power) typical += p / power.length;

  // Lines that stand out from their surroundings, in half of the plane: the other half mirrors it.
  const found: { wave: Wave; score: number }[] = [];
  const H = SIZE / 2;
  for (let y = 0; y < H; y++) {
    for (let x = -H + 1; x < H; x++) {
      if (y === 0 && x <= 0) continue;
      const r = x * x + y * y;
      if (r < (0.11 * SIZE) ** 2 || r > (0.56 * SIZE) ** 2) continue;
      const p = at(x, y);
      if (p < typical) continue;
      if (p < at(x - 1, y) || p < at(x + 1, y) || p < at(x, y - 1) || p < at(x, y + 1)) continue;
      let around = 0;
      for (const [i, j] of AROUND) around += at(x + i, y + j);
      const score = (32 * p) / (around + 1e-9);
      if (score < STANDS_OUT) continue;
      const between = (l: number, m: number, n: number): number => {
        const [a, b, c] = [Math.log(l + 1e-9), Math.log(m + 1e-9), Math.log(n + 1e-9)];
        return Math.max(-0.5, Math.min(0.5, (a - c) / (2 * (a - 2 * b + c) || -1)));
      };
      found.push({
        wave: [
          (x + between(at(x - 1, y), p, at(x + 1, y))) / SIZE,
          (y + between(at(x, y - 1), p, at(x, y + 1))) / SIZE,
        ],
        score,
      });
    }
  }
  found.sort((a, b) => b.score - a.score);
  let best: { pair: [Wave, Wave]; score: number } | undefined;
  for (const [i, a] of found.slice(0, 16).entries()) {
    for (const b of found.slice(i + 1, 16)) {
      const la = Math.hypot(...a.wave),
        lb = Math.hypot(...b.wave);
      const cos = (a.wave[0] * b.wave[0] + a.wave[1] * b.wave[1]) / (la * lb);
      if (Math.abs(cos) > 0.35 || Math.max(la / lb, lb / la) > 1.5) continue;
      const score = Math.sqrt(a.score * b.score);
      if (!best || score > best.score) best = { pair: [a.wave, b.wave], score };
    }
  }
  if (!best) return null;
  // First the one that points right, then the one a quarter turn clockwise from it, which is down.
  let [a, b] = best.pair;
  if (Math.abs(a[0]) < Math.abs(b[0])) [a, b] = [b, a];
  if (a[0] < 0) a = [-a[0], -a[1]];
  if (a[0] * b[1] - a[1] * b[0] < 0) b = [-b[0], -b[1]];
  return [a, b];
}

/** Distance between the spots where the rhythm is followed, and the size of each, in pixels. */
const HOP = 48;
/** Sizes of the area to measure a phase in. Small ones follow a bent picture best, large ones a faint one. */
const WINDOWS = [64, 128];
const SOFT = new Map(WINDOWS.map((n) => [n, hann(n)]));

interface Spot {
  x: number;
  y: number;
  /** Module coordinates, from an origin not known yet. */
  u: number;
  v: number;
}

/** How far a wave is from where it was expected around (cx, cy), in cycles, and how clear it is. */
function phaseAt(
  edge: Float32Array,
  width: number,
  cx: number,
  cy: number,
  [fx, fy]: Wave,
  expected: number,
  size: number,
): { off: number; clear: number } {
  const soft = SOFT.get(size)!;
  const x0 = cx - size / 2,
    y0 = cy - size / 2;
  const c = new Float64Array(size),
    s = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    const a = 2 * Math.PI * fx * (i + 0.5 - size / 2);
    c[i] = Math.cos(a) * soft[i];
    s[i] = Math.sin(a) * soft[i];
  }
  let re = 0,
    im = 0,
    sum = 0,
    sq = 0,
    cross = 0,
    dcRe = 0,
    dcIm = 0,
    weight = 0;
  for (let j = 0; j < size; j++) {
    let rr = 0,
      ri = 0,
      rs = 0,
      rq = 0,
      rc = 0;
    const row = (y0 + j) * width + x0;
    for (let i = 0; i < size; i++) {
      const e = edge[row + i];
      rr += e * c[i];
      ri -= e * s[i];
      rs += e * soft[i];
      rq += e * e * soft[i] * soft[i];
      rc += e * soft[i] * soft[i];
    }
    const a = 2 * Math.PI * (fy * (j + 0.5 - size / 2) + expected);
    const co = Math.cos(a) * soft[j],
      si = Math.sin(a) * soft[j];
    re += rr * co + ri * si;
    im += ri * co - rr * si;
    dcRe += co;
    dcIm -= si;
    sum += rs * soft[j];
    sq += rq * soft[j] * soft[j];
    cross += rc * soft[j] * soft[j];
    weight += soft[j];
  }
  // Take away what the average brightness of the edges contributes.
  const mean = sum / (weight * weight);
  let ce = 0,
    se = 0;
  for (let i = 0; i < size; i++) {
    ce += c[i];
    se -= s[i];
  }
  re -= mean * (ce * dcRe - se * dcIm);
  im -= mean * (ce * dcIm + se * dcRe);
  let square = 0;
  for (const w of soft) square += w * w;
  const noise = sq - 2 * mean * cross + mean * mean * square * square;
  return { off: Math.atan2(im, re) / (2 * Math.PI), clear: (re * re + im * im) / (noise + 1e-9) };
}

/** Follows both waves from one spot to the next, as far as they reach. */
function follow(
  edge: Float32Array,
  width: number,
  height: number,
  startX: number,
  startY: number,
  waves: [Wave, Wave],
  size: number,
  most = Infinity,
): Spot[] {
  const nx = Math.floor((width - size - 2) / HOP) + 1,
    ny = Math.floor((height - size - 2) / HOP) + 1;
  const px = (i: number): number => 1 + size / 2 + i * HOP;
  const spots = new Array<Spot | undefined>(nx * ny);
  const tried = new Uint8Array(nx * ny);
  const clamp = (v: number, n: number): number => Math.max(0, Math.min(n - 1, v));
  const first =
    clamp(Math.round((startY - px(0)) / HOP), ny) * nx +
    clamp(Math.round((startX - px(0)) / HOP), nx);
  // Pixels to module coordinates: a plane to begin with, then whatever fits what has been seen.
  const [a, b] = waves;
  const ox = px(first % nx),
    oy = px(Math.floor(first / nx));
  let model: Homography = Float64Array.of(
    a[0], a[1], -a[0] * ox - a[1] * oy,
    b[0], b[1], -b[0] * ox - b[1] * oy,
    0, 0, 1,
  ); // prettier-ignore
  const out: Spot[] = [];
  let wave = [first];
  while (wave.length > 0 && out.length < most) {
    const fresh: number[] = [];
    for (const at of wave) {
      const i = at % nx,
        j = Math.floor(at / nx);
      const x = px(i),
        y = px(j);
      const here = homographyAt(model, x, y),
        right = homographyAt(model, x + 1, y),
        down = homographyAt(model, x, y + 1);
      // Neighbours know how far the lens has bent things already.
      let du = 0,
        dv = 0,
        n = 0;
      for (let q = Math.max(0, j - 1); q <= Math.min(ny - 1, j + 1); q++) {
        for (let p = Math.max(0, i - 1); p <= Math.min(nx - 1, i + 1); p++) {
          const s = spots[q * nx + p];
          if (!s) continue;
          const m = homographyAt(model, s.x, s.y);
          du += s.u - m[0];
          dv += s.v - m[1];
          n++;
        }
      }
      const u = here[0] + (n ? du / n : 0),
        v = here[1] + (n ? dv / n : 0);
      const pu = phaseAt(edge, width, x, y, [right[0] - here[0], down[0] - here[0]], u, size);
      const pv = phaseAt(edge, width, x, y, [right[1] - here[1], down[1] - here[1]], v, size);
      const slack = n ? 0.22 : 0.5;
      if (Math.min(pu.clear, pv.clear) < 5) continue;
      if (Math.abs(pu.off) > slack || Math.abs(pv.off) > slack) continue;
      const spot = { x, y, u: u + pu.off, v: v + pv.off };
      spots[at] = spot;
      out.push(spot);
      fresh.push(at);
    }
    tried[first] = 1;
    if (out.length >= 6) {
      const fit = fitHomography(
        out.map((s) => [s.x, s.y, s.u, s.v]),
        out.length < 20 ? 0.03 : 1e-3,
      );
      if (fit) model = fit;
    }
    wave = [];
    for (const at of fresh) {
      const i = at % nx,
        j = Math.floor(at / nx);
      for (const [p, q] of [
        [i - 1, j],
        [i + 1, j],
        [i, j - 1],
        [i, j + 1],
      ]) {
        const next = q * nx + p;
        if (p < 0 || q < 0 || p >= nx || q >= ny || tried[next]) continue;
        tried[next] = 1;
        wave.push(next);
      }
    }
  }
  return out;
}

/** The modules of the fragment, one sample each, evened out. 0 where there is nothing to see. */
interface Modules {
  value: Float32Array;
  cols: number;
  rows: number;
  /** Lattice coordinates of its first module. */
  u0: number;
  v0: number;
}

/** Enough modules to recognise a place by, and no more than that: this is for one look only. */
const MOST = [320, 224];

function sample({ lin, width, height }: Photo, spots: Spot[], scale: number): Modules | null {
  const middle = (c: 'u' | 'v'): number =>
    spots.map((s) => s[c]).sort((a, b) => a - b)[spots.length >> 1];
  const range = (c: 'u' | 'v', most: number): [number, number] => {
    const all = spots.map((s) => s[c]);
    const [lo, hi] = [Math.min(...all), Math.max(...all)];
    const mid = middle(c);
    const from = Math.floor(Math.max(lo - 12, Math.min(mid - most / 2, hi + 12 - most)));
    return [from, Math.floor(Math.min(most, hi + 12 - from))];
  };
  const [u0, cols] = range('u', MOST[0]);
  const [v0, rows] = range('v', MOST[1]);
  if (cols < 64 || rows < 64) return null;
  const points = spots.map((s) => [s.u - u0, s.v - v0, s.x * scale, s.y * scale]);
  const h = fitHomography(points, 1e-3);
  if (!h) return null;
  const warp = new Warp(h, cols, rows);
  const xy = new Float64Array(2);
  warp.fit(
    points.map(([u, v, x, y]) => {
      warp.map(u, v, xy);
      return [u, v, x - xy[0], y - xy[1], 1];
    }),
    0.004,
  );
  const value = new Float32Array(cols * rows);
  const known = new Uint8Array(cols * rows);
  for (let v = 0; v < rows; v++) {
    for (let u = 0; u < cols; u++) {
      warp.map(u + 0.5, v + 0.5, xy);
      const x = xy[0] - 0.5,
        y = xy[1] - 0.5;
      const ix = Math.floor(x),
        iy = Math.floor(y);
      if (ix < 0 || iy < 0 || ix >= width - 1 || iy >= height - 1) continue;
      const fx = x - ix,
        fy = y - iy,
        at = iy * width + ix;
      const top = lin[at] + (lin[at + 1] - lin[at]) * fx,
        low = lin[at + width] + (lin[at + width + 1] - lin[at + width]) * fx;
      value[v * cols + u] = top + (low - top) * fy;
      known[v * cols + u] = 1;
    }
  }
  // Even out the lighting, block by block.
  const B = 16;
  const out = new Float32Array(cols * rows);
  for (let by = 0; by < rows; by += B) {
    for (let bx = 0; bx < cols; bx += B) {
      let n = 0,
        s = 0,
        q = 0;
      for (let y = Math.max(0, by - B / 2); y < Math.min(rows, by + 1.5 * B); y++) {
        for (let x = Math.max(0, bx - B / 2); x < Math.min(cols, bx + 1.5 * B); x++) {
          const i = y * cols + x;
          if (!known[i]) continue;
          n++;
          s += value[i];
          q += value[i] * value[i];
        }
      }
      if (n < 64) continue;
      const mean = s / n,
        gain = 1 / Math.sqrt(Math.max(1, q / n - mean * mean));
      for (let y = by; y < Math.min(rows, by + B); y++)
        for (let x = bx; x < Math.min(cols, bx + B); x++) {
          const i = y * cols + x;
          if (known[i]) out[i] = Math.max(-2, Math.min(2, (value[i] - mean) * gain));
        }
    }
  }
  return { value: out, cols, rows, u0, v0 };
}

/** One value for each column and row of pilots, if they started at (du, dv). */
interface Product {
  du: number;
  dv: number;
  across: Float64Array;
  down: Float64Array;
  /** Share of all contrast that such a product explains. */
  share: number;
}

function factor({ value, cols, rows }: Modules, du: number, dv: number): Product {
  const nu = Math.floor((cols - 1 - du) / 8) + 1,
    nv = Math.floor((rows - 1 - dv) / 8) + 1;
  const m = new Float64Array(nu * nv);
  let total = 0;
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const v = value[(dv + 8 * j) * cols + du + 8 * i];
      m[j * nu + i] = v;
      total += v * v;
    }
  }
  const across = new Float64Array(nu);
  let down = new Float64Array(nv);
  // Start from the most telling row: any start that is not at right angles to the answer will do.
  let start = 0,
    most = -1;
  for (let j = 0; j < nv; j++) {
    let s = 0;
    for (let k = 0; k < nv; k++) {
      let dot = 0;
      for (let i = 0; i < nu; i++) dot += m[j * nu + i] * m[k * nu + i];
      s += dot * dot;
    }
    if (s > most) [most, start] = [s, j];
    if (nv > 12) j += 2;
  }
  down[start] = 1;
  let strength = 0;
  for (let pass = 0; pass < 8; pass++) {
    let norm = 0;
    for (let i = 0; i < nu; i++) {
      let s = 0;
      for (let j = 0; j < nv; j++) s += m[j * nu + i] * down[j];
      across[i] = s;
      norm += s * s;
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < nu; i++) across[i] /= norm;
    const next = new Float64Array(nv);
    let sq = 0;
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) next[j] += m[j * nu + i] * across[i];
      sq += next[j] * next[j];
    }
    strength = sq;
    const scale = 1 / (Math.sqrt(sq) || 1);
    down = next.map((v) => v * scale);
  }
  return { du, dv, across, down, share: strength / (total + 1e-9) };
}

/** The two likeliest of the 64 places that the pilots could be in. */
function products(modules: Modules): Product[] {
  const all: Product[] = [];
  for (let dv = 0; dv < 8; dv++) for (let du = 0; du < 8; du++) all.push(factor(modules, du, dv));
  return all.sort((a, b) => b.share - a.share).slice(0, 2);
}

/** Where a run of values fits in a sequence: value `i` belongs to place `at + way * i`. */
interface Match {
  at: number;
  way: 1 | -1;
  sign: number;
  /** 1 for a perfect fit. */
  score: number;
}

function match(run: Float64Array, sequence: Uint8Array, way: 1 | -1): Match[] {
  const n = run.length;
  const all: Match[] = [];
  const least = Math.min(n, 10);
  for (let at = -n; at < MAX_PILOTS + n; at++) {
    let even = 0,
      odd = 0,
      sq = 0,
      count = 0;
    for (let i = 0; i < n; i++) {
      const k = at + way * i;
      if (k < 0 || k >= MAX_PILOTS) continue;
      const v = sequence[k] ? run[i] : -run[i];
      if (k & 1) odd += v;
      else even += v;
      sq += run[i] * run[i];
      count++;
    }
    if (count < least || sq < 0.3) continue;
    // Two of the four phases flip every other value; two of them mixed leave only every other one.
    const dot = Math.max(Math.abs(even + odd), Math.abs(even - odd));
    const plain = Math.abs(even + odd) >= Math.abs(even - odd);
    all.push({
      at,
      way,
      sign: Math.sign(plain ? even + odd : even - odd),
      // Values that fall outside the largest grid count against a place.
      score: dot / Math.sqrt(count),
    });
  }
  return all.sort((a, b) => b.score - a.score).slice(0, 2);
}

/** A way to place the fragment: from its own modules to those of the frame. */
interface Placing {
  score: number;
  /** Column and row of the frame, for a module of the fragment. */
  toFrame: (u: number, v: number) => [number, number];
}

function placings(p: Product): Placing[] {
  const [af, ab] = ([1, -1] as const).map((way) => match(p.across, ACROSS, way));
  const [df, db] = ([1, -1] as const).map((way) => match(p.down, DOWN, way));
  const [vf, vb] = ([1, -1] as const).map((way) => match(p.down, ACROSS, way));
  const [uf, ub] = ([1, -1] as const).map((way) => match(p.across, DOWN, way));
  const place = (m: Match, offset: number, c: number): number =>
    m.way === 1 ? c - offset + 8 * m.at + 3 : 8 * m.at + 4 + offset - c;
  const out: Placing[] = [];
  const add = (
    xs: Match[],
    ys: Match[],
    toFrame: (x: Match, y: Match) => Placing['toFrame'],
  ): void => {
    for (const x of xs)
      for (const y of ys) out.push({ score: x.score * y.score, toFrame: toFrame(x, y) });
  };
  // Upright, upside down, and on either side.
  const straight = (x: Match, y: Match): Placing['toFrame'] => {
    return (u, v) => [place(x, p.du, u), place(y, p.dv, v)];
  };
  const sideways = (x: Match, y: Match): Placing['toFrame'] => {
    return (u, v) => [place(x, p.dv, v), place(y, p.du, u)];
  };
  add(af, df, straight);
  add(ab, db, straight);
  add(vf, ub, sideways);
  add(vb, uf, sideways);
  return out.sort((a, b) => b.score - a.score);
}

/** Reads the headers of a fragment, supposing it is placed like this. */
function readHeader(m: Modules, { toFrame }: Placing): FrameHeader | null {
  const { value, cols, rows } = m;
  // Back from the frame to the fragment. Placings are whole steps and quarter turns.
  const o = toFrame(0.5, 0.5),
    a = toFrame(1.5, 0.5),
    b = toFrame(0.5, 1.5);
  const [axx, axy, bxx, bxy] = [a[0] - o[0], a[1] - o[1], b[0] - o[0], b[1] - o[1]];
  const back = (x: number, y: number): number => {
    const dx = x + 0.5 - o[0],
      dy = y + 0.5 - o[1];
    const u = Math.round(dx * axx + dy * axy),
      v = Math.round(dx * bxx + dy * bxy);
    return u > 0 && v > 0 && u < cols - 1 && v < rows - 1 ? v * cols + u : -1;
  };
  const corner = toFrame(cols - 0.5, rows - 0.5);
  const from = [0, 1].map((i) => Math.max(0, Math.floor(Math.min(o[i], corner[i]) / CELL)));
  const to = [0, 1].map((i) =>
    Math.min(MAX_CELLS - 1, Math.floor(Math.max(o[i], corner[i]) / CELL)),
  );
  if (to[0] < from[0] || to[1] < from[1]) return null;
  const wide = to[0] - from[0] + 1,
    high = to[1] - from[1] + 1;

  // Every pilot in view: where it is, and its value in each phase.
  const at: number[] = [],
    cell: number[] = [],
    bits: number[] = [];
  for (let v = 2 * from[1]; v < 2 * (to[1] + 1); v++) {
    for (let u = 2 * from[0]; u < 2 * (to[0] + 1); u++) {
      const i = back(8 * u + 3, 8 * v + 3);
      if (i < 0 || value[i] === 0) continue;
      at.push(i);
      cell.push(((v >> 1) - from[1]) * wide + (u >> 1) - from[0]);
      for (let p = 0; p < PHASES; p++) bits.push(pilotBit(u, v, p) ? 1 : -1);
    }
  }
  const n = at.length;
  if (n < 100) return null;
  /** How strongly each phase shows around each cell. */
  const amplitudes = (at: (i: number) => number): Float32Array => {
    const sum = new Float32Array(PHASES * wide * high),
      count = new Float32Array(wide * high),
      out = new Float32Array(PHASES * wide * high);
    for (let i = 0; i < n; i++) {
      const s = at(i);
      count[cell[i]]++;
      for (let p = 0; p < PHASES; p++) sum[p * wide * high + cell[i]] += s * bits[i * PHASES + p];
    }
    for (let y = 0; y < high; y++) {
      for (let x = 0; x < wide; x++) {
        for (let p = 0; p < PHASES; p++) {
          let s = 0,
            c = 0;
          for (let j = Math.max(0, y - 2); j <= Math.min(high - 1, y + 2); j++) {
            for (let i = Math.max(0, x - 2); i <= Math.min(wide - 1, x + 2); i++) {
              s += sum[(p * high + j) * wide + i];
              c += count[j * wide + i];
            }
          }
          out[(p * high + y) * wide + x] = c >= 16 ? Math.max(0, s / c) : 0;
        }
      }
    }
    return out;
  };
  let amplitude = amplitudes((i) => value[at[i]]);
  // Undo the worst of the blur: 3 x 3 modules and an offset, learned from the pilots.
  const T = 10,
    W = T + 1;
  const near = [-cols - 1, -cols, -cols + 1, -1, 0, 1, cols - 1, cols, cols + 1];
  const eq = new Float64Array(T * W);
  const x = new Float64Array(T);
  x[9] = 1;
  for (let i = 0; i < n; i++) {
    let target = 0;
    for (let p = 0; p < PHASES; p++)
      target += amplitude[p * wide * high + cell[i]] * bits[i * PHASES + p];
    near.forEach((d, k) => (x[k] = value[at[i] + d]));
    for (let r = 0; r < T; r++) {
      for (let c = 0; c < T; c++) eq[r * W + c] += x[r] * x[c];
      eq[r * W + T] += x[r] * target;
    }
  }
  for (let r = 0; r < T; r++) eq[r * W + r] += 0.02 * n;
  if (!solve(eq, T, 1)) return null;
  const clean = (i: number): number =>
    near.reduce((s, d, k) => s + eq[k * W + T] * value[i + d], eq[9 * W + T]);
  amplitude = amplitudes((i) => clean(at[i]));

  const headers: [number, number][] = [];
  for (let cy = from[1]; cy <= to[1]; cy++)
    for (let cx = from[0]; cx <= to[0]; cx++) if (isHeaderPlace(cx, cy)) headers.push([cx, cy]);
  const strength = [0, 1, 2, 3].map((p) =>
    headers.reduce(
      (s, [cx, cy]) => s + amplitude[(p * high + cy - from[1]) * wide + cx - from[0]],
      0,
    ),
  );
  const mask = new Uint8Array(HEADER_CODED_BITS);
  for (const p of [0, 1, 2, 3].sort((i, j) => strength[j] - strength[i]).slice(0, 2)) {
    if (strength[p] <= 0) continue;
    const llr = new Float32Array(HEADER_CODED_BITS);
    for (const [cx, cy] of headers) {
      const a = amplitude[(p * high + cy - from[1]) * wide + cx - from[0]];
      if (a <= 0) continue;
      mask.fill(0);
      scramble(mask, headerSalt(cx, cy), 0xbeef);
      for (let i = 0; i < CELL_DATA.length; i++) {
        const k = back(cx * CELL + (CELL_DATA[i] & 15), cy * CELL + (CELL_DATA[i] >> 4));
        if (k < 0 || value[k] === 0) continue;
        const s = a * clean(k);
        llr[i] += mask[i] ? -s : s;
      }
    }
    const h = decodeHeader(llr);
    if (!h || h.frame % PHASES !== p) continue;
    if (Math.min(h.cols, h.rows) < MIN_CELLS || Math.max(h.cols, h.rows) > MAX_CELLS) continue;
    return h;
  }
  return null;
}

/** Averages blocks of `scale` x `scale` pixels, for the part from (x0, y0) of the smaller picture. */
function shrink(
  { src, width }: Photo,
  scale: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): Photo {
  const out = new Uint8Array(w * h);
  const row = new Uint32Array(w);
  const half = (scale * scale) >> 1,
    shift = 2 * Math.log2(scale);
  for (let y = 0; y < h; y++) {
    row.fill(half);
    for (let j = 0; j < scale; j++) {
      let at = ((y0 + y) * scale + j) * width + x0 * scale;
      for (let x = 0; x < w; x++) for (let i = 0; i < scale; i++) row[x] += src[at++];
    }
    for (let x = 0; x < w; x++) out[y * w + x] = row[x] >> shift;
  }
  return { src: out, lin: new Int16Array(0), width: w, height: h };
}

/** Where to look, as fractions of the picture: the middle first. */
const PLACES = [
  [0.5, 0.5],
  [0.25, 0.3],
  [0.75, 0.7],
  [0.75, 0.3],
  [0.25, 0.7],
];
/** What to look for in every capture, as [scale, place]: a rhythm of small dots, larger ones, or huge ones. */
const LOOKS = [
  [1, 0],
  [2, 0],
  [4, 0],
  [1, 1],
  [2, 2],
  [1, 3],
  [2, 1],
  [1, 2],
];
const THOROUGH = [1, 2, 4, 8].flatMap((scale) => PLACES.map((_, place) => [scale, place]));
/** So many looks at a capture if there is no reason to expect anything. */
const GLANCE = 2;
/** This many spots tell whether it is worth following a rhythm all over the picture. */
const TASTE = 70;

/**
 * Finds the grid from any part of a frame. In a live view, `turn` counts the
 * captures without a find: all of them together look everywhere, but none takes
 * long. Without it this looks at all of LOOKS, or even more places if `patient`.
 */
export function findFragment(
  photo: Photo,
  { patient = false, turn }: { patient?: boolean; turn?: number } = {},
): Fragment | null {
  const looks = patient
    ? THOROUGH
    : turn === undefined
      ? LOOKS
      : LOOKS.slice((turn * GLANCE) % LOOKS.length).slice(0, GLANCE);
  let small: { scale: number; edge: Float32Array } | undefined;
  /** Overtones of larger dots, which show everywhere. */
  const skip = new Set<number>();
  for (const [scale, place] of looks) {
    if (skip.has(scale)) continue;
    const width = Math.floor(photo.width / scale),
      height = Math.floor(photo.height / scale);
    if (Math.min(width, height) < SIZE + 2) continue;
    const [fx, fy] = PLACES[place];
    const x0 = Math.round(1 + fx * (width - SIZE - 2)),
      y0 = Math.round(1 + fy * (height - SIZE - 2));
    const waves = rhythm(photo, scale, x0, y0);
    if (!waves) continue;
    if (small?.scale !== scale)
      small = {
        scale,
        edge: edges(scale === 1 ? photo : shrink(photo, scale, 0, 0, width, height)),
      };
    const { edge } = small;
    const track = (size: number, most?: number): Spot[] =>
      follow(edge, width, height, x0 + SIZE / 2, y0 + SIZE / 2, waves, size, most);
    let size = WINDOWS[0];
    let spots = track(size, TASTE);
    if (spots.length < 40) spots = track((size = WINDOWS[1]), TASTE);
    if (spots.length < 9) continue;
    let modules = sample(photo, spots, scale);
    if (!modules) continue;
    let best = products(modules);
    if (best[0].share < LEAST_SHARE) {
      if (spots.length >= 40) skip.add(scale);
      continue;
    }
    if (spots.length >= TASTE) {
      spots = track(size);
      modules = sample(photo, spots, scale);
      if (!modules) continue;
      best = products(modules);
    }
    for (const product of best) {
      if (product.share < LEAST_SHARE) break;
      for (const placing of placings(product).slice(0, 3)) {
        const header = readHeader(modules, placing);
        if (!header) continue;
        const points = spots.map((s) => [
          ...placing.toFrame(s.u - modules!.u0, s.v - modules!.v0),
          s.x * scale,
          s.y * scale,
        ]);
        const wave = (Math.hypot(...waves[0]) + Math.hypot(...waves[1])) / 2;
        return { header, points, pitch: scale / wave };
      }
    }
  }
  return null;
}
