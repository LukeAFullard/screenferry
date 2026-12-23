import { Camera } from '../../../src/scan/camera';
import { SnowAssembler } from '../src/assembler.ts';
import { symbolBytes } from '../src/encoder.ts';
import { packFile, unpackFile } from '../src/file.ts';
import { CELL, layoutFor } from '../src/layout.ts';
import { Ldpc } from '../src/ldpc.ts';
import { xorshift32 } from '../src/prng.ts';
import type { LumaImage } from '../src/receiver.ts';
import { $, choices, kb, message, picked, saveFile } from './dom.ts';
import { fitScreen, type Fit } from './fit.ts';
import { cameraFacts, drawSheet, Footage, packFootage } from './footage.ts';
import { Intake, toLuma } from './intake.ts';
import { openMaker } from './make.ts';
import { advisePhoto, openPhoto, readPhoto } from './photo.ts';
import type { EncodedFrame } from './encode-worker.ts';
import { DecodePool, FrameQueue, Unavailable, type Capture, type Chip } from './pools.ts';
import { MOVING_SAMPLE_BYTES, sampleFile } from './sample.ts';
import { setStage } from './stage.ts';
import { planStill, SAMPLE_BYTES, type StillPlan } from './still.ts';

const nextPaint = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));

// ---------------------------------------------------------------- tabs

const tabs = [...document.querySelectorAll<HTMLButtonElement>('[data-tab]')];
function open(name: string): void {
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    $(t.dataset.tab!).hidden = !on;
  }
  if (name === 'make') openMaker();
  if (name !== 'receive') scan?.stop();
  else if (chipWanted() === 'auto') void race(); // so that it is over by the time the camera starts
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
const WAYS = [
  { name: 'Moving', value: 'moving', note: 'To film. Fast, any size of file' },
  { name: 'Still', value: 'still', note: 'To photograph. No flicker, small files' },
];
choices('way', WAYS, 0);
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
  const cells = +picked('density');
  const depth = +picked('depth') as 1 | 2;
  // The sturdiest look also spends more on error correction.
  const rate = cells < 16 && depth === 1 ? 1 : 3;
  return { cells, depth, rate, fps: +$<HTMLSelectElement>('fps').value };
}
const bytesPerSecond = (fit: Fit, { rate, depth, fps }: Look): number =>
  layoutFor(fit.cols, fit.rows).slots * symbolBytes(new Ldpc(rate)) * depth * fps;

const isStill = (): boolean => picked('way') === 'still';
const sample = sampleFile(MOVING_SAMPLE_BYTES);
const smallSample = sampleFile(SAMPLE_BYTES);
const toSend = (): File => chosen ?? (isStill() ? smallSample : sample);
/** More pictures than anyone wants to photograph. */
const MOST_PICTURES = 40;
/** Height of the buttons under a still picture, in CSS pixels. */
const CONTROLS = 56;

let packed: { file: File; payload: Promise<Uint8Array> } | undefined;
/** The file as it will be sent. Packing takes a moment, so the last one is kept. */
function payloadOf(file: File): Promise<Uint8Array> {
  if (packed?.file !== file) packed = { file, payload: packFile(file) };
  return packed.payload;
}
const planFor = (payload: Uint8Array, w: number, h: number): StillPlan =>
  planStill(payload.length, Math.round(w), Math.round(h), +picked('depth') as 1 | 2);

