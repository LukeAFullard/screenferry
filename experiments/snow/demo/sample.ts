import { xorshift32 } from '../src/prng.ts';

/** Size of the one that is sent moving. The one for still pictures is in `still.ts`. */
export const MOVING_SAMPLE_BYTES = 1_000_000;

/**
 * The page's own test file: noise, so no compression can flatter it, but always the
 * same noise. That way footage of it can be checked dot by dot (`sim/footage.ts`).
 */
export function sampleFile(bytes: number): File {
  const next = xorshift32(bytes);
  const data = Uint8Array.from({ length: bytes }, () => next() >>> 24);
  return new File([data], 'snow-sample.bin', { type: 'application/octet-stream' });
}
