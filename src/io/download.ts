import { isAbort } from './file-gateway';
import { supportsFsAccess } from './fs-access-gateway';

/** Link-count threshold above which File System Access API (`showSaveFilePicker`) streams directly to disk. */
export const FS_STREAM_SAVE_MIN_LINKS = 100_000;

/** Delay (`60 s`) before revoking large `<a download>` Blob object URLs so multi-hundred-MB downloads never truncate. */
export const STREAM_BLOB_REVOKE_DELAY_MS = 60_000;

const CSV_PICKER_TYPES = [{ description: 'CSV file', accept: { 'text/csv': ['.csv'] } }];

interface FsSaveWindow {
  showSaveFilePicker(options: object): Promise<FileSystemFileHandle>;
}

export interface CsvStreamChunk {
  readonly chunk: Uint8Array;
  readonly writtenRows: number;
  readonly totalRows: number;
}

function yieldMacrotask(): Promise<void> {
  if (typeof MessageChannel !== 'undefined') {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(null);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function downloadText(filename: string, text: string, mime = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Downloads an array of string/binary chunks as a single `Blob` without concatenating into one V8 string. */
export function downloadChunks(
  filename: string,
  chunks: readonly BlobPart[],
  mime = 'text/csv;charset=utf-8',
  revokeDelayMs = STREAM_BLOB_REVOKE_DELAY_MS,
): void {
  const url = URL.createObjectURL(new Blob(chunks as BlobPart[], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), revokeDelayMs);
}

/**
 * Stream CSV `Uint8Array` chunks to disk or a browser `Blob` download while yielding periodically to keep the UI responsive:
 * - When `totalLinks >= 100_000` and `supportsFsAccess()`, opens `showSaveFilePicker` + `handle.createWritable()` so
 *   each chunk flushes straight to disk with flat peak memory (treating user picker cancellation `AbortError` as a no-op).
 * - Otherwise collects `Uint8Array[]` chunks into `new Blob(chunks, { type: 'text/csv;charset=utf-8' })` with a `60_000 ms`
 *   `URL.revokeObjectURL` window.
 */
export async function saveCsvStream(
  filename: string,
  totalLinks: number,
  createStream: () => Iterable<CsvStreamChunk>,
  onProgress?: (writtenRows: number, totalRows: number) => void,
): Promise<void> {
  let lastYieldMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const maybeYield = async (): Promise<void> => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastYieldMs >= 16) {
      await yieldMacrotask();
      lastYieldMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    }
  };

  if (totalLinks >= FS_STREAM_SAVE_MIN_LINKS && supportsFsAccess()) {
    let handle: FileSystemFileHandle;
    try {
      handle = await (window as unknown as FsSaveWindow).showSaveFilePicker({
        suggestedName: filename,
        types: CSV_PICKER_TYPES,
      });
    } catch (err) {
      if (isAbort(err)) return;
      throw err;
    }

    const writable = await handle.createWritable();
    try {
      for (const { chunk, writtenRows, totalRows } of createStream()) {
        await writable.write(chunk as unknown as BufferSource);
        onProgress?.(writtenRows, totalRows);
        await maybeYield();
      }
      await writable.close();
    } catch (err) {
      await writable.abort?.().catch(() => undefined);
      throw err;
    }
    return;
  }

  const parts: BlobPart[] = [];
  for (const { chunk, writtenRows, totalRows } of createStream()) {
    parts.push(chunk as unknown as BlobPart);
    onProgress?.(writtenRows, totalRows);
    await maybeYield();
  }
  downloadChunks(filename, parts, 'text/csv;charset=utf-8', STREAM_BLOB_REVOKE_DELAY_MS);
}

/** Opens a file picker and resolves with the chosen file's text. */
export function pickTextFile(accept = '.json'): Promise<{ name: string; text: string } | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) void file.text().then((text) => resolve({ name: file.name, text }));
      else resolve(undefined);
    };
    input.click();
  });
}
