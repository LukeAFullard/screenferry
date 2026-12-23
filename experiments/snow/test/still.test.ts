import { describe, expect, it } from 'vitest';
import { planStill, SAMPLE_BYTES } from '../demo/still.ts';
import { symbolBytes } from '../src/encoder.ts';
import { GenerationPlan } from '../src/erasure.ts';
import { CELL, layoutFor, MARGIN, sequenceFor } from '../src/layout.ts';
import { Ldpc } from '../src/ldpc.ts';

const screens = [
  [1920, 1080],
  [3024, 1964],
  [3840, 2160],
  [1170, 2532],
  [1024, 768],
];

describe('still pictures', () => {
  it.each(screens)('fit a screen of %i x %i and hold the file', (w, h) => {
    for (const payload of [100, 20_000, 60_000, 500_000]) {
      for (const depth of [1, 2] as const) {
        const p = planStill(payload, w, h, depth);
        expect((p.cols * CELL + 2 * MARGIN) * p.scale).toBeLessThanOrEqual(w);
        expect((p.rows * CELL + 2 * MARGIN) * p.scale).toBeLessThanOrEqual(h);
        const holds = layoutFor(p.cols, p.rows).slots * depth * symbolBytes(new Ldpc(p.rate));
        expect(holds * p.pictures).toBeGreaterThan(1.2 * payload);
        expect(holds * (p.pictures - 1)).toBeLessThan(1.4 * payload);
      }
    }
  });
  it('hold the test file in one photo, even on a small laptop with buttons below', () => {
    expect(planStill(SAMPLE_BYTES + 200, 1366, 768 - 56, 1).pictures).toBe(1);
  });
  it('have dots as large as the file allows', () => {
    const scale = (payload: number): number => planStill(payload, 3840, 2160, 1).scale;
    expect(scale(2_000)).toBeGreaterThan(scale(20_000));
    expect(scale(20_000)).toBeGreaterThan(scale(65_000));
    expect(planStill(2_000, 3840, 2160, 1).pictures).toBe(1);
  });
  it('make up for one another: a spare one replaces any that is missing', () => {
    const plan = planStill(200_000, 1920, 1080, 1);
    expect(plan.pictures).toBeGreaterThan(3);
    const blocks = new GenerationPlan(Math.ceil(200_004 / symbolBytes(new Ldpc(plan.rate))));
    const { slots } = layoutFor(plan.cols, plan.rows);
    for (let missing = 0; missing <= plan.pictures; missing++) {
      const seen = Array.from({ length: blocks.generations }, () => new Set<number>());
      for (let picture = 0; picture <= plan.pictures; picture++) {
        if (picture === missing) continue;
        for (let slot = 0; slot < slots; slot++) {
          const { generation, id } = blocks.locate(sequenceFor(picture, slot, slots));
          seen[generation].add(id);
        }
      }
      // As many different blocks as the file has: any will do.
      seen.forEach((ids, g) => expect(ids.size).toBeGreaterThanOrEqual(blocks.size(g)));
    }
  });
});
