import { Camera } from '../../../src/scan/camera';
import { SnowAssembler } from '../src/assembler.ts';
import { SnowEncoder, symbolBytes } from '../src/encoder.ts';
import { packFile, unpackFile } from '../src/file.ts';
import { CELL, layoutFor, MARGIN } from '../src/layout.ts';
import { Ldpc } from '../src/ldpc.ts';
import type { LumaImage } from '../src/receiver.ts';
import { fitScreen, type Fit } from './fit.ts';
import { DecodePool, FrameQueue, type Capture } from './pools.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const kb = (bytes: number): string =>
  bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} KB`;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const nextPaint = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));

/** Uniform random bytes: a file that no compression can flatter. */
function randomFile(bytes: number): File {
  const data = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
  return new File([data], 'snow-sample.bin', { type: 'application/octet-stream' });
}

// ---------------------------------------------------------------- tabs

const tabs = [...document.querySelectorAll<HTMLButtonElement>('[data-tab]')];
function open(name: string): void {
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    $(t.dataset.tab!).hidden = !on;
  }
  if (name !== 'receive') scan?.stop();
}
for (const t of tabs)
  t.onclick = () => {
    history.replaceState(null, '', `#${t.dataset.tab}`);
    open(t.dataset.tab!);
  };

// ---------------------------------------------------------------- send

/** Cells on the short side of the picture. */
const SIZES = [
  { name: 'Large', value: 14, note: 'Webcams, shaky hands' },
  { name: 'Medium', value: 20, note: 'Start here' },
  { name: 'Small', value: 27, note: 'Phone held close' },
  { name: 'Tiny', value: 33, note: 'Sharp camera on a stand' },
];
const SHADES = [
  { name: 'Black and white', value: 1, note: 'Start here' },
  { name: 'Four greys', value: 2, note: 'Twice the data, needs a clean view' },
];
function choices(id: string, list: typeof SIZES, first: number): void {
  $(id).innerHTML = list
    .map(
      (c, i) =>
        `<label><input type="radio" name="${id}" value="${c.value}" ${i === first ? 'checked' : ''}/><b>${c.name}</b><span>${c.note}</span></label>`,
    )
    .join('');
}
const picked = (id: string): number =>
  +document.querySelector<HTMLInputElement>(`[name=${id}]:checked`)!.value;
choices('density', SIZES, 1);
choices('depth', SHADES, 0);

let chosen: File | undefined;

interface Look {
  cells: number;
  depth: 1 | 2;
  rate: number;
  fps: number;
}
function look(): Look {
  const cells = picked('density');
  const depth = picked('depth') as 1 | 2;
  // The sturdiest look also spends more on error correction.
  const rate = cells < 16 && depth === 1 ? 1 : 3;
  return { cells, depth, rate, fps: +$<HTMLSelectElement>('fps').value };
}
const bytesPerSecond = (fit: Fit, { rate, depth, fps }: Look): number =>
  layoutFor(fit.cols, fit.rows).slots * symbolBytes(new Ldpc(rate)) * depth * fps;

function describe(): void {
  const l = look();
  const dpr = devicePixelRatio;
  const fit = fitScreen(Math.round(screen.width * dpr), Math.round(screen.height * dpr), l.cells);
  $('plan').textContent = `Sends ${kb(bytesPerSecond(fit, l))} a second if every block is read.`;
  $('chosen').textContent = chosen
    ? `${chosen.name}, ${kb(chosen.size)}`
    : 'No file chosen: a 1 MB test file will be sent.';
}
$<HTMLInputElement>('file').onchange = (e) => {
  chosen = (e.target as HTMLInputElement).files?.[0];
  describe();
};
$('density').onchange = $('depth').onchange = $('fps').onchange = describe;

const sample = randomFile(1_000_000);