let described = 0;
async function describe(): Promise<void> {
  const mine = ++described;
  const still = isStill();
  const file = toSend();
  $('sizes').hidden = $('pace').hidden = $('flicker').hidden = still;
  $('show').textContent = still ? 'Show the picture' : 'Show the static';
  $('how').textContent = still
    ? 'Photograph it with any camera app and open the photo under Receive, or point the camera there at it.'
    : 'Tap the static or press Esc to stop.';
  $('chosen').textContent = chosen
    ? `${chosen.name}, ${kb(chosen.size)}`
    : `No file chosen: a ${kb(file.size)} test file will be sent.`;
  const [w, h] = [screen.width * devicePixelRatio, screen.height * devicePixelRatio];
  const button = $<HTMLButtonElement>('show');
  button.disabled = false;
  if (!still) {
    const l = look();
    const fit = fitScreen(Math.round(w), Math.round(h), l.cells);
    $('plan').textContent = `Sends ${kb(bytesPerSecond(fit, l))} a second if every block is read.`;
    return;
  }
  $('plan').textContent = '';
  const payload = await payloadOf(file).catch(() => undefined);
  if (mine !== described || !payload) return;
  const { pictures } = planFor(payload, w, h - CONTROLS * devicePixelRatio);
  button.disabled = pictures > MOST_PICTURES;
  $('plan').textContent =
    pictures === 1
      ? 'Fits in one photo.'
      : pictures <= MOST_PICTURES
        ? `Takes ${pictures} photos, one of each picture, in any order.`
        : `Too big to photograph: it would take ${pictures} pictures. Send it moving instead.`;
}
$<HTMLInputElement>('file').onchange = (e) => {
  chosen = (e.target as HTMLInputElement).files?.[0];
  void describe();
};
$('way').onchange =
  $('density').onchange =
  $('depth').onchange =
  $('fps').onchange =
    () => void describe();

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
    const payload = await payloadOf(toSend());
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

    const draw = setStage($<HTMLCanvasElement>('screen'), fit, w, h);
    const period = 1000 / fps;
    let due = 0;
    while (on) {
      const now = await nextPaint();
      // A few ms early beats a whole refresh late.
      if (now < due - 4) continue;
      const frame = queue.take();
      if (!frame) continue;
      due = Math.max(due + period, now + period / 2);
      draw(frame);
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

/** Shows still pictures, one at a time, for as long as it takes to photograph them. */
async function showStill(): Promise<void> {
  const [stage, controls] = [$('stage'), $('controls')];
  const canvas = $<HTMLCanvasElement>('screen');
  const file = toSend();
  let queue: FrameQueue | undefined;
  let wake: WakeLockSentinel | undefined;
  stage.hidden = controls.hidden = false;
  stage.classList.add('steady');
  await stage.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
  const over = new AbortController();
  const { signal } = over;
  try {
    const payload = await payloadOf(file);
    await nextPaint();
    const dpr = devicePixelRatio;
    const w = Math.floor(stage.clientWidth * dpr);
    const h = Math.floor(stage.clientHeight * dpr) - Math.ceil(controls.offsetHeight * dpr);
    const plan = planFor(payload, w, h);
    const draw = setStage(canvas, plan, w, h);
    let failure: string | undefined;
    queue = new FrameQueue(payload, plan, (m) => {
      failure = m;
      over.abort();
    });
    const frames: EncodedFrame[] = [];
    let at = 0;
    const go = async (to: number): Promise<void> => {
      at = Math.max(0, to);
      const mine = at;
      while (frames.length <= mine && !signal.aborted) frames.push(await queue!.wait());
      if (mine !== at || signal.aborted) return;
      draw(frames[mine]);
      const { pictures } = plan;
      // Every picture holds new blocks, so there is always another one for a photo that went wrong.
      $('which').textContent =
        at < pictures ? `Picture ${at + 1} of ${pictures}` : `Spare picture ${at + 1 - pictures}`;
      $('previous').hidden = at === 0;
      $('next').textContent = at + 1 < pictures ? 'Next' : 'Spare picture';
    };
    $('previous').onclick = () => void go(at - 1);
    $('next').onclick = () => void go(at + 1);
    $('close').onclick = () => over.abort();
    $('picture').onclick = () =>
      canvas.toBlob((blob) => {
        if (!blob) return;
        const name = `${file.name.replace(/\.[^.]*$/, '')}-${at + 1}.png`;
        void saveFile(new File([blob], name, { type: 'image/png' })).catch(() => {});
      });
    addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') over.abort();
        if (e.key === 'ArrowLeft') void go(at - 1);
        if (e.key === 'ArrowRight') void go(at + 1);
      },
      { signal },
    );
    document.addEventListener(
      'fullscreenchange',
      () => !document.fullscreenElement && over.abort(),
      { signal },
    );
    wake = await navigator.wakeLock?.request('screen').catch(() => undefined);
    void go(0);
    if (!signal.aborted) await new Promise((r) => signal.addEventListener('abort', r));
    if (failure) throw new Error(failure);
  } catch (e) {
    $('chosen').textContent = `Could not send: ${message(e)}`;
  } finally {
    over.abort();
    queue?.stop();
    void wake?.release();
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    stage.classList.remove('steady');
    stage.hidden = controls.hidden = true;
  }
}
$('show').onclick = () => void (isStill() ? showStill() : show());

