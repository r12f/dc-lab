import { describe, expect, it } from 'vitest';
import { MAX_RECENT, mergeRecent, type RecentFile, type RecentHandle } from '../../io/recent-files';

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

describe('recent folders and files list', () => {
  it('newest first, a reopened entry moves to the top once', async () => {
    let l: RecentFile[] = [];
    l = await mergeRecent(l, entry('a', 1), same);
    l = await mergeRecent(l, entry('b', 2), same);
    l = await mergeRecent(l, entry('a', 3), same);
    expect(l.map((x) => [x.name, x.usedAt])).toEqual([
      ['a', 3],
      ['b', 2],
    ]);
  });

  it('keeps both directory handles and file handles distinctly in the same recent list', async () => {
    let l: RecentFile[] = [];
    l = await mergeRecent(l, entry('campus', 10, 'file'));
    l = await mergeRecent(l, entry('campus', 20, 'directory'));
    l = await mergeRecent(l, entry('pod-folder', 30, 'directory'));
    l = await mergeRecent(l, entry('campus', 40, 'directory'));
    expect(l.map((x) => [x.handle.kind, x.name, x.usedAt])).toEqual([
      ['directory', 'campus', 40],
      ['directory', 'pod-folder', 30],
      ['file', 'campus', 10],
    ]);
  });

  it(`keeps at most ${MAX_RECENT}`, async () => {
    let l: RecentFile[] = [];
    for (let i = 0; i < MAX_RECENT + 5; i++) l = await mergeRecent(l, entry(`f${i}`, i), same);
    expect(l).toHaveLength(MAX_RECENT);
    expect(l[0].name).toBe(`f${MAX_RECENT + 4}`);
  });
});
