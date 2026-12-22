// Hot loops of the Snow receiver, compiled to WebAssembly SIMD by tools/build-wasm.sh.
#include <wasm_simd128.h>
#define EXPORT __attribute__((visibility("default")))
typedef unsigned char u8;
typedef unsigned int u32;
typedef short i16;
extern u8 __heap_base;
EXPORT int heapBase(void) { return (int)&__heap_base; }

// Gamma-encoded bytes to linear light (0..8192), rows y0..y1 only.
EXPORT void linearize(const u8 *src, int w, int y0, int y1, const i16 *lut, i16 *dst) {
  for (int i = y0 * w; i < y1 * w; i++) dst[i] = lut[src[i]];
}

// Scores ring-shaped finders at each unit size inside a window. Uses a summed-area table of the window
// (`sum`, big enough for the window plus margins). Writes (x, y, unit index, score) and returns the count.
EXPORT int findRings(const u8 *src, int w, int h, int x0, int y0, int x1, int y1, const float *units, int nu, u32 *sum,
                     float *out, int max) {
  float biggest = 0;
  for (int i = 0; i < nu; i++) if (units[i] > biggest) biggest = units[i];
  const int m = (int)(3.5f * biggest) + 2;
  const int wx0 = x0 - m < 0 ? 0 : x0 - m, wy0 = y0 - m < 0 ? 0 : y0 - m;
  const int wx1 = x1 + m > w ? w : x1 + m, wy1 = y1 + m > h ? h : y1 + m;
  const int S = wx1 - wx0 + 1;
  for (int x = 0; x < S; x++) sum[x] = 0;
  for (int y = wy0; y < wy1; y++) {
    const u8 *p = src + y * w + wx0;
    const u32 *up = sum + (y - wy0) * S;
    u32 *o = sum + (y - wy0 + 1) * S;
    u32 run = 0;
    o[0] = 0;
    for (int x = 0; x < S - 1; x++) { run += p[x]; o[x + 1] = up[x + 1] + run; }
  }
#define BOX(r) (float)(q[(r) * S + (r)] - q[-(r) * S + (r)] - q[(r) * S - (r)] + q[-(r) * S - (r)])
  int n = 0;
  float bar = 35;
  for (int k = 0; k < nu; k++) {
    const float u = units[k];
    int a = (int)(1.3f * u + 0.5f); if (a < 1) a = 1;
    const int b = (int)(2.5f * u + 0.5f), c = (int)(3.5f * u + 0.5f), i = (int)(1.7f * u + 0.5f), o = (int)(2.4f * u + 0.5f);
    const float na = 1.0f / (4 * a * a), nr = 1.0f / (4 * (o * o - i * i)), ne = 1.0f / (4 * (c * c - b * b));
    const int step = u >= 4 ? (int)(u / 2) : 1 + (u >= 3);
    for (int y = y0; y < y1; y += step) for (int x = x0; x < x1; x += step) {
      if (x - c < wx0 || y - c < wy0 || x + c > wx1 || y + c > wy1) continue;
      const u32 *q = sum + (y - wy0) * S + (x - wx0);
      const float core = BOX(a) * na;
      const float ring = (BOX(o) - BOX(i)) * nr;
      if (ring - core < 35) continue;
      const float edge = (BOX(c) - BOX(b)) * ne;
      const float score = ring - (core > edge ? core : edge);
      if (score < bar) continue;
      if (n == max) {
        // Full: drop everything below average, and demand more from now on. Random data scores low, real rings high.
        float mean = 0;
        for (int j = 0; j < n; j++) mean += out[j * 4 + 3] / n;
        int kept = 0;
        for (int j = 0; j < n; j++) if (out[j * 4 + 3] > mean) {
          for (int f = 0; f < 4; f++) out[kept * 4 + f] = out[j * 4 + f];
          kept++;
        }
        n = kept < max ? kept : 0;
        bar = mean;
        if (score < bar) continue;
      }
      out[n * 4] = x; out[n * 4 + 1] = y; out[n * 4 + 2] = k; out[n * 4 + 3] = score;
      n++;
    }
  }
  return n;
}

