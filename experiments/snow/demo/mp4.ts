/*
 * Just enough MP4 (ISO 14496-12, -14, -15) to wrap one video and one audio
 * track that the browser's encoders have made.
 */

type Bytes = Uint8Array<ArrayBuffer>;

export interface Sample {
  data: Bytes;
  /** In units of the track's timescale. */
  duration: number;
  /** Whether playback can start here. */
  key: boolean;
}

export interface Track {
  timescale: number;
  samples: Sample[];
  /** What the encoder said about its output. */
  codec: string;
  description?: Bytes;
  /** A ready-made sample description, for samples copied from another file. */
  entry?: Bytes;
  /** What to leave out at the start, in units of the timescale: encoders need a run-up. */
  skip?: number;
  video?: { width: number; height: number; colour?: VideoColorSpaceInit };
  audio?: { channels: number; sampleRate: number };
}

const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u16 = (...v: number[]): number[] => v.flatMap((x) => [(x >>> 8) & 255, x & 255]);
const u32 = (...v: number[]): number[] => v.flatMap((x) => u16(x >>> 16, x & 65535));

function join(parts: (ArrayLike<number> & Iterable<number>)[]): Bytes {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
function box(type: string, ...parts: (ArrayLike<number> & Iterable<number>)[]): Bytes {
  const body = join(parts);
  return join([u32(body.length + 8), text(type), body]);
}
const full = (
  type: string,
  version: number,
  flags: number,
  ...parts: (ArrayLike<number> & Iterable<number>)[]
): Bytes => box(type, u32(version * 2 ** 24 + flags), ...parts);

/** No rotation, no scaling. */
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

// Code points from ISO 23091-2, by WebCodecs' names for them.
const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6 };
const TRANSFER: Record<string, number> = { bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 };
const MATRICES: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6 };

function videoEntry({ codec, description, video }: Track): Bytes {
  const { width, height, colour } = video!;
  const p = PRIMARIES[colour?.primaries ?? ''] ?? 1,
    t = TRANSFER[colour?.transfer ?? ''] ?? 1,
    m = MATRICES[colour?.matrix ?? ''] ?? 1,
    range = colour?.fullRange ? 1 : 0;
  const head = [
    ...u32(0),
    ...u16(0, 1, 0, 0),
    ...u32(0, 0, 0),
    ...u16(width, height),
    ...u32(0x480000, 0x480000, 0),
    ...u16(1),
    ...new Array<number>(32).fill(0),
    ...u16(24, 0xffff),
  ];
  const colr = box('colr', text('nclx'), u16(p, t, m), [range << 7]);
  if (codec.startsWith('avc1')) {
    if (!description) throw new Error('The video encoder left out its settings.');
    return box('avc1', head, box('avcC', description), colr);
  }
  // vp09.<profile>.<level>.<bit depth>
  const [, profile, level, bits] = codec.split('.').map(Number);
  const vpcc = full(
    'vpcC',
    1,
    0,
    [profile, level, (bits << 4) | (1 << 1) | range, p, t, m],
    u16(0),
  );
  return box('vp09', head, vpcc, colr);
}

function audioEntry({ codec, description, audio }: Track): Bytes {
  const { channels, sampleRate } = audio!;
  const head = [...u32(0), ...u16(0, 1), ...u32(0, 0), ...u16(channels, 16, 0, 0, sampleRate, 0)];
  if (codec === 'opus') {
    // Samples for a player to skip while the decoder settles: from the encoder's own header, if any.
    const skip =
      description && description.length > 11 ? description[10] | (description[11] << 8) : 312;
    return box('Opus', head, box('dOps', [0, channels], u16(skip), u32(sampleRate), u16(0), [0]));
  }
  if (!description) throw new Error('The sound encoder left out its settings.');
  const nest = (tag: number, ...body: ArrayLike<number>[]): number[] => {
    const inner = body.flatMap((b) => Array.from(b));
    return [tag, 0x80, 0x80, 0x80, inner.length, ...inner];
  };
  const esds = nest(
    3,
    u16(0),
    [0],
    nest(4, [0x40, 0x15, 0, 0, 0], u32(0, 0), nest(5, description)),
    nest(6, [2]),
  );
  return box('mp4a', head, full('esds', 0, 0, esds));
}

/** Runs of equal values, as (count, value) pairs. */
function runs(values: number[]): number[] {
  const out: number[] = [];
  for (const v of values) {
    if (out.length > 0 && out[out.length - 1] === v) out[out.length - 2]++;
    else out.push(1, v);
  }
  return out;
}

