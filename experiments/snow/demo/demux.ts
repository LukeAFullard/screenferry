/*
 * Reads the index of an MP4 or MOV file, so that a clip can be decoded frame
 * after frame. (Seeking a video element to every frame in turn decodes each
 * stretch over and over.) Anything unusual gives `undefined`, and the caller
 * falls back to seeking.
 */

type Bytes = Uint8Array<ArrayBuffer>;

interface Packet {
  offset: number;
  size: number;
  /** When it shows, in seconds. */
  time: number;
  /** In the track's own units. */
  duration: number;
  key: boolean;
}
interface SourceTrack {
  packets: Packet[];
  timescale: number;
  /** The sample description, as it stands in the file. */
  entry: Bytes;
  /** Start of what should be played, in the track's own units. */
  skip: number;
}
export interface Source {
  file: Blob;
  video: SourceTrack & { config: VideoDecoderConfig; /** Clockwise, in degrees. */ turn: number };
  /** Present if it can be copied into another MP4 as it is. */
  audio?: SourceTrack;
}

/** One box, or its contents. */
class Box {
  readonly view: DataView<ArrayBuffer>;
  readonly start: number;
  readonly end: number;
  constructor(view: DataView<ArrayBuffer>, start: number, end: number) {
    this.view = view;
    this.start = start;
    this.end = end;
  }
  u8 = (at: number): number => this.view.getUint8(this.start + at);
  u16 = (at: number): number => this.view.getUint16(this.start + at);
  u32 = (at: number): number => this.view.getUint32(this.start + at);
  i32 = (at: number): number => this.view.getInt32(this.start + at);
  u64 = (at: number): number => this.u32(at) * 2 ** 32 + this.u32(at + 4);
  name = (at: number): string =>
    String.fromCharCode(this.u8(at), this.u8(at + 1), this.u8(at + 2), this.u8(at + 3));
  bytes = (from = 0, to = this.end - this.start): Bytes =>
    new Uint8Array(this.view.buffer, this.start + from, to - from).slice();

  /** The boxes inside, from `skip` on. */
  *inside(skip = 0): Generator<[string, Box]> {
    let at = skip;
    while (this.start + at + 8 <= this.end) {
      let size = this.u32(at);
      let head = 8;
      if (size === 1) {
        size = this.u64(at + 8);
        head = 16;
      } else if (size === 0) size = this.end - this.start - at;
      if (size < head || this.start + at + size > this.end) return;
      yield [this.name(at + 4), new Box(this.view, this.start + at + head, this.start + at + size)];
      at += size;
    }
  }
  /** Follows a path of box names. */
  find(...path: string[]): Box | undefined {
    if (path.length === 0) return this;
    for (const [name, box] of this.inside())
      if (name === path[0]) return box.find(...path.slice(1));
    return undefined;
  }
}

async function readIndex(file: Blob): Promise<Box | undefined> {
  for (let at = 0; at + 8 <= file.size;) {
    const head = new Box(new DataView(await file.slice(at, at + 16).arrayBuffer()), 0, 16);
    const name = head.name(4);
    let size = head.u32(0);
    if (size === 1) size = head.u64(8);
    else if (size === 0) size = file.size - at;
    if (size < 8) return undefined;
    if (name === 'moov') {
      const view = new DataView(await file.slice(at, at + size).arrayBuffer());
      return new Box(view, 8, view.byteLength);
    }
    at += size;
  }
  return undefined;
}

