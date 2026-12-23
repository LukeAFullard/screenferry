import { SnowEncoder } from '../src/encoder.ts';
import { packFile, unpackFile } from '../src/file.ts';
import { MARGIN } from '../src/layout.ts';
import { $, choices, kb, message, picked, saveFile } from './dom.ts';
import { Intake, toLuma } from './intake.ts';
import { DecodePool } from './pools.ts';
import { sampleFile } from './sample.ts';
import { FPS, LONGEST, planVideo, STYLES, type Look, type Plan } from './plan.ts';
import { canMakeVideo, drawStatic, makeVideo, openVideo, seek, still, type Clip } from './video.ts';

/** The tab that puts a file inside a video. */

choices(
  'look',
  [
    { name: 'Panel', value: 'panel', note: 'A box of static in the picture. The surest' },
    { name: 'Film grain', value: 'grain', note: 'Faint static over the whole picture' },
    { name: 'Static at the end', value: 'card', note: 'Footage untouched, any size of file' },
  ],
  0,
);

let clip: Clip = { width: 1920, height: 1080, seconds: 8 };
let inside = sampleFile(100_000);
let payload: Uint8Array | undefined;
let making: AbortController | undefined;
let result: File | undefined;
let latest = 0;

const planned = (): Plan | undefined =>
  payload && planVideo(picked('look') as Look, clip, clip.seconds, payload.length);
const secondsOf = (n: number): string => `${n < 10 ? n.toFixed(1) : Math.round(n)} s`;

/** Says whether the file fits, and shows what the video will look like. */
async function describe(): Promise<void> {
  const button = $<HTMLButtonElement>('build');
  const room = $('room');
  button.disabled = true;
  const mine = ++latest;
  try {
    if (!payload) {
      const packed = await packFile(inside);
      if (mine !== latest) return; // something else was chosen meanwhile
      payload = packed;
    }
    const plan = planned()!;
    const pass = payload.length / plan.bytesPerSecond;
    const { spare } = STYLES[plan.look];
    const fits = plan.card > 0 || pass <= plan.clip;
    room.textContent = plan.card
      ? `Adds ${secondsOf(plan.card)} of full-screen static after the video.`
      : !fits
        ? `Too big: this file needs ${secondsOf(pass)} on screen and the video lasts ${secondsOf(plan.clip)}. Choose a smaller file, a longer video, or static at the end.`
        : pass * spare > plan.clip
          ? `Only just fits: the file needs ${secondsOf(pass)} of the ${secondsOf(plan.clip)}, so viewers have to catch almost all of it.`
          : `The file goes by in ${secondsOf(pass)}. Viewers can start filming at any point in the first ${secondsOf(plan.clip - pass * spare)}.`;
    button.disabled = !fits || !canMakeVideo() || making !== undefined;
    if (!canMakeVideo())
      room.textContent = 'This browser cannot write video. Chrome, Edge and Safari can.';
    if (!making) await preview(plan);
  } catch (e) {
    room.textContent = message(e);
  }
}

async function preview(plan: Plan): Promise<void> {
  const { width, height, cols, rows, look } = plan;
  const canvas = $<HTMLCanvasElement>('preview');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const encoder = new SnowEncoder(new Uint8Array(4000), { cols, rows, rate: STYLES[look].rate });
  const l = encoder.layout;
  const pixels = new ImageData(l.width, l.height);
  encoder.frame(0).forEach((v, i) => pixels.data.set([v, v, v, 255], i * 4));
  const small = document.createElement('canvas');
  small.width = l.width + 2 * MARGIN;
  small.height = l.height + 2 * MARGIN;
  const smallCtx = small.getContext('2d', { alpha: false })!;
  smallCtx.fillStyle = '#fff';
  smallCtx.fillRect(0, 0, small.width, small.height);
  smallCtx.putImageData(pixels, MARGIN, MARGIN);
  if (look === 'card') {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
  } else await still(clip)(ctx, plan, clip.seconds / 2);
  drawStatic(ctx, small, plan);
}

function chosen(): void {
  $('clip-chosen').textContent = clip.file
    ? `${clip.file.name}, ${secondsOf(clip.seconds)}, ${clip.width} x ${clip.height}`
    : `No video chosen: ${secondsOf(clip.seconds)} of drifting colours will be used.`;
  $('inside-chosen').textContent = inside.name.startsWith('snow-sample')
    ? 'No file chosen: a 100 KB test file will be put inside.'
    : `${inside.name}, ${kb(inside.size)}`;
}

