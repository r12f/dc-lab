import { describe, expect, it } from 'vitest';
import { MAX_RECENT, mergeRecent, type RecentFile, type RecentHandle } from './recent-files';

const fileHandle = (name: string) =>
  ({
    kind: 'file',
    name,
    isSameEntry: async (other: FileSystemHandle) => other.kind === 'file' && other.name === name,
  }) as unknown as FileSystemFileHandle;

const dirHandle = (name: string) =>
  ({
    kind: 'directory',
    name,
    isSameEntry: async (other: FileSystemHandle) => other.kind === 'directory' && other.name === name,
  }) as unknown as FileSystemDirectoryHandle;

const same = async (a: RecentHandle, b: RecentHandle) => a.kind === b.kind && a.name === b.name;
const entry = (name: string, usedAt: number, kind: 'file' | 'directory' = 'file'): RecentFile => ({
  name,
  handle: kind === 'directory' ? dirHandle(name) : fileHandle(name),
  usedAt,
});

describe('mergeRecent', () => {
  it('orders entries newest first and moves a reopened entry to the top without duplicates', async () => {
    let list: RecentFile[] = [];
    list = await mergeRecent(list, entry('a', 1), same);
    list = await mergeRecent(list, entry('b', 2), same);
    list = await mergeRecent(list, entry('a', 3), same);
    expect(list.map((x) => [x.name, x.usedAt])).toEqual([
      ['a', 3],
      ['b', 2],
    ]);
  });

  it('keeps directory handles and file handles distinct in the same list', async () => {
    let list: RecentFile[] = [];
    list = await mergeRecent(list, entry('campus', 10, 'file'));
    list = await mergeRecent(list, entry('campus', 20, 'directory'));
    list = await mergeRecent(list, entry('pod-folder', 30, 'directory'));
    list = await mergeRecent(list, entry('campus', 40, 'directory'));
    expect(list.map((x) => [x.handle.kind, x.name, x.usedAt])).toEqual([
      ['directory', 'campus', 40],
      ['directory', 'pod-folder', 30],
      ['file', 'campus', 10],
    ]);
  });

  it(`caps the recent list at ${MAX_RECENT} entries`, async () => {
    let list: RecentFile[] = [];
    for (let i = 0; i < MAX_RECENT + 5; i++) list = await mergeRecent(list, entry(`f${i}`, i), same);
    expect(list).toHaveLength(MAX_RECENT);
    expect(list[0]!.name).toBe(`f${MAX_RECENT + 4}`);
  });
});