// Slides a patch of pilots over a (side x side) grid of offsets; writes the best phase's correlation at each.
// `pil` holds four phases (+-1) per pilot. (jx, jy) are camera pixels per module along each axis.
EXPORT void probe(const i16 *lin, int w, int h, const float *px, const float *py, const float *pil, int n, float jxx,
                  float jxy, float jyx, float jyy, float step, int side, float *score) {
  const v128_t zero = wasm_f32x4_splat(0);
  for (int s = 0; s < side * side; s++) {
    const float u = ((s % side) - side / 2) * step, v = (s / side - side / 2) * step;
    const float ox = u * jxx + v * jyx, oy = u * jxy + v * jyy;
    v128_t corr = zero, bias = zero;
    float sum = 0, sq = 0;
    for (int i = 0; i < n; i++) {
      const float x = px[i] + ox, y = py[i] + oy;
      if (!(x >= 0 && y >= 0 && x < w - 1 && y < h - 1)) continue;
      const int ix = (int)x, iy = (int)y;
      const float fx = x - ix, fy = y - iy;
      const i16 *p = lin + iy * w + ix;
      const float t = p[0] + (p[1] - p[0]) * fx, b = p[w] + (p[w + 1] - p[w]) * fx;
      const float val = t + (b - t) * fy;
      const v128_t q = wasm_v128_load(pil + i * 4);
      sum += val;
      sq += val * val;
      corr = wasm_f32x4_add(corr, wasm_f32x4_mul(q, wasm_f32x4_splat(val)));
      bias = wasm_f32x4_add(bias, q);
    }
    const float mean = sum / n, var = sq / n - mean * mean;
    float c[4];
    wasm_v128_store(c, wasm_f32x4_sub(corr, wasm_f32x4_mul(bias, wasm_f32x4_splat(mean))));
    float best = 0;
    for (int k = 0; k < 4; k++) if (c[k] > best) best = c[k];
    score[s] = best / __builtin_sqrtf((var > 1 ? var : 1) * n);
  }
}

// Catmull-Rom weights at 1/256 pixel resolution: Q14 integers for rows, floats for columns.
#define PHASE_STEPS 256
static i16 rowWeights[PHASE_STEPS][16] __attribute__((aligned(16)));
static float colWeights[PHASE_STEPS][4] __attribute__((aligned(16)));
EXPORT void init(void) {
  for (int i = 0; i < PHASE_STEPS; i++) {
    const float a = (i + 0.5f) / PHASE_STEPS, a2 = a * a, a3 = a2 * a;
    const float w[4] = {-0.5f * a3 + a2 - 0.5f * a, 1.5f * a3 - 2.5f * a2 + 1, -1.5f * a3 + 2 * a2 + 0.5f * a, 0.5f * a3 - 0.5f * a2};
    for (int k = 0; k < 4; k++) {
      colWeights[i][k] = w[k] / 16384;
      const int q = (int)(w[k] * 16384 + (w[k] < 0 ? -0.5f : 0.5f));
      for (int j = 0; j < 4; j++) rowWeights[i][(k >> 1) * 8 + j * 2 + (k & 1)] = q;
    }
  }
}

