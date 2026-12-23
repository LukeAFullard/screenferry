export type Homography = Float64Array; // 3x3, row-major

/** Solves a small dense system by Gaussian elimination with partial pivoting. `a` is n x (n + m), in place. */
export function solve(a: Float64Array, n: number, m: number): boolean {
  const w = n + m;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r * w + c]) > Math.abs(a[p * w + c])) p = r;
    if (Math.abs(a[p * w + c]) < 1e-12) return false;
    if (p !== c)
      for (let k = c; k < w; k++) [a[p * w + k], a[c * w + k]] = [a[c * w + k], a[p * w + k]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r * w + c] / a[c * w + c];
      if (f) for (let k = c; k < w; k++) a[r * w + k] -= f * a[c * w + k];
    }
  }
  for (let r = 0; r < n; r++) for (let k = 0; k < m; k++) a[r * w + n + k] /= a[r * w + r];
  return true;
}

export function homography(
  from: [number, number][],
  to: { x: number; y: number }[],
): Homography | null {
  const a = new Float64Array(8 * 9);
  for (let i = 0; i < 4; i++) {
    const [u, v] = from[i];
    const { x, y } = to[i];
    a.set([u, v, 1, 0, 0, 0, -u * x, -v * x, x], i * 18);
    a.set([0, 0, 0, u, v, 1, -u * y, -v * y, y], i * 18 + 9);
  }
  if (!solve(a, 8, 1)) return null;
  const h = new Float64Array(9);
  for (let i = 0; i < 8; i++) h[i] = a[i * 9 + 8];
  h[8] = 1;
  return h;
}

export function homographyAt(h: Homography, x: number, y: number): [number, number] {
  const w = 1 / (h[6] * x + h[7] * y + h[8]);
  return [(h[0] * x + h[1] * y + h[2]) * w, (h[3] * x + h[4] * y + h[5]) * w];
}

/**
 * The homography that fits many points (x, y, then where to) best. `flat` holds
 * back perspective, which a few points close together say little about.
 */
export function fitHomography(points: number[][], flat = 0): Homography | null {
  const middle = (i: number): number => points.reduce((s, p) => s + p[i], 0) / points.length;
  const [mx, my, mu, mv] = [0, 1, 2, 3].map(middle);
  const spread = (i: number, j: number, a: number, b: number): number =>
    Math.sqrt(points.reduce((s, p) => s + (p[i] - a) ** 2 + (p[j] - b) ** 2, 0) / points.length) ||
    1;
  const s = 1 / spread(0, 1, mx, my),
    t = 1 / spread(2, 3, mu, mv);
  const a = new Float64Array(8 * 9);
  for (const p of points) {
    const x = (p[0] - mx) * s,
      y = (p[1] - my) * s,
      u = (p[2] - mu) * t,
      v = (p[3] - mv) * t;
    for (const [row, to] of [
      [[x, y, 1, 0, 0, 0, -u * x, -u * y], u],
      [[0, 0, 0, x, y, 1, -v * x, -v * y], v],
    ] as [number[], number][]) {
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) a[r * 9 + c] += row[r] * row[c];
        a[r * 9 + 8] += row[r] * to;
      }
    }
  }
  for (const r of [6, 7]) a[r * 9 + r] += flat * points.length + 1e-9;
  if (!solve(a, 8, 1)) return null;
  const h = (i: number): number => a[i * 9 + 8];
  // Undo the scaling: first move and scale the source, then the other way round for the result.
  const m = [
    [h(0), h(1), h(2)],
    [h(3), h(4), h(5)],
    [h(6), h(7), 1],
  ].map(([x, y, w]) => [x * s, y * s, w - x * s * mx - y * s * my]);
  const out = new Float64Array(9);
  for (let c = 0; c < 3; c++) {
    out[c] = m[0][c] / t + mu * m[2][c];
    out[3 + c] = m[1][c] / t + mv * m[2][c];
    out[6 + c] = m[2][c];
  }
  if (Math.abs(out[8]) < 1e-12) return null;
  return out.map((v) => v / out[8]);
}

export type Move = (p: { x: number; y: number }) => { x: number; y: number };

/**
 * The move, turn and zoom that takes points (x, y, then where to) along. Those
 * more than `slack` away from what the others make of it are left out. If there
 * are not enough to tell, it is `guess`, shifted to where the first one is.
 */