async function show(): Promise<void> {
  const button = $<HTMLButtonElement>('show');
  const stage = $('stage');
  button.disabled = true;
  stage.hidden = false;
  // Has to be asked for during the tap itself; the page overlay does where it is refused.
  await stage.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
  let queue: FrameQueue | undefined;
  let wake: WakeLockSentinel | undefined;
  let on = true;
  const stop = (): void => {
    on = false;
  };
  const key = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') stop();
  };
  const left = (): void => {
    if (!document.fullscreenElement) stop();
  };
  try {
    const payload = await packFile(chosen ?? sample);
    // Measure the space really available: browser bars may still be there.
    await nextPaint();
    const { cells, depth, rate, fps } = look();
    const dpr = devicePixelRatio;
    const w = Math.floor(stage.clientWidth * dpr);
    const h = Math.floor(stage.clientHeight * dpr);
    const fit = fitScreen(w, h, cells);
    let failure: string | undefined;
    queue = new FrameQueue(payload, { ...fit, rate, depth }, (m) => {
      failure = m;
      stop();
    });
    stage.addEventListener('pointerdown', stop);
    addEventListener('keydown', key);
    document.addEventListener('fullscreenchange', left);
    wake = await navigator.wakeLock?.request('screen').catch(() => undefined);

    // One canvas pixel per device pixel, enlarged by a whole number: modules stay crisp and equal.
    const canvas = $<HTMLCanvasElement>('screen');
    const ctx = canvas.getContext('2d', { alpha: false })!;
    const small = document.createElement('canvas');
    const smallCtx = small.getContext('2d', { alpha: false })!;
    const layout = layoutFor(fit.cols, fit.rows);
    small.width = layout.width + 2 * MARGIN;
    small.height = layout.height + 2 * MARGIN;
    canvas.width = small.width * fit.scale;
    canvas.height = small.height * fit.scale;
    canvas.style.width = `${canvas.width / dpr}px`;
    canvas.style.height = `${canvas.height / dpr}px`;
    canvas.style.left = `${Math.max(0, Math.floor((w - canvas.width) / 2)) / dpr}px`;
    canvas.style.top = `${Math.max(0, Math.floor((h - canvas.height) / 2)) / dpr}px`;
    ctx.imageSmoothingEnabled = false;

    const period = 1000 / fps;
    let due = 0;
    while (on) {
      const now = await nextPaint();
      // A few ms early beats a whole refresh late.
      if (now < due - 4) continue;
      const frame = queue.take();
      if (!frame) continue;
      due = Math.max(due + period, now + period / 2);
      smallCtx.putImageData(new ImageData(frame.pixels, frame.width, frame.height), 0, 0);
      ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
    }
    if (failure) throw new Error(failure);
  } catch (e) {
    $('chosen').textContent = `Could not send: ${message(e)}`;
  } finally {
    queue?.stop();
    void wake?.release();
    stage.removeEventListener('pointerdown', stop);
    removeEventListener('keydown', key);
    document.removeEventListener('fullscreenchange', left);
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    stage.hidden = true;
    button.disabled = false;
  }
}
$('show').onclick = () => void show();

// ---------------------------------------------------------------- receive

/** Feeds captures through the workers and rebuilds the payload. */
class Intake {
  readonly assembler = new SnowAssembler();
  readonly pool: DecodePool;
  readonly totals = { captures: 0, locked: 0, tried: 0, decoded: 0, ms: 0 };
  private readonly finished = new Set<number>();
  /** When the first and the latest piece arrived. */
  first = 0;
  last = 0;

  constructor(onError: (message: string) => void) {
    this.pool = new DecodePool(onError);
  }

  async read(image: LumaImage): Promise<Capture> {
    const c = await this.pool.read(image);
    const { totals } = this;
    totals.captures++;
    totals.ms += c.ms;
    if (c.locked) totals.locked++;
    totals.tried += c.tried;
    totals.decoded += c.decoded;
    const done: { generation: number; id: number }[] = [];
    for (const s of c.symbols) {
      if (this.assembler.complete) break;
      this.assembler.add(s);
      done.push(s);
      if (!this.assembler.finished(s.generation) || this.finished.has(s.generation)) continue;
      this.finished.add(s.generation);
      for (let id = 0; id < 256; id++) done.push({ generation: s.generation, id });
    }
    if (done.length > 0) {
      this.first ||= performance.now();
      this.last = performance.now();
      this.pool.markDone(done.map(({ generation, id }) => ({ generation, id })));
    }
    return c;
  }
}

/** Luma of an RGBA picture, for browsers that will not hand over the camera's own. */
function toLuma({ data, width, height }: ImageData): LumaImage {
  const luma = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4)
    luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  return { data: luma, width, height };
}

function advise(c: Capture): string {
  if (!c.locked) return 'Looking for the static. Fill the view with it, all four corners visible.';
  if (c.tried > 0 && c.decoded / c.tried < 0.3)
    return c.pitch < 2
      ? 'Found it, but too small to read. Move closer, or send larger dots.'
      : 'Found it, but the picture is soft. Hold still, or tap the screen to focus.';
  return 'Receiving.';
}

const fpsOf = (video: HTMLVideoElement): number =>
  (video.srcObject as MediaStream | null)?.getVideoTracks()[0]?.getSettings().frameRate ?? 0;

let scan: { stop(): void } | undefined;
let received: File | undefined;