// Resamples the image onto the module grid at two samples per module.
// Output is four planes (even/odd column x even/odd row), each pw x ph modules.
// `grid` holds camera coordinates every `step` modules; points in between are interpolated linearly.
// Only module rows y0..y1 are produced.
EXPORT void rectify(const i16 *img, int w, int h, const float *grid, int gw, int step, int pw, int ph, int y0, int y1,
                    float *planes) {
  const int plane = pw * ph;
  const v128_t lo = wasm_f32x4_splat(1);
  const v128_t hi = wasm_f32x4_make(w - 4, h - 4, w - 4, h - 4);
  for (int sy = y0 * 2; sy < y1 * 2; sy++) {
    const int my = sy >> 1;
    const int gy = my / step;
    const float fy = (my - gy * step + 0.25f + 0.5f * (sy & 1)) / step;
    const float *g0 = grid + gy * gw * 2, *g1 = g0 + gw * 2;
    for (int gx = 0; gx * step < pw; gx++) {
      const float ax = g0[gx * 2] + (g1[gx * 2] - g0[gx * 2]) * fy;
      const float ay = g0[gx * 2 + 1] + (g1[gx * 2 + 1] - g0[gx * 2 + 1]) * fy;
      const float bx = g0[gx * 2 + 2] + (g1[gx * 2 + 2] - g0[gx * 2 + 2]) * fy;
      const float by = g0[gx * 2 + 3] + (g1[gx * 2 + 3] - g0[gx * 2 + 3]) * fy;
      const float dx = (bx - ax) / (2 * step), dy = (by - ay) / (2 * step);
      // Two samples (one per plane) at a time: lanes are x0 y0 x1 y1.
      v128_t pos = wasm_f32x4_make(ax + dx * 0.5f - 0.5f, ay + dy * 0.5f - 0.5f, ax + dx * 1.5f - 0.5f, ay + dy * 1.5f - 0.5f);
      const v128_t inc = wasm_f32x4_make(2 * dx, 2 * dy, 2 * dx, 2 * dy);
      const int end = (gx + 1) * step < pw ? step : pw - gx * step;
      float *even = planes + (sy & 1) * 2 * plane + my * pw + gx * step;
      float *odd = even + plane;
      for (int i = 0; i < end; i++, pos = wasm_f32x4_add(pos, inc)) {
        const v128_t q = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_mul(wasm_f32x4_pmin(hi, wasm_f32x4_pmax(lo, pos)), wasm_f32x4_splat(PHASE_STEPS)));
        const int x0 = wasm_i32x4_extract_lane(q, 0), y0 = wasm_i32x4_extract_lane(q, 1);
        const int x1 = wasm_i32x4_extract_lane(q, 2), y1 = wasm_i32x4_extract_lane(q, 3);
#define SAMPLE(X, Y, V)                                                                                               \
  {                                                                                                                   \
    const i16 *s = img + ((Y >> 8) - 1) * w + (X >> 8) - 1;                                                          \
    const v128_t r01 = wasm_i16x8_shuffle(wasm_v128_load64_zero(s), wasm_v128_load64_zero(s + w), 0, 8, 1, 9, 2, 10, 3, 11); \
    const v128_t r23 = wasm_i16x8_shuffle(wasm_v128_load64_zero(s + 2 * w), wasm_v128_load64_zero(s + 3 * w), 0, 8, 1, 9, 2, 10, 3, 11); \
    const i16 *rw = rowWeights[Y & 255];                                                                              \
    V = wasm_i32x4_add(wasm_i32x4_dot_i16x8(r01, wasm_v128_load(rw)), wasm_i32x4_dot_i16x8(r23, wasm_v128_load(rw + 8))); \
    V = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(V), wasm_v128_load(colWeights[X & 255]));                              \
  }
        v128_t a, b;
        SAMPLE(x0, y0, a)
        SAMPLE(x1, y1, b)
        const v128_t t = wasm_f32x4_add(wasm_i32x4_shuffle(a, b, 0, 1, 4, 5), wasm_i32x4_shuffle(a, b, 2, 3, 6, 7));
        even[i] = wasm_f32x4_extract_lane(t, 0) + wasm_f32x4_extract_lane(t, 1);
        odd[i] = wasm_f32x4_extract_lane(t, 2) + wasm_f32x4_extract_lane(t, 3);
      }
    }
  }
}

