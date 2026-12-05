import type { FolderWrite, ProjectDirectory } from '../domain/project/folder';
import {
  isNotFoundError,
  type FileGateway,
  type FileRef,
  type FolderRef,
  type OpenedFile,
  type OpenedFolder,
  type WriteFolderOptions,
} from './file-gateway';

export interface FileHandleRef extends FileRef {
  handle: FileSystemFileHandle;
}

const JSON_TYPES = [{ description: 'DC Lab JSON', accept: { 'application/json': ['.json'] } }];

/** Minimal typing for the File System Access API (Chromium only, not all in lib.dom). */
interface FsWindow {
  showDirectoryPicker(options?: { mode?: 'read' | 'readwrite' }): Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker(options?: object): Promise<FileSystemFileHandle[]>;
  showSaveFilePicker(options?: object): Promise<FileSystemFileHandle>;
}

type PermissionHandle = FileSystemHandle & {
  queryPermission?(options: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(options: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
};

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  values?: () => AsyncIterable<FileSystemHandle>;
  [Symbol.asyncIterator]?: () => AsyncIterator<[string, FileSystemHandle]>;
};

const fsWindow = () => window as unknown as FsWindow;

export function supportsFsAccess(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as { showOpenFilePicker?: unknown }).showOpenFilePicker === 'function' &&
    typeof (window as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function'
  );
}

export function supportsOpenFilePicker(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as { showOpenFilePicker?: unknown }).showOpenFilePicker === 'function'
  );
}

export function supportsDirectoryAccess(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

export async function ensureHandlePermission(
  handle: FileSystemHandle,
  mode: 'read' | 'readwrite',
): Promise<void> {
  const h = handle as PermissionHandle;
  const opts = { mode };
  if (h.queryPermission && (await h.queryPermission(opts)) === 'granted') return;
  if (h.requestPermission && (await h.requestPermission(opts)) !== 'granted') {
    throw new Error(mode === 'readwrite' ? 'Write permission denied' : 'Read permission denied');
  }
}

async function* iterateDirectory(
  dir: FileSystemDirectoryHandle,
): AsyncGenerator<[string, FileSystemHandle], void, undefined> {
  const itDir = dir as IterableDirectoryHandle;
  if (typeof itDir.entries === 'function') {
    for await (const pair of itDir.entries()) yield pair;
    return;
  }
  if (typeof itDir[Symbol.asyncIterator] === 'function') {
    const iter = itDir[Symbol.asyncIterator]();
    for (;;) {
      const step = await iter.next();
      if (step.done) break;
      yield step.value;
    }
    return;
  }
  if (typeof itDir.values === 'function') {
    for await (const child of itDir.values()) yield [child.name, child];
  }
}

async function resolveNestedFileHandle(
  root: FileSystemDirectoryHandle,
  path: string,
  create: boolean,
): Promise<FileSystemFileHandle> {
  const parts = path.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error('Invalid empty file path');
  let dir = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(parts[i], create ? { create: true } : undefined);
  }
  return dir.getFileHandle(parts[parts.length - 1], create ? { create: true } : undefined);
}

/** Adapts a `FileSystemDirectoryHandle` to the pure `ProjectDirectory` interface (`list()` + `read()`). */
export function adaptDirectoryHandle(root: FileSystemDirectoryHandle): ProjectDirectory {
  return {
    async list(): Promise<readonly string[]> {
      const paths: string[] = [];
      const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
        for await (const [name, child] of iterateDirectory(dir)) {
          const rel = prefix ? `${prefix}/${name}` : name;
          if (child.kind === 'file') {
            paths.push(rel);
          } else if (child.kind === 'directory' && name !== '.git') {
            await walk(child as FileSystemDirectoryHandle, rel);
          }
        }
      };
      await walk(root, '');
      return paths;
    },
    async read(path: string) {
      const fh = await resolveNestedFileHandle(root, path, false);
      const file = await fh.getFile();
      return { text: await file.text(), lastModified: file.lastModified };
    },
  };
}

