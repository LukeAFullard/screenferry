import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demux, packetReader } from '../demo/demux.ts';
import { mp4, type Track } from '../demo/mp4.ts';
import { CELL, MARGIN, MAX_CELLS, MIN_CELLS } from '../src/layout.ts';
import { planVideo, sizeFor, STYLES, type Look } from '../demo/video.ts';
import { SnowEncoder } from '../src/encoder.ts';

const bytes = (n: number, seed: number): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed * 31) & 255);

const picture = (frames: number): Track => ({
  timescale: 30,
  codec: 'avc1.640028',
  description: Uint8Array.from([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0, 1, 0, 0]),
  video: { width: 1920, height: 1080 },
  samples: Array.from({ length: frames }, (_, i) => ({
    data: bytes(1000 + 37 * i, i),
    duration: 1,
    key: i % 30 === 0,
  })),
});
const sound = (packets: number): Track => ({
  timescale: 48000,
  codec: 'mp4a.40.2',
  description: Uint8Array.from([0x11, 0x90]),
  audio: { channels: 2, sampleRate: 48000 },
  skip: 2112,
  samples: Array.from({ length: packets }, (_, i) => ({
    data: bytes(300 + (i % 11), i),
    duration: 1024,
    key: true,
  })),
});

describe('MP4 files', () => {
  beforeEach(() =>
    vi.stubGlobal('VideoDecoder', {
      isConfigSupported: () => Promise.resolve({ supported: true }),
    }),
  );
  afterEach(() => vi.unstubAllGlobals());

  it('read back as they were written', async () => {
    const [v, a] = [picture(75), sound(118)];
    const file = mp4([v, a]);
    const back = (await demux(file))!;
    expect(back.video.config).toMatchObject({
      codec: 'avc1.640028',
      codedWidth: 1920,
      codedHeight: 1080,
      description: v.description,
    });
    expect(back.video.turn).toBe(0);
    expect(back.video.packets.map((p) => p.key)).toEqual(v.samples.map((s) => s.key));
    expect(back.video.packets.map((p) => Math.round(p.time * 30))).toEqual(
      v.samples.map((_, i) => i),
    );
    expect(back.audio!.skip).toBe(2112);
    expect(back.audio!.packets[3].time).toBeCloseTo((3 * 1024 - 2112) / 48000, 6);
    for (const [track, source] of [
      [back.video, v],
      [back.audio!, a],
    ] as const) {
      const read = packetReader(file);
      expect(track.packets).toHaveLength(source.samples.length);
      for (const [i, p] of track.packets.entries())
        expect(await read(p)).toEqual(source.samples[i].data);
    }
  });

  it('keep their sound when it is copied into another', async () => {
    const first = (await demux(mp4([picture(30), sound(47)])))!;
    const { entry, skip, timescale } = first.audio!;
    const copy: Track = {
      ...sound(47),
      description: undefined,
      audio: undefined,
      entry,
      skip,
      timescale,
    };
    const second = (await demux(mp4([picture(30), copy])))!;
    expect(second.audio).toEqual(first.audio);
  });

  it('are left alone when damaged, or something else', async () => {
    const whole = new Uint8Array(await mp4([picture(30)]).arrayBuffer());
    for (const cut of [0, 7, 40, 200, 600])
      expect(await demux(new Blob([whole.slice(0, cut)]))).toBeUndefined();
    expect(await demux(new Blob([bytes(5000, 1)]))).toBeUndefined();
  });
});

describe('a file inside a video', () => {
  const shapes = [
    [1920, 1080],
    [640, 272],
    [1920, 640],
    [1080, 1920],
    [720, 720],
    [4032, 3024],
  ];
  it.each(shapes)('fits a clip of %i x %i in every look', (width, height) => {
    for (const look of Object.keys(STYLES) as Look[]) {
      const p = planVideo(look, { width, height }, 10, 50_000);
      const side = (cells: number): number => (cells * CELL + 2 * MARGIN) * p.dot;
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x + side(p.cols)).toBeLessThanOrEqual(p.width);
      expect(p.y + side(p.rows)).toBeLessThanOrEqual(p.height);
      for (const cells of [p.cols, p.rows]) {
        expect(cells).toBeGreaterThanOrEqual(MIN_CELLS);
        expect(cells).toBeLessThanOrEqual(MAX_CELLS);
      }
      expect([p.width % 2, p.height % 2]).toEqual([0, 0]);
      expect(p.bytesPerSecond).toBeGreaterThan(15_000);
    }
  });
  it('makes the static at the end as long as the file needs', () => {
    const p = planVideo('card', { width: 1920, height: 1080 }, 5, 1_000_000);
    expect(p.card * p.bytesPerSecond).toBeGreaterThan(1_500_000);
    expect(planVideo('panel', { width: 1920, height: 1080 }, 5, 1_000_000).card).toBe(0);
  });
  it('keeps the shape of the clip', () => {
    expect(sizeFor(640, 360)).toEqual({ width: 1920, height: 1080 });
    expect(sizeFor(720, 1280)).toEqual({ width: 1080, height: 1920 });
  });
  it('refuses a clip too narrow for any static', () => {
    expect(() => planVideo('grain', { width: 1920, height: 200 }, 5, 1000)).toThrow('too narrow');
  });
  it('refuses grids that no receiver looks for', () => {
    expect(() => new SnowEncoder(bytes(100, 1), { cols: 14, rows: 7 })).toThrow(RangeError);
    expect(() => new SnowEncoder(bytes(100, 1), { cols: 81, rows: 40 })).toThrow(RangeError);
  });
});