// ---------------------------------------------------------------- receive

function advise(c: Capture): string {
  if (!c.locked) return 'Looking for the static. Fill the view with it.';
  if (c.tried > 0 && c.decoded / c.tried < 0.3)
    return c.pitch < 2
      ? 'Found it, but too small to read. Move closer, or send larger dots.'
      : 'Found it, but the picture is soft. Hold still, or tap the screen to focus.';
  return c.view < 0.9
    ? `Receiving from the ${Math.round(100 * c.view)}% of the picture in view. It goes faster with all of it.`
    : 'Receiving.';
}

const fpsOf = (video: HTMLVideoElement): number =>
  (video.srcObject as MediaStream | null)?.getVideoTracks()[0]?.getSettings().frameRate ?? 0;

let scan: { stop(): void } | undefined;
let received: File | undefined;

/** Unpacks a finished transfer and offers it. Throws unless the checksum matches. */
async function arrive(assembler: SnowAssembler): Promise<void> {
  received = await unpackFile(assembler.result());
  $('status').textContent =
    `${received.name} arrived whole: ${kb(received.size)}, checksum matches.`;
  $('save').hidden = $('copy').hidden = false;
}
const showNumbers = (): void =>
  $('numbers').replaceChildren(
    ...numbers.map(([k, v]) => {
      const [row, dt, dd] = ['div', 'dt', 'dd'].map((tag) => document.createElement(tag));
      dt.textContent = k;
      dd.textContent = v;
      row.append(dt, dd);
      return row;
    }),
  );

async function receive(): Promise<void> {
  const status = $('status');
  const video = $<HTMLVideoElement>('video');
  const camera = new Camera(video);
  let on = true;
  let failure: string | undefined;
  scan = { stop: () => (on = false) };
  received = undefined;
  album = undefined;
  $('save').hidden = $('copy').hidden = true;
  $('camera').textContent = 'Stop camera';
  $('progress').style.width = '0';
  status.textContent = 'Starting the camera.';
  let intake: Intake | undefined;
  let started = 0;
  let over = false;
  let dropped = 0;
  const reel = $<HTMLInputElement>('film').checked ? new Footage() : undefined;
  let facts: Record<string, unknown> = {};
  /** The file may be here before there are enough pictures of it. */
  let patience = Infinity;
  const wanting = (): boolean => {
    if (!intake?.assembler.complete) return true;
    patience = Math.min(patience, performance.now() + EXTRA_MS);
    return reel !== undefined && !reel.enough && performance.now() < patience;
  };
  clearFootage();
  numbers = [];
  showNumbers();
  let recent: { at: number; bytes: number; c: Capture }[] = [];

  const update = (intake: Intake, c: Capture): void => {
    const { assembler, totals, first, last } = intake;
    const now = performance.now();
    recent.push({ at: now, bytes: assembler.bytesReceived, c });
    recent = recent.filter((r) => now - r.at < 1000);
    // Advise on the last second, not on one unlucky picture.
    const locked = recent.filter((r) => r.c.locked);
    if (on && !assembler.complete)
      status.textContent = advise(
        locked.length > recent.length / 4
          ? {
              ...locked.at(-1)!.c,
              tried: locked.reduce((s, r) => s + r.c.tried, 0),
              decoded: locked.reduce((s, r) => s + r.c.decoded, 0),
            }
          : { ...c, locked: false },
      );
    else if (on && reel)
      status.textContent = 'The file is here. Hold still for a few more pictures.';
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
      ['In view', c.locked ? `${Math.round(100 * c.view)}%` : 'nothing'],
      ['Pixels per dot', c.locked ? c.pitch.toFixed(2) : 'none'],
      ['Signal', c.locked ? `${c.snr.toFixed(1)} dB` : 'none'],
      ['Work per picture', `${(totals.ms / totals.captures).toFixed(0)} ms`],
      ['Read by', intake.pool.chip === 'gpu' ? 'graphics chip' : 'processor'],
    ];
    showNumbers();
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
    facts = cameraFacts(track);
    const fail = (m: string): void => {
      failure = m;
      on = false;
    };
    intake = await openIntake(() => (status.textContent = 'Getting ready.'), fail);
    started = performance.now();
    while (on && wanting()) {
      let image: LumaImage | undefined = await camera.grabLumaFrame();
      const copied = !image;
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
      const [reader, picture, at] = [intake, image, performance.now()];
      void reader.read(image).then((c) => {
        if (over) return;
        reel?.add({ image: picture, at, copied, c });
        update(reader, c);
      });
    }
    if (failure) throw new Error(failure);
    if (intake.assembler.complete) {
      await arrive(intake.assembler);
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
    over = true;
    intake?.pool.stop();
    camera.stop();
    scan = undefined;
    $('view').hidden = true;
    $('camera').textContent = 'Start camera';
    $('copy').hidden = numbers.length === 0;
    if (reel && started > 0)
      await offerFootage(reel, facts).catch((e) => sayFootage(`Not kept: ${message(e)}`));
  }
}
let numbers: string[][] = [];