// Mean and mean square of each 16x16 cell over all four planes. `pad` modules of border are skipped.
EXPORT void cellStats(const float *planes, int pw, int ph, int pad, int cols, int r0, int r1, float *mean, float *power) {
  const int plane = pw * ph;
  for (int r = r0; r < r1; r++) for (int c = 0; c < cols; c++) {
    v128_t s = wasm_f32x4_splat(0), q = s;
    for (int k = 0; k < 4; k++) for (int y = 0; y < 16; y++) {
      const float *p = planes + k * plane + (pad + r * 16 + y) * pw + pad + c * 16;
      for (int x = 0; x < 16; x += 4) {
        v128_t v = wasm_v128_load(p + x);
        s = wasm_f32x4_add(s, v);
        q = wasm_f32x4_add(q, wasm_f32x4_mul(v, v));
      }
    }
    float a[4], b[4];
    wasm_v128_store(a, s); wasm_v128_store(b, q);
    mean[r * cols + c] = (a[0] + a[1] + a[2] + a[3]) / 1024;
    power[r * cols + c] = (b[0] + b[1] + b[2] + b[3]) / 1024;
  }
}

// x -> (x - mean) * gain, with mean and gain interpolated between cell centres. `row` is scratch (2 * pw floats).
EXPORT void normalize(float *planes, int pw, int ph, int pad, int cols, int rows, const float *mean, const float *gain,
                      int y0, int y1, float *row) {
  const int plane = pw * ph;
  float *mr = row, *gr = row + pw;
  for (int y = y0; y < y1; y++) {
    float cy = (y - pad + 0.5f) / 16 - 0.5f;
    cy = cy < 0 ? 0 : cy > rows - 1 ? rows - 1 : cy;
    int r0 = (int)cy;
    if (r0 > rows - 2) r0 = rows - 2;
    const float fy = cy - r0;
    const float *m0 = mean + r0 * cols, *m1 = m0 + cols, *g0 = gain + r0 * cols, *g1 = g0 + cols;
    for (int x = 0; x < pw; x++) {
      float cx = (x - pad + 0.5f) / 16 - 0.5f;
      cx = cx < 0 ? 0 : cx > cols - 1 ? cols - 1 : cx;
      int c = (int)cx;
      if (c > cols - 2) c = cols - 2;
      const float fx = cx - c;
      const float ma = m0[c] + (m0[c + 1] - m0[c]) * fx, mb = m1[c] + (m1[c + 1] - m1[c]) * fx;
      const float ga = g0[c] + (g0[c + 1] - g0[c]) * fx, gb = g1[c] + (g1[c + 1] - g1[c]) * fx;
      mr[x] = ma + (mb - ma) * fy;
      gr[x] = ga + (gb - ga) * fy;
    }
    for (int k = 0; k < 4; k++) {
      float *p = planes + k * plane + y * pw;
      int x = 0;
      for (; x + 4 <= pw; x += 4)
        wasm_v128_store(p + x, wasm_f32x4_mul(wasm_f32x4_sub(wasm_v128_load(p + x), wasm_v128_load(mr + x)), wasm_v128_load(gr + x)));
      for (; x < pw; x++) p[x] = (p[x] - mr[x]) * gr[x];
    }
  }
}

// The equalizer: 36 taps (3x3 modules on each of the four planes) plus a bias, over one rectangle of modules.
EXPORT void equalize(const float *planes, int pw, int ph, int x0, int y0, int x1, int y1, const float *taps, float *out) {
  const int plane = pw * ph;
  for (int y = y0; y < y1; y++) {
    float *o = out + y * pw;
    const float bias = taps[36];
    for (int x = x0; x < x1; x++) o[x] = bias;
    for (int k = 0; k < 4; k++) for (int j = 0; j < 3; j++) {
      const float *p = planes + k * plane + (y + j - 1) * pw;
      const float a = taps[k * 9 + j * 3], b = taps[k * 9 + j * 3 + 1], c = taps[k * 9 + j * 3 + 2];
      for (int x = x0; x < x1; x++) o[x] += a * p[x - 1] + b * p[x] + c * p[x + 1];
    }
  }
}