$<HTMLInputElement>('clip').onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  try {
    const video = await openVideo(url);
    const { duration, videoWidth: width, videoHeight: height } = video;
    if (!(duration <= LONGEST)) throw new Error(`Choose a video of up to ${LONGEST / 60} minutes.`);
    if (clip.video) URL.revokeObjectURL(clip.video.src);
    clip = { video, file, width, height, seconds: duration };
    chosen();
    await describe();
  } catch (err) {
    URL.revokeObjectURL(url);
    $('clip-chosen').textContent = message(err);
  }
};
$<HTMLInputElement>('inside').onchange = (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  inside = file;
  payload = undefined;
  chosen();
  void describe();
};
$('look').onchange = () => void describe();

/** Plays the finished video to the real decoder. Returns the seconds of it that were needed. */
async function readBack(
  url: string,
  plan: Plan,
  progress: (done: number) => void,
  signal: AbortSignal,
): Promise<number | undefined> {
  let failure: string | undefined;
  const intake = new Intake(await DecodePool.open('cpu', (m) => (failure = m)));
  try {
    const video = await openVideo(url);
    const canvas = document.createElement('canvas');
    canvas.width = plan.width;
    canvas.height = plan.height;
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true })!;
    const from = plan.card ? plan.clip : 0;
    const step = STYLES[plan.look].hold / FPS;
    const waiting = new Set<Promise<unknown>>();
    let time = from + step / 2;
    for (; time < plan.clip + plan.card && !intake.assembler.complete; time += step) {
      signal.throwIfAborted();
      if (failure) throw new Error(failure);
      await seek(video, time);
      ctx.drawImage(video, 0, 0);
      const shot = toLuma(ctx.getImageData(0, 0, plan.width, plan.height));
      const job: Promise<unknown> = intake.read(shot).then(() => waiting.delete(job));
      waiting.add(job);
      if (waiting.size >= 2) await Promise.race(waiting);
      progress(intake.assembler.progress);
    }
    await Promise.all(waiting);
    if (!intake.assembler.complete) return undefined;
    const back = await unpackFile(intake.assembler.result()); // throws unless the checksum matches
    return back.size === inside.size && back.name === inside.name ? time - from : undefined;
  } finally {
    intake.pool.stop();
  }
}

/** What goes into the video stays as it is while the video is being made. */
function lockChoices(locked: boolean): void {
  document
    .querySelectorAll<HTMLInputElement>('#make input')
    .forEach((input) => (input.disabled = locked));
}

async function build(): Promise<void> {
  const plan = planned();
  if (!plan || !payload || making) return;
  const { signal } = (making = new AbortController());
  const [outcome, finished] = [$('outcome'), $<HTMLVideoElement>('finished')];
  const show = (what: string, from: number, to: number) => {
    outcome.textContent = what;
    return (done: number) => ($('made').style.width = `${100 * (from + (to - from) * done)}%`);
  };
  lockChoices(true);
  $<HTMLButtonElement>('build').disabled = true;
  $('making').hidden = $('cancel').hidden = false;
  $('keep').hidden = finished.hidden = true;
  finished.pause();
  if (finished.src) URL.revokeObjectURL(finished.src);
  result = undefined;
  try {
    const { blob, notes } = await makeVideo(
      plan,
      clip,
      payload,
      show('Making the video.', 0, 0.8),
      signal,
    );
    const url = URL.createObjectURL(blob);
    const seconds = await readBack(
      url,
      plan,
      show('Reading the file back out of it, to be sure.', 0.8, 1),
      signal,
    );
    if (seconds === undefined) {
      URL.revokeObjectURL(url);
      throw new Error('the file could not be read back out of it. Try another look.');
    }
    const name = (clip.file?.name ?? 'snow').replace(/\.[^.]*$/, '');
    result = new File([blob], `${name}-with-file.mp4`, { type: 'video/mp4' });
    finished.src = url;
    finished.hidden = $('keep').hidden = false;
    outcome.textContent = [
      `Done: ${kb(blob.size)}. ${inside.name} came back out whole, from ${secondsOf(seconds)} of the video.`,
      ...notes,
    ].join(' ');
  } catch (e) {
    outcome.textContent = signal.aborted ? 'Cancelled.' : `No video made: ${message(e)}`;
  } finally {
    making = undefined;
    lockChoices(false);
    $('making').hidden = $('cancel').hidden = true;
    void describe();
  }
}
$('build').onclick = () => void build();
$('cancel').onclick = () => making?.abort();
$('keep').onclick = () =>
  result && saveFile(result).catch((e) => ($('outcome').textContent = `Not saved: ${message(e)}`));

chosen();
/** The preview costs a little, so it waits until the tab is opened. */
export const openMaker = (): void => void describe();
