import { describe, expect, it } from 'vitest';
import { Channel, PRESETS, type ChannelOptions, type Luma } from '../sim/channel.ts';
import { SnowAssembler } from '../src/assembler.ts';
import { SnowEncoder } from '../src/encoder.ts';
import { MARGIN } from '../src/layout.ts';
import { xorshift32 } from '../src/prng.ts';
import { SnowReceiver } from '../src/receiver.ts';

// Whole files through a small simulated camera. The full-size measurements live in sim/bench.ts.
const SMALL = { width: 960, height: 540 };

interface Link {
  bytes: number;
  cols?: number;
  rows?: number;
  depth?: 1 | 2;
  parts?: number;
  /** One that was busy with something else before. */
  receiver?: SnowReceiver;
  camera?: Partial<ChannelOptions>;
  spoil?: (shot: Luma, k: number) => void;
}

function send({ bytes, cols = 16, rows = 9, depth = 1, parts = 1, receiver, camera, spoil }: Link) {
  const next = xorshift32(bytes + depth);
  const file = Uint8Array.from({ length: bytes }, () => next() >>> 11);
  const encoder = new SnowEncoder(file, { cols, rows, depth });
  const { width, height } = encoder.layout;
  const channel = new Channel({ ...SMALL, ...camera });
  const receivers = receiver
    ? [receiver]
    : Array.from({ length: parts }, (_, part) => new SnowReceiver({ part, parts }));
  const assembler = new SnowAssembler();
  let captures = 0;
  for (; captures < 24 && !assembler.complete; captures++) {
    const shot = channel.capture(captures, (n) => ({
      grid: encoder.frame(n),
      width,
      height,
      margin: MARGIN,
    }));
    spoil?.(shot, captures);
    for (const s of receivers.flatMap((r) => r.process(shot).symbols))
      if (assembler.add(s)) receivers.forEach((r) => r.markDone(s.generation, s.id));
  }
  expect(assembler.complete).toBe(true);
  expect(Buffer.compare(assembler.result(), file)).toBe(0);
  return captures;
}

