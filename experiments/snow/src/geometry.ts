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

const TERMS = 10;
function basis(x: number, y: number, out: Float64Array): void {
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
export class Warp {
  readonly h: Homography;
  readonly width: number;
  readonly height: number;
  bend: Float64Array;
  private readonly b = new Float64Array(TERMS);

  constructor(h: Homography, width: number, height: number, bend?: Float64Array) {
    this.h = h;
    this.width = width;
    this.height = height;
    this.bend = bend ?? new Float64Array(TERMS * 2);
  }

  map(mx: number, my: number, out: Float64Array): void {
    const { h, b, bend } = this;
    const w = 1 / (h[6] * mx + h[7] * my + h[8]);
    basis((2 * mx) / this.width - 1, (2 * my) / this.height - 1, b);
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
      basis((2 * mx) / this.width - 1, (2 * my) / this.height - 1, b);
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
