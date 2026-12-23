import { EDGE } from '../geometry.ts';
import { CELL, CELLS_PER_SLOT, FINDER_CENTER, PHASES } from '../layout.ts';
import { COLS, N, NORMALIZATION, Z } from '../ldpc.ts';
import { PAD } from '../front-end.ts';

/*
 * The receiver's heavy steps as WebGPU compute shaders. Each mirrors a kernel
 * in kernel.c, which has the longer explanations. In all of them a module's
 * four samples (2 x 2 per module) travel together as one vec4.
 */

/** Words per job, and where its fields are. Shared with engine.ts. */
export const JOB_WORDS = 12;
/** 32-bit words in a codeword's worth of bits. */
export const BLOCK_WORDS = N / 32;
/** Decoded frames are remembered in a ring of this many. */
export const RING = 8;
/** A stored soft block: its tag, then two 16-bit values per word. */
export const PARTIAL_WORDS = 1 + N / 2;
/** The LDPC code as the decoder wants it: room for 12 layers and 80 edges, two to a vector. */
export const CODE_VECTORS = 6 + 40;
/** state[]: four grey levels, their noise, then the noise of each slot. */
export const STATE_HEAD = 8;

const CAMERA = /* wgsl */ `
struct Camera {
  size: vec2u,     // photo, pixels
  grid: vec2u,     // modules, border included
  cells: vec2u,
  count: u32,      // modules to pick out
  seen: u32,       // corner rings in view, one bit each
  h: array<vec4f, 3>,
  window: vec4f,   // the part of the grid that the bend describes: from, to
}
@group(0) @binding(0) var<uniform> cam: Camera;
`;

/** Module coordinates to camera pixels: see Warp in geometry.ts. Expects `bend`, 10 terms for x and 10 for y. */
const WARP = /* wgsl */ `
fn basis(m: vec2f) -> array<f32, 10> {
  let u = clamp(2.0 * (m - cam.window.xy) / (cam.window.zw - cam.window.xy) - 1.0, vec2f(-${EDGE}), vec2f(${EDGE}));
  let x = u.x;
  let y = u.y;
  return array<f32, 10>(1, x, y, x * x, x * y, y * y, x * x * x, x * x * y, x * y * y, y * y * y);
}
fn flatPlace(m: vec2f) -> vec2f {
  let q = vec3f(m, 1);
  return vec2f(dot(cam.h[0].xyz, q), dot(cam.h[1].xyz, q)) / dot(cam.h[2].xyz, q);
}
fn place(m: vec2f) -> vec2f {
  let b = basis(m);
  var d = vec2f(0);
  for (var i = 0u; i < 10u; i++) { d += b[i] * vec2f(bend[i], bend[10u + i]); }
  return flatPlace(m) + d;
}
`;

/** Gamma-encoded bytes to linear light, so that blur and frame mixing become (nearly) linear. */
export const LINEARIZE = /* wgsl */ `
@group(0) @binding(0) var photo: texture_2d<u32>;
@group(0) @binding(1) var light: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let v = f32(textureLoad(photo, id.xy, 0).x) / 255.0;
  textureStore(light, id.xy, vec4f(pow((v + 0.055) / 1.055, 2.4)));
}`;

/** Words per patch: how many pilots, its centre, then the pilots. Positions are x | y << 14, pilots add their four phases on top. */
export const PATCH_WORDS = 2 + 64;

/**
 * Slides each patch of pilots around to find where it really sits. Writes the
 * shift in pixels and how sure it is; zero if it was not found.
 */