/** How long to go on after the file is whole, for pictures to keep. */
const EXTRA_MS = 3000;
let footage: File | undefined;
/** Grows with every start of the camera, so that late pictures do not turn up in the next lot. */
let take = 0;

function clearFootage(): void {
  take++;
  footage = undefined;
  $('footage').hidden = true;
}
function sayFootage(text: string): void {
  $('footage').hidden = false;
  $('footage-note').textContent = text;
  $('sheet').hidden = $('keep-footage').hidden = !footage;
}
/** Shows the pictures that were kept, and offers them as one file. */
async function offerFootage(reel: Footage, camera: Record<string, unknown>): Promise<void> {
  const mine = take;
  const { shots } = reel;
  if (shots.length === 0)
    return sayFootage('No pictures were kept: the camera did not run long enough.');
  sayFootage('Packing the pictures.');
  const file = await packFootage(shots, {
    browser: navigator.userAgent,
    camera,
    numbers: Object.fromEntries(numbers),
    note: $('chip-note').textContent,
  });
  if (mine !== take) return;
  footage = file;
  drawSheet($<HTMLCanvasElement>('sheet'), shots);
  const count = `${shots.length} picture${shots.length > 1 ? 's' : ''}, ${kb(file.size)}.`;
  const found = shots.some((s) => s.c.locked);
  sayFootage(
    `${count} ${found ? '' : 'The static was not found in them, and they may show why. '}` +
      'They show all the camera saw, so look through them first. Whoever has them may be able to ' +
      'read parts of the file. They stay on this device until you save them and pass them on.',
  );
}
$('keep-footage').onclick = () =>
  footage && saveFile(footage).catch((e) => sayFootage(`Not saved: ${message(e)}`));
/** A pool of the kind wanted, or else on the processor, which also takes over should the chip fail later. */
async function openIntake(onWait: () => void, onError: (m: string) => void): Promise<Intake> {
  const wanted = chipWanted();
  if (wanted === 'auto') onWait();
  const chip = wanted === 'auto' ? await race() : wanted;
  const onCpu = (): Promise<DecodePool> => DecodePool.open('cpu', onError);
  if (wanted !== 'auto') $('chip-note').textContent = '';
  if (chip === 'cpu') return new Intake(await onCpu());
  const explain = (m: string): void =>
    void ($('chip-note').textContent = `The processor took over from the graphics chip. ${m}`);
  try {
    const intake: Intake = new Intake(
      await DecodePool.open('gpu', (m) => {
        explain(m);
        void onCpu().then(
          (pool) => intake.switchTo(pool),
          (e) => onError(message(e)),
        );
      }),
    );
    return intake;
  } catch (e) {
    explain(message(e));
    return new Intake(await onCpu());
  }
}
$('camera').onclick = () => (scan ? scan.stop() : void receive());

/** What the photos so far have given, until the file is whole. */
let album: SnowAssembler | undefined;