function packetsOf(
  stbl: Box,
  timescale: number,
  edits: Box | undefined,
  movieScale: number,
): [Packet[], number] {
  const [stts, stsc, stsz] = ['stts', 'stsc', 'stsz'].map((n) => stbl.find(n)!);
  const co64 = stbl.find('co64');
  const stco = co64 ?? stbl.find('stco')!;
  const [ctts, stss] = [stbl.find('ctts'), stbl.find('stss')];

  let delay = 0; // in seconds
  let skip = 0;
  if (edits) {
    const wide = edits.u8(0) === 1;
    const n = edits.u32(4);
    for (let i = 0, at = 8; i < n; i++, at += wide ? 20 : 12) {
      const start = wide ? edits.i32(at + 8) * 2 ** 32 + edits.u32(at + 12) : edits.i32(at + 4);
      if (start >= 0) {
        skip = start;
        break;
      }
      delay += (wide ? edits.u64(at) : edits.u32(at)) / movieScale;
    }
  }
  const count = stsz.u32(8);
  const same = stsz.u32(4);
  const keys = stss && new Set(Array.from({ length: stss.u32(4) }, (_, i) => stss.u32(8 + 4 * i)));
  const packets: Packet[] = [];
  const next = (table: Box, step: number): (() => number) => {
    // Runs of (count, value).
    let run = -1,
      left = 0;
    return () => {
      while (left === 0 && ++run < table.u32(4)) left = table.u32(8 + run * step);
      left--;
      return table.i32(8 + run * step + 4);
    };
  };
  const duration = next(stts, 8);
  const shift = ctts ? next(ctts, 8) : () => 0;
  let clock = 0;
  let rule = 0;
  for (let c = 0; c < stco.u32(4) && packets.length < count; c++) {
    while (rule + 1 < stsc.u32(4) && stsc.u32(8 + 12 * (rule + 1)) <= c + 1) rule++;
    let offset = co64 ? stco.u64(8 + 8 * c) : stco.u32(8 + 4 * c);
    for (let i = 0; i < stsc.u32(8 + 12 * rule + 4) && packets.length < count; i++) {
      const number = packets.length;
      const size = same || stsz.u32(12 + 4 * number);
      const d = duration();
      packets.push({
        offset,
        size,
        time: (clock + shift() - skip) / timescale + delay,
        duration: d,
        key: !keys || keys.has(number + 1),
      });
      offset += size;
      clock += d;
    }
  }
  return [packets, skip];
}

const hex = (v: number): string => v.toString(16).padStart(2, '0');

/** What WebCodecs wants to know, for the formats cameras and editors write. */
function videoConfig(type: string, entry: Box): VideoDecoderConfig | undefined {
  const base = { codedWidth: entry.u16(24), codedHeight: entry.u16(26) };
  for (const [name, box] of entry.inside(78)) {
    if (name === 'avcC' && (type === 'avc1' || type === 'avc3')) {
      const codec = `${type}.${hex(box.u8(1))}${hex(box.u8(2))}${hex(box.u8(3))}`;
      return { ...base, codec, description: box.bytes() };
    }
    if (name === 'hvcC' && (type === 'hvc1' || type === 'hev1')) {
      const profile = box.u8(1);
      let flags = 0;
      for (let i = 0; i < 32; i++) flags = flags * 2 + ((box.u32(2) >>> i) & 1);
      const limits = [...box.bytes(6, 12)];
      while (limits.length > 0 && limits[limits.length - 1] === 0) limits.pop();
      const codec = [
        type,
        `${['', 'A', 'B', 'C'][profile >> 6]}${profile & 31}`,
        flags.toString(16),
        `${profile & 32 ? 'H' : 'L'}${box.u8(12)}`,
        ...limits.map(hex),
      ].join('.');
      return { ...base, codec, description: box.bytes() };
    }
  }
  return undefined;
}