export const PROBE = /* wgsl */ `
${CAMERA}
@group(0) @binding(1) var light: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> bend: array<f32>;
@group(0) @binding(3) var<storage, read> patches: array<u32>;
@group(0) @binding(4) var<storage, read_write> shifts: array<vec4f>;
${WARP}
override side: u32;
override stride: f32;
var<workgroup> score: array<f32, 49>;

fn spot(word: u32) -> vec2f { return vec2f(f32(word & 0x3fffu), f32((word >> 14u) & 0x3fffu)); }
fn peak(l: f32, m: f32, r: f32) -> f32 {
  let d = 2.0 * (l - 2.0 * m + r);
  if (d == 0.0) { return 0.0; }
  return clamp((l - r) / d, -0.5, 0.5);
}
@compute @workgroup_size(49)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) s: u32) {
  let at = wg.x * ${PATCH_WORDS}u;
  let n = patches[at];
  let centre = spot(patches[at + 1u]);
  let here = place(centre);
  let jx = place(centre + vec2f(1, 0)) - here;
  let jy = place(centre + vec2f(0, 1)) - here;
  let half = f32(side / 2u);
  if (s < side * side) {
    let o = (f32(s % side) - half) * stride * jx + (f32(s / side) - half) * stride * jy;
    var sum = 0.0;
    var sq = 0.0;
    var corr = vec4f(0);
    var bias = vec4f(0);
    let end = vec2f(cam.size) - 1.0;
    for (var i = 0u; i < n; i++) {
      let word = patches[at + 2u + i];
      let p = place(spot(word) + 0.5) - 0.5 + o;
      if (any(p < vec2f(0)) || any(p >= end)) { continue; }
      let c = vec2i(p);
      let f = p - vec2f(c);
      let v = mix(mix(textureLoad(light, c, 0).x, textureLoad(light, c + vec2i(1, 0), 0).x, f.x),
                  mix(textureLoad(light, c + vec2i(0, 1), 0).x, textureLoad(light, c + vec2i(1, 1), 0).x, f.x), f.y);
      let pilot = select(vec4f(-1), vec4f(1), (vec4u(word) & vec4u(1u << 28u, 1u << 29u, 1u << 30u, 1u << 31u)) != vec4u(0));
      sum += v;
      sq += v * v;
      corr += pilot * v;
      bias += pilot;
    }
    let mean = sum / f32(n);
    let c = corr - bias * mean;
    score[s] = max(0.0, max(max(c.x, c.y), max(c.z, c.w))) / sqrt(max(1e-8, sq / f32(n) - mean * mean) * f32(n));
  }
  workgroupBarrier();
  if (s != 0u) { return; }
  var best = 0u;
  for (var i = 1u; i < side * side; i++) { if (score[i] > score[best]) { best = i; } }
  let bx = best % side;
  let by = best / side;
  shifts[wg.x] = vec4f(0);
  if (score[best] < 3.2 || bx == 0u || by == 0u || bx == side - 1u || by == side - 1u) { return; }
  let u = (f32(bx) - half + peak(score[best - 1u], score[best], score[best + 1u])) * stride;
  let v = (f32(by) - half + peak(score[best - side], score[best], score[best + side])) * stride;
  shifts[wg.x] = vec4f(u * jx + v * jy, score[best] * score[best], 0);
}`;