async function receive(): Promise<void> {
  const status = $('status');
  const video = $<HTMLVideoElement>('video');
  const camera = new Camera(video);
  let on = true;
  let failure: string | undefined;
  const intake = new Intake((m) => {
    failure = m;
    on = false;
  });
  scan = { stop: () => (on = false) };
  received = undefined;
  $('save').hidden = $('copy').hidden = true;
  $('camera').textContent = 'Stop camera';
  $('progress').style.width = '0';
  status.textContent = 'Starting the camera.';
  const started = performance.now();
  let dropped = 0;
  let recent: { at: number; bytes: number; c: Capture }[] = [];

  const update = (c: Capture): void => {
    const { assembler, totals, first, last } = intake;
    const now = performance.now();
    recent.push({ at: now, bytes: assembler.bytesReceived, c });
    recent = recent.filter((r) => now - r.at < 1000);
    // Advise on the last second, not on one unlucky picture.
    const locked = recent.filter((r) => r.c.locked);
    if (on)
      status.textContent = advise(
        locked.length > recent.length / 4
          ? {
              ...locked.at(-1)!.c,
              tried: locked.reduce((s, r) => s + r.c.tried, 0),
              decoded: locked.reduce((s, r) => s + r.c.decoded, 0),
            }
          : { ...c, locked: false },
      );
    $('progress').style.width = `${assembler.progress * 100}%`;
    const seconds = (now - recent[0].at) / 1000 || 1;
    const size = camera.resolution;
    const rate = assembler.complete
      ? (assembler.totalBytes ?? 0) / Math.max(0.03, (last - first) / 1000)
      : (assembler.bytesReceived - recent[0].bytes) / seconds;
    numbers = [
      [assembler.complete ? 'Average speed' : 'Speed now', `${kb(rate)}/s`],
      ['Received', kb(assembler.bytesReceived)],
      ['Of', kb(assembler.totalBytes ?? 0)],
      ['Blocks read', `${Math.round((100 * totals.decoded) / Math.max(1, totals.tried))}%`],
      ['Pictures a second', (totals.captures / ((now - started) / 1000)).toFixed(0)],
      ['Pictures skipped', String(dropped)],
      [
        'Camera',
        size ? `${Math.min(size.width, size.height)}p, ${Math.round(fpsOf(video))} fps` : 'unknown',
      ],
      ['Pixels per dot', c.locked ? c.pitch.toFixed(2) : 'none'],
      ['Signal', c.locked ? `${c.snr.toFixed(1)} dB` : 'none'],
      ['Work per picture', `${(totals.ms / totals.captures).toFixed(0)} ms`],
    ];
    $('numbers').innerHTML = numbers
      .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
      .join('');
  };

  try {
    await camera.start();
    $('view').hidden = false;
    const [track] = (video.srcObject as MediaStream).getVideoTracks();
    const ideal = +$<HTMLSelectElement>('speed').value;
    // A faster camera catches more frames whole. Where it cannot, it stays as it is.
    await track
      ?.applyConstraints({ ...track.getConstraints(), frameRate: { ideal } })
      .catch(() => {});
    while (on && !intake.assembler.complete) {
      let image: LumaImage | undefined = await camera.grabLumaFrame();
      if (!image) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 100);
          video.requestVideoFrameCallback?.(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        const rgba = camera.grabFrame();
        image = rgba && toLuma(rgba);
      }
      if (!image) continue;
      // Two on the go keeps every worker busy; more would only add delay.
      if (intake.pool.pending >= 2) {
        dropped++;
        continue;
      }
      void intake.read(image).then(update);
    }
    if (failure) throw new Error(failure);
    if (intake.assembler.complete) {
      received = await unpackFile(intake.assembler.result());
      status.textContent = `${received.name} arrived whole: ${kb(received.size)}, checksum matches.`;
      $('save').hidden = $('copy').hidden = false;
    } else status.textContent = 'Stopped.';
  } catch (e) {
    const name = e instanceof Error ? e.name : '';
    status.textContent =
      name === 'NotAllowedError'
        ? 'The camera is not available here. Allow it for this page, or open the page in a browser.'
        : name === 'NotFoundError'
          ? 'No camera found on this device.'
          : `Stopped: ${message(e)}`;
  } finally {
    intake.pool.stop();
    camera.stop();
    scan = undefined;
    $('view').hidden = true;
    $('camera').textContent = 'Start camera';
  }
}
let numbers: string[][] = [];
$('camera').onclick = () => (scan ? scan.stop() : void receive());

$('copy').onclick = () =>
  void navigator.clipboard
    .writeText(
      [...numbers.map(([k, v]) => `${k}: ${v}`), `Browser: ${navigator.userAgent}`].join('\n'),
    )
    .then(
      () => ($('copy').textContent = 'Copied'),
      () => ($('copy').textContent = 'Copying is blocked here'),
    );

