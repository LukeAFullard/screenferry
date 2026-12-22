// Hot loops of the camera simulator. Built by tools/build-wasm.sh.
#define EXPORT __attribute__((visibility("default")))
extern unsigned char __heap_base;
EXPORT int heapBase(void) { return (int)&__heap_base; }

typedef struct {
  float inv[9];      // camera -> module homography
  float hx, hy;      // module offset of the origin
  float lens, half2; // radial distortion
  float vx, vy;      // rolling-shutter drift per frame, already scaled by readout
  float margin, mh;  // white margin, total height in modules
  float ripplePitch, black;
  int W, H, S, pw, ph, lines, bins, frames, sideways;
} Params;

EXPORT void sense(const Params *p, const unsigned char *grids, const float *weights, const unsigned char *from,
                  const unsigned char *to, const float *ripple, const float *shine,
                  float *light) {
  const int w2 = p->W * p->S, h2 = p->H * p->S, stride = p->pw * p->ph;
  const float *I = p->inv;
  const float invS = 1.0f / p->S, hw = p->W * 0.5f, hh = p->H * 0.5f, lk = p->lens / p->half2;
  for (int y = 0; y < h2; y++) {
    const float cy = (y + 0.5f) * invS;
    float *out = light + y * w2;
    for (int x = 0; x < w2; x++) {
      const float cx = (x + 0.5f) * invS;
      const float line = p->sideways ? cx : cy;
      const float sh = line / p->lines - 0.5f;
      float u = cx - p->vx * sh - hw, v = cy - p->vy * sh - hh;
      const float q = 1 + lk * (u * u + v * v);
      u = u * q + hw;
      v = v * q + hh;
      const float w = 1 / (I[6] * u + I[7] * v + I[8]);
      const float mx = (I[0] * u + I[1] * v + I[2]) * w + p->hx;
      const float my = (I[3] * u + I[4] * v + I[5]) * w + p->hy;
      if (mx >= 0 && my >= 0 && mx < p->pw && my < p->ph) {
        const int m = (int)my * p->pw + (int)mx;
        int bin = (int)((my + p->margin) / p->mh * p->bins);
        if (bin >= p->bins) bin = p->bins - 1;
        const int wi = (int)line * p->bins + bin;
        const float *wt = weights + wi * p->frames;
        float value = 0;
        for (int i = from[wi]; i < to[wi]; i++) value += wt[i] * shine[grids[i * stride + m]];
        out[x] = value * (1 + ripple[(int)(p->ripplePitch * mx) & 255] + ripple[(int)(p->ripplePitch * my) & 255]);
      } else if (mx >= -p->margin && my >= -p->margin && mx < p->pw + p->margin && my < p->ph + p->margin) {
        out[x] = 1;
      } else {
        const unsigned c = ((((unsigned)cx >> 5) * 73856093u) ^ (((unsigned)cy >> 5) * 19349663u)) * 0x9e3779b1u >> 24;
        out[x] = 0.03f + (float)c / 255.0f * 0.25f;
      }
    }
  }
}

// Separable FIR, keeping every S-th sample. kx/ky are S + 2r long. tmp holds (w/S) x h.
EXPORT void blur(const float *src, int w, int h, int S, const float *kx, int nx, const float *ky, int ny, float *tmp,
                 float *out) {
  const int W = w / S, H = h / S, rx = (nx - S) / 2, ry = (ny - S) / 2;
  for (int y = 0; y < h; y++) {
    const float *row = src + y * w;
    float *t = tmp + y * W;
    for (int x = 0; x < W; x++) t[x] = 0;
    const int lo = (rx + S - 1) / S, hi = W - (rx + S - 1) / S - 1;
    for (int i = 0; i < nx; i++) {
      const float c = kx[i];
      if (S == 2) for (int x = lo; x < hi; x++) t[x] += c * row[x * 2 - rx + i];
      else if (S == 1) for (int x = lo; x < hi; x++) t[x] += c * row[x - rx + i];
      else for (int x = lo; x < hi; x++) t[x] += c * row[x * S - rx + i];
    }
    for (int x = 0; x < W; x = (x + 1 == lo ? hi : x + 1)) {
      if (x >= lo && x < hi) continue;
      for (int i = 0; i < nx; i++) {
        int a = x * S - rx + i;
        t[x] += kx[i] * row[a < 0 ? 0 : a >= w ? w - 1 : a];
      }
    }
  }
  for (int y = 0; y < H; y++) {
    float *o = out + y * W;
    for (int x = 0; x < W; x++) o[x] = 0;
    for (int i = 0; i < ny; i++) {
      int a = y * S - ry + i;
      const float *t = tmp + (a < 0 ? 0 : a >= h ? h - 1 : a) * W;
      const float c = ky[i];
      for (int x = 0; x < W; x++) o[x] += c * t[x];
    }
  }
}
