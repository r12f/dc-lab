import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from '../app/top-bar';
import { newDesign } from '../domain/design/factory';
import { newDevice } from '../domain/device/factory';
import { DEVICE_TEMPLATES } from '../domain/device/templates';
import { DEVICE_SCHEMA } from '../domain/device/types';
import { genericVariantId, type ItemVariant } from '../domain/items/types';
import { effectiveCatalogProperties } from '../domain/items/variants';
import { newLayout, newRow, withColo } from '../domain/layout/factory';
import {
  loadProjectFolder,
  newProjectFolder,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_SCHEMA,
  projectToFolder,
} from '../domain/project/folder';
import { serializeDevice, serializeProject } from '../domain/project/serializer';
import { emptyProject } from '../domain/project/types';
import { newPropertyDef } from '../domain/properties/properties';
import { newRack } from '../domain/rack/types';
import { DevicesModule } from '../features/devices/devices-module';
import { RacksModule } from '../features/racks/racks-module';
import { SAVE_FOLDER_UNSUPPORTED_TOOLTIP } from '../io/fallback-gateway';
import { adaptDirectoryHandle } from '../io/fs-access-gateway';
import { setCanWriteBackOverride } from '../io/gateway';
import { selectItemSource } from '../state/file-slice';
import { useAppStore } from '../state/store';
import { library } from '../test/builders';
import { installFakeDom, restoreFakeDomGlobals, type FakeElement } from '../test/dom';
import { loadExampleProject } from '../test/examples';
import { clickButton, drainReactScheduler, findButtonByText } from '../test/ui';

function clickBtn(scope: FakeElement, label: string): void {
  const btn = findButtonByText(scope, label);
  expect(btn, `Expected button "${label}"`).toBeDefined();
  btn!.click();
}

function jsonText(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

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
  readonly operations: { kind: 'write' | 'remove'; path: string }[];
  private readonly dirs = new Map<string, FakeFsDirectoryHandle>();
  private readonly files = new Map<string, FakeFsFileHandle>();
  private readonly prefix: string;
  private readonly nextTimestamp: () => number;
  private readonly failWritePaths: Set<string>;

  constructor(
    name: string,
    initialFiles: Record<string, string | { text: string; lastModified: number }> = {},
    clockStart = 1000,
    shared?: {
      prefix: string;
      writeEvents: { path: string; text: string; lastModified: number }[];
      operations: { kind: 'write' | 'remove'; path: string }[];
      failWritePaths: Set<string>;
      nextTimestamp: () => number;
    },
  ) {
    this.name = name;
    if (shared) {
      this.prefix = shared.prefix;
      this.writeEvents = shared.writeEvents;
      this.operations = shared.operations;
      this.failWritePaths = shared.failWritePaths;
      this.nextTimestamp = shared.nextTimestamp;
    } else {
      let clock = clockStart;
      this.prefix = '';
      this.writeEvents = [];
      this.operations = [];
      this.failWritePaths = new Set<string>();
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

  failWritesFor(relPath: string): void {
    this.failWritePaths.add(relPath);
  }

  clearFailWrites(): void {
    this.failWritePaths.clear();
  }

  seedFile(relPath: string, text: string, lastModified = this.nextTimestamp()): void {
    const parts = relPath.split('/').filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks directory path from root
    let cur: FakeFsDirectoryHandle = this;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      let child = cur.dirs.get(seg);
      if (!child) {
        const childPrefix = cur.prefix ? `${cur.prefix}/${seg}` : seg;
        child = new FakeFsDirectoryHandle(seg, {}, 0, {
          prefix: childPrefix,
          writeEvents: this.writeEvents,
          operations: this.operations,
          failWritePaths: this.failWritePaths,
          nextTimestamp: this.nextTimestamp,
        });
        cur.dirs.set(seg, child);
      }
      cur = child;
    }
    const fileName = parts[parts.length - 1]!;
    const fullPath = cur.prefix ? `${cur.prefix}/${fileName}` : fileName;
    const existing = cur.files.get(fileName);
    if (existing) {
      existing.setExternal(text, lastModified);
    } else {
      cur.files.set(
        fileName,
        new FakeFsFileHandle(fileName, text, lastModified, this.nextTimestamp, (writtenText, mtime) => {
          this.writeEvents.push({ path: fullPath, text: writtenText, lastModified: mtime });
          this.operations.push({ kind: 'write', path: fullPath });
        }),
      );
    }
  }

  readTextSync(relPath: string): string | undefined {
    const parts = relPath.split('/').filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks directory path from root
    let cur: FakeFsDirectoryHandle | undefined = this;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur?.dirs.get(parts[i]!);
    }
    return cur?.files.get(parts[parts.length - 1]!)?.peekText();
  }

  snapshotFiles(): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (dir: FakeFsDirectoryHandle, pfx: string) => {
      for (const [fname, fh] of dir.files.entries()) {
        out[pfx ? `${pfx}/${fname}` : fname] = fh.peekText();
      }
      for (const [dname, dh] of dir.dirs.entries()) {
        walk(dh, pfx ? `${pfx}/${dname}` : dname);
      }
    };
    walk(this, '');
    return out;
  }

  hasDirectory(relPath: string): boolean {
    const parts = relPath.split('/').filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks directory path from root
    let cur: FakeFsDirectoryHandle | undefined = this;
    for (const seg of parts) {
      cur = cur?.dirs.get(seg);
    }
    return cur !== undefined;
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

  async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions): Promise<FileSystemDirectoryHandle> {
    let child = this.dirs.get(name);
    if (!child) {
      if (!options?.create) throw notFoundError(`Directory not found: ${name}`);
      const childPrefix = this.prefix ? `${this.prefix}/${name}` : name;
      child = new FakeFsDirectoryHandle(name, {}, 0, {
        prefix: childPrefix,
        writeEvents: this.writeEvents,
        operations: this.operations,
        failWritePaths: this.failWritePaths,
        nextTimestamp: this.nextTimestamp,
      });
      this.dirs.set(name, child);
    }
    return child.asHandle();
  }

  async getFileHandle(name: string, options?: FileSystemGetFileOptions): Promise<FileSystemFileHandle> {
    const fullPath = this.prefix ? `${this.prefix}/${name}` : name;
    if (options?.create && this.failWritePaths.has(fullPath)) {
      throw new Error(`Simulated write failure: ${fullPath}`);
    }
    let fh = this.files.get(name);
    if (!fh) {
      if (!options?.create) throw notFoundError(`File not found: ${name}`);
      fh = new FakeFsFileHandle(name, '', this.nextTimestamp(), this.nextTimestamp, (writtenText, mtime) => {
        this.writeEvents.push({ path: fullPath, text: writtenText, lastModified: mtime });
        this.operations.push({ kind: 'write', path: fullPath });
      });
      this.files.set(name, fh);
    }
    return fh as unknown as FileSystemFileHandle;
  }

  async removeEntry(name: string, options?: FileSystemRemoveOptions): Promise<void> {
    const fullPath = this.prefix ? `${this.prefix}/${name}` : name;
    if (this.files.has(name)) {
      this.files.delete(name);
      this.operations.push({ kind: 'remove', path: fullPath });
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
      this.operations.push({ kind: 'remove', path: fullPath });
      return;
    }
    throw notFoundError(`Entry not found: ${name}`);
  }
}