/** Bends the warp to match the shifts: the least-squares fit of Warp.fit in geometry.ts. */
export const FIT = /* wgsl */ `
${CAMERA}
@group(0) @binding(1) var<storage, read> patches: array<u32>;
@group(0) @binding(2) var<storage, read> shifts: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> bend: array<f32>;
${WARP}
var<private> a: array<array<f32, 12>, 10>;
fn add(m: vec2f, shift: vec2f, weight: f32) {
  let b = basis(m);
  let t = place(m) - flatPlace(m) + shift;
  for (var r = 0u; r < 10u; r++) {
    for (var c = 0u; c < 10u; c++) { a[r][c] += weight * b[r] * b[c]; }
    a[r][10] += weight * b[r] * t.x;
    a[r][11] += weight * b[r] * t.y;
  }
}
@compute @workgroup_size(1)
fn main() {
  var found = 0u;
  var total = 0.0;
  for (var i = 0u; i < arrayLength(&shifts); i++) {
    let s = shifts[i];
    if (s.z == 0.0) { continue; }
    let word = patches[i * ${PATCH_WORDS}u + 1u];
    add(vec2f(f32(word & 0x3fffu), f32((word >> 14u) & 0x3fffu)), s.xy, s.z);
    found++;
    total += s.z;
  }
  if (found < 4u) { return; }
  // The corner rings are precise: pin them.
  let far = vec2f(cam.cells) * ${CELL}.0 - ${FINDER_CENTER}.0;
  for (var i = 0u; i < 4u; i++) {
    if ((cam.seen & (1u << i)) == 0u) { continue; }
    let m = select(vec2f(${FINDER_CENTER}), far, vec2<bool>(i == 1u || i == 2u, i >= 2u));
    add(m, flatPlace(m) - place(m), 60.0);
    total += 60.0;
  }
  // Higher orders have to earn their keep: with few measurements the fit stays nearly flat.
  for (var r = 0u; r < 10u; r++) {
    a[r][r] += 0.005 * total * select(select(1.0, 0.3, r < 6u), 0.05, r < 3u) + 1e-9;
  }
  for (var c = 0u; c < 10u; c++) {
    var p = c;
    for (var r = c + 1u; r < 10u; r++) { if (abs(a[r][c]) > abs(a[p][c])) { p = r; } }
    if (abs(a[p][c]) < 1e-9) { return; }
    let row = a[p];
    a[p] = a[c];
    a[c] = row;
    for (var r = 0u; r < 10u; r++) {
      if (r == c) { continue; }
      let f = a[r][c] / a[c][c];
      for (var k = c; k < 12u; k++) { a[r][k] -= f * a[c][k]; }
    }
  }
  for (var r = 0u; r < 10u; r++) {
    bend[r] = a[r][10] / a[r][r];
    bend[10u + r] = a[r][11] / a[r][r];
  }
}`;

/** Resamples the photo onto the module grid, two samples per module each way. */
export const RECTIFY = /* wgsl */ `
${CAMERA}
@group(0) @binding(1) var light: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> bend: array<f32>;
@group(0) @binding(3) var<storage, read_write> planes: array<vec4f>;
${WARP}
// Catmull-Rom weights.
fn cubic(a: f32) -> vec4f {
  let a2 = a * a;
  let a3 = a2 * a;
  return vec4f(-0.5 * a3 + a2 - 0.5 * a, 1.5 * a3 - 2.5 * a2 + 1.0, -1.5 * a3 + 2.0 * a2 + 0.5 * a, 0.5 * a3 - 0.5 * a2);
}
fn look(m: vec2f) -> f32 {
  let p = clamp(place(m) - 0.5, vec2f(1), vec2f(cam.size) - 4.0);
  let c = vec2i(floor(p));
  let f = p - floor(p);
  let wx = cubic(f.x);
  let wy = cubic(f.y);
  var s = 0.0;
  for (var j = 0; j < 4; j++) {
    let y = c.y + j - 1;
    s += wy[j] * dot(wx, vec4f(
      textureLoad(light, vec2i(c.x - 1, y), 0).x, textureLoad(light, vec2i(c.x, y), 0).x,
      textureLoad(light, vec2i(c.x + 1, y), 0).x, textureLoad(light, vec2i(c.x + 2, y), 0).x));
  }
  return s;
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= cam.grid.x || id.y >= cam.grid.y) { return; }
  let m = vec2f(id.xy) - ${PAD}.0;
  planes[id.y * cam.grid.x + id.x] = vec4f(
    look(m + vec2f(0.25, 0.25)), look(m + vec2f(0.75, 0.25)),
    look(m + vec2f(0.25, 0.75)), look(m + vec2f(0.75, 0.75)));
}`;

/** Mean and mean square of each cell. */
export const CELL_STATS = /* wgsl */ `
${CAMERA}
@group(0) @binding(1) var<storage, read> planes: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> stats: array<vec2f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let c = id.x;
  if (c >= cam.cells.x * cam.cells.y) { return; }
  let at = (c / cam.cells.x * ${CELL}u + ${PAD}u) * cam.grid.x + c % cam.cells.x * ${CELL}u + ${PAD}u;
  var s = 0.0;
  var q = 0.0;
  for (var y = 0u; y < ${CELL}u; y++) {
    var rs = vec4f(0);
    var rq = vec4f(0);
    for (var x = 0u; x < ${CELL}u; x++) {
      let v = planes[at + y * cam.grid.x + x];
      rs += v;
      rq += v * v;
    }
    s += dot(rs, vec4f(1));
    q += dot(rq, vec4f(1));
  }
  stats[c] = vec2f(s, q) / ${4 * CELL * CELL}.0;
}`;