/** Samples that sit next to each other in the file: about half a second at a time. */
interface Chunk {
  track: number;
  start: number;
  from: number;
  to: number;
}
function chunksOf(track: Track, number: number): Chunk[] {
  const out: Chunk[] = [];
  let time = 0;
  track.samples.forEach((s, i) => {
    const at = time / track.timescale;
    const last = out[out.length - 1];
    if (!last || at - last.start >= 0.5) out.push({ track: number, start: at, from: i, to: i + 1 });
    else last.to = i + 1;
    time += s.duration;
  });
  return out;
}

const TIMESCALE = 1000;

function trak(track: Track, number: number, chunks: Chunk[], offsets: number[]): Bytes {
  const { samples, timescale, video } = track;
  const length = samples.reduce((s, x) => s + x.duration, 0);
  const skip = track.skip ?? 0;
  const shown = Math.round(((length - skip) / timescale) * TIMESCALE);
  const starts: number[] = [];
  chunks.forEach((c, i) => {
    const n = c.to - c.from;
    if (i === 0 || n !== chunks[i - 1].to - chunks[i - 1].from) starts.push(i + 1, n, 1);
  });
  const keys = samples.flatMap((s, i) => (s.key ? [i + 1] : []));
  const durations = runs(samples.map((s) => s.duration));
  const stbl = box(
    'stbl',
    full('stsd', 0, 0, u32(1), track.entry ?? (video ? videoEntry(track) : audioEntry(track))),
    full('stts', 0, 0, u32(durations.length / 2, ...durations)),
    ...(video ? [full('stss', 0, 0, u32(keys.length, ...keys))] : []),
    full('stsc', 0, 0, u32(starts.length / 3, ...starts)),
    full('stsz', 0, 0, u32(0, samples.length, ...samples.map((s) => s.data.length))),
    full('stco', 0, 0, u32(offsets.length, ...offsets)),
  );
  return box(
    'trak',
    full(
      'tkhd',
      0,
      3,
      u32(0, 0, number + 1, 0, shown, 0, 0),
      u16(0, 0, video ? 0 : 0x100, 0),
      MATRIX,
      u16(video?.width ?? 0, 0, video?.height ?? 0, 0),
    ),
    ...(skip > 0 ? [box('edts', full('elst', 0, 0, u32(1, shown, skip), u16(1, 0)))] : []),
    box(
      'mdia',
      full('mdhd', 0, 0, u32(0, 0, timescale, length), u16(0x55c4, 0)), // language: undetermined
      full('hdlr', 0, 0, u32(0), text(video ? 'vide' : 'soun'), u32(0, 0, 0), [0]),
      box(
        'minf',
        video ? full('vmhd', 0, 1, u32(0, 0)) : full('smhd', 0, 0, u32(0)),
        box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
        stbl,
      ),
    ),
  );
}

/** The whole file, with its index in front, so that it can play while it loads. */
export function mp4(tracks: Track[]): Blob {
  const perTrack = tracks.map(chunksOf);
  const chunks = perTrack.flat().sort((a, b) => a.start - b.start || a.track - b.track);
  const brand = tracks.some((t) => t.codec.startsWith('avc1')) ? 'avc1' : 'mp42';
  const ftyp = box(
    'ftyp',
    text('isom'),
    u32(512),
    text('isom'),
    text('iso2'),
    text(brand),
    text('mp41'),
  );
  const duration = Math.max(
    ...tracks.map((t) => (t.samples.reduce((s, x) => s + x.duration, 0) / t.timescale) * TIMESCALE),
  );
  const moov = (base: number): Bytes => {
    const offsets: number[][] = tracks.map(() => []);
    let at = base;
    for (const c of chunks) {
      offsets[c.track].push(at);
      for (let i = c.from; i < c.to; i++) at += tracks[c.track].samples[i].data.length;
    }
    if (at >= 2 ** 32) throw new Error('The video would be over 4 GB.');
    return box(
      'moov',
      full(
        'mvhd',
        0,
        0,
        u32(0, 0, TIMESCALE, Math.round(duration), 0x10000),
        u16(0x100, 0),
        u32(0, 0),
        MATRIX,
        u32(0, 0, 0, 0, 0, 0, tracks.length + 1),
      ),
      ...tracks.map((t, i) => trak(t, i, perTrack[i], offsets[i])),
    );
  };
  // The index says where the samples are, which depends on how long the index is.
  const index = moov(ftyp.length + moov(0).length + 8);
  const media = chunks.flatMap((c) =>
    tracks[c.track].samples.slice(c.from, c.to).map((s) => s.data),
  );
  const size = media.reduce((s, d) => s + d.length, 0);
  return new Blob([ftyp, index, join([u32(size + 8), text('mdat')]), ...media], {
    type: 'video/mp4',
  });
}
