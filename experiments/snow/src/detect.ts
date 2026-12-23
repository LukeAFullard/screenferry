/**
 * Finds the four corner rings. Data modules are so small that any averaging
 * turns them to mid-grey, while the finder rings stay solid black and white:
 * comparing three nested box averages picks the rings out of the noise.
 */
export interface Finder {
  x: number;
  y: number;
  /** Estimated module pitch in camera pixels. */
  pitch: number;
  score: number;
}

/** What the detector needs to see: linear-light pixels, and the kernel's ring search over a window. */
export interface View {
  lin: Int16Array;
  width: number;
  height: number;
  /** Returns flat (x, y, unit index, score) tuples. */
  rings(x0: number, y0: number, x1: number, y1: number, units: number[]): Float32Array;
}

/**
 * Centre of mass of the dark core, iterated; also measures the pitch from the
 * core's area (6x6 modules). Works on linear light, where blur moves light
 * around but keeps the total, so the area survives defocus.
 *
 * `round` measures in a circle that holds the core at any angle, for pictures
 * that are far from upright. The usual square keeps further away from the ring.
 */
function refine(view: View, f: Finder, round = false): Finder | null {
  let { x, y, pitch } = f;
  const { lin, width: w, height: h } = view;
  for (let pass = 0; pass < 5; pass++) {
    const u = 2 * pitch;
    const r = (round ? 2.3 : 2.05) * u;
    if (x < r + 2 || y < r + 2 || x + r + 2 > w || y + r + 2 > h) return null;
    let white = 0;
    for (let a = 0; a < 16; a++) {
      const q = round ? r : 2 * u * (a & 1 ? 1.12 : 1); // the ring is square: corners are further out
      const px = Math.round(x + q * Math.cos((a * Math.PI) / 8)),
        py = Math.round(y + q * Math.sin((a * Math.PI) / 8));
      white += lin[py * w + px] / 16;
    }
    const cx = Math.round(x),
      cy = Math.round(y);
    let black = 0;
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) black += lin[(cy + j) * w + cx + i] / 9;
    if (white - black < 200) return null;
    let s = 0,
      sx = 0,
      sy = 0;
    for (let py = Math.ceil(y - r); py <= y + r; py++) {
      for (let px = Math.ceil(x - r); px <= x + r; px++) {
        if (round && (px - x) ** 2 + (py - y) ** 2 > r * r) continue;
        const d = Math.max(-0.2, Math.min(1.1, (white - lin[py * w + px]) / (white - black)));
        s += d;
        sx += d * (px - x);
        sy += d * (py - y);
      }
    }
    if (s < 4) return null;
    x += sx / s;
    y += sy / s;
    // Damped, so one bad estimate cannot run away with the window size.
    pitch = Math.max(pitch * 0.8, Math.min(pitch * 1.25, Math.sqrt(s) / 6));
  }
  if (Math.hypot(x - f.x, y - f.y) > 4 * f.pitch || pitch < 0.65 * f.pitch || pitch > 1.5 * f.pitch)
    return null;
  // Sharpening and the camera's tone curve shave the core's edges by a fairly constant 7%.
  return { x: x + 0.5, y: y + 0.5, pitch: pitch * 1.075, score: f.score };
}

const SCALES = [1.5, 1.8, 2.2, 2.7, 3.3, 4, 4.9, 6, 7.4, 9.1, 11.2, 13.8, 17];

function search(
  view: View,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  pitches: number[],
  most = 14,
  apart = 7,
): Finder[] {
  const raw = view.rings(
    x0,
    y0,
    x1,
    y1,
    pitches.map((p) => 2 * p),
  );
  const found: Finder[] = [];
  for (let i = 0; i < raw.length; i += 4)
    found.push({ x: raw[i], y: raw[i + 1], pitch: pitches[raw[i + 2]], score: raw[i + 3] });
  found.sort((a, b) => b.score - a.score);
  const keep: Finder[] = [];
  for (const f of found) {
    if (keep.length >= most) break;
    if (keep.every((k) => Math.hypot(k.x - f.x, k.y - f.y) > apart * Math.max(k.pitch, f.pitch)))
      keep.push(f);
  }
  return keep;
}