// Accumulates least-squares normal equations for the equalizer. A is 37 x 40 (padded), b is 37.
EXPORT void accumulate(const float *planes, int pw, int ph, const int *at, const float *target, int n, float *A, float *b) {
  const int plane = pw * ph;
  float x[40] = {0};
  x[36] = 1;
  for (int i = 0; i < n; i++) {
    float *t = x;
    for (int k = 0; k < 4; k++) for (int j = -1; j <= 1; j++) {
      const float *p = planes + k * plane + at[i] + j * pw;
      *t++ = p[-1]; *t++ = p[0]; *t++ = p[1];
    }
    for (int r = 0; r < 37; r++) {
      const v128_t f = wasm_f32x4_splat(x[r]);
      float *row = A + r * 40;
      for (int c = r & ~3; c < 40; c += 4)
        wasm_v128_store(row + c, wasm_f32x4_add(wasm_v128_load(row + c), wasm_f32x4_mul(f, wasm_v128_load(x + c))));
      b[r] += x[r] * target[i];
    }
  }
}

// The equalizer evaluated at scattered modules only.
EXPORT void equalizeAt(const float *planes, int pw, int ph, const int *at, int n, const float *taps, float *out) {
  const int plane = pw * ph;
  for (int i = 0; i < n; i++) {
    float s = taps[36];
    const float *t = taps;
    for (int k = 0; k < 4; k++) for (int j = -1; j <= 1; j++, t += 3) {
      const float *p = planes + k * plane + at[i] + j * pw;
      s += t[0] * p[-1] + t[1] * p[0] + t[2] * p[1];
    }
    out[i] = s;
  }
}

// Collects a slot's 4032 soft values (bit i comes from cell i % 16). Returns their mean square.
EXPORT float gather(const float *soft, int pw, const int *origins, const u8 *order, float *values) {
  float power = 0;
  for (int i = 0; i < 252; i++) {
    const int o = (order[i] >> 4) * pw + (order[i] & 15);
    for (int c = 0; c < 16; c++) {
      const float s = soft[origins[c] + o];
      values[i * 16 + c] = s;
      power += s * s;
    }
  }
  return power / 4032;
}

// log(cosh(x)) to within 0.02: |x| - log 2 + a small rational correction near zero.
static inline v128_t logCosh(v128_t x) {
  const v128_t a = wasm_f32x4_abs(x), one = wasm_f32x4_splat(1);
  const v128_t a2 = wasm_f32x4_mul(a, a);
  // log(1 + exp(-2a)) approximated by log2 / (1 + 1.4427a + 0.32a^2 + 0.6a^3)
  v128_t d = wasm_f32x4_add(one, wasm_f32x4_mul(a, wasm_f32x4_splat(1.4427f)));
  d = wasm_f32x4_add(d, wasm_f32x4_mul(a2, wasm_f32x4_add(wasm_f32x4_splat(0.32f), wasm_f32x4_mul(a, wasm_f32x4_splat(0.6f)))));
  return wasm_f32x4_add(a, wasm_f32x4_sub(wasm_f32x4_div(wasm_f32x4_splat(0.6931f), d), wasm_f32x4_splat(0.6931f)));
}

