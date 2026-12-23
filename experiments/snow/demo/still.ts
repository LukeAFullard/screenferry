import { symbolBytes } from '../src/encoder.ts';
import { layoutFor } from '../src/layout.ts';
import { Ldpc } from '../src/ldpc.ts';
import { fitScreen, type Fit } from './fit.ts';

/** A file as still pictures to photograph: how large the dots can be, and how many pictures it takes. */

export interface StillPlan extends Fit {
  depth: 1 | 2;
  rate: number;
  pictures: number;
}

/** Larger dots help more than stronger codes do, down to the size at which a photo has pixels to spare. */
const RATE = 3;
const FEWEST_CELLS = 16;
/** A test file for those who choose none: one photo's worth, even on a small laptop. */
export const SAMPLE_BYTES = 15_000;
/** Room for blocks that a reflection or a soft corner of the photo spoils. */
const SPARE = 1.25;

/** `payload` is the packed file in bytes, `w` x `h` the space on the screen in device pixels. */
export function planStill(payload: number, w: number, h: number, depth: 1 | 2): StillPlan {
  const size = symbolBytes(new Ldpc(RATE));
  const blocks = Math.ceil((payload + 4) / size) * SPARE;
  let best: Fit = fitScreen(w, h, FEWEST_CELLS);
  const holds = ({ cols, rows }: Fit): number => layoutFor(cols, rows).slots * depth;
  for (let cells = FEWEST_CELLS + 1; holds(best) < blocks && cells <= 45; cells++) {
    const fit = fitScreen(w, h, cells);
    if (holds(fit) > holds(best)) best = fit;
  }
  return { ...best, depth, rate: RATE, pictures: Math.ceil(blocks / holds(best)) };
}
