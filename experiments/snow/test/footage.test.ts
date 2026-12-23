import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { cameraFacts, Footage, packFootage, type Shot } from '../demo/footage.ts';
import { greyPng } from '../demo/png.ts';
import { sampleFile } from '../demo/sample.ts';
import { openGreyPng } from '../sim/png.ts';
import { compress } from '../../../src/codec/compression';
import { xorshift32 } from '../src/prng.ts';

const image = { data: new Uint8Array(6), width: 3, height: 2 };
const shot = (at: number, locked: boolean): Shot => ({
  image,
  at,
  copied: false,
  c: { locked, tried: 4, decoded: 3, pitch: 2.345, snr: 17, view: 1 },
});
/** A camera at 30 pictures a second. `seen` says when it had the static in view. */
function film(ms: number, seen: (at: number) => boolean): Footage {
  const footage = new Footage();
  for (let at = 0; at < ms; at += 33) footage.add(shot(at, seen(at)));
  return footage;
}

describe('test footage', () => {
  it('spreads a few pictures over a transfer of any length', () => {
    for (const ms of [2_000, 5_000, 30_000, 300_000]) {
      const { shots, enough } = film(ms, () => true);
      expect(enough).toBe(true);
      expect(shots.length).toBeGreaterThanOrEqual(7);
      expect(shots.length).toBeLessThanOrEqual(12);
      expect(shots[0].at).toBe(0);
      const gaps = shots.slice(1).map((s, i) => s.at - shots[i].at);
      expect(Math.max(...gaps)).toBeLessThan(2 * Math.min(...gaps));
      expect(shots.at(-1)!.at + Math.max(...gaps)).toBeGreaterThan(0.9 * ms);
    }
  });
  it('knows when a short one has too few', () => {
    const footage = film(1_000, () => true);
    expect(footage.enough).toBe(false);
    expect(footage.shots.length).toBe(7);
  });
  it('leaves out the way there and back, and keeps where it lost the static', () => {
    const { shots } = film(9_000, (at) => at > 2_000 && at < 7_000 && !(at > 4_000 && at < 4_600));
    expect(shots[0].at).toBeGreaterThan(2_000);
    expect(shots.at(-1)!.at).toBeLessThan(7_000);
    const lost = shots.filter((s) => !s.c.locked).map((s) => s.at);
    expect(lost.length).toBeGreaterThanOrEqual(3);
    expect(lost.length).toBeLessThanOrEqual(4);
    expect(lost.every((at) => at > 4_000 && at < 4_600)).toBe(true);
    expect(shots.map((s) => s.at)).toEqual(shots.map((s) => s.at).sort((a, b) => a - b));
  });
  it('keeps the latest pictures if the static was never found', () => {
    const { shots, enough } = film(5_000, () => false);
    expect(enough).toBe(false);
    expect(shots.length).toBe(4);
    expect(shots[0].at).toBeGreaterThan(4_000);
  });
  it('saves pictures exactly', async () => {
    const next = xorshift32(7);
    for (const [width, height] of [
      [1, 1],
      [67, 41],
      [40, 90],
    ]) {
      for (const smooth of [0, 1]) {
        const data = Uint8Array.from({ length: width * height }, (_, i) =>
          smooth ? (i % width) + (next() & 3) : next(),
        );
        const png = new Uint8Array(await (await greyPng({ data, width, height })).arrayBuffer());
        expect(openGreyPng(png)).toEqual({ data, width, height });
      }
    }
  });
  it('packs them with what is known about each', async () => {
    const file = await packFootage([shot(500, true), shot(700, false)], { camera: { width: 3 } });
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(['01.png', '02.png', 'about.json']);
    expect(openGreyPng(files['02.png'])).toEqual(image);
    const about = JSON.parse(strFromU8(files['about.json']));
    expect(about.camera).toEqual({ width: 3 });
    expect(about.pictures[1]).toMatchObject({ name: '02.png', ms: 200, found: false });
    expect(about.pictures[0]).toMatchObject({ found: true, blocksRead: 3, pixelsPerDot: 2.35 });
  });
  it('does not say which camera it was', () => {
    const track = {
      getSettings: () => ({ width: 1920, frameRate: 30, deviceId: 'abc', groupId: 'def' }),
    } as unknown as MediaStreamTrack;
    expect(cameraFacts(track)).toEqual({ width: 1920, frameRate: 30 });
    expect(cameraFacts(undefined)).toEqual({});
  });
  it('films a test file that is always the same, and that nothing can compress', async () => {
    const [a, b] = await Promise.all([1, 2].map(async () => sampleFile(50_000).arrayBuffer()));
    expect(new Uint8Array(a)).toEqual(new Uint8Array(b));
    expect(compress(new Uint8Array(a)).length).toBeGreaterThan(50_000);
  });
});