// Soft values to log-likelihood ratios (x32) for one frame, given the amplitude of the wanted frame (`a`) and of
// another frame shining through (`b`), per cell. `rival` is the other frame's modules (+-1) if already decoded:
// then it is simply subtracted; if not, both of its possible values are weighed.
// `flip` is +-1 per bit and undoes the scrambling.
EXPORT void demap(const float *values, const float *a, const float *b, float noise, const signed char *rival,
                  const signed char *flip, i16 *out) {
  const v128_t g = wasm_f32x4_splat(2 / noise), half = wasm_f32x4_splat(1 / noise);
  const v128_t lim = wasm_f32x4_splat(20), nlim = wasm_f32x4_splat(-20), scale = wasm_f32x4_splat(32);
  const int haveRival = rival != 0;
  int mixed = 0;
  for (int c = 0; c < 16; c++) mixed |= b[c] > 0;
  for (int i = 0; i < 4032; i += 8) {
    v128_t half8[2];
    for (int k = 0; k < 2; k++) {
      const int j = i + k * 4, c = j & 15;
      const v128_t s = wasm_v128_load(values + j), va = wasm_v128_load(a + c), vb = wasm_v128_load(b + c);
      v128_t l;
      if (!mixed) l = wasm_f32x4_mul(g, wasm_f32x4_mul(va, s));
      else if (haveRival) {
        const v128_t r = wasm_f32x4_make(rival[j], rival[j + 1], rival[j + 2], rival[j + 3]);
        l = wasm_f32x4_mul(g, wasm_f32x4_mul(va, wasm_f32x4_sub(s, wasm_f32x4_mul(vb, r))));
      } else {
        const v128_t hb = wasm_f32x4_mul(half, vb);
        l = wasm_f32x4_mul(g, wasm_f32x4_mul(va, s));
        l = wasm_f32x4_add(l, logCosh(wasm_f32x4_mul(hb, wasm_f32x4_sub(s, va))));
        l = wasm_f32x4_sub(l, logCosh(wasm_f32x4_mul(hb, wasm_f32x4_add(s, va))));
      }
      l = wasm_f32x4_max(nlim, wasm_f32x4_min(lim, l));
      half8[k] = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_mul(l, scale));
    }
    const v128_t f = wasm_i16x8_load8x8(flip + i);
    wasm_v128_store(out + i, wasm_i16x8_mul(wasm_i16x8_narrow_i32x4(half8[0], half8[1]), f));
  }
}

// Four grey levels. Statistics of soft values around their nearest level, for a slot where one frame dominates:
// stats[level] += {count, sum, sum of squares}, in units of the frame's amplitude.
EXPORT void levelStats(const float *values, const float *a, const float *levels, float *stats) {
  float inv[16];
  for (int c = 0; c < 16; c++) inv[c] = a[c] > 0 ? 1 / a[c] : 0;
  const float t0 = (levels[0] + levels[1]) / 2, t1 = (levels[1] + levels[2]) / 2, t2 = (levels[2] + levels[3]) / 2;
  for (int i = 0; i < 4032; i++) {
    if (inv[i & 15] == 0) continue;
    const float v = values[i] * inv[i & 15];
    float *s = stats + 3 * ((v > t0) + (v > t1) + (v > t2));
    s[0] += 1;
    s[1] += v;
    s[2] += v * v;
  }
}

