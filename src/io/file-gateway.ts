import type { FolderWrite, ProjectDirectory } from '../domain/project/folder';

/** A file or folder the user chose; opaque to callers. */
export interface FileRef {
  name: string;
}

export interface FolderRef extends FileRef {
  readonly kind: 'directory';
  readonly handle?: FileSystemDirectoryHandle;
}

export interface OpenedFolder {
  ref: FolderRef;
  dir: ProjectDirectory;
}

export interface OpenedFile {
  ref: FileRef;
  text: string;
}

export interface WriteFolderOptions {
  /** Relative POSIX data-file paths to remove from `ref` before writing (pruning emptied subdirectories). */
  readonly removePaths?: readonly string[];
}

/**
 * Reads and writes user-chosen project folders and legacy/item JSON files.
 * Chrome / Edge use File System Access handles; Firefox / Safari open read-only via `<input>`.
 */
export interface FileGateway {
  /** True when `writeFolder` / `pickSaveFolder` can write a project folder on disk (Chrome / Edge). */
  readonly canWriteBack: boolean;
  /** Picks and opens a project folder. */
  openFolder(): Promise<OpenedFolder | undefined>;
  /** Picks and reads a single JSON file (`dc-lab/project@1` or standalone item JSON). */
  openFile(): Promise<OpenedFile | undefined>;
  /** Picks a destination folder for Save / Save As (`showDirectoryPicker({ mode: 'readwrite' })`). */
  pickSaveFolder(): Promise<FolderRef | undefined>;
  /** Re-adapts a bound `FolderRef` as a `ProjectDirectory` when backed by a live directory handle. */
  directoryOf(ref: FolderRef): ProjectDirectory | undefined;
  /** Returns on-disk `lastModified` (ms) of `path` inside `ref`, or `undefined` when missing. */
  lastModified(ref: FolderRef, path: string): Promise<number | undefined>;
  /** Writes `writes` into `ref`, creating missing subdirectories and files, and returns new `lastModified` per path. */
  writeFolder(
    ref: FolderRef,
    writes: readonly FolderWrite[],
    options?: WriteFolderOptions,
  ): Promise<Record<string, number>>;
}

/** True when the user dismissed a picker (not an error worth reporting). */
export function isAbort(e: unknown): boolean {
  if (typeof DOMException !== 'undefined' && e instanceof DOMException && e.name === 'AbortError') return true;
  return typeof e === 'object' && e !== null && (e as { name?: string }).name === 'AbortError';
}

/** True when a handle lookup missed because a file or subdirectory does not exist on disk. */
export function isNotFoundError(e: unknown): boolean {
  const name = typeof e === 'object' && e !== null ? (e as { name?: string }).name : undefined;
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}
