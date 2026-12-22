/** Small things every tab of the page uses. */

export const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
export const kb = (bytes: number): string =>
  bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} KB`;
export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Uniform random bytes: a file that no compression can flatter. */
export function randomFile(bytes: number): File {
  const data = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
  return new File([data], 'snow-sample.bin', { type: 'application/octet-stream' });
}

export function choices(
  id: string,
  list: { name: string; value: string | number; note: string }[],
  first: number,
): void {
  $(id).innerHTML = list
    .map(
      (c, i) =>
        `<label><input type="radio" name="${id}" value="${c.value}" ${i === first ? 'checked' : ''}/><b>${c.name}</b><span>${c.note}</span></label>`,
    )
    .join('');
}
export const picked = (id: string): string =>
  document.querySelector<HTMLInputElement>(`[name=${id}]:checked`)!.value;

interface Downloads {
  save(file: { filename: string; data: Blob }): Promise<unknown>;
}
/** Where the page is hosted in a frame that blocks plain downloads, the host offers its own. */
const host = (window as { claude?: { use?(name: string): Promise<unknown> } }).claude;
export async function saveFile(file: File): Promise<void> {
  const downloads = (await host?.use?.('downloads')) as Downloads | null | undefined;
  if (downloads) {
    await downloads.save({ filename: file.name, data: file });
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