// Like demap, for four levels and one of the two codewords sharing the slot (`layer`).
// levels: where the four greys land, in units of the amplitude. spread: noise of each, relative to `noise`.
// rival: level (0..3) of the other frame's modules, if decoded. fixed: +-1 bits of the other codeword, if decoded.
EXPORT void demapGrey(const float *values, const float *a, const float *b, float noise, const float *levels,
                      const float *spread, const signed char *rival, const signed char *fixed, int layer,
                      const signed char *flip, i16 *out) {
  int mixed = 0;
  for (int c = 0; c < 16; c++) mixed |= b[c] > 0;
  const v128_t lim = wasm_f32x4_splat(20), nlim = wasm_f32x4_splat(-20), scale = wasm_f32x4_splat(32);
  const v128_t zero = wasm_f32x4_splat(0), never = wasm_f32x4_splat(1e6f);
  v128_t g[4], bias[4], L[4];
  for (int l = 0; l < 4; l++) {
    g[l] = wasm_f32x4_splat(0.5f / (noise * spread[l]));
    // Half the log of the variance: a wide level is less likely right at its centre.
    float v = spread[l], ln = 0;
    for (; v > 1.5f; v *= 0.5f) ln += 0.3466f;
    for (; v < 0.75f; v *= 2) ln -= 0.3466f;
    ln += 0.5f * (v - 1) - 0.25f * (v - 1) * (v - 1);
    bias[l] = wasm_f32x4_splat(ln);
    L[l] = wasm_f32x4_splat(levels[l]);
  }
  for (int i = 0; i < 4032; i += 8) {
    v128_t half8[2];
    for (int k = 0; k < 2; k++) {
      const int j = i + k * 4, c = j & 15;
      const v128_t va = wasm_v128_load(a + c), vb = wasm_v128_load(b + c);
      v128_t s = wasm_v128_load(values + j), cost[4];
      if (mixed && rival) {
        const v128_t r = wasm_f32x4_make(levels[rival[j]], levels[rival[j + 1]], levels[rival[j + 2]], levels[rival[j + 3]]);
        s = wasm_f32x4_sub(s, wasm_f32x4_mul(vb, r));
      }
      for (int l = 0; l < 4; l++) {
        const v128_t d = wasm_f32x4_sub(s, wasm_f32x4_mul(va, L[l]));
        v128_t e;
        if (mixed && !rival) {
          e = wasm_f32x4_abs(wasm_f32x4_sub(d, wasm_f32x4_mul(vb, L[0])));
          for (int m = 1; m < 4; m++) e = wasm_f32x4_min(e, wasm_f32x4_abs(wasm_f32x4_sub(d, wasm_f32x4_mul(vb, L[m]))));
        } else e = d;
        cost[l] = wasm_f32x4_add(bias[l], wasm_f32x4_mul(g[l], wasm_f32x4_mul(e, e)));
      }
      // Lanes where this codeword has the light/dark bit; see isSwapped in encoder.ts.
      const int odd = ((j >> 4) & 1) ^ layer;
      const v128_t coarse = odd ? wasm_i32x4_make(0, -1, 0, -1) : wasm_i32x4_make(-1, 0, -1, 0);
      if (fixed) {
        // The other codeword's bit of each module is known; rule out the levels that contradict it.
        const v128_t f = wasm_f32x4_make(fixed[j], fixed[j + 1], fixed[j + 2], fixed[j + 3]);
        const v128_t p = wasm_v128_and(wasm_f32x4_gt(f, zero), never), n = wasm_v128_and(wasm_f32x4_lt(f, zero), never);
        // coarse lanes: the known bit is inner/outer (+1 = outer). Other lanes: light/dark (+1 = light).
        cost[0] = wasm_f32x4_add(cost[0], wasm_v128_bitselect(n, p, coarse));
        cost[1] = wasm_f32x4_add(cost[1], p);
        cost[2] = wasm_f32x4_add(cost[2], wasm_v128_bitselect(p, n, coarse));
        cost[3] = wasm_f32x4_add(cost[3], n);
      }
      const v128_t light = wasm_f32x4_sub(wasm_f32x4_min(cost[0], cost[1]), wasm_f32x4_min(cost[2], cost[3]));
      const v128_t outer = wasm_f32x4_sub(wasm_f32x4_min(cost[1], cost[2]), wasm_f32x4_min(cost[0], cost[3]));
      v128_t l = wasm_v128_bitselect(light, outer, coarse);
      l = wasm_f32x4_max(nlim, wasm_f32x4_min(lim, l));
      half8[k] = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_mul(l, scale));
    }
    const v128_t f = wasm_i16x8_load8x8(flip + i);
    wasm_v128_store(out + i, wasm_i16x8_mul(wasm_i16x8_narrow_i32x4(half8[0], half8[1]), f));
  }
}

// ---- LDPC: layered normalized min-sum on 16-bit integers, 8 check rows at a time (Z = 168 = 21 x 8). ----
#define Z 168
#define COLS 24
static i16 messages[90 * Z] __attribute__((aligned(16)));