// Simulating a camera takes seconds of processor time, and more on a busy machine.
describe('screen to camera', { timeout: 30_000 }, () => {
  it('delivers a file in black and white', () => {
    expect(send({ bytes: 15_000 })).toBeLessThan(10);
  });
  it('delivers twice as much per frame in four greys', () => {
    expect(send({ bytes: 30_000, depth: 2 })).toBeLessThan(14);
  });
  it('delivers in poor conditions', () => {
    send({ bytes: 8_000, cols: 13, rows: 8, camera: PRESETS.hard });
  });
  it('locks on through a strongly curved lens', () => {
    send({ bytes: 6_000, camera: { lens: 0.03 } });
    send({ bytes: 6_000, camera: { lens: -0.02 } });
  });
  it('reads dots that are large in the picture', () => {
    const camera = { width: 1200, height: 1080, oversample: 1 };
    expect(send({ bytes: 4_000, cols: 8, rows: 8, camera })).toBeLessThan(10);
  });
  it('shares the work between receivers', () => {
    send({ bytes: 15_000, parts: 3 });
  });
  it('carries on when a corner and part of the picture are covered', () => {
    send({
      bytes: 15_000,
      spoil: ({ data, width, height }, k) => {
        if (k < 2) return;
        for (let y = Math.floor(height * 0.6); y < height; y++)
          data.fill(90, y * width, y * width + width * 0.3);
      },
    });
  });
  it('starts over when the sender or the lens changes', () => {
    const receiver = new SnowReceiver();
    send({ bytes: 6_000, camera: { lens: 0.03 }, receiver });
    expect(send({ bytes: 6_000, camera: { lens: -0.02 }, receiver })).toBeLessThan(12);
    expect(send({ bytes: 6_000, cols: 13, rows: 8, receiver })).toBeLessThan(12);
  });
  it.each([
    ['from the side', { yaw: 25, fill: 0.8 }],
    ['at an angle', { tilt: 20, fill: 0.7 }],
    ['from far away', { fill: 0.45 }],
  ])('reads a single photo taken %s', (_, view) => {
    const encoder = new SnowEncoder(new Uint8Array(8_000).fill(7), { cols: 30, rows: 17 });
    const { width, height } = encoder.layout;
    const grid = encoder.frame(0);
    const camera = { width: 1344, height: 1008, oversample: 1, jpeg: 90, ...view };
    const photo = new Channel(camera).capture(0, () => ({ grid, width, height, margin: MARGIN }));
    const read = new SnowReceiver({ patient: true }).process(photo);
    const assembler = new SnowAssembler();
    read.symbols.forEach((s) => assembler.add(s));
    expect(assembler.result()).toEqual(new Uint8Array(8_000).fill(7));
  });
  it.each([
    ['close up', { fill: 1.4 }],
    ['close up, on its side', { fill: 1.2, tilt: 90, width: 720, height: 720 }],
    ['close up, upside down and from the side', { fill: 1.3, tilt: 185, yaw: 20 }],
  ])('reads whatever part of the picture is in view: %s', (_, camera) => {
    send({ bytes: 6_000, cols: 20, rows: 12, camera });
  });
  it('needs none of the corners', () => {
    const spoil = ({ data, width, height }: Luma): void => {
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
          if (Math.min(x, width - x) / width + Math.min(y, height - y) / height < 0.3)
            data[y * width + x] = 90;
    };
    expect(send({ bytes: 15_000, cols: 20, rows: 12, spoil })).toBeLessThan(14);
  });
  it('stays with a picture that moves in and out of view', () => {
    const encoder = new SnowEncoder(new Uint8Array(300_000).fill(7), { cols: 24, rows: 14 });
    const { width, height } = encoder.layout;
    const camera = { ...SMALL, width: 1280, height: 720, fill: 0.85, oversample: 1 };
    const channel = new Channel(camera);
    const receiver = new SnowReceiver();
    let locked = 0;
    const n = 36;
    for (let k = 0; k < n; k++) {
      const a = (Math.PI * k) / (n - 1);
      channel.o.fill = 0.85 + 0.6 * Math.sin(a) ** 2;
      channel.o.tilt = 12 * Math.sin(2 * a);
      const shot = channel.capture(k, (f) => ({
        grid: encoder.frame(f),
        width,
        height,
        margin: MARGIN,
      }));
      if (receiver.process(shot).decoded > 0) locked++;
    }
    expect(locked).toBeGreaterThanOrEqual(n - 3);
  });
  it('puts a picture together from photos of its parts', () => {
    const file = new Uint8Array(12_000).fill(7);
    const encoder = new SnowEncoder(file, { cols: 30, rows: 17 });
    const { width, height } = encoder.layout;
    const grid = encoder.frame(0);
    const camera = { width: 1440, height: 810, oversample: 1, jpeg: 90 };
    const photo = new Channel(camera).capture(0, () => ({ grid, width, height, margin: MARGIN }));
    const assembler = new SnowAssembler();
    const receiver = new SnowReceiver({ patient: true });
    const w = 820;
    for (const x of [0, photo.width - w]) {
      const part = new Uint8Array(w * photo.height);
      for (let y = 0; y < photo.height; y++)
        part.set(photo.data.subarray(y * photo.width + x, y * photo.width + x + w), y * w);
      const read = receiver.process({ data: part, width: w, height: photo.height });
      expect(read.decoded).toBeGreaterThan(0);
      expect(assembler.complete).toBe(false);
      read.symbols.forEach((s) => assembler.add(s));
    }
    expect(assembler.result()).toEqual(file);
  });
  it('finds nothing in pictures without a sender', () => {
    const next = xorshift32(5);
    const receiver = new SnowReceiver();
    for (const pixel of [() => 128, () => next() >>> 24, () => (next() >>> 31) * 255]) {
      const data = Uint8Array.from({ length: 640 * 360 }, pixel);
      const report = receiver.process({ data, width: 640, height: 360 });
      expect(report.locked).toBe(false);
      expect(report.symbols).toEqual([]);
    }
  });
});