/** Brightness and contrast of each neighbourhood, as (mean, gain). */
export const LIGHTING = /* wgsl */ `
${CAMERA}
@group(0) @binding(1) var<storage, read> stats: array<vec2f>;
@group(0) @binding(2) var<storage, read> hasPilots: array<u32>;
@group(0) @binding(3) var<storage, read_write> lighting: array<vec2f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let c = id.x;
  if (c >= cam.cells.x * cam.cells.y) { return; }
  let x = i32(c % cam.cells.x);
  let y = i32(c / cam.cells.x);
  var s = vec2f(0);
  var n = 0.0;
  for (var b = max(0, y - 1); b <= min(i32(cam.cells.y) - 1, y + 1); b++) {
    for (var a = max(0, x - 1); a <= min(i32(cam.cells.x) - 1, x + 1); a++) {
      let d = u32(b) * cam.cells.x + u32(a);
      if (hasPilots[d] != 0u) { s += stats[d]; n += 1.0; }
    }
  }
  s /= max(1.0, n);
  lighting[c] = vec2f(s.x, 1.0 / sqrt(max(1e-9, s.y - s.x * s.x)));
}`;

/** Evens out the lighting: every neighbourhood of random data has the same true mean and contrast. */
export const NORMALIZE = /* wgsl */ `
${CAMERA}
@group(0) @binding(1) var<storage, read> lighting: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> planes: array<vec4f>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= cam.grid.x || id.y >= cam.grid.y) { return; }
  let last = vec2f(cam.cells) - 1.0;
  let p = clamp((vec2f(id.xy) - ${PAD}.0 + 0.5) / ${CELL}.0 - 0.5, vec2f(0), last);
  let c = min(vec2u(p), cam.cells - 2u);
  let f = p - vec2f(c);
  let i = c.y * cam.cells.x + c.x;
  let l = mix(mix(lighting[i], lighting[i + 1u], f.x),
              mix(lighting[i + cam.cells.x], lighting[i + cam.cells.x + 1u], f.x), f.y);
  let at = id.y * cam.grid.x + id.x;
  planes[at] = (planes[at] - l.x) * l.y;
}`;

/** Copies out the 3x3 modules around each pilot and header module, laid out as four small planes. */
export const PICK = /* wgsl */ `
${CAMERA}
@group(0) @binding(1) var<storage, read> planes: array<vec4f>;
@group(0) @binding(2) var<storage, read> wanted: array<u32>;
@group(0) @binding(3) var<storage, read_write> picked: array<f32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let n = cam.count;
  if (i >= n) { return; }
  for (var j = 0u; j < 3u; j++) {
    for (var x = 0u; x < 3u; x++) {
      let v = planes[wanted[i] + j * cam.grid.x + x - cam.grid.x - 1u];
      for (var k = 0u; k < 4u; k++) { picked[k * 9u * n + j * 3u * n + 3u * i + x] = v[k]; }
    }
  }
}`;

const TUNE = /* wgsl */ `
struct Tune {
  taps: array<vec4f, 9>,
  bias: f32,
  depth: u32,
  slots: u32,
  width: u32,      // modules in a row of planes
  layers: u32,
  setupNoise: u32, // where in setup[] the noise, the clean slots and the job order start
  setupClean: u32,
  setupOrder: u32,
}
@group(0) @binding(0) var<uniform> tune: Tune;
`;