/** The sample description of AAC sound as MP4 wants it. QuickTime wraps it in more layers. */
function plainSound(entry: Box): Bytes | undefined {
  const version = entry.u16(8);
  if (version > 1) return undefined;
  const boxes = new Map(entry.inside(version === 1 ? 44 : 28));
  const esds = (boxes.get('esds') ?? boxes.get('wave')?.find('esds'))?.bytes();
  if (!esds) return undefined;
  const out = new Uint8Array(8 + 28 + 8 + esds.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  out.set(entry.bytes(0, 28), 8);
  out.fill(0, 16, 24); // version, revision, vendor
  out.fill(0, 28, 32); // compression, packet size
  view.setUint32(36, 8 + esds.length);
  out.set(new TextEncoder().encode('mp4a'), 4);
  out.set(new TextEncoder().encode('esds'), 40);
  out.set(esds, 44);
  return out;
}

export async function demux(file: Blob): Promise<Source | undefined> {
  try {
    const moov = await readIndex(file);
    // In fragmented files the index is scattered. Those are for streaming, and rare on disk.
    if (!moov || moov.find('mvex')) return undefined;
    const mvhd = moov.find('mvhd')!;
    const scale = mvhd.u32(mvhd.u8(0) === 1 ? 20 : 12);
    let video: Source['video'] | undefined;
    let audio: SourceTrack | undefined;
    for (const [name, trak] of moov.inside()) {
      if (name !== 'trak') continue;
      const kind = trak.find('mdia', 'hdlr')?.name(8);
      const mdhd = trak.find('mdia', 'mdhd');
      const stbl = trak.find('mdia', 'minf', 'stbl');
      const stsd = stbl?.find('stsd');
      if (!mdhd || !stbl || !stsd || stsd.u32(4) !== 1) continue;
      const timescale = mdhd.u32(mdhd.u8(0) === 1 ? 20 : 12);
      const [[type, entry]] = stsd.inside(8);
      const [packets, skip] = packetsOf(stbl, timescale, trak.find('edts', 'elst'), scale);
      if (packets.length === 0) continue;
      const track = { packets, timescale, skip, entry: stsd.bytes(8, 8 + stsd.u32(8)) };
      if (kind === 'vide' && !video) {
        const config = videoConfig(type, entry);
        if (!config || !(await VideoDecoder.isConfigSupported(config)).supported) return undefined;
        const tkhd = trak.find('tkhd')!;
        const matrix = tkhd.u8(0) === 1 ? 52 : 40;
        const [a, b, c, d] = [0, 4, 12, 16].map((at) => tkhd.i32(matrix + at));
        if (a * d - b * c < 0) return undefined; // mirrored
        const turn = (Math.atan2(b, a) * 180) / Math.PI;
        video = { ...track, config, turn: (Math.round(turn / 90) * 90 + 360) % 360 };
      }
      const plain = kind === 'soun' && !audio && type === 'mp4a' && plainSound(entry);
      if (plain) audio = { ...track, entry: plain };
    }
    return video && { file, video, audio };
  } catch {
    return undefined; // damaged, or not an MP4 at all
  }
}

/** Reads packets that lie near each other without going to the disk for each. */
export function packetReader(file: Blob): (p: Packet) => Promise<Bytes> {
  const ahead = 4 << 20;
  let from = 0;
  let held = new Uint8Array(0);
  return async ({ offset, size }) => {
    if (offset < from || offset + size > from + held.length) {
      from = offset;
      held = new Uint8Array(await file.slice(from, from + Math.max(size, ahead)).arrayBuffer());
      if (held.length < size) throw new Error('The video file is cut short.');
    }
    return held.slice(offset - from, offset - from + size);
  };
}

/** Hands out the frames of a clip in order. */
export class ClipReader {
  private readonly source: Source;
  private readonly read: (p: Packet) => Promise<Bytes>;
  private readonly decoder: VideoDecoder;
  private readonly frames: VideoFrame[] = [];
  private fed = 0;
  private ended = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(source: Source) {
    this.source = source;
    this.read = packetReader(source.file);
    this.decoder = new VideoDecoder({
      output: (frame) => {
        this.frames.push(frame);
        this.wake?.();
      },
      error: (e) => {
        this.failure = e;
        this.wake?.();
      },
    });
    this.decoder.ondequeue = () => this.wake?.();
    this.decoder.configure(source.video.config);
  }

  /** The frame that shows at `time`, valid until the next call. Times must not go back. */
  async frameAt(time: number): Promise<VideoFrame> {
    const { frames, decoder } = this;
    const { packets } = this.source.video;
    const us = time * 1e6;
    for (;;) {
      if (this.failure) throw this.failure;
      while (frames.length > 1 && frames[1].timestamp <= us) frames.shift()!.close();
      // Only the next frame tells that this one is the right one.
      if (frames.length > 1 || (this.ended && frames.length > 0)) return frames[0];
      if (this.ended) throw new Error('The video has no frames that can be read.');
      if (decoder.decodeQueueSize >= 4) {
        await new Promise<void>((resolve) => (this.wake = resolve));
      } else if (this.fed < packets.length) {
        const p = packets[this.fed++];
        decoder.decode(
          new EncodedVideoChunk({
            type: p.key ? 'key' : 'delta',
            timestamp: Math.round(p.time * 1e6),
            data: await this.read(p),
          }),
        );
      } else {
        await decoder.flush();
        this.ended = true;
      }
    }
  }

  close(): void {
    this.frames.splice(0).forEach((f) => f.close());
    if (this.decoder.state !== 'closed') this.decoder.close();
  }
}