async function receivePhotos(files: File[]): Promise<void> {
  scan?.stop();
  const status = $('status');
  const [button, camera] = [$<HTMLButtonElement>('photo'), $<HTMLButtonElement>('camera')];
  button.disabled = camera.disabled = true;
  $('save').hidden = $('copy').hidden = true;
  $('chip-note').textContent = '';
  received = undefined;
  const assembler = (album ??= new SnowAssembler());
  let advice = '';
  try {
    for (const [i, file] of files.entries()) {
      status.textContent =
        files.length > 1 ? `Reading photo ${i + 1} of ${files.length}.` : 'Reading the photo.';
      try {
        const image = await openPhoto(file);
        const before = assembler.bytesReceived;
        const c = await readPhoto(image, assembler);
        advice = advisePhoto(c, assembler.bytesReceived !== before, assembler.progress);
        numbers = [
          ['Received', kb(assembler.bytesReceived)],
          ['Of', kb(assembler.totalBytes ?? 0)],
          ['Photo', `${image.width} x ${image.height}`],
          ['In view', c.locked ? `${Math.round(100 * c.view)}%` : 'nothing'],
          ['Blocks read', String(c.decoded)],
          ['Pixels per dot', c.locked ? c.pitch.toFixed(2) : 'none'],
          ['Signal', c.locked ? `${c.snr.toFixed(1)} dB` : 'none'],
          ['Time taken', `${(c.ms / 1000).toFixed(1)} s`],
        ];
        showNumbers();
      } catch (e) {
        advice = `Could not read ${file.name}: ${message(e)}`;
      }
      $('progress').style.width = `${assembler.progress * 100}%`;
      if (assembler.complete) break;
    }
    $('copy').hidden = numbers.length === 0;
    if (assembler.complete) {
      album = undefined;
      await arrive(assembler);
    } else status.textContent = advice;
  } catch (e) {
    status.textContent = `Stopped: ${message(e)}`;
  } finally {
    button.disabled = camera.disabled = false;
  }
}
$('photo').onclick = () => $('photos').click();
$<HTMLInputElement>('photos').onchange = (e) => {
  const input = e.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = ''; // so that the same photo can be chosen again
  if (files.length > 0) void receivePhotos(files);
};

$('copy').onclick = () =>
  void navigator.clipboard
    .writeText(
      [
        ...numbers.map(([k, v]) => `${k}: ${v}`),
        $('chip-note').textContent,
        `Browser: ${navigator.userAgent}`,
      ].join('\n'),
    )
    .then(
      () => ($('copy').textContent = 'Copied'),
      () => ($('copy').textContent = 'Copying is blocked here'),
    );

$('save').onclick = () =>
  received &&
  saveFile(received).catch((e) => ($('status').textContent = `Not saved: ${message(e)}`));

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

/** Computed pictures of a random file being sent. */
async function film(
  bytes: number,
  frames: number,
): Promise<{ shots: LumaImage[]; encodeMs: number }> {
  let failure: string | undefined;
  const queue = new FrameQueue(
    await packFile(sampleFile(bytes)),
    { cols: 40, rows: 24, rate: 3, depth: 1 },
    (m) => (failure = m),
  );
  try {
    const started = performance.now();
    const encoded = [];
    while (encoded.length < frames && !failure) encoded.push(await queue.wait());
    if (failure) throw new Error(failure);
    const encodeMs = (performance.now() - started) / frames;
    const shots: LumaImage[] = [];
    for (const f of encoded) {
      shots.push(photograph(f.pixels, f.width, f.height));
      await nextPaint();
    }
    return { shots, encodeMs };
  } finally {
    queue.stop();
  }
}

interface Trial {
  /** Pictures a second, once under way. */
  rate: number;
  name: string;
  payload: Uint8Array | undefined;
}

/** Reads the pictures and times it, giving up after `limit` ms. */
async function trial(chip: Chip, shots: LumaImage[], limit = Infinity): Promise<Trial> {
  let failure: string | undefined;
  const intake = new Intake(await DecodePool.open(chip, (m) => (failure = m)));
  // The first pictures also pay for finding the frame and setting up.
  const warmUp = 2;
  let started = performance.now();
  let begun = started;
  let ended = started;
  let count = 0;
  const waiting = new Set<Promise<unknown>>();
  try {
    for (const shot of shots) {
      if (intake.assembler.complete || failure || performance.now() - begun > limit) break;
      const job: Promise<unknown> = intake.read(shot).then(() => {
        waiting.delete(job);
        ended = performance.now();
        if (++count === warmUp) started = ended;
        if (count === 1) begun = ended;
      });
      waiting.add(job);
      if (waiting.size >= 2) await Promise.race(waiting);
    }
    await Promise.all(waiting);
    if (failure) throw new Error(failure);
    const { assembler, pool } = intake;
    return {
      rate: (1000 * Math.max(0, count - warmUp)) / Math.max(1, ended - started),
      name: nameOf(pool),
      payload: assembler.complete ? assembler.result() : undefined,
    };
  } finally {
    intake.pool.stop();
  }
}