/** The equalizer, at a slot's data modules only. Also measures the noise in the slot. */
export const EQUALIZE = /* wgsl */ `
${TUNE}
@group(0) @binding(1) var<storage, read> planes: array<vec4f>;
@group(0) @binding(2) var<storage, read> places: array<u32>; // ${N / CELLS_PER_SLOT} offsets in a cell, then the cells of each slot
@group(0) @binding(3) var<storage, read> setup: array<u32>;
@group(0) @binding(4) var<storage, read_write> values: array<f32>;
@group(0) @binding(5) var<storage, read_write> state: array<f32>;
var<workgroup> part: array<f32, ${Z}>;
@compute @workgroup_size(${Z})
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) r: u32) {
  let slot = wg.x;
  var power = 0.0;
  for (var c = 0u; c < ${COLS}u; c++) {
    let i = c * ${Z}u + r;
    let at = places[i / ${CELLS_PER_SLOT}u] + places[${N / CELLS_PER_SLOT}u + slot * ${CELLS_PER_SLOT}u + i % ${CELLS_PER_SLOT}u];
    var v = tune.bias;
    for (var j = 0u; j < 3u; j++) {
      let row = at + j * tune.width - tune.width;
      v += dot(tune.taps[j * 3u], planes[row - 1u]) + dot(tune.taps[j * 3u + 1u], planes[row])
         + dot(tune.taps[j * 3u + 2u], planes[row + 1u]);
    }
    values[slot * ${N}u + i] = v;
    power += v * v;
  }
  part[r] = power;
  workgroupBarrier();
  if (r != 0u) { return; }
  var noise = bitcast<f32>(setup[tune.setupNoise + slot]);
  if (tune.depth == 1u) {
    var total = 0.0;
    for (var i = 0u; i < ${Z}u; i++) { total += part[i]; }
    var signal = 0.0;
    for (var i = 0u; i < ${PHASES * CELLS_PER_SLOT}u; i++) {
      let a = bitcast<f32>(setup[slot * ${PHASES * CELLS_PER_SLOT}u + i]);
      signal += a * a;
    }
    // Of a slot that is partly out of view, the pilots know better.
    if (noise == 0.0) { noise = max(0.004, total / ${N}.0 - signal / ${CELLS_PER_SLOT}.0); }
  }
  state[${STATE_HEAD}u + slot] = noise;
}`;

/** Where the four greys land, measured on a slot that shows a single frame. */
export const GREY_STATS = /* wgsl */ `
${TUNE}
@group(0) @binding(1) var<storage, read> values: array<f32>;
@group(0) @binding(2) var<storage, read> setup: array<u32>;
@group(0) @binding(3) var<storage, read_write> state: array<f32>;
@group(0) @binding(4) var<storage, read_write> stats: array<vec4f>;
var<workgroup> part: array<array<vec4f, 4>, ${Z}>;
@compute @workgroup_size(${Z})
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) r: u32) {
  // Each clean slot comes as its number and the phase that shows.
  let slot = setup[tune.setupClean + wg.x * 2u];
  let phase = setup[tune.setupClean + wg.x * 2u + 1u];
  let t = 0.5 * (vec3f(state[0], state[1], state[2]) + vec3f(state[1], state[2], state[3]));
  var mine: array<vec4f, 4>;
  for (var c = 0u; c < ${COLS}u; c++) {
    let i = c * ${Z}u + r;
    let a = bitcast<f32>(setup[(slot * ${PHASES}u + phase) * ${CELLS_PER_SLOT}u + i % ${CELLS_PER_SLOT}u]);
    let v = values[slot * ${N}u + i] / a;
    mine[u32(v > t.x) + u32(v > t.y) + u32(v > t.z)] += vec4f(1, v, v * v, 0);
  }
  part[r] = mine;
  workgroupBarrier();
  if (r >= 4u) { return; }
  var s = vec4f(0);
  for (var i = 0u; i < ${Z}u; i++) { s += part[i][r]; }
  stats[wg.x * 4u + r] = s;
}`;

