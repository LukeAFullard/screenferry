import { describe, expect, it } from 'vitest';
import { SnowEncoder } from '../src/encoder.ts';
import { GenerationDecoder, GenerationPlan, makeSymbol, MAX_SOURCE } from '../src/erasure.ts';
import { decodeHeader, encodeHeader, HEADER_CODED_BITS } from '../src/header.ts';
import { CELLS_PER_SLOT, layoutFor, sequenceFor } from '../src/layout.ts';
import { Ldpc, N } from '../src/ldpc.ts';
import { xorshift32 } from '../src/prng.ts';

const rnd = xorshift32(42);
const uniform = () => rnd() / 2 ** 32;
const gauss = () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform());

describe('header', () => {
  const h = {
    transferId: 777,
    frame: 100001,
    symbols: 25000,
    rate: 3,
    depth: 2,
    cols: 80,
    rows: 45,
  };
  it('survives noise as strong as the signal when copies are combined', () => {
    const coded = encodeHeader(h);
    let ok = 0;
    for (let t = 0; t < 30; t++) {
      const llr = new Float32Array(HEADER_CODED_BITS);
      for (let c = 0; c < 4; c++)
        for (let i = 0; i < HEADER_CODED_BITS; i++) llr[i] += (coded[i] ? -1 : 1) + 1.4 * gauss();
      const d = decodeHeader(llr);
      if (d) {
        expect(d).toEqual(h);
        ok++;
      }
    }
    expect(ok).toBeGreaterThan(25);
  });
  it('rejects pure noise', () => {
    for (let t = 0; t < 50; t++)
      expect(decodeHeader(Float32Array.from({ length: 252 }, gauss))).toBeNull();
  });
});

describe('inner code', () => {
  for (const rate of [0, 1, 2, 3]) {
    it(`rate index ${rate} corrects noisy soft input`, () => {
      const code = new Ldpc(rate);
      const s = [0.75, 0.6, 0.54, 0.48][rate];
      const info = Uint8Array.from({ length: code.infoBytes }, () => rnd());
      const bits = new Uint8Array(N);
      code.encode(info, bits);
      const llr = Float32Array.from(bits, (b) => (2 * ((b ? -1 : 1) + s * gauss())) / (s * s));
      expect(code.decode(llr)).toBeGreaterThan(0);
      expect(Uint8Array.from(llr, (x) => (x < 0 ? 1 : 0))).toEqual(bits);
    });
  }
});

describe('outer code', () => {
  it('rebuilds a generation from any k symbols', () => {
    const k = 50;
    const src = Array.from({ length: k }, () => Uint8Array.from({ length: 64 }, () => rnd()));
    const ids = [...Array(k).keys(), ...Array.from({ length: 128 }, (_, i) => MAX_SOURCE + i)];
    for (let i = ids.length - 1; i > 0; i--) {
      const j = rnd() % (i + 1);
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    const d = new GenerationDecoder(k);
    for (const id of ids.slice(0, k))
      d.add(
        id,
        makeSymbol((i) => src[i], k, id, 64),
      );
    expect(d.complete).toBe(true);
    src.forEach((s, i) => expect(d.symbol(i)).toEqual(s));
  });
  it('visits every symbol exactly once per cycle', () => {
    for (const n of [1, 5, 128, 129, 1000]) {
      const plan = new GenerationPlan(n);
      const seen = new Set<string>();
      for (let s = 0; s < plan.cycle; s++) {
        const { generation, id } = plan.locate(s);
        expect(id < plan.size(generation) || id >= MAX_SOURCE).toBe(true);
        seen.add(`${generation}/${id}`);
      }
      expect(seen.size).toBe(plan.cycle);
    }
  });
});

describe('layout', () => {
  it('uses each cell at most once and covers most of the frame', () => {
    for (const [c, r] of [
      [25, 25],
      [44, 24],
      [12, 30],
      [8, 8],
    ]) {
      const l = layoutFor(c, r);
      const used = [...l.slotCells, ...l.headerCells, 0, c - 1, (r - 1) * c, c * r - 1];
      expect(new Set(used).size).toBe(used.length);
      if (c * r > 400) expect((l.slots * CELLS_PER_SLOT) / (c * r)).toBeGreaterThan(0.93);
      const seqs = new Set(Array.from({ length: l.slots }, (_, s) => sequenceFor(7, s, l.slots)));
      expect(seqs.size).toBe(l.slots);
    }
  });
  it('produces balanced frames, black and white in equal measure', () => {
    const f = new SnowEncoder(new Uint8Array(5000), { cols: 20, rows: 20 }).frame(3);
    const mean = f.reduce((a, b) => a + b, 0) / f.length;
    expect(Math.abs(mean / 255 - 0.5)).toBeLessThan(0.02);
  });
});
