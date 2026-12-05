import type { ProjectDirectory } from '../domain/project/folder';
import { adaptDirectoryHandle, ensureHandlePermission } from './fs-access-gateway';

/**
 * Recently used local project folders and files, kept in IndexedDB. Browsers never expose a local path; what survives
 * a reload is its File System Access handle (structured-cloneable), so the list stores both directory and file handles.
 * Accessing one again asks the browser for permission once per session. Not available without File System Access.
 */

const DB = 'dc-lab';
const STORE = 'recent-files';
export const MAX_RECENT = 10;

export type RecentHandle = FileSystemDirectoryHandle | FileSystemFileHandle;

export interface RecentFile {
  /** Folder or file name (the browser gives no full path). */
  name: string;
  handle: RecentHandle;
  /** ms since epoch, newest first. */
  usedAt: number;
}

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readList(): Promise<RecentFile[]> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const req = d.transaction(STORE).objectStore(STORE).get('list');
    req.onsuccess = () => resolve((req.result as RecentFile[] | undefined) ?? []);
    req.onerror = () => reject(req.error);
  });
}

async function writeList(list: RecentFile[]): Promise<void> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(list, 'list');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function supportsRecentFiles(): boolean {
  return (
    typeof indexedDB !== 'undefined' &&
    typeof window !== 'undefined' &&
    ('showDirectoryPicker' in window || 'showOpenFilePicker' in window)
  );
}

async function isSameRecentHandle(a: RecentHandle, b: RecentHandle): Promise<boolean> {
  if (a.kind && b.kind && a.kind !== b.kind) return false;
  return a.isSameEntry(b);
}

/** Newest first, same handle once (by handle identity), at most MAX_RECENT. */
export async function mergeRecent(
  list: RecentFile[],
  entry: RecentFile,
  same: (a: RecentHandle, b: RecentHandle) => Promise<boolean> = isSameRecentHandle,
): Promise<RecentFile[]> {
  const rest: RecentFile[] = [];
  for (const r of list) {
    if (!(await same(r.handle, entry.handle))) rest.push(r);
  }
  return [entry, ...rest].slice(0, MAX_RECENT);
}

export async function listRecent(): Promise<RecentFile[]> {
  if (!supportsRecentFiles()) return [];
  try {
    return await readList();
  } catch {
    return [];
  }
}

export async function rememberHandle(handle: RecentHandle): Promise<void> {
  if (!supportsRecentFiles()) return;
  const list = await readList();
  await writeList(await mergeRecent(list, { name: handle.name, handle, usedAt: Date.now() }));
}

export const rememberFile = rememberHandle;

export async function forgetHandle(handle: RecentHandle): Promise<void> {
  if (!supportsRecentFiles()) return;
  const list = await readList();
  const rest: RecentFile[] = [];
  for (const r of list) {
    if (!(await isSameRecentHandle(r.handle, handle))) rest.push(r);
  }
  await writeList(rest);
}

export const forgetFile = forgetHandle;

export async function clearRecent(): Promise<void> {
  await writeList([]);
}

/** Text of a remembered file; asks for read permission if this session has none yet. */
export async function readRecent(handle: FileSystemFileHandle): Promise<string> {
  await ensureHandlePermission(handle, 'read');
  return (await handle.getFile()).text();
}

/** Directory adapter for a remembered folder; asks for readwrite permission so Save works in place. */
export async function openRecentDirectory(handle: FileSystemDirectoryHandle): Promise<ProjectDirectory> {
  await ensureHandlePermission(handle, 'readwrite');
  return adaptDirectoryHandle(handle);
}