export function similarity(points: number[][], slack: number, guess: Move): Move | null {
  if (points.length === 0) return null;
  const fit = (some: number[][]): ((x: number, y: number) => [number, number]) => {
    const [mx, my, mu, mv] = [0, 1, 2, 3].map(
      (i) => some.reduce((sum, p) => sum + p[i], 0) / some.length,
    );
    let c = 0,
      s = 0,
      q = 0;
    for (const [x, y, u, v] of some) {
      c += (x - mx) * (u - mu) + (y - my) * (v - mv);
      s += (x - mx) * (v - mv) - (y - my) * (u - mu);
      q += (x - mx) ** 2 + (y - my) ** 2;
    }
    if (some.length < 2 || q < 1) [c, s, q] = [1, 0, 1];
    return (x, y) => [
      mu + (c * (x - mx) - s * (y - my)) / q,
      mv + (s * (x - mx) + c * (y - my)) / q,
    ];
  };
  let kept = [points[0]];
  // Any two of them, and all that agree.
  for (const [i, a] of points.entries()) {
    for (const b of points.slice(i + 1)) {
      const f = fit([a, b]);
      const [o, e] = [f(0, 0), f(1, 0)];
      // Nobody turns or moves in that fast.
      if (Math.hypot(e[0] - o[0] - 1, e[1] - o[1]) > 0.2) continue;
      const agree = points.filter(([x, y, u, v]) => {
        const [p, q] = f(x, y);
        return Math.hypot(p - u, q - v) <= slack;
      });
      if (agree.length > kept.length) kept = agree;
    }
  }
  if (kept.length === 1) {
    const [x, y, u, v] = kept[0];
    const to = guess({ x, y });
    return (p) => {
      const q = guess(p);
      return { x: q.x + u - to.x, y: q.y + v - to.y };
    };
  }
  const f = fit(kept);
  return ({ x, y }) => {
    const [u, v] = f(x, y);
    return { x: u, y: v };
  };
}

const TERMS = 10;
/** The bend goes on for this far outside of its window, and then stays as it is. */
export const EDGE = 1.15;
function basis(x: number, y: number, out: Float64Array): void {
  // Beyond what was measured the terms would soon run wild.
  x = Math.max(-EDGE, Math.min(EDGE, x));
  y = Math.max(-EDGE, Math.min(EDGE, y));
  out[0] = 1;
  out[1] = x;
  out[2] = y;
  out[3] = x * x;
  out[4] = x * y;
  out[5] = y * y;
  out[6] = x * x * x;
  out[7] = x * x * y;
  out[8] = x * y * y;
  out[9] = y * y * y;
}

/**
 * Module coordinates -> camera pixels: a homography from the corner rings plus
 * a smooth cubic correction that soaks up lens distortion, rolling-shutter
 * skew and a not-quite-flat screen.
 */
export type Window = [number, number, number, number];

export class Warp {
  readonly h: Homography;
  readonly width: number;
  readonly height: number;
  bend: Float64Array;
  /** The part of the grid that the bend describes: left, top, right and bottom, in modules. */
  readonly window: Window;
  private readonly b = new Float64Array(TERMS);

  constructor(
    h: Homography,
    width: number,
    height: number,
    bend?: Float64Array,
    window: Window = [0, 0, width, height],
  ) {
    this.h = h;
    this.width = width;
    this.height = height;
    this.bend = bend ?? new Float64Array(TERMS * 2);
    this.window = window;
  }

  private terms(mx: number, my: number): void {
    const [x0, y0, x1, y1] = this.window;
    basis((2 * (mx - x0)) / (x1 - x0) - 1, (2 * (my - y0)) / (y1 - y0) - 1, this.b);
  }

  map(mx: number, my: number, out: Float64Array): void {
    const { h, b, bend } = this;
    const w = 1 / (h[6] * mx + h[7] * my + h[8]);
    this.terms(mx, my);
    let dx = 0,
      dy = 0;
    for (let i = 0; i < TERMS; i++) {
      dx += bend[i] * b[i];
      dy += bend[TERMS + i] * b[i];
    }
    out[0] = (h[0] * mx + h[1] * my + h[2]) * w + dx;
    out[1] = (h[3] * mx + h[4] * my + h[5]) * w + dy;
  }

  /** Least-squares update of the correction from measured residuals (module x, y, dx px, dy px, weight). */
  fit(points: number[][], ridge = 0.02): void {
    const w = TERMS + 2;
    const a = new Float64Array(TERMS * w);
    const { b } = this;
    let total = 0;
    for (const [mx, my, dx, dy, weight] of points) {
      this.terms(mx, my);
      total += weight;
      let tx = dx,
        ty = dy;
      for (let i = 0; i < TERMS; i++) {
        tx += this.bend[i] * b[i];
        ty += this.bend[TERMS + i] * b[i];
      }
      for (let r = 0; r < TERMS; r++) {
        for (let c = 0; c < TERMS; c++) a[r * w + c] += weight * b[r] * b[c];
        a[r * w + TERMS] += weight * b[r] * tx;
        a[r * w + TERMS + 1] += weight * b[r] * ty;
      }
    }
    // Higher orders have to earn their keep: with few measurements the fit stays nearly flat.
    for (let r = 0; r < TERMS; r++)
      a[r * w + r] += (ridge * total * (r < 3 ? 0.05 : r < 6 ? 0.3 : 1)) / 4 + 1e-9;
    if (!solve(a, TERMS, 2)) return;
    for (let r = 0; r < TERMS; r++) {
      this.bend[r] = a[r * w + TERMS];
      this.bend[TERMS + r] = a[r * w + TERMS + 1];
    }
  }
}
