import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../app/app';
import { PROJECT_FOLDER_ENTRY } from '../domain/project/folder';
import { setCanWriteBackOverride } from '../io/gateway';
import { useMaximize } from '../state/maximize';
import { project } from '../test/builders';
import type { FakeDocument, FakeDomEvent, FakeElement } from '../test/dom';
import { cleanup, renderModule } from '../test/ui';

function notFoundError(message: string): Error {
  const err = new Error(message);
  err.name = 'NotFoundError';
  return err;
}

class FakeFsFileHandle {
  readonly kind = 'file' as const;
  readonly name: string;
  private textValue: string;
  private mtime: number;
  private readonly onWrite?: (text: string, mtime: number) => void;
  private readonly nextTimestamp: () => number;

  constructor(
    name: string,
    text: string,
    lastModified: number,
    nextTimestamp: () => number,
    onWrite?: (text: string, mtime: number) => void,
  ) {
    this.name = name;
    this.textValue = text;
    this.mtime = lastModified;
    this.nextTimestamp = nextTimestamp;
    this.onWrite = onWrite;
  }

  setExternal(text: string, lastModified = this.nextTimestamp()): void {
    this.textValue = text;
    this.mtime = lastModified;
  }

  peekText(): string {
    return this.textValue;
  }

  async isSameEntry(other: FileSystemHandle): Promise<boolean> {
    return (other as unknown) === this;
  }

  async queryPermission(): Promise<PermissionState> {
    return 'granted';
  }

  async requestPermission(): Promise<PermissionState> {
    return 'granted';
  }

  async getFile(): Promise<File> {
    const snapshotText = this.textValue;
    const snapshotMtime = this.mtime;
    return {
      name: this.name,
      lastModified: snapshotMtime,
      text: async () => snapshotText,
    } as unknown as File;
  }

  async createWritable(): Promise<FileSystemWritableFileStream> {
    let buf = '';
    return {
      write: async (chunk: unknown) => {
        buf += String(chunk);
      },
      close: async () => {
        this.textValue = buf;
        this.mtime = this.nextTimestamp();
        this.onWrite?.(this.textValue, this.mtime);
      },
    } as unknown as FileSystemWritableFileStream;
  }
}

class FakeFsDirectoryHandle {
  readonly kind = 'directory' as const;
  readonly name: string;
  readonly writeEvents: { path: string; text: string; lastModified: number }[];
  private readonly dirs = new Map<string, FakeFsDirectoryHandle>();
  private readonly files = new Map<string, FakeFsFileHandle>();
  private readonly prefix: string;
  private readonly nextTimestamp: () => number;

  constructor(
    name: string,
    initialFiles: Record<string, string | { text: string; lastModified: number }> = {},
    clockStart = 1000,
    shared?: {
      prefix: string;
      writeEvents: { path: string; text: string; lastModified: number }[];
      nextTimestamp: () => number;
    },
  ) {
    this.name = name;
    if (shared) {
      this.prefix = shared.prefix;
      this.writeEvents = shared.writeEvents;
      this.nextTimestamp = shared.nextTimestamp;
    } else {
      let clock = clockStart;
      this.prefix = '';
      this.writeEvents = [];
      this.nextTimestamp = () => {
        clock += 10;
        return clock;
      };
    }
    for (const [relPath, entry] of Object.entries(initialFiles)) {
      const text = typeof entry === 'string' ? entry : entry.text;
      const mtime = typeof entry === 'string' ? this.nextTimestamp() : entry.lastModified;
      this.seedFile(relPath, text, mtime);
    }
  }

  seedFile(relPath: string, text: string, lastModified = this.nextTimestamp()): void {
    const parts = relPath.split('/').filter(Boolean);
    const [head, ...rest] = parts;
    if (rest.length > 0) {
      let child = this.dirs.get(head!);
      if (!child) {
        const childPrefix = this.prefix ? `${this.prefix}/${head}` : head!;
        child = new FakeFsDirectoryHandle(head!, {}, 0, {
          prefix: childPrefix,
          writeEvents: this.writeEvents,
          nextTimestamp: this.nextTimestamp,
        });
        this.dirs.set(head!, child);
      }
      child.seedFile(rest.join('/'), text, lastModified);
      return;
    }
    const fileName = head!;
    const fullPath = this.prefix ? `${this.prefix}/${fileName}` : fileName;
    const existing = this.files.get(fileName);
    if (existing) {
      existing.setExternal(text, lastModified);
    } else {
      this.files.set(
        fileName,
        new FakeFsFileHandle(fileName, text, lastModified, this.nextTimestamp, (writtenText, mtime) => {
          this.writeEvents.push({ path: fullPath, text: writtenText, lastModified: mtime });
        }),
      );
    }
  }