static inline void rotate(const i16 *from, int s, i16 *to) {
  __builtin_memcpy(to, from + s, (Z - s) * 2);
  __builtin_memcpy(to + Z - s, from, s * 2);
}

// `code`: for each layer, its degree, then (column, shift) pairs. Returns iterations used, or 0.
EXPORT int ldpcDecode(i16 *post, const int *code, int layers, int maxIterations) {
  __builtin_memset(messages, 0, sizeof messages);
  static i16 v[COLS][Z] __attribute__((aligned(16)));
  const v128_t zero = wasm_i16x8_splat(0), big = wasm_i16x8_splat(32767), lim = wasm_i16x8_splat(8191);
  const v128_t nlim = wasm_i16x8_splat(-8191);
  for (int it = 1; it <= maxIterations + 1; it++) {
    // Are all parity checks already satisfied?
    const int *c = code;
    v128_t any = zero;
    static i16 par[Z] __attribute__((aligned(16)));
    for (int l = 0; l < layers; l++) {
      const int d = *c++;
      __builtin_memset(par, 0, sizeof par);
      for (int e = 0; e < d; e++, c += 2) {
        rotate(post + c[0] * Z, c[1], v[0]);
        for (int i = 0; i < Z; i += 8) wasm_v128_store(par + i, wasm_v128_xor(wasm_v128_load(par + i), wasm_v128_load(v[0] + i)));
      }
      for (int i = 0; i < Z; i += 8) any = wasm_v128_or(any, wasm_v128_load(par + i));
    }
    if (!wasm_i16x8_bitmask(any)) return it;
    if (it > maxIterations) break;

    c = code;
    i16 *m = messages;
    for (int l = 0; l < layers; l++) {
      const int d = *c++;
      for (int e = 0; e < d; e++) rotate(post + c[e * 2] * Z, c[e * 2 + 1], v[e]);
      for (int i = 0; i < Z; i += 8) {
        // Each message is the smallest size among the *other* values in its check. A running minimum from the
        // left (kept in `before`) meets one from the right, the forward-backward recursion of Hu et al. 2001.
        v128_t before[COLS], run = big, sign = zero;
        for (int e = 0; e < d; e++) {
          const v128_t x = wasm_i16x8_sub_sat(wasm_v128_load(v[e] + i), wasm_v128_load(m + e * Z + i));
          wasm_v128_store(v[e] + i, x);
          sign = wasm_v128_xor(sign, x);
          before[e] = run;
          run = wasm_i16x8_min(run, wasm_i16x8_abs(x));
        }
        const v128_t k = wasm_i16x8_splat(25600);  // x * 25 / 32 = 0.78 x
        run = big;
        for (int e = d - 1; e >= 0; e--) {
          const v128_t x = wasm_v128_load(v[e] + i);
          const v128_t mag = wasm_i16x8_q15mulr_sat(wasm_i16x8_min(before[e], run), k);
          run = wasm_i16x8_min(run, wasm_i16x8_abs(x));
          const v128_t neg = wasm_i16x8_shr(wasm_v128_xor(sign, x), 15);
          const v128_t u = wasm_i16x8_sub(wasm_v128_xor(mag, neg), neg);
          wasm_v128_store(m + e * Z + i, u);
          const v128_t p = wasm_i16x8_add_sat(x, u);
          wasm_v128_store(v[e] + i, wasm_i16x8_max(nlim, wasm_i16x8_min(lim, p)));
        }
      }
      for (int e = 0; e < d; e++) {
        i16 *to = post + c[e * 2] * Z;
        const int s = c[e * 2 + 1];
        __builtin_memcpy(to + s, v[e], (Z - s) * 2);
        __builtin_memcpy(to, v[e] + Z - s, s * 2);
      }
      m += d * Z;
      c += 2 * d;
    }
  }
  return 0;
}