export const GREY_LEVELS = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> stats: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> state: array<f32>;
@compute @workgroup_size(1)
fn main() {
  var mean: vec4f;
  var variance: vec4f;
  for (var l = 0u; l < 4u; l++) {
    var s = vec4f(0);
    for (var i = l; i < arrayLength(&stats); i += 4u) { s += stats[i]; }
    mean[l] = s.y / max(1.0, s.x);
    variance[l] = max(1e-4, s.z / max(1.0, s.x) - mean[l] * mean[l]);
  }
  // The pilots are the two outer levels, so noise is quoted relative to those.
  let spread = clamp(variance * 2.0 / (variance.x + variance.w), vec4f(0.25), vec4f(4));
  for (var l = 0u; l < 4u; l++) { state[l] = mean[l]; state[4u + l] = spread[l]; }
  for (var i = 0u; i < arrayLength(&stats); i++) { stats[i] = vec4f(0); }
}`;

/**
 * One codeword per workgroup: soft values to bits, error correction, and a
 * second try with what is remembered of earlier looks at the same block.
 * Invocation `r` looks after check row `r` of every layer, and bit `r` of every
 * column.
 */
export const DECODE = /* wgsl */ `
${TUNE}
struct Step { first: u32 }
struct Job {
  slot: u32, layer: u32, wanted: u32, other: u32,
  frame: u32, otherFrame: u32, partial: u32, key: u32,
  sig: u32,     // what was known when this job last ran, so that it only runs again if that changed
  status: u32,  // 1 = decoded, 2 = with help from an earlier look, 4 = was known already
  tries: u32, rounds: u32,
}
@group(0) @binding(1) var<storage, read> values: array<f32>;
@group(0) @binding(2) var<storage, read> setup: array<u32>;
@group(0) @binding(3) var<storage, read> state: array<f32>;
@group(0) @binding(4) var<storage, read_write> jobs: array<Job>;
@group(0) @binding(5) var<storage, read_write> known: array<u32>;
@group(0) @binding(6) var<storage, read_write> partials: array<u32>;
@group(0) @binding(7) var<storage, read_write> bits: array<u32>;
@group(0) @binding(8) var<uniform> stage: Step;
// The code: for each layer its degree and where its (column, shift) pairs start; then the pairs.
@group(0) @binding(9) var<uniform> code: array<vec4u, ${CODE_VECTORS}>;

var<workgroup> post: array<f32, ${N}>;
var<workgroup> trouble: atomic<u32>;
var<workgroup> go: u32;

fn hash(a: u32, b: u32, c: u32) -> u32 {
  var h = 0x9e3779b9u ^ a;
  h = (h ^ (h >> 16u)) * 0x85ebca6bu;
  h = (h ^ (h >> 13u) ^ b) * 0xc2b2ae35u;
  h = (h ^ (h >> 16u) ^ c) * 0x27d4eb2fu;
  return h ^ (h >> 15u);
}
fn place(frame: u32, block: u32) -> u32 { return frame % ${RING}u * tune.slots * tune.depth + block; }
fn isKnown(frame: u32, block: u32) -> bool { return known[place(frame, block)] == frame + 1u; }
fn knownAt(frame: u32, block: u32) -> u32 {
  return ${RING}u * tune.slots * tune.depth + place(frame, block) * ${BLOCK_WORDS}u;
}
fn amplitude(slot: u32, phase: u32, i: u32) -> f32 {
  if (phase >= ${PHASES}u) { return 0.0; }
  return bitcast<f32>(setup[(slot * ${PHASES}u + phase) * ${CELLS_PER_SLOT}u + i % ${CELLS_PER_SLOT}u]);
}
fn sign01(word: u32, i: u32) -> bool { return ((word >> (i & 31u)) & 1u) == 1u; }

// log(cosh(x)), without overflow.
fn logCosh(x: f32) -> f32 { let a = abs(x); return a + log(1.0 + exp(-2.0 * a)) - 0.69314718; }

var<private> message: array<f32, 80>;
var<private> fresh: array<f32, ${COLS}>;