/**
 * How much a spot looks like a ring at any angle: dark core, even light around
 * it, dark again further out. Compares the contrast with the unevenness.
 */
function ringness({ lin, width: w, height: h }: View, { x, y, pitch }: Finder, rays = 24): number {
  const reach = 8 * pitch;
  if (x < reach || y < reach || x + reach + 1 > w || y + reach + 1 > h) return 0;
  const light: number[] = [];
  const dark: number[] = [];
  let core = 0;
  for (let a = 0; a < rays; a++) {
    const [c, s] = [Math.cos((a * 2 * Math.PI) / rays), Math.sin((a * 2 * Math.PI) / rays)];
    const at = (r: number): number =>
      lin[Math.floor(y + r * pitch * s) * w + Math.floor(x + r * pitch * c)];
    core += at(1.5) / rays;
    light.push(at(4.6));
    let least = Infinity;
    for (let r = 5.4; r <= 8; r += 0.4) least = Math.min(least, at(r));
    dark.push(least);
  }
  const mean = (v: number[]): number => v.reduce((s, i) => s + i, 0) / v.length;
  const [l, d] = [mean(light), mean(dark)];
  const uneven = Math.sqrt(
    mean(light.map((v) => (v - l) ** 2)) + mean(dark.map((v) => (v - d) ** 2)),
  );
  return Math.max(0, l - Math.max(core, d)) / (uneven + 0.05 * l + 1);
}

/**
 * Finds the most ring-like spot around every hit, whose place and size are
 * rough guesses, and measures it there. Rings come out far ahead of noise.
 */
function study(view: View, hits: Finder[]): Finder[] {
  const good: Finder[] = [];
  for (const hit of hits) {
    let best = { ...hit, score: 0 };
    for (const size of [1.3, 1.1, 0.92, 0.77, 0.65, 0.54]) {
      const pitch = hit.pitch * size;
      const step = Math.max(1, 0.8 * pitch);
      for (let j = -3; j <= 3; j++) {
        for (let i = -3; i <= 3; i++) {
          const f = { x: hit.x + i * step, y: hit.y + j * step, pitch, score: 0 };
          f.score = ringness(view, f, 12);
          if (f.score > best.score) best = f;
        }
      }
    }
    if (best.score < 1.5) continue;
    for (const round of [false, true]) {
      const f = refine(view, best, round);
      if (f) good.push({ ...f, score: ringness(view, f) });
    }
  }
  good.sort((a, b) => b.score - a.score);
  const keep: Finder[] = [];
  for (const f of good) {
    if (keep.length >= 18) break;
    if (keep.every((k) => Math.hypot(k.x - f.x, k.y - f.y) > 5 * k.pitch)) keep.push(f);
  }
  return keep;
}

/**
 * Whole-image search. Returns a few candidate quadrilaterals, clockwise in image space, best first.
 * `patient` takes ten times as long, and copes with pictures taken from the side or at an angle.
 */
