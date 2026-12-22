import { compress, decompress } from '../../../src/codec/compression';
import { decodeEnvelope, encodeEnvelope } from '../../../src/codec/envelope';
import { IntegrityError } from '../../../src/codec/errors';
import { sha256Hex } from '../../../src/codec/hash';

/**
 * Wraps a file in screenferry's own envelope (name, type, SHA-256, gzip when it
 * helps). Same format as the QR backends; built from the same parts rather than
 * through `codec/transfer`, which would pull the whole QR stack in.
 */
export async function packFile(file: File): Promise<Uint8Array> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const packed = compress(bytes);
  const compressed = packed.length < bytes.length;
  return encodeEnvelope(
    {
      filename: file.name,
      mimeType: file.type,
      size: bytes.length,
      sha256: await sha256Hex(bytes),
      compressed,
    },
    compressed ? packed : bytes,
  );
}

export async function unpackFile(envelope: Uint8Array): Promise<File> {
  const { meta, payload } = decodeEnvelope(envelope);
  const bytes = meta.compressed ? decompress(payload) : payload.slice();
  if ((await sha256Hex(bytes)) !== meta.sha256) throw new IntegrityError('Snow: checksum mismatch');
  return new File([bytes as Uint8Array<ArrayBuffer>], meta.filename, { type: meta.mimeType });
}