// Layered normalized min-sum. Every message is the smallest size among the other values in its check,
// found with a running minimum from each end. Returns the iterations used, or 0.
fn correct(r: u32) -> u32 {
  for (var e = 0u; e < 80u; e++) { message[e] = 0.0; }
  for (var turn = 1u; turn <= 17u; turn++) {
    if (r == 0u) { atomicStore(&trouble, 0u); }
    workgroupBarrier();
    var bad = false;
    for (var l = 0u; l < tune.layers; l++) {
      let d = code[l >> 1u][(l & 1u) * 2u];
      let first = code[l >> 1u][(l & 1u) * 2u + 1u];
      var x: array<f32, ${COLS}>;
      var before: array<f32, ${COLS}>;
      var at: array<u32, ${COLS}>;
      var run = 1e30;
      var negative = false;
      var odd = false;
      for (var e = 0u; e < d; e++) {
        let q = code[6u + ((first + e) >> 1u)];
        let pair = select(q.xy, q.zw, ((first + e) & 1u) == 1u);
        let turned = r + pair.y;
        at[e] = pair.x * ${Z}u + select(turned, turned - ${Z}u, turned >= ${Z}u);
        let p = post[at[e]];
        odd = odd != (p < 0.0);
        x[e] = p - message[first + e];
        negative = negative != (x[e] < 0.0);
        before[e] = run;
        run = min(run, abs(x[e]));
      }
      bad = bad || odd;
      run = 1e30;
      for (var i = d; i > 0u; i--) {
        let e = i - 1u;
        let size = min(min(before[e], run), 1000.0) * ${NORMALIZATION};
        run = min(run, abs(x[e]));
        let m = select(size, -size, negative != (x[e] < 0.0));
        message[first + e] = m;
        let p = clamp(x[e] + m, -256.0, 256.0);
        // A bit that changes its mind may have upset a check already passed in this turn.
        bad = bad || ((p < 0.0) != (post[at[e]] < 0.0));
        post[at[e]] = p;
      }
      workgroupBarrier();
    }
    if (bad) { atomicStore(&trouble, 1u); }
    workgroupBarrier();
    if (r == 0u) { go = atomicLoad(&trouble); }
    if (workgroupUniformLoad(&go) == 0u) { return turn; }
  }
  return 0u;
}