export function findQuads(view: View, patient = false): Finder[][] {
  const { width: w, height: h } = view;
  const hits = patient
    ? search(view, 0, 0, w, h, [1.1, 1.3, ...SCALES], 1200, 2)
    : search(view, 0, 0, w, h, SCALES);
  const c = patient
    ? study(view, hits)
    : hits.map((f) => refine(view, f)).filter((f): f is Finder => f !== null);
  const quads: { q: Finder[]; s: number }[] = [];
  for (let a = 0; a < c.length; a++)
    for (let b = a + 1; b < c.length; b++)
      for (let d = b + 1; d < c.length; d++)
        for (let e = d + 1; e < c.length; e++) {
          const q = [c[a], c[b], c[d], c[e]];
          const p = q.map((f) => f.pitch);
          if (Math.max(...p) > 1.6 * Math.min(...p)) continue;
          const mx = q.reduce((s, f) => s + f.x, 0) / 4,
            my = q.reduce((s, f) => s + f.y, 0) / 4;
          q.sort((u, v) => Math.atan2(u.y - my, u.x - mx) - Math.atan2(v.y - my, v.x - mx));
          let convex = true,
            minSide = Infinity,
            area = 0;
          for (let i = 0; i < 4; i++) {
            const [u, v, w] = [q[i], q[(i + 1) % 4], q[(i + 2) % 4]];
            const cross = (v.x - u.x) * (w.y - v.y) - (v.y - u.y) * (w.x - v.x);
            const l1 = Math.hypot(v.x - u.x, v.y - u.y),
              l2 = Math.hypot(w.x - v.x, w.y - v.y);
            if (cross < 0.7 * l1 * l2) convex = false;
            minSide = Math.min(minSide, l1);
            area += u.x * v.y - v.x * u.y;
          }
          if (!convex || minSide < 100 * Math.min(...p)) continue;
          quads.push({ q, s: q.reduce((s, f) => s + f.score, 0) * Math.sqrt(area) });
        }
  quads.sort((u, v) => v.s - u.s);
  return quads.slice(0, patient ? 12 : 3).map((x) => x.q);
}

export interface TrackedQuad {
  quad: Finder[];
  /** Which corners were actually seen; the others are predicted. */
  seen: boolean[];
}

/**
 * Looks for each corner only near where it was last time. Corners that have
 * slipped out of view (or under a thumb) are carried along with the rest: the
 * pilots inside the frame are enough to correct a rough guess.
 */
export function trackQuad(view: View, last: Finder[]): TrackedQuad {
  const hits = last.map((f): Finder | null => {
    const r = Math.round(16 * f.pitch);
    const near = search(
      view,
      Math.max(0, Math.round(f.x) - r),
      Math.max(0, Math.round(f.y) - r),
      Math.min(view.width, Math.round(f.x) + r),
      Math.min(view.height, Math.round(f.y) + r),
      [f.pitch * 0.92, f.pitch * 1.08],
    );
    // A ring cut by the image edge can still look vaguely ring-like: insist on a similar score.
    return near.length && near[0].score > 0.45 * f.score ? refine(view, near[0]) : null;
  });
  // Corners move together. One that jumped away from the others is something else.
  const median = (c: 'x' | 'y'): number => {
    const d = hits.flatMap((f, i) => (f ? [f[c] - last[i][c]] : [])).sort((a, b) => a - b);
    return d.length ? (d[(d.length - 1) >> 1] + d[d.length >> 1]) / 2 : 0;
  };
  const mdx = median('x'),
    mdy = median('y');
  hits.forEach((f, i) => {
    if (f && Math.hypot(f.x - last[i].x - mdx, f.y - last[i].y - mdy) > 5 * f.pitch) hits[i] = null;
  });
  const seen = hits.map((f) => f !== null);
  const n = seen.filter(Boolean).length;
  const dx = n ? hits.reduce((s, f, i) => s + (f ? f.x - last[i].x : 0), 0) / n : 0;
  const dy = n ? hits.reduce((s, f, i) => s + (f ? f.y - last[i].y : 0), 0) / n : 0;
  const quad = hits.map((f, i): Finder => {
    if (f) return f;
    const [prev, next, across] = [hits[(i + 3) % 4], hits[(i + 1) % 4], hits[(i + 2) % 4]];
    let mx = dx,
      my = dy;
    if (prev && next && across) {
      // Three known corners fix an affine motion, which also covers a small rotation or zoom.
      const d = (j: number, c: 'x' | 'y'): number => hits[(i + j) % 4]![c] - last[(i + j) % 4][c];
      mx = d(3, 'x') + d(1, 'x') - d(2, 'x');
      my = d(3, 'y') + d(1, 'y') - d(2, 'y');
    }
    return { ...last[i], x: last[i].x + mx, y: last[i].y + my };
  });
  return { quad, seen };
}