const nameOf = ({ chip, size }: DecodePool): string =>
  chip === 'gpu' ? 'graphics chip' : `processor, ${size} worker${size > 1 ? 's' : ''}`;
const chipWanted = (): Chip | 'auto' => $<HTMLSelectElement>('chip').value as Chip | 'auto';

let winner: Promise<Chip> | undefined;
/** Finds out, once, which of the two reads faster on this device. */
function race(): Promise<Chip> {
  return (winner ??= (async () => {
    const note = $('chip-note');
    try {
      note.textContent = 'Finding out which reads faster here, the graphics chip or the processor.';
      // Ask for the chip first: without one there is nothing to find out.
      (await DecodePool.open('gpu', () => {})).stop();
      const { shots } = await film(300_000, 8);
      const cpu = await trial('cpu', shots);
      const gpu = await trial('gpu', shots, 1500);
      const [a, b] = gpu.rate > cpu.rate ? [gpu, cpu] : [cpu, gpu];
      note.textContent = `Reading on the ${a.name}: ${a.rate.toFixed(0)} test pictures a second here, against ${b.rate.toFixed(0)} on the ${b.name}.`;
      return a === gpu ? 'gpu' : 'cpu';
    } catch (e) {
      const why = e instanceof Unavailable ? '' : 'The graphics chip did not pass its test. ';
      note.textContent = `Reading on the processor. ${why}${message(e)}`;
      return 'cpu';
    }
  })());
}

async function check(): Promise<void> {
  const button = $<HTMLButtonElement>('run');
  const out = $('result');
  button.disabled = true;
  out.hidden = false;
  out.textContent = 'Encoding.';
  try {
    const { shots, encodeMs } = await film(300_000, 16);
    const lines: string[] = [];
    let best = 0;
    for (const chip of ['cpu', 'gpu'] as const) {
      out.textContent = [...lines, 'Decoding.'].join('\n');
      try {
        const { payload, rate, name } = await trial(chip, shots);
        if (!payload) throw new Error('not everything arrived');
        const back = await unpackFile(payload); // throws unless the checksum matches
        best = Math.max(best, rate);
        lines.push(
          `Passed on the ${name}: ${kb(back.size)} arrived whole, ${rate.toFixed(0)} pictures a second.`,
        );
      } catch (e) {
        const which = chip === 'gpu' ? 'graphics chip' : 'processor';
        lines.push(
          chip === 'gpu' && e instanceof Unavailable
            ? `Graphics chip not used. ${message(e)}`
            : `Failed on the ${which}: ${message(e)}`,
        );
      }
    }
    lines.push(
      best >= 60
        ? 'Reads fast enough for a 60 fps camera.'
        : best >= 30
          ? 'Reads fast enough for a 30 fps camera, not for 60.'
          : 'Reads fewer pictures than a 30 fps camera takes.',
      `Makes ${(1000 / encodeMs).toFixed(0)} frames a second` +
        (encodeMs <= 33 ? ', enough to send at 30.' : ', so choose a lower rate when sending.'),
    );
    out.textContent = lines.join('\n');
  } catch (e) {
    out.textContent = `Failed: ${message(e)}`;
  } finally {
    button.disabled = false;
  }
}
$('run').onclick = () => void check();

// ---------------------------------------------------------------- start

{
  // Static standing still, as the page's picture. Not from a real frame: a camera reads any part of those.
  const still = $<HTMLCanvasElement>('still');
  still.width = 24 * CELL;
  still.height = 8 * CELL;
  const pixels = new ImageData(still.width, still.height);
  const next = xorshift32(1);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const v = next() >>> 31 ? 255 : 0;
    pixels.data.set([v, v, v, 255], i);
  }
  still.getContext('2d')!.putImageData(pixels, 0, 0);
}
void describe();
const wanted = location.hash.slice(1);
if (tabs.some((t) => t.dataset.tab === wanted)) open(wanted);