function createFakeIndexedDb(): IDBFactory {
  const stores = new Map<string, Map<string, unknown>>();
  return {
    open() {
      const req: Record<string, unknown> = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      const dbObj = {
        createObjectStore(storeName: string) {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
          return {};
        },
        transaction(storeName: string) {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
          const map = stores.get(storeName)!;
          const tx: Record<string, unknown> = {
            oncomplete: null,
            onerror: null,
            objectStore() {
              return {
                get(key: string) {
                  const getReq: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    getReq.result = map.get(key);
                    (getReq.onsuccess as (() => void) | null)?.();
                  });
                  return getReq;
                },
                put(value: unknown, key: string) {
                  map.set(key, value);
                  queueMicrotask(() => {
                    (tx.oncomplete as (() => void) | null)?.();
                  });
                  return {};
                },
              };
            },
          };
          return tx;
        },
      };
      req.result = dbObj;
      queueMicrotask(() => {
        (req.onupgradeneeded as (() => void) | null)?.();
        (req.onsuccess as (() => void) | null)?.();
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

let activeUnmount: (() => void) | null = null;

async function setupBrowserEnv(
  element: React.ReactElement,
  opts: { chromium: boolean } = { chromium: true },
) {
  const { doc, container } = installFakeDom();
  const g = globalThis as Record<string, unknown>;
  const alerts: string[] = [];
  const confirms: string[] = [];
  let confirmResult = true;
  const pickerCalls: { options?: { mode?: string } }[] = [];
  let nextDirHandle: FakeFsDirectoryHandle | undefined;
  let nextOpenFileHandle: FakeFsFileHandle | undefined;

  if (opts.chromium) {
    doc.defaultView.showDirectoryPicker = async (options?: { mode?: string }) => {
      pickerCalls.push({ options });
      if (!nextDirHandle) {
        const abort = new Error('User aborted');
        abort.name = 'AbortError';
        throw abort;
      }
      return nextDirHandle.asHandle();
    };
    doc.defaultView.showOpenFilePicker = async () => {
      if (!nextOpenFileHandle) return [];
      return [nextOpenFileHandle as unknown as FileSystemFileHandle];
    };
    doc.defaultView.showSaveFilePicker = async () => {
      throw new Error('Unexpected showSaveFilePicker call');
    };
    g.indexedDB = createFakeIndexedDb();
  } else {
    delete g.indexedDB;
  }

  g.alert = (msg: string) => {
    alerts.push(String(msg));
  };
  doc.defaultView.alert = g.alert;
  g.confirm = (msg: string) => {
    confirms.push(String(msg));
    return confirmResult;
  };
  doc.defaultView.confirm = g.confirm;

  const { createRoot } = await import('react-dom/client');
  const root = createRoot(container as unknown as Element);
  act(() => {
    root.render(element);
  });
  activeUnmount = () => {
    act(() => {
      root.unmount();
    });
  };

  return {
    container,
    doc,
    alerts,
    confirms,
    pickerCalls,
    setConfirmResult: (v: boolean) => {
      confirmResult = v;
    },
    setNextDirectory: (d: FakeFsDirectoryHandle | undefined) => {
      nextDirHandle = d;
    },
    setNextOpenFile: (name: string, text: string) => {
      let ts = 5000;
      nextOpenFileHandle = new FakeFsFileHandle(name, text, ts, () => {
        ts += 10;
        return ts;
      });
      return nextOpenFileHandle;
    },
  };
}

function resetStore(): void {
  const { project, folder } = newProjectFolder();
  useAppStore.getState().setProject(project);
  useAppStore.getState().bindFile(undefined, useAppStore.getState().project, folder, undefined);
}

afterEach(async () => {
  activeUnmount?.();
  activeUnmount = null;
  await drainReactScheduler();
  setCanWriteBackOverride(undefined);
  vi.restoreAllMocks();
  resetStore();
  restoreFakeDomGlobals();
});

function buildMultiFileFolder(name = 'campus-pod'): FakeFsDirectoryHandle {
  const sw1 = { ...newDevice('spine-sw-1'), name: 'Spine Switch 1' };
  const sw2 = { ...newDevice('leaf-sw-1'), name: 'Leaf Switch 1' };
  const srv1 = { ...newDevice('gpu-node-1'), name: 'GPU Node 1' };
  const { folder: base } = newProjectFolder('Campus Pod');
  const stripSchema = (o: Record<string, unknown>) => {
    const { schema: _s, ...rest } = o;
    void _s;
    return rest;
  };
  return new FakeFsDirectoryHandle(name, {
    [PROJECT_FOLDER_ENTRY]: jsonText(base.manifest),
    'devices/default.json': jsonText({ schema: DEVICE_SCHEMA, items: [stripSchema(sw1 as unknown as Record<string, unknown>)] }),
    'devices/leaf-switches.json': jsonText({ schema: DEVICE_SCHEMA, items: [stripSchema(sw2 as unknown as Record<string, unknown>)] }),
    'devices/servers.json': jsonText({ schema: DEVICE_SCHEMA, items: [stripSchema(srv1 as unknown as Record<string, unknown>)] }),
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.git/config': '[core]\n\trepositoryformatversion = 0\n',
  });
}

describe('shell.topbar.project, shell.topbar.open-menu & shell.topbar.conflict-dialog browser folder workflows', () => {
  it('opens a folder via showDirectoryPicker({ mode: "readwrite" }), writes nothing on unedited Save, and writes only the 1 edited file on Save', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    const dir = buildMultiFileFolder('campus-pod');
    env.setNextDirectory(dir);

    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(env.pickerCalls).toEqual([{ options: { mode: 'readwrite' } }]);
    expect(useAppStore.getState().project.name).toBe('Campus Pod');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['spine-sw-1', 'leaf-sw-1', 'gpu-node-1']);
    expect(env.container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent).toBe('campus-pod');
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(dir.writeEvents).toEqual([]);

    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Leaf Switch 1 (Updated)' }));
    });
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(1);

    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);
    expect(
      (JSON.parse(dir.readTextSync('devices/leaf-switches.json')!) as { schema: string; items: unknown[] }).items,
    ).toEqual([expect.objectContaining({ id: 'leaf-sw-1', name: 'Leaf Switch 1 (Updated)' })]);
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    dir.writeEvents.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(dir.writeEvents).toEqual([]);
  });

  it('triggers the conflict dialog when a target file changed on disk and writes nothing until Overwrite (and supports Cancel + Reload)', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    const dir = buildMultiFileFolder('campus-pod');
    env.setNextDirectory(dir);

    await act(async () => {
      clickBtn(env.container, 'Open');
    });

    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'In-App Leaf Edit' }));
    });
    const { schema: _extS, ...externalLeafNoSchema } = { ...newDevice('leaf-sw-1'), name: 'External Disk Leaf Edit' };
    void _extS;
    dir.seedFile('devices/leaf-switches.json', jsonText({ schema: DEVICE_SCHEMA, items: [externalLeafNoSchema] }), 99_000);

    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(dir.writeEvents).toEqual([]);
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0]?.textContent).toBe(
      'Files changed on disk',
    );
    expect(env.container.textContent).toContain('devices/leaf-switches.json');
    expect(env.container.textContent).not.toContain('devices/servers.json');

    clickButton(env.container, 'Cancel');
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents).toEqual([]);
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('In-App Leaf Edit');

    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);
    await act(async () => {
      clickBtn(env.container, 'Overwrite');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);
    expect((JSON.parse(dir.readTextSync('devices/leaf-switches.json')!) as { items: { name: string }[] }).items[0]!.name).toBe(
      'In-App Leaf Edit',
    );

    dir.writeEvents.length = 0;
    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Second Clean Save' }));
    });
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);

    dir.writeEvents.length = 0;
    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Unsaved Local' }));
    });
    const { schema: _addS, ...addedExternalNoSchema } = { ...newDevice('added-outside'), name: 'Added Outside App' };
    void _addS;
    dir.seedFile('devices/leaf-switches.json', jsonText({ schema: DEVICE_SCHEMA, items: [externalLeafNoSchema] }), 120_000);
    dir.seedFile('devices/added.json', jsonText({ schema: DEVICE_SCHEMA, items: [addedExternalNoSchema] }), 120_010);

    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);
    await act(async () => {
      clickBtn(env.container, 'Reload');
    });
    expect(env.confirms).toEqual([]);
    expect(dir.writeEvents).toEqual([]);
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('External Disk Leaf Edit');
    expect(useAppStore.getState().project.devices.some((d) => d.id === 'added-outside')).toBe(true);
  });

  it('reports an error when opening a folder without main.dclab.json and shows one load-problems dialog while opening valid items', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    env.setNextDirectory(buildMultiFileFolder('valid-pod'));
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(useAppStore.getState().project.name).toBe('Campus Pod');

    env.setNextDirectory(new FakeFsDirectoryHandle('downloads', { 'notes.txt': 'hello' }));
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(env.alerts).toHaveLength(1);
    expect(env.alerts[0]).toContain(PROJECT_FOLDER_ENTRY);
    expect(useAppStore.getState().project.name).toBe('Campus Pod');
    expect(useAppStore.getState().file?.name).toBe('valid-pod');

    const { folder: base } = newProjectFolder('Partial Cluster');
    const { schema: _gS, ...goodDevNoSchema } = { ...newDevice('good-sw'), name: 'Good Switch' };
    void _gS;
    env.setNextDirectory(
      new FakeFsDirectoryHandle('partial-cluster', {
        [PROJECT_FOLDER_ENTRY]: jsonText(base.manifest),
        'devices/good.json': jsonText({ schema: DEVICE_SCHEMA, items: [goodDevNoSchema] }),
        'devices/broken.json': '{ invalid json',
        'devices/dup.json': jsonText({ schema: DEVICE_SCHEMA, items: [goodDevNoSchema] }),
      }),
    );
    await act(async () => {
      clickBtn(env.container, 'Open');
    });

    expect(useAppStore.getState().project.name).toBe('Partial Cluster');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['good-sw']);
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')[0]?.textContent).toBe(
      'Project load problems',
    );
    expect(env.container.textContent).toContain('devices/broken.json');
    expect(env.container.textContent).toContain('devices/dup.json');
    expect(env.container.textContent).toContain('Duplicate id "good-sw"');

    clickButton(env.container, 'OK');
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
  });

  it('preserves the open project and never binds an empty manifest when Open, Recent, or Reload encounters invalid main.dclab.json', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    const acmeSwitch = { ...newDevice('acme-leaf-sw'), schema: DEVICE_SCHEMA, name: 'Acme Leaf Switch' };
    const validManifestText = jsonText({
      schema: PROJECT_FOLDER_SCHEMA,
      name: 'Acme Cluster',
      propertyDefs: [],
      builtinProperties: {},
      builtinProfiles: {},
      devices: [
        { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
        { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
      ],
    });
    const brokenTrailingCommaManifest = validManifestText.replace('"name": "Acme Cluster",', '"name": "Acme Cluster",,');
    const acmeDir = new FakeFsDirectoryHandle('acme-cluster', {
      [PROJECT_FOLDER_ENTRY_JSON]: brokenTrailingCommaManifest,
      'devices/default.json': jsonText([acmeSwitch]),
    });
    env.setNextDirectory(acmeDir);

    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(useAppStore.getState().file).toBeUndefined();
    expect(env.container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent).toBe('unsaved');
    expect(env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]?.disabled).toBe(true);
    expect(env.container.textContent).toContain('"acme-cluster" could not be loaded because main.dclab.json is invalid.');
    expect(env.container.textContent).toContain('The current project was kept unchanged.');
    expect(env.container.textContent).toContain('main.dclab.json: invalid JSON');
    clickButton(env.container, 'OK');
    expect(acmeDir.writeEvents).toEqual([]);

    acmeDir.seedFile(PROJECT_FOLDER_ENTRY_JSON, validManifestText, 2000);
    env.setNextDirectory(acmeDir);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(useAppStore.getState().project.name).toBe('Acme Cluster');
    expect(useAppStore.getState().file?.name).toBe('acme-cluster');

    const brokenManifestCases = [
      { label: 'trailing comma JSON error', text: brokenTrailingCommaManifest, match: 'invalid JSON' },
      { label: 'non-object root', text: '[]\n', match: 'expected an object' },
      {
        label: 'wrong root schema',
        text: jsonText({ schema: 'dc-lab/project@1', name: 'Acme Cluster' }),
        match: 'expected schema "dc-lab/project@2"',
      },
      {
        label: 'non-array section',
        text: jsonText({ schema: PROJECT_FOLDER_SCHEMA, name: 'Acme Cluster', devices: 'devices/*.json' }),
        match: 'section "devices" must be an array',
      },
      {
        label: 'invalid glob in section',
        text: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Acme Cluster',
          devices: [{ schema: DEVICE_SCHEMA, path: '../devices/*.json' }],
        }),
        match: 'invalid glob "../devices/*.json"',
      },
      {
        label: 'unknown manifest section',
        text: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Acme Cluster',
          device: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
        }),
        match: 'unknown section "device"',
      },
    ];

    let externalClock = 10_000;
    for (const c of brokenManifestCases) {
      externalClock += 100;
      acmeDir.seedFile(PROJECT_FOLDER_ENTRY_JSON, c.text, externalClock);
      const reloadBtn = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!;
      expect(reloadBtn.disabled).toBe(false);
      await act(async () => {
        reloadBtn.dispatch('click');
      });
      expect(useAppStore.getState().project.name, c.label).toBe('Acme Cluster');
      expect(useAppStore.getState().file?.name, c.label).toBe('acme-cluster');
      expect(env.container.textContent, c.label).toContain(c.match);
      clickButton(env.container, 'OK');
    }

    acmeDir.seedFile(PROJECT_FOLDER_ENTRY_JSON, brokenTrailingCommaManifest, 50_000);
    acmeDir.writeEvents.length = 0;
    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!.dispatch('click');
    });
    clickButton(env.container, 'OK');
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(acmeDir.writeEvents).toEqual([]);

    act(() => {
      useAppStore.getState().renameProject('Acme Cluster Restored');
    });
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(acmeDir.writeEvents).toEqual([]);
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0]?.textContent).toBe(
      'Files changed on disk',
    );
    clickButton(env.container, 'Cancel');

    env.setNextDirectory(new FakeFsDirectoryHandle('other-broken', { [PROJECT_FOLDER_ENTRY_JSON]: '{ broken' }));
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(useAppStore.getState().project.name).toBe('Acme Cluster Restored');
    expect(useAppStore.getState().file?.name).toBe('acme-cluster');
    clickButton(env.container, 'OK');

    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!.dispatch('click');
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    const recentItems = env.container.queryAll((el) => el.classList.contains('dropdown-item'));
    expect(recentItems.some((el) => el.textContent.includes('other-broken'))).toBe(false);
    const acmeRecentItem = recentItems.find((el) => el.textContent.includes('acme-cluster/'));
    expect(acmeRecentItem).toBeDefined();
    await act(async () => {
      acmeRecentItem!.dispatch('click');
    });
    expect(useAppStore.getState().project.name).toBe('Acme Cluster Restored');
    expect(env.container.textContent).toContain('"acme-cluster" could not be loaded because main.dclab.json is invalid.');
    clickButton(env.container, 'OK');
  });

  it('asks before overwriting on Save As into an existing folder and cleans prior project files on overwrite', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    env.setNextDirectory(buildMultiFileFolder('source-pod'));
    await act(async () => {
      clickBtn(env.container, 'Open');
    });

    const existingTarget = new FakeFsDirectoryHandle('existing-target', {
      [PROJECT_FOLDER_ENTRY]: jsonText({ schema: PROJECT_FOLDER_SCHEMA, name: 'Old Target' }),
    });
    existingTarget.writeEvents.length = 0;
    env.setNextDirectory(existingTarget);

    env.setConfirmResult(false);
    await act(async () => {
      clickBtn(env.container, 'Save As');
    });
    expect(env.confirms).toHaveLength(1);
    expect(env.confirms[0]).toContain(PROJECT_FOLDER_ENTRY);
    expect(existingTarget.writeEvents).toEqual([]);
    expect(useAppStore.getState().file?.name).toBe('source-pod');

    env.setConfirmResult(true);
    await act(async () => {
      clickBtn(env.container, 'Save As');
    });
    expect(existingTarget.writeEvents.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY,
      'devices/default.json',
      'devices/leaf-switches.json',
      'devices/servers.json',
    ]);
    expect(useAppStore.getState().file?.name).toBe('existing-target');

    act(() => {
      clickBtn(env.container, 'New');
      useAppStore.getState().renameProject('Cluster V1');
      useAppStore.getState().upsert('devices', { ...newDevice('new-switch'), name: 'Acme Spine Switch' });
    });
    const clusterDraft = new FakeFsDirectoryHandle('cluster-draft', {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'README.md': '# Draft Repo\n',
      'custom-hw/notes.txt': 'keep non-project file\n',
    });
    env.setNextDirectory(clusterDraft);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });

    const oldManifest = JSON.parse(clusterDraft.readTextSync(PROJECT_FOLDER_ENTRY)!) as Record<string, unknown>;
    clusterDraft.seedFile(
      PROJECT_FOLDER_ENTRY,
      jsonText({
        ...oldManifest,
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
          { schema: DEVICE_SCHEMA, path: 'custom-hw/switches/*.json' },
        ],
      }),
    );
    clusterDraft.seedFile(
      'custom-hw/switches/extra.json',
      jsonText({ schema: DEVICE_SCHEMA, items: [{ ...newDevice('extra-switch'), name: 'Extra Switch' }] }),
    );

    act(() => {
      clickBtn(env.container, 'New');
      useAppStore.getState().renameProject('Cluster V2');
    });
    env.setNextDirectory(clusterDraft);
    env.setConfirmResult(false);
    await act(async () => {
      clickBtn(env.container, 'Save As');
    });
    expect(clusterDraft.readTextSync('devices/default.json')).toBeDefined();

    env.setConfirmResult(true);
    await act(async () => {
      clickBtn(env.container, 'Save As');
    });
    expect(Object.keys(clusterDraft.snapshotFiles()).sort()).toEqual([
      '.git/HEAD',
      'README.md',
      'custom-hw/notes.txt',
      PROJECT_FOLDER_ENTRY,
    ]);
    expect(clusterDraft.hasDirectory('devices')).toBe(false);
    expect(clusterDraft.hasDirectory('custom-hw/switches')).toBe(false);
    expect(clusterDraft.hasDirectory('custom-hw')).toBe(true);

    clusterDraft.writeEvents.length = 0;
    act(() => {
      useAppStore.getState().upsert('devices', { ...newDevice('new-server'), category: 'server', name: 'Compute Server V2' });
    });
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(clusterDraft.writeEvents.map((w) => w.path)).toEqual(['devices/default.json']);

    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!.dispatch('click');
    });
    expect(useAppStore.getState().project.name).toBe('Cluster V2');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['new-server']);
  });

  it('cleans prior project data files when saving an unbound file over a leftover directory', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    env.setNextOpenFile('standalone-sw.json', jsonText({ ...newDevice('standalone-sw'), schema: DEVICE_SCHEMA, name: 'Standalone' }));

    act(() => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!.dispatch('click');
    });
    await act(async () => {
      env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!.dispatch('click');
    });
    expect(useAppStore.getState().folder).toBeUndefined();

    const leftoverDir = new FakeFsDirectoryHandle('leftover-dir', {
      'racks/default.json': '[{"schema":"dc-lab/rack-design@1","id":"stale-rack"}]\n',
    });
    env.setNextDirectory(leftoverDir);
    env.setConfirmResult(false);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.confirms).toHaveLength(1);
    expect(leftoverDir.readTextSync('racks/default.json')).toBeDefined();

    env.setConfirmResult(true);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(Object.keys(leftoverDir.snapshotFiles()).sort()).toEqual(['devices/default.json', PROJECT_FOLDER_ENTRY]);
    expect(leftoverDir.hasDirectory('racks')).toBe(false);
  });

  it('opens legacy project@1 of the rail example via Open file…, converts on Save, reloads deep-equal, and tracks Recent entries', async () => {
    const railLegacyRaw = serializeProject(await loadExampleProject());
    const env = await setupBrowserEnv(<TopBar />);
    env.setNextOpenFile('rail-32plane-512su-8x100g.dclab.json', railLegacyRaw);

    act(() => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!.dispatch('click');
    });
    await act(async () => {
      env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!.dispatch('click');
    });

    const openedLegacyProject = useAppStore.getState().project;
    expect(useAppStore.getState().file).toBeUndefined();
    expect(useAppStore.getState().folder).toBeUndefined();
    expect(openedLegacyProject.topologies.length).toBeGreaterThan(0);

    const convertedFolder = new FakeFsDirectoryHandle('rail-converted');
    env.setNextDirectory(convertedFolder);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(useAppStore.getState().file?.name).toBe('rail-converted');
    expect(convertedFolder.writeEvents.some((w) => w.path === PROJECT_FOLDER_ENTRY)).toBe(true);
    expect(convertedFolder.writeEvents.some((w) => w.path === 'devices/default.json')).toBe(true);
    expect(convertedFolder.writeEvents.some((w) => w.path === 'topologies/rail-32plane-512su-8x100g.yaml')).toBe(true);

    const reloaded = await loadProjectFolder(adaptDirectoryHandle(convertedFolder.asHandle()));
    expect(reloaded.problems).toEqual([]);
    const byId = <T extends { id: string }>(xs: readonly T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
    expect({ ...reloaded.project, rackDesigns: byId(reloaded.project.rackDesigns) }).toEqual({
      ...openedLegacyProject,
      rackDesigns: byId(openedLegacyProject.rackDesigns),
    });

    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!.dispatch('click');
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    const menuItems = env.container.queryAll((el) => el.classList.contains('dropdown-item')).map((el) => el.textContent);
    expect(menuItems.some((t) => t.includes('rail-converted/'))).toBe(true);
    expect(menuItems.some((t) => t.includes('rail-32plane-512su-8x100g.dclab.json'))).toBe(true);
  });

  it('starts New from newProjectFolder, re-evaluates globs on Reload, and keeps renamed item IDs in their original file', async () => {
    const env = await setupBrowserEnv(<TopBar />);

    act(() => {
      clickBtn(env.container, 'New');
      useAppStore.getState().upsert('devices', newDevice('first-dev'));
    });
    expect(useAppStore.getState().file).toBeUndefined();
    expect(useAppStore.getState().folder?.manifest.schema).toBe(PROJECT_FOLDER_SCHEMA);

    const newTarget = new FakeFsDirectoryHandle('fresh-project');
    env.setNextDirectory(newTarget);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(newTarget.writeEvents.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY, 'devices/default.json']);
    expect(useAppStore.getState().file?.name).toBe('fresh-project');

    const multiDir = buildMultiFileFolder('rename-pod');
    env.setNextDirectory(multiDir);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });

    act(() => {
      useAppStore.getState().renameItem('devices', 'leaf-sw-1', 'leaf-sw-renamed');
    });
    expect(useAppStore.getState().folder?.itemFiles.devices['leaf-sw-renamed']).toBe('devices/leaf-switches.json');
    act(() => {
      useAppStore.getState().undo();
    });
    expect(useAppStore.getState().folder?.itemFiles.devices['leaf-sw-1']).toBe('devices/leaf-switches.json');
    act(() => {
      useAppStore.getState().redo();
    });
    expect(useAppStore.getState().folder?.itemFiles.devices['leaf-sw-renamed']).toBe('devices/leaf-switches.json');

    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(multiDir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);

    const { schema: _hS, ...hotAddedNoSchema } = { ...newDevice('hot-added-tor'), name: 'Hot Added ToR' };
    void _hS;
    multiDir.seedFile('devices/tor-extra.json', jsonText({ schema: DEVICE_SCHEMA, items: [hotAddedNoSchema] }), 88_000);
    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!.dispatch('click');
    });
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toContain('hot-added-tor');
  });

  it('renders Save and Save As disabled with tooltip in Firefox/Safari fallback and opens folders read-only via webkitdirectory', async () => {
    const ssrHtml = renderToStaticMarkup(<TopBar />);
    expect(ssrHtml).toMatch(
      new RegExp(`<button[^>]*disabled=""[^>]*title="${SAVE_FOLDER_UNSUPPORTED_TOOLTIP}"[^>]*>Save</button>`),
    );
    expect(ssrHtml).toMatch(
      new RegExp(`<button[^>]*disabled=""[^>]*title="${SAVE_FOLDER_UNSUPPORTED_TOOLTIP}"[^>]*>Save As</button>`),
    );

    const env = await setupBrowserEnv(<TopBar />, { chromium: false });
    const { folder: base } = newProjectFolder('Firefox Readonly Cluster');
    const { schema: _ffS, ...ffDevNoSchema } = { ...newDevice('ff-switch'), name: 'Firefox Switch' };
    void _ffS;

    let sawWebkitDirectory = false;
    env.doc.onInputClick = (input) => {
      if (input.tagName === 'INPUT' && input.type === 'file' && input.webkitdirectory) {
        sawWebkitDirectory = true;
        input.files = [
          {
            name: PROJECT_FOLDER_ENTRY,
            webkitRelativePath: `ff-folder/${PROJECT_FOLDER_ENTRY}`,
            lastModified: 1000,
            text: async () => jsonText(base.manifest),
          } as unknown as File,
          {
            name: 'default.json',
            webkitRelativePath: 'ff-folder/devices/default.json',
            lastModified: 1010,
            text: async () => jsonText({ schema: DEVICE_SCHEMA, items: [ffDevNoSchema] }),
          } as unknown as File,
        ];
        (input.onchange as (() => void) | null)?.();
      }
    };

    const saveBtn = env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save')[0]!;
    const saveAsBtn = env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save As')[0]!;
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.getAttribute('title')).toBe(SAVE_FOLDER_UNSUPPORTED_TOOLTIP);
    expect(saveAsBtn.disabled).toBe(true);

    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(sawWebkitDirectory).toBe(true);
    expect(useAppStore.getState().project.name).toBe('Firefox Readonly Cluster');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['ff-switch']);
    expect(env.container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent).toBe('ff-folder');
    expect(env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]?.disabled).toBe(true);
  });

  it('reloads standalone exported device JSON in devices/, restores vendor Items and custom properties, and shows clean Generic Source lines', async () => {
    const sw = { ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'), name: 'Acme Leaf Switch' };
    const leadTimeDef = { ...newPropertyDef('property-1', 'Lead time', ['device', 'rack', 'optic', 'cable']), showInBom: true };
    const sourceVariants: ItemVariant[] = [
      {
        id: genericVariantId('new-switch'),
        name: 'Generic Acme Leaf Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Acme Leaf Switch',
        properties: { 'property-1': '6 weeks' },
      },
      {
        id: 'new-switch-item',
        name: 'Acme SW-800',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Acme',
        model: 'SW-800',
        specs: { typicalW: 950, maxW: 1100 },
        properties: { 'property-1': '4 weeks' },
      },
    ];
    const sourceProject = { ...emptyProject('Source Catalog'), devices: [sw], propertyDefs: [leadTimeDef], variants: sourceVariants };
    const sourceLib = library(sourceProject);
    const exportedDeviceJson = `${serializeDevice(sw, effectiveCatalogProperties(sourceLib.variants, sw.id), sourceProject.propertyDefs, sourceLib.variants.of(sw.id))}\n`;

    const env = await setupBrowserEnv(
      <>
        <TopBar />
        <DevicesModule />
        <RacksModule />
      </>,
    );

    const targetDir = new FakeFsDirectoryHandle('target-cluster', {
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Target Cluster',
        propertyDefs: [],
        builtinProperties: {},
        builtinProfiles: {},
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
        ],
        items: [
          { schema: 'dc-lab/item@1', path: 'items/default.json' },
          { schema: 'dc-lab/item@1', path: 'items/*.json' },
        ],
      }),
    });
    env.setNextDirectory(targetDir);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });

    targetDir.seedFile('devices/new-switch.json', exportedDeviceJson, 25_000);
    const reloadBtn = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!;
    await act(async () => {
      reloadBtn.dispatch('click');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);

    act(() => {
      useAppStore.getState().select('devices', 'new-switch');
    });
    expect(env.container.textContent).toContain('Items (2)');
    act(() => {
      useAppStore.getState().select('devices', 'item:new-switch-item');
    });
    expect(env.container.textContent).toContain('Lead time');

    act(() => {
      useAppStore.getState().upsert('devices', { ...useAppStore.getState().project.devices[0]!, name: 'Acme Leaf Switch Rev B' });
    });
    targetDir.writeEvents.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(targetDir.writeEvents.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
      'devices/new-switch.json',
      'items/default.json',
    ]);

    await act(async () => {
      reloadBtn.dispatch('click');
    });
    const libAfterReload = library(useAppStore.getState().project);
    expect(libAfterReload.variants.of('new-switch')).toHaveLength(2);
    expect(libAfterReload.variants.get('new-switch-item')?.properties).toEqual({ 'property-1': '4 weeks' });

    const rack = { ...newRack('new-rack'), name: 'Acme 48RU Rack' };
    act(() => {
      clickBtn(env.container, 'New');
      useAppStore.getState().renameProject('Acme Cluster');
      useAppStore.getState().upsert('devices', sw);
      useAppStore.getState().upsert('racks', rack);
      useAppStore.getState().select('devices', `item:${genericVariantId(sw.id)}`);
      useAppStore.getState().select('racks', `item:${genericVariantId(rack.id)}`);
    });
    const sourceLines = () => env.container.queryAll((el) => el.classList.contains('item-source')).map((el) => el.textContent);
    expect(sourceLines()).toEqual(['Source: Not saved yet', 'Source: Not saved yet']);

    const acmeDir = new FakeFsDirectoryHandle('acme-cluster');
    env.setNextDirectory(acmeDir);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(Object.keys(acmeDir.snapshotFiles()).sort()).toEqual([
      'devices/default.json',
      PROJECT_FOLDER_ENTRY,
      'rack_frames/default.json',
    ]);
    expect(sourceLines()).toEqual(['Source: devices/default.json', 'Source: rack_frames/default.json']);
  });

  it('applies writes before deletes on rack rename, handles delete-only Save, conflict deletes, and Save As after renames', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    const t0Rack = newDesign('t0-leaf-rack', 'T0 Leaf Rack', 'network-48ru-600-sidepods', 'T0');
    const t1Rack = newDesign('t1-spine-rack-old', 'T1 Spine Rack', 'network-48ru-600-sidepods', 'T1');
    const row1 = newRow('row-1', 'R1');
    const layoutWithRefs = {
      ...withColo(newLayout('dc1-hall', 'DC1 Hall'), { rows: [row1], sequence: [row1.id] }),
      assignments: [
        { id: 'r-t0-1', rowId: row1.id, startTile: 0, designId: t0Rack.id, label: 'T0-01' },
        { id: 'r-t1-1', rowId: row1.id, startTile: 1, designId: t1Rack.id, label: 'T1-01' },
      ],
    };
    const topoSource = [
      'schema: dc-lab/topology@1',
      'name: spine-leaf',
      'dc:',
      '  id: dc1',
      'device_set_groups:',
      '  t1:',
      '    role: spine',
      '    count: 8',
      '    rack_design: t1-spine-rack-old',
      'topo: []',
      '',
    ].join('\n');
    const seedProject = {
      ...emptyProject('Spine Leaf Cluster'),
      rackDesigns: [t0Rack, t1Rack],
      layouts: [layoutWithRefs],
      topologies: [{ id: 'spine-leaf', source: topoSource }],
    };
    const dir = new FakeFsDirectoryHandle(
      'spine-leaf-cluster',
      Object.fromEntries(projectToFolder(seedProject).writes.map((w) => [w.path, w.text])),
    );
    env.setNextDirectory(dir);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });

    act(() => {
      expect(useAppStore.getState().renameItem('rackDesigns', 't1-spine-rack-old', 't1-spine-rack')).toBeUndefined();
    });

    dir.operations.length = 0;
    dir.failWritesFor('racks/t1-spine-rack.json');
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.alerts.some((a) => a.includes('Simulated write failure'))).toBe(true);
    expect(dir.readTextSync('racks/t1-spine-rack-old.json')).toBeDefined();
    expect(dir.operations.filter((op) => op.kind === 'remove')).toEqual([]);
    dir.clearFailWrites();

    dir.operations.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(dir.operations.filter((op) => op.kind === 'write').map((op) => op.path).sort()).toEqual([
      'layouts/dc1-hall.json',
      'racks/t1-spine-rack.json',
      'topologies/spine-leaf.yaml',
    ]);
    expect(dir.operations.filter((op) => op.kind === 'remove')).toEqual([
      { kind: 'remove', path: 'racks/t1-spine-rack-old.json' },
    ]);
    expect(dir.operations.map((op) => op.kind).lastIndexOf('write')).toBeLessThan(
      dir.operations.findIndex((op) => op.kind === 'remove'),
    );

    act(() => {
      useAppStore.getState().remove('layouts', 'dc1-hall');
    });
    dir.writeEvents.length = 0;
    dir.operations.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(dir.writeEvents).toEqual([]);
    expect(dir.operations).toEqual([
      { kind: 'remove', path: 'layouts/dc1-hall.json' },
      { kind: 'remove', path: 'layouts' },
    ]);
    expect(dir.hasDirectory('layouts')).toBe(false);

    act(() => {
      useAppStore.getState().renameItem('rackDesigns', 't1-spine-rack', 't1-spine-rack-v2');
    });
    const externalRackText = dir.readTextSync('racks/t1-spine-rack.json')!.replace('T1 Spine Rack', 'T1 Spine (External)');
    dir.seedFile('racks/t1-spine-rack.json', externalRackText, 99_000);
    dir.operations.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(dir.operations).toEqual([]);
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);
    expect(env.container.textContent).toContain('racks/t1-spine-rack.json');
    await act(async () => {
      clickBtn(env.container, 'Overwrite');
    });
    expect(dir.readTextSync('racks/t1-spine-rack.json')).toBeUndefined();
    expect(dir.readTextSync('racks/t1-spine-rack-v2.json')).toBeDefined();

    act(() => {
      useAppStore.getState().remove('rackDesigns', 't0-leaf-rack');
    });
    const targetCopy = new FakeFsDirectoryHandle('target-copy', { 'README.md': '# Copy\n' });
    targetCopy.operations.length = 0;
    env.setNextDirectory(targetCopy);
    await act(async () => {
      clickBtn(env.container, 'Save As');
    });
    expect(targetCopy.operations.filter((op) => op.kind === 'remove')).toEqual([]);
    expect(Object.keys(targetCopy.snapshotFiles()).sort()).toEqual([
      'README.md',
      PROJECT_FOLDER_ENTRY,
      'racks/t1-spine-rack-v2.json',
      'topologies/spine-leaf.yaml',
    ]);
  });

  it('routes saves away from unreadable wildcard files, warns plainly on unreadable literal targets, and handles external edits or deletes', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    const leaf = { ...newDevice('acme-leaf'), name: 'Acme Leaf Switch' };
    const server = { ...newDevice('acme-server'), name: 'Acme Server' };
    const files = Object.fromEntries(projectToFolder({ ...emptyProject('Acme Lab'), devices: [leaf, server] }).writes.map((w) => [w.path, w.text]));
    const validDevicesJson = files['devices/default.json']!;
    const brokenDevicesJson = validDevicesJson.replace(/\n {2}\]\n\}\n?$/, ',\n  ]\n}\n');
    files['devices/default.json'] = brokenDevicesJson;

    const dir = new FakeFsDirectoryHandle('acme-lab', files);
    env.setNextDirectory(dir);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(env.container.textContent).toContain('devices/default.json: invalid JSON');
    clickButton(env.container, 'OK');

    const added = { ...newDevice('added-switch'), name: 'Added Switch' };
    act(() => {
      useAppStore.getState().upsert('devices', added);
    });
    expect(selectItemSource(useAppStore.getState(), 'devices', added.id)).toBe('devices/default-2.json (new)');

    dir.writeEvents.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/default-2.json']);
    expect(dir.readTextSync('devices/default.json')).toBe(brokenDevicesJson);

    dir.seedFile('devices/default.json', validDevicesJson);
    await act(async () => {
      clickBtn(env.container, '⟳');
    });
    expect(useAppStore.getState().project.devices.map((d) => d.name)).toEqual([
      'Acme Leaf Switch',
      'Acme Server',
      'Added Switch',
    ]);

    const brokenLiteralDevices = '{ "schema": "dc-lab/device@1", "items": [ { "id": "sw-old" }, ] }\n';
    const brokenLiteralRack = '{ "schema": "dc-lab/rack-design@1", "name": "Old Pod", }\n';
    const manifestText = jsonText({
      schema: PROJECT_FOLDER_SCHEMA,
      name: 'Literal Manifest Lab',
      propertyDefs: [],
      builtinProperties: {},
      devices: [{ schema: DEVICE_SCHEMA, path: 'devices/default.json' }],
      racks: [{ schema: 'dc-lab/rack-design@1', path: 'racks/*.json' }],
    });
    const literalDir = new FakeFsDirectoryHandle('literal-lab', {
      [PROJECT_FOLDER_ENTRY_JSON]: manifestText,
      'devices/default.json': brokenLiteralDevices,
      'racks/pod-a.json': brokenLiteralRack,
    });
    env.setNextDirectory(literalDir);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    clickButton(env.container, 'OK');

    act(() => {
      useAppStore.getState().upsert('devices', { ...newDevice('new-sw'), name: 'New Switch' });
      useAppStore.getState().upsert('rackDesigns', newDesign('pod-a', 'Replacement Pod A', 'mgx-48ru', 'PA'));
    });

    literalDir.writeEvents.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0]?.textContent).toBe(
      'Unreadable files on disk',
    );
    expect(env.container.textContent).toContain('could not be read when this folder was opened');
    expect(env.container.textContent).not.toContain('changed outside DC Lab since this folder was loaded');
    clickButton(env.container, 'Cancel');

    act(() => {
      useAppStore.getState().renameProject('Literal Manifest Lab v2');
    });
    literalDir.seedFile(PROJECT_FOLDER_ENTRY_JSON, manifestText.replace('Literal Manifest Lab', 'External Rename'), 99_000);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0]?.textContent).toBe(
      'Files changed or unreadable on disk',
    );
    await act(async () => {
      clickBtn(env.container, 'Overwrite');
    });
    expect(literalDir.writeEvents.map((w) => w.path).sort()).toEqual([
      'devices/default.json',
      'main.dclab.json',
      'racks/pod-a.json',
    ]);

    const extDir = new FakeFsDirectoryHandle('literal-ext-lab', {
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Literal External Edit Lab',
        propertyDefs: [],
        builtinProperties: {},
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/default.json' }],
      }),
      'devices/default.json': '{ broken v1',
    });
    env.setNextDirectory(extDir);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    clickButton(env.container, 'OK');
    act(() => {
      useAppStore.getState().upsert('devices', { ...newDevice('local-sw'), name: 'Local Switch' });
    });

    extDir.seedFile('devices/default.json', '{ broken v2', 88_000);
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0]?.textContent).toBe(
      'Files changed on disk',
    );
    clickButton(env.container, 'Cancel');

    const devicesSubdir = await extDir.getDirectoryHandle('devices');
    await devicesSubdir.removeEntry('default.json');
    extDir.writeEvents.length = 0;
    await act(async () => {
      clickBtn(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(extDir.writeEvents.map((w) => w.path)).toEqual(['devices/default.json']);
  });

  it('prompts before discarding unsaved changes on Reload (Ctrl+R / ⟳), Open-recent, Open folder, and Open file, and preserves edits and Undo on cancel', async () => {
    const env = await setupBrowserEnv(<TopBar />);
    const dirA = buildMultiFileFolder('pod-alpha');
    const dirB = buildMultiFileFolder('pod-beta');
    dirB.seedFile(
      PROJECT_FOLDER_ENTRY,
      dirB.readTextSync(PROJECT_FOLDER_ENTRY)!.replace('Campus Pod', 'Beta Pod'),
    );

    const legacyProjectText = serializeProject({
      ...emptyProject('Legacy Pod'),
      devices: [{ ...newDevice('legacy-sw-1'), name: 'Legacy Switch 1' }],
    });

    env.setNextOpenFile('legacy-pod.dclab.json', legacyProjectText);
    act(() => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!.dispatch('click');
    });
    await act(async () => {
      env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!.dispatch('click');
    });
    expect(useAppStore.getState().project.name).toBe('Legacy Pod');

    env.setNextDirectory(dirA);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    env.setNextDirectory(dirB);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(useAppStore.getState().file?.name).toBe('pod-beta');
    expect(useAppStore.getState().project.name).toBe('Beta Pod');
    expect(env.confirms).toEqual([]);

    const openRecentEntry = async (label: string) => {
      await act(async () => {
        env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!.dispatch('click');
        await Promise.resolve();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      const entry = env.container
        .queryAll((el) => el.classList.contains('dropdown-item'))
        .find((el) => el.textContent.includes(label));
      expect(entry, `Expected recent entry "${label}"`).toBeDefined();
      await act(async () => {
        entry!.dispatch('click');
      });
    };

    const dispatchCtrlKey = async (key: string) => {
      await act(async () => {
        env.doc.defaultView.dispatch('keydown', { key, ctrlKey: true });
      });
    };

    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!.dispatch('click');
    });
    await dispatchCtrlKey('r');
    await openRecentEntry('pod-alpha/');
    expect(useAppStore.getState().file?.name).toBe('pod-alpha');
    expect(env.confirms).toEqual([]);

    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Leaf Switch 1 v4' }));
    });
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(1);
    expect(useAppStore.getState().past.length).toBeGreaterThan(0);

    env.setConfirmResult(false);
    const expectedPrompt = 'Discard unsaved changes to the current project?';

    await dispatchCtrlKey('r');
    expect(env.confirms).toEqual([expectedPrompt]);
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1 v4');
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(1);
    expect(useAppStore.getState().past.length).toBeGreaterThan(0);

    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!.dispatch('click');
    });
    expect(env.confirms).toHaveLength(2);
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1 v4');

    await openRecentEntry('pod-beta/');
    expect(env.confirms).toHaveLength(3);
    expect(useAppStore.getState().file?.name).toBe('pod-alpha');
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1 v4');

    await openRecentEntry('legacy-pod.dclab.json');
    expect(env.confirms).toHaveLength(4);
    expect(useAppStore.getState().file?.name).toBe('pod-alpha');
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1 v4');

    env.setNextDirectory(dirB);
    await dispatchCtrlKey('o');
    expect(env.confirms).toHaveLength(5);
    expect(useAppStore.getState().file?.name).toBe('pod-alpha');
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1 v4');

    env.setNextOpenFile('legacy-pod.dclab.json', legacyProjectText);
    act(() => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!.dispatch('click');
    });
    await act(async () => {
      env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!.dispatch('click');
    });
    expect(env.confirms).toHaveLength(6);
    expect(env.confirms.every((msg) => msg === expectedPrompt)).toBe(true);
    expect(useAppStore.getState().file?.name).toBe('pod-alpha');
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1 v4');

    env.confirms.length = 0;
    env.setNextDirectory(undefined);
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(env.confirms).toEqual([]);

    env.setNextDirectory(new FakeFsDirectoryHandle('broken-pod', { [PROJECT_FOLDER_ENTRY_JSON]: '{ invalid' }));
    await act(async () => {
      clickBtn(env.container, 'Open');
    });
    expect(env.confirms).toEqual([]);
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(1);
    clickButton(env.container, 'OK');

    act(() => {
      useAppStore.getState().undo();
    });
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1');
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    act(() => {
      useAppStore.getState().redo();
    });
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(1);

    env.setConfirmResult(true);
    await dispatchCtrlKey('r');
    expect(env.confirms).toEqual([expectedPrompt]);
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('Leaf Switch 1');
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Leaf Switch 1 v5' }));
    });
    await openRecentEntry('pod-beta/');
    expect(env.confirms).toEqual([expectedPrompt, expectedPrompt]);
    expect(useAppStore.getState().file?.name).toBe('pod-beta');
    expect(useAppStore.getState().project.name).toBe('Beta Pod');
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);
  });
});