@compute @workgroup_size(${Z})
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) r: u32) {
  let index = setup[tune.setupOrder + stage.first + wg.x];
  let job = jobs[index];
  let block = job.slot + job.layer * tune.slots;
  let partner = job.slot + (1u - job.layer) * tune.slots;
  if (r == 0u) {
    var sig = 1u;
    if (job.other < ${PHASES}u && isKnown(job.otherFrame, job.slot)
        && (tune.depth == 1u || isKnown(job.otherFrame, job.slot + tune.slots))) { sig |= 2u; }
    if (tune.depth == 2u && isKnown(job.frame, partner)) { sig |= 4u; }
    if (isKnown(job.frame, block)) {
      if (job.status == 0u) { jobs[index].status = 4u; }
      sig = 0u;
    } else if (job.sig == sig) {
      sig = 0u;
    } else {
      jobs[index].sig = sig;
    }
    go = sig;
  }
  let sig = workgroupUniformLoad(&go);
  if (sig == 0u) { return; }

  // Soft values to log-likelihood ratios: positive for white, a 0 bit before scrambling.
  let noise = state[${STATE_HEAD}u + job.slot];
  let rivalAt = knownAt(job.otherFrame, job.slot);
  let rivalAt2 = knownAt(job.otherFrame, job.slot + tune.slots);
  let partnerAt = knownAt(job.frame, partner);
  let level = vec4f(state[0], state[1], state[2], state[3]);
  let spread = vec4f(state[4], state[5], state[6], state[7]);
  let steep = 0.5 / (noise * spread);
  let width = 0.5 * log(spread);
  for (var c = 0u; c < ${COLS}u; c++) {
    let i = c * ${Z}u + r;
    let w = i >> 5u;
    var s = values[job.slot * ${N}u + i];
    let a = amplitude(job.slot, job.wanted, i);
    let b = amplitude(job.slot, job.other, i);
    var l: f32;
    if (tune.depth == 1u) {
      if ((sig & 2u) != 0u) {
        s -= select(-b, b, sign01(known[rivalAt + w], i));
        l = 2.0 * a * s / noise;
      } else {
        l = 2.0 * a * s / noise + logCosh(b * (s - a) / noise) - logCosh(b * (s + a) / noise);
      }
    } else {
      let swapped = ((i ^ (i >> 4u)) & 1u) == 1u;
      if ((sig & 2u) != 0u) {
        let k0 = sign01(known[rivalAt + w], i);
        let k1 = sign01(known[rivalAt2 + w], i);
        let light = select(k0, k1, swapped);
        let outer = select(k1, k0, swapped);
        s -= b * level[select(select(1u, 0u, outer), select(2u, 3u, outer), light)];
      }
      var e = s - a * level;
      if ((sig & 2u) == 0u) {
        let d = e;
        e = abs(d - b * level.x);
        for (var m = 1u; m < 4u; m++) { e = min(e, abs(d - b * level[m])); }
      }
      var cost = width + steep * e * e;
      // The first codeword has the light/dark bit of the modules that are not swapped.
      let coarse = swapped == (job.layer == 1u);
      if ((sig & 4u) != 0u) {
        // The other codeword's bit is known: rule out the levels that contradict it.
        let up = sign01(known[partnerAt + w], i);
        if (coarse) { cost += select(vec4f(1e6, 0, 0, 1e6), vec4f(0, 1e6, 1e6, 0), up); }
        else { cost += select(vec4f(0, 0, 1e6, 1e6), vec4f(1e6, 1e6, 0, 0), up); }
      }
      l = select(min(cost.y, cost.z) - min(cost.x, cost.w), min(cost.x, cost.y) - min(cost.z, cost.w), coarse);
    }
    l = clamp(l, -20.0, 20.0);
    if (sign01(hash(job.frame, block, w), i)) { l = -l; }
    fresh[c] = l;
    post[i] = l;
  }
  workgroupBarrier();

  var used = correct(r);
  var status = select(0u, 1u, used > 0u);
  var tries = 1u;
  let store = job.partial * ${PARTIAL_WORDS}u;
  if (used == 0u) {
    // Not readable on its own. Add up everything ever seen of this block, and keep the sum for next time.
    if (r == 0u) { go = select(0u, 1u, partials[store] == job.key + 1u); }
    let earlier = workgroupUniformLoad(&go) == 1u;
    if (earlier) {
      for (var c = 0u; c < ${COLS}u; c++) {
        let v = partials[store + 1u + (c >> 1u) * ${Z}u + r];
        let was = f32(select(extractBits(i32(v), 0u, 16u), extractBits(i32(v), 16u, 16u), (c & 1u) == 1u)) / 32.0;
        fresh[c] = clamp(fresh[c] + was, -125.0, 125.0);
        post[c * ${Z}u + r] = fresh[c];
      }
      workgroupBarrier();
      used = correct(r);
      status = select(0u, 3u, used > 0u);
      tries = 2u;
    }
    if (used == 0u) {
      for (var c = 0u; c < ${COLS}u; c += 2u) {
        partials[store + 1u + (c >> 1u) * ${Z}u + r] =
          (u32(i32(fresh[c] * 32.0)) & 0xffffu) | (u32(i32(fresh[c + 1u] * 32.0)) << 16u);
      }
    }
    if (r == 0u) { partials[store] = select(job.key + 1u, 0u, used > 0u); }
  }
  if (r == 0u) {
    jobs[index].status = status;
    jobs[index].tries = job.tries + tries;
    jobs[index].rounds = used;
  }
  if (used == 0u || r >= ${BLOCK_WORDS}u) { return; }
  // Hand over the bits, most significant first in each byte, and remember how the block looked on screen.
  var word = 0u;
  for (var j = 0u; j < 32u; j++) { if (post[r * 32u + j] < 0.0) { word |= 1u << j; } }
  let m = reverseBits(word);
  bits[index * ${BLOCK_WORDS}u + r] = (m >> 24u) | ((m >> 8u) & 0xff00u) | ((m << 8u) & 0xff0000u) | (m << 24u);
  known[knownAt(job.frame, block) + r] = ~(word ^ hash(job.frame, block, r));
  if (r == 0u) { known[place(job.frame, block)] = job.frame + 1u; }
}`;