interface Downloads {
  save(file: { filename: string; data: Blob }): Promise<unknown>;
}
/** Where the page is hosted in a frame that blocks plain downloads, the host offers its own. */
const host = (window as { claude?: { use?(name: string): Promise<unknown> } }).claude;
$('save').onclick = async () => {
  if (!received) return;
  const downloads = (await host?.use?.('downloads')) as Downloads | null | undefined;
  if (downloads) {
    await downloads
      .save({ filename: received.name, data: received })
      .catch((e) => ($('status').textContent = `Not saved: ${message(e)}`));
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(received);
  a.download = received.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
};

// ---------------------------------------------------------------- check

/** A 1080p picture of a frame, slightly turned, at a pitch a camera would see. */
function photograph(pixels: Uint8ClampedArray, w: number, h: number): LumaImage {
  const width = 1920;
  const height = 1080;
  const data = new Uint8Array(width * height).fill(60);
  const pitch = Math.min((width * 0.95) / w, (height * 0.95) / h);
  const [c, s] = [Math.cos(0.01) / pitch, Math.sin(0.01) / pitch];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let n = 0;
      for (let k = 0; k < 4; k++) {
        const dx = x + (k & 1 ? 0.75 : 0.25) - width / 2;
        const dy = y + (k & 2 ? 0.75 : 0.25) - height / 2;
        const u = Math.floor(dx * c - dy * s + w / 2);
        const v = Math.floor(dx * s + dy * c + h / 2);
        if (u < 0 || v < 0 || u >= w || v >= h) continue;
        sum += pixels[(v * w + u) * 4];
        n++;
      }
      if (n) data[y * width + x] = 25 + ((sum / n) * 200) / 255;
    }
  }
  return { data, width, height };
}

async function check(): Promise<void> {
  const button = $<HTMLButtonElement>('run');
  const out = $('result');
  button.disabled = true;
  out.hidden = false;
  out.textContent = 'Encoding.';
  let failure: string | undefined;
  const fail = (m: string): void => void (failure = m);
  const file = randomFile(300_000);
  const queue = new FrameQueue(
    await packFile(file),
    { cols: 40, rows: 24, rate: 3, depth: 1 },
    fail,
  );
  const intake = new Intake(fail);
  try {
    const shots: LumaImage[] = [];
    const encoding = performance.now();
    const frames = 16;
    const encoded = [];
    for (let i = 0; i < frames && !failure; i++) encoded.push(await queue.wait());
    const encodeMs = (performance.now() - encoding) / frames;
    for (const f of encoded) {
      shots.push(photograph(f.pixels, f.width, f.height));
      await nextPaint();
    }
    out.textContent = 'Decoding.';
    const started = performance.now();
    const waiting = new Set<Promise<unknown>>();
    let used = 0;
    for (const shot of shots) {
      if (intake.assembler.complete || failure) break;
      used++;
      const job: Promise<unknown> = intake.read(shot).then(() => waiting.delete(job));
      waiting.add(job);
      if (waiting.size >= 2) await Promise.race(waiting);
    }
    while (waiting.size > 0 && !failure) await Promise.race(waiting);
    const seconds = (performance.now() - started) / 1000;
    if (failure) throw new Error(failure);
    if (!intake.assembler.complete)
      throw new Error(`only ${Math.round(intake.assembler.progress * 100)}% arrived`);
    const back = await unpackFile(intake.assembler.result());
    const rate = used / seconds;
    out.textContent = [
      `Passed: ${kb(back.size)} arrived whole, checksum matches.`,
      `Reads ${rate.toFixed(0)} pictures a second on ${intake.pool.size} workers` +
        (rate >= 30 ? ', enough for a 30 fps camera.' : ', fewer than a 30 fps camera takes.'),
      `Makes ${(1000 / encodeMs).toFixed(0)} frames a second` +
        (encodeMs <= 33 ? ', enough to send at 30.' : ', so choose a lower rate when sending.'),
    ].join('\n');
  } catch (e) {
    out.textContent = `Failed: ${message(e)}`;
  } finally {
    queue.stop();
    intake.pool.stop();
    button.disabled = false;
  }
}
$('run').onclick = () => void check();

// ---------------------------------------------------------------- start

{
  // Part of a real frame, standing still, as the page's picture. The corner rings are cut off,
  // so that no camera takes it for a transfer.
  const encoder = new SnowEncoder(new Uint8Array(4000), { cols: 26, rows: 10 });
  const { width, height } = encoder.layout;
  const still = $<HTMLCanvasElement>('still');
  still.width = width - 2 * CELL;
  still.height = height - 2 * CELL;
  const pixels = new ImageData(width, height);
  encoder.frame(0).forEach((v, i) => pixels.data.set([v, v, v, 255], i * 4));
  still.getContext('2d')!.putImageData(pixels, -CELL, -CELL);
}
describe();
const wanted = location.hash.slice(1);
if (tabs.some((t) => t.dataset.tab === wanted)) open(wanted);