  readTextSync(relPath: string): string | undefined {
    const parts = relPath.split('/').filter(Boolean);
    const [head, ...rest] = parts;
    if (rest.length > 0) return this.dirs.get(head!)?.readTextSync(rest.join('/'));
    return this.files.get(head!)?.peekText();
  }

  asHandle(): FileSystemDirectoryHandle {
    return this as unknown as FileSystemDirectoryHandle;
  }

  async isSameEntry(other: FileSystemHandle): Promise<boolean> {
    return (other as unknown) === this;
  }

  async queryPermission(): Promise<PermissionState> {
    return 'granted';
  }

  async requestPermission(): Promise<PermissionState> {
    return 'granted';
  }

  async *entries(): AsyncGenerator<[string, FileSystemHandle], void, undefined> {
    for (const [name, childDir] of this.dirs.entries()) {
      yield [name, childDir as unknown as FileSystemHandle];
    }
    for (const [name, childFile] of this.files.entries()) {
      yield [name, childFile as unknown as FileSystemHandle];
    }
  }

  [Symbol.asyncIterator](): AsyncGenerator<[string, FileSystemHandle], void, undefined> {
    return this.entries();
  }

  async getDirectoryHandle(
    name: string,
    options?: FileSystemGetDirectoryOptions,
  ): Promise<FileSystemDirectoryHandle> {
    let child = this.dirs.get(name);
    if (!child) {
      if (!options?.create) throw notFoundError(`Directory not found: ${name}`);
      const childPrefix = this.prefix ? `${this.prefix}/${name}` : name;
      child = new FakeFsDirectoryHandle(name, {}, 0, {
        prefix: childPrefix,
        writeEvents: this.writeEvents,
        nextTimestamp: this.nextTimestamp,
      });
      this.dirs.set(name, child);
    }
    return child.asHandle();
  }

  async getFileHandle(name: string, options?: FileSystemGetFileOptions): Promise<FileSystemFileHandle> {
    let fh = this.files.get(name);
    if (!fh) {
      if (!options?.create) throw notFoundError(`File not found: ${name}`);
      const fullPath = this.prefix ? `${this.prefix}/${name}` : name;
      fh = new FakeFsFileHandle(name, '', this.nextTimestamp(), this.nextTimestamp, (writtenText, mtime) => {
        this.writeEvents.push({ path: fullPath, text: writtenText, lastModified: mtime });
      });
      this.files.set(name, fh);
    }
    return fh as unknown as FileSystemFileHandle;
  }

  async removeEntry(name: string, options?: FileSystemRemoveOptions): Promise<void> {
    if (this.files.has(name)) {
      this.files.delete(name);
      return;
    }
    const childDir = this.dirs.get(name);
    if (childDir) {
      if (!options?.recursive && (childDir.files.size > 0 || childDir.dirs.size > 0)) {
        const err = new Error(`Directory is not empty: ${name}`);
        err.name = 'InvalidModificationError';
        throw err;
      }
      this.dirs.delete(name);
      return;
    }
    throw notFoundError(`Entry not found: ${name}`);
  }
}