/** Reads the current on-disk `lastModified` of `path` inside `root`, or `undefined` when missing. */
export async function directoryLastModified(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<number | undefined> {
  try {
    const fh = await resolveNestedFileHandle(root, path, false);
    const file = await fh.getFile();
    return file.lastModified;
  } catch (err) {
    if (isNotFoundError(err)) return undefined;
    throw err;
  }
}

function isNonEmptyDirRemoveError(e: unknown): boolean {
  const name = typeof e === 'object' && e !== null ? (e as { name?: string }).name : undefined;
  return name === 'InvalidModificationError';
}

async function isDirectoryEmpty(dir: FileSystemDirectoryHandle): Promise<boolean> {
  for await (const entry of iterateDirectory(dir)) {
    void entry;
    return false;
  }
  return true;
}

async function removeNestedFile(root: FileSystemDirectoryHandle, path: string): Promise<void> {
  const parts = path.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return;

  const ancestors: {
    readonly parent: FileSystemDirectoryHandle;
    readonly name: string;
    readonly dir: FileSystemDirectoryHandle;
  }[] = [];
  let cur = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    let child: FileSystemDirectoryHandle;
    try {
      child = await cur.getDirectoryHandle(parts[i]);
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
    ancestors.push({ parent: cur, name: parts[i], dir: child });
    cur = child;
  }

  const fileName = parts[parts.length - 1];
  try {
    await cur.getFileHandle(fileName);
    await cur.removeEntry(fileName);
  } catch (err) {
    if (isNotFoundError(err)) return;
    throw err;
  }

  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const { parent, name, dir } = ancestors[i];
    if (!(await isDirectoryEmpty(dir))) break;
    try {
      await parent.removeEntry(name);
    } catch (err) {
      if (isNotFoundError(err)) continue;
      if (isNonEmptyDirRemoveError(err)) break;
      throw err;
    }
  }
}

/** Writes `writes` into `root`, creating missing subdirectories and files, then removes any `options.removePaths`, returning new `lastModified` per written path. */
export async function writeDirectoryFiles(
  root: FileSystemDirectoryHandle,
  writes: readonly FolderWrite[],
  options?: WriteFolderOptions,
): Promise<Record<string, number>> {
  const removePaths = options?.removePaths ?? [];
  if (writes.length === 0 && removePaths.length === 0) return {};
  await ensureHandlePermission(root, 'readwrite');
  const lastModifiedByPath: Record<string, number> = {};
  for (const { path, text } of writes) {
    const fh = await resolveNestedFileHandle(root, path, true);
    const stream = await fh.createWritable();
    await stream.write(text);
    await stream.close();
    const written = await fh.getFile();
    lastModifiedByPath[path] = written.lastModified;
  }
  for (const relPath of removePaths) {
    await removeNestedFile(root, relPath);
  }
  return lastModifiedByPath;
}

/** File System Access API (Chrome / Edge): real directory and file handles, Save writes in place. */
export const fsAccessGateway: FileGateway = {
  canWriteBack: true,
  async openFolder(): Promise<OpenedFolder | undefined> {
    const handle = await fsWindow().showDirectoryPicker({ mode: 'readwrite' });
    if (!handle) return undefined;
    return {
      ref: { kind: 'directory', name: handle.name, handle },
      dir: adaptDirectoryHandle(handle),
    };
  },
  async openFile(): Promise<OpenedFile | undefined> {
    const [handle] = await fsWindow().showOpenFilePicker({ types: JSON_TYPES, multiple: false });
    if (!handle) return undefined;
    const text = await (await handle.getFile()).text();
    return { ref: { name: handle.name, handle } as FileHandleRef, text };
  },
  async pickSaveFolder(): Promise<FolderRef | undefined> {
    const handle = await fsWindow().showDirectoryPicker({ mode: 'readwrite' });
    if (!handle) return undefined;
    return { kind: 'directory', name: handle.name, handle };
  },
  directoryOf(ref: FolderRef): ProjectDirectory | undefined {
    return ref.handle ? adaptDirectoryHandle(ref.handle) : undefined;
  },
  async lastModified(ref: FolderRef, path: string): Promise<number | undefined> {
    if (!ref.handle) return undefined;
    return directoryLastModified(ref.handle, path);
  },
  async writeFolder(
    ref: FolderRef,
    writes: readonly FolderWrite[],
    options?: WriteFolderOptions,
  ): Promise<Record<string, number>> {
    if (!ref.handle) throw new Error('Folder has no writable handle');
    return writeDirectoryFiles(ref.handle, writes, options);
  },
};