function dispatchWindowKey(
  doc: FakeDocument,
  key: string,
  opts: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {},
): FakeDomEvent {
  const ev: FakeDomEvent = {
    type: 'keydown',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    button: 0,
    buttons: 0,
    detail: 1,
    pointerId: 1,
    pointerType: 'mouse',
    clientX: 0,
    clientY: 0,
    ctrlKey: Boolean(opts.ctrlKey),
    metaKey: Boolean(opts.metaKey),
    shiftKey: Boolean(opts.shiftKey),
    altKey: Boolean(opts.altKey),
    isComposing: false,
    key,
    target: doc.body,
    srcElement: doc.body,
    currentTarget: doc.defaultView,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  doc.dispatchWindowEvent('keydown', ev, false);
  return ev;
}

function dispatchBeforeUnload(doc: FakeDocument): FakeDomEvent & { returnValue?: unknown } {
  const ev: FakeDomEvent & { returnValue?: unknown } = {
    type: 'beforeunload',
    bubbles: false,
    cancelable: true,
    defaultPrevented: false,
    button: 0,
    buttons: 0,
    detail: 1,
    pointerId: 1,
    pointerType: 'mouse',
    clientX: 0,
    clientY: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    target: doc.defaultView,
    srcElement: doc.defaultView,
    currentTarget: doc.defaultView,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  doc.dispatchWindowEvent('beforeunload', ev, false);
  return ev;
}

function clickVisible(root: FakeElement, pred: (el: FakeElement) => boolean, description: string): void {
  const btn = root.queryAll((el) => el.tagName === 'BUTTON' && !el.closest('[hidden]') && pred(el))[0];
  expect(btn, `Expected visible button: ${description}`).toBeDefined();
  btn!.dispatch('click');
}

let savedIndexedDb: unknown;
let hadIndexedDb = false;

async function mountAppWithFs() {
  const g = globalThis as Record<string, unknown>;
  hadIndexedDb = 'indexedDB' in g;
  savedIndexedDb = g.indexedDB;
  delete g.indexedDB;
  setCanWriteBackOverride(true);
  useMaximize.getState().setMaximized(false);

  const view = await renderModule(<App />, { project: project({ name: 'Untitled project' }), tab: 'devices' });
  let nextDirectory: FakeFsDirectoryHandle | undefined;
  view.doc.defaultView.showDirectoryPicker = async () => {
    if (!nextDirectory) {
      const abort = new Error('User aborted');
      abort.name = 'AbortError';
      throw abort;
    }
    const dir = nextDirectory;
    nextDirectory = undefined;
    return dir.asHandle();
  };
  view.doc.defaultView.showOpenFilePicker = async () => [];
  act(() => {
    view.getState().bindFile(undefined, view.getState().project, undefined, undefined);
  });

  return {
    ...view,
    setNextDirectory: (dir: FakeFsDirectoryHandle | undefined) => {
      nextDirectory = dir;
    },
  };
}

async function withMountedApp(run: (env: Awaited<ReturnType<typeof mountAppWithFs>>) => Promise<void> | void): Promise<void> {
  const env = await mountAppWithFs();
  try {
    await run(env);
  } finally {
    await act(async () => {
      useMaximize.getState().setMaximized(false);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    env.unmount();
  }
}

afterEach(() => {
  cleanup();
  setCanWriteBackOverride(undefined);
  useMaximize.getState().setMaximized(false);
  vi.restoreAllMocks();
  const g = globalThis as Record<string, unknown>;
  if (hadIndexedDb) g.indexedDB = savedIndexedDb;
  else delete g.indexedDB;
});

describe('maximize mode project shortcuts and beforeunload guard', () => {
  it('keeps Ctrl+S / Cmd+S / Ctrl+Shift+S / Ctrl+R / Ctrl+O and dirty beforeunload active while maximized and keeps conflict dialogs visible', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../styles/app.css', import.meta.url), 'utf8');
    const topbarHiddenRule = /\.topbar\[hidden\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(topbarHiddenRule).toMatch(/display\s*:\s*none/);

    await withMountedApp(async (env) => {
    const { doc, container, getState } = env;

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === 'DC Layout', 'DC Layout tab');
    });
    act(() => {
      clickVisible(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New layout',
      );
    });

    const acmeDc = new FakeFsDirectoryHandle('acme-dc');
    env.setNextDirectory(acmeDc);
    await act(async () => {
      clickVisible(container, (el) => el.textContent.trim() === 'Save', 'Save');
    });

    const layoutId = getState().project.layouts[0]!.id;
    const layoutPath = `layouts/${layoutId}.json`;
    const coloNamesOnDisk = (dir: FakeFsDirectoryHandle): string[] => {
      const raw = dir.readTextSync(layoutPath);
      expect(raw).toBeDefined();
      return (JSON.parse(raw!) as { colos: { name: string }[] }).colos.map((c) => c.name);
    };

    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01']);
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(false);

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === '+ Colo', '+ Colo in normal view');
    });
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(true);

    let keyEv = dispatchWindowKey(doc, 's', { ctrlKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01', 'C02']);
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(false);

    act(() => {
      clickVisible(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize');
    });
    expect(useMaximize.getState().maximized).toBe(true);
    const topbarHeader = container.queryAll((el) => el.classList.contains('topbar'))[0]!;
    expect(topbarHeader.hidden).toBe(true);

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === '+ Colo', '+ Colo while maximized');
    });
    const buMaxDirty = dispatchBeforeUnload(doc);
    expect(buMaxDirty.defaultPrevented).toBe(true);
    expect(buMaxDirty.returnValue).toBe('');

    await act(async () => {
      keyEv = dispatchWindowKey(doc, 's', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01', 'C02', 'C03']);
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(false);

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C04 while maximized');
    });
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(true);
    await act(async () => {
      keyEv = dispatchWindowKey(doc, 's', { metaKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01', 'C02', 'C03', 'C04']);
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(false);

    act(() => {
      clickVisible(container, (el) => el.getAttribute('aria-label') === 'Restore panels', 'Restore panels');
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(topbarHeader.hidden).toBe(false);
    expect(container.queryAll((el) => el.classList.contains('file-status'))[0]?.textContent).toBe('acme-dc');
    expect(container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    act(() => {
      clickVisible(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize again');
    });

    const acmeDcV2 = new FakeFsDirectoryHandle('acme-dc-v2');
    env.setNextDirectory(acmeDcV2);
    await act(async () => {
      keyEv = dispatchWindowKey(doc, 'S', { ctrlKey: true, shiftKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(getState().file?.name).toBe('acme-dc-v2');
    expect(coloNamesOnDisk(acmeDcV2)).toEqual(['C01', 'C02', 'C03', 'C04']);

    const v2Layout = JSON.parse(acmeDcV2.readTextSync(layoutPath)!) as { colos: { id: string; name: string }[] };
    acmeDcV2.seedFile(layoutPath, `${JSON.stringify({ ...v2Layout, colos: v2Layout.colos.slice(0, 2) }, null, 2)}\n`, 50_000);
    await act(async () => {
      keyEv = dispatchWindowKey(doc, 'r', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(getState().project.layouts[0]?.colos.map((c) => c.name)).toEqual(['C01', 'C02']);

    const otherDc = new FakeFsDirectoryHandle('other-dc', {
      [PROJECT_FOLDER_ENTRY]: acmeDc.readTextSync(PROJECT_FOLDER_ENTRY)!.replace('Untitled project', 'Other DC'),
      [layoutPath]: acmeDc.readTextSync(layoutPath)!,
    });
    env.setNextDirectory(otherDc);
    await act(async () => {
      keyEv = dispatchWindowKey(doc, 'o', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(getState().file?.name).toBe('other-dc');
    expect(getState().project.name).toBe('Other DC');
    expect(getState().project.layouts[0]?.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C05 on other-dc');
    });
    otherDc.seedFile(layoutPath, acmeDcV2.readTextSync(layoutPath)!, 90_000);

    await act(async () => {
      keyEv = dispatchWindowKey(doc, 's', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    const conflictDialog = container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0]!;
    expect(conflictDialog).toBeDefined();
    expect(conflictDialog.closest('[hidden]')).toBeNull();

    act(() => {
      dispatchWindowKey(doc, 'Escape');
    });
    expect(container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    otherDc.seedFile('devices/broken.json', '{ invalid json', 95_000);
    await act(async () => {
      keyEv = dispatchWindowKey(doc, 'r', { ctrlKey: true });
    });
    const problemsDialog = container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')[0]!;
    expect(problemsDialog).toBeDefined();
    expect(problemsDialog.closest('[hidden]')).toBeNull();

    act(() => {
      dispatchWindowKey(doc, 'Escape');
    });
    expect(container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      dispatchWindowKey(doc, 'Escape');
    });
    expect(useMaximize.getState().maximized).toBe(false);
    });
  });

  it('lets Ctrl+R fall through to page reload when unbound while keeping beforeunload active for unsaved maximized edits', async () => {
    await withMountedApp(async (env) => {
    const { doc, container, getState } = env;

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === 'DC Layout', 'DC Layout tab');
    });
    act(() => {
      clickVisible(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New layout',
      );
    });
    act(() => {
      clickVisible(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize');
    });

    expect(useMaximize.getState().maximized).toBe(true);
    expect(getState().file).toBeUndefined();
    expect(dispatchWindowKey(doc, 'r', { ctrlKey: true }).defaultPrevented).toBe(false);

    const beforeUnload = dispatchBeforeUnload(doc);
    expect(beforeUnload.defaultPrevented).toBe(true);
    expect(beforeUnload.returnValue).toBe('');
    });
  });

  it('preserves Ctrl+S, beforeunload, and GenerateLayoutDialog Escape precedence while maximized in Topo Builder', async () => {
    await withMountedApp(async (env) => {
    const { doc, container, getState } = env;

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === 'Topo Builder', 'Topo Builder tab');
    });
    act(() => {
      clickVisible(
        container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New topology',
      );
    });

    const fabricDir = new FakeFsDirectoryHandle('fabric-lab');
    env.setNextDirectory(fabricDir);
    await act(async () => {
      clickVisible(container, (el) => el.textContent.trim() === 'Save', 'Save fabric-lab');
    });
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(false);

    act(() => {
      clickVisible(container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize topo');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickVisible(container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout');
    });
    expect(container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(1);

    act(() => {
      dispatchWindowKey(doc, 'Escape');
    });
    expect(container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickVisible(
        container,
        (el) => el.closest('.canvas-toolbar') !== null && el.textContent.trim() === '+ New',
        '+ New on topo.canvas.toolbar',
      );
    });
    act(() => {
      container
        .queryAll((el) => el.getAttribute('role') === 'menuitem' && el.textContent.startsWith('Device set group'))[0]!
        .dispatch('click');
    });

    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(true);
    fabricDir.writeEvents.length = 0;

    const topoId = getState().project.topologies[0]!.id;
    await act(async () => {
      expect(dispatchWindowKey(doc, 's', { ctrlKey: true }).defaultPrevented).toBe(true);
    });
    expect(fabricDir.writeEvents.map((w) => w.path)).toEqual([`topologies/${topoId}.yaml`]);
    expect(dispatchBeforeUnload(doc).defaultPrevented).toBe(false);
    });
  });
});
