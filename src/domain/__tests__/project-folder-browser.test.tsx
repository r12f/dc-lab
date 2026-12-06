import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RAIL_EXAMPLE_RAW from './fixtures/legacy-project.dclab.json?raw';
import { TopBar } from '../../app/top-bar';
import { DevicesModule } from '../../features/devices/devices-module';
import { RacksModule } from '../../features/racks/racks-module';
import { SAVE_FOLDER_UNSUPPORTED_TOOLTIP } from '../../io/fallback-gateway';
import { adaptDirectoryHandle } from '../../io/fs-access-gateway';
import { setCanWriteBackOverride } from '../../io/gateway';
import { selectItemSource } from '../../state/file-slice';
import { useAppStore } from '../../state/store';
import { newDesign } from '../design/factory';
import { newDevice } from '../device/factory';
import { DEVICE_TEMPLATES } from '../device/templates';
import { DEVICE_SCHEMA } from '../device/types';
import { genericVariantId, type ItemVariant } from '../items/types';
import { effectiveCatalogProperties } from '../items/variants';
import { newLayout, newRow, withColo } from '../layout/factory';
import { Library } from '../library/library';
import {
  loadProjectFolder,
  newProjectFolder,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_SCHEMA,
  projectToFolder,
} from '../project/folder';
import { serializeDevice } from '../project/serializer';
import { emptyProject } from '../project/types';
import { newPropertyDef } from '../properties/properties';
import { newRack } from '../rack/types';
import { SHIPPED_CATALOG } from './catalog-fixture';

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

  peekLastModified(): number {
    return this.mtime;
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

export class FakeFsDirectoryHandle {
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
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks directory path from this
    let cur: FakeFsDirectoryHandle = this;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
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
    const fileName = parts[parts.length - 1];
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
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks directory path from this
    let cur: FakeFsDirectoryHandle | undefined = this;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur?.dirs.get(parts[i]);
    }
    return cur?.files.get(parts[parts.length - 1])?.peekText();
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
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks directory path from this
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

/** Minimal in-memory IndexedDB fake for testing recent folders & files persistence. */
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

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

class FakeStyle {
  private props = new Map<string, string>();
  [key: string]: unknown;
  setProperty(name: string, value: string | null): void {
    if (value === null || value === '') {
      this.props.delete(name);
      delete this[name];
      return;
    }
    const str = String(value);
    this.props.set(name, str);
    this[name] = str;
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? '';
  }
  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    this.props.delete(name);
    delete this[name];
    return prev;
  }
}

class FakeClassList {
  private set = new Set<string>();
  syncFrom(className: string): void {
    this.set = new Set(className.split(/\s+/).filter(Boolean));
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = v ? [new FakeText(String(v), this.ownerDocument)] : [];
    for (const c of this.childNodes) c.parentNode = this;
  }

  contains(other: FakeNode | null): boolean {
    for (let cur: FakeNode | null = other; cur; cur = cur.parentNode) {
      if (cur === this) return true;
    }
    return false;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.capture === capture) entry.fn(ev);
    }
  }

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      key: init.key ?? '',
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      target: this,
      srcElement: this,
      currentTarget: null,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, false, ev);
    }
    return ev;
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(value: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = value;
  }
  override get textContent(): string {
    return this.nodeValue;
  }
  override set textContent(v: string) {
    this.nodeValue = String(v);
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  disabled = false;
  checked = false;
  selected = false;
  value = '';
  type = '';
  accept = '';
  webkitdirectory = false;
  files: File[] | null = null;
  onchange: (() => void) | null = null;
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get className(): string {
    return this._className;
  }

  set className(v: string) {
    this._className = String(v);
    this.classList.syncFrom(this._className);
    this.attrs.set('class', this._className);
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') {
      this._className = str;
      this.classList.syncFrom(str);
    } else if (name === 'disabled') {
      this.disabled = true;
    } else if (name === 'webkitdirectory') {
      this.webkitdirectory = true;
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList.syncFrom('');
    } else if (name === 'disabled') {
      this.disabled = false;
    }
  }

  click(): void {
    this.ownerDocument.onInputClick?.(this);
    this.dispatch('click');
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  readonly defaultView: Record<string, unknown>;
  onInputClick?: (el: FakeElement) => void;
  private winListeners = new Map<string, Listener[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    const winListeners = this.winListeners;
    this.defaultView = {
      document: this,
      HTMLElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      addEventListener: (type: string, fn: Listener) => {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        const list = winListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatchKey: (key: string, mods: { ctrlKey?: boolean; shiftKey?: boolean } = {}) => {
        const ev: FakeDomEvent = {
          type: 'keydown',
          bubbles: true,
          cancelable: true,
          defaultPrevented: false,
          key,
          ctrlKey: mods.ctrlKey ?? false,
          metaKey: false,
          shiftKey: mods.shiftKey ?? false,
          target: this.body,
          srcElement: this.body,
          currentTarget: null,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(ev);
        return ev;
      },
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this, false);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, true);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

let activeRoot: Root | null = null;
const savedGlobals = new Map<string, unknown>();

function installEnv(opts: { chromium: boolean } = { chromium: true }) {
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    'window',
    'document',
    'localStorage',
    'indexedDB',
    'confirm',
    'alert',
    'IS_REACT_ACT_ENVIRONMENT',
    'HTMLElement',
    'HTMLIFrameElement',
  ]) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, String(v));
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => {
      mem.clear();
    },
  };

  const doc = new FakeDocument();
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

  doc.defaultView.localStorage = storage;
  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = storage;
  g.alert = (msg: string) => {
    alerts.push(String(msg));
  };
  g.confirm = (msg: string) => {
    confirms.push(String(msg));
    return confirmResult;
  };
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const container = doc.createElement('div');
  doc.body.appendChild(container);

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

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  setCanWriteBackOverride(undefined);
  vi.restoreAllMocks();
  resetStore();

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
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

function clickButton(scope: FakeElement, label: string): void {
  const btn = scope.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
  expect(btn, `Expected button "${label}"`).toBeDefined();
  btn.dispatch('click');
}

describe('shell.topbar.project, shell.topbar.open-menu & shell.topbar.conflict-dialog browser folder workflows', () => {
  it('opens a folder via showDirectoryPicker({ mode: "readwrite" }), writes nothing on unedited Save, and writes only the 1 edited file on Save', async () => {
    const env = installEnv({ chromium: true });
    const dir = buildMultiFileFolder('campus-pod');
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    expect(env.pickerCalls).toEqual([{ options: { mode: 'readwrite' } }]);
    expect(useAppStore.getState().project.name).toBe('Campus Pod');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual([
      'spine-sw-1',
      'leaf-sw-1',
      'gpu-node-1',
    ]);
    expect(env.container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent).toBe('campus-pod');
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    // 1. Open -> Save without edits writes nothing.
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(dir.writeEvents).toEqual([]);

    // 2. Edit one device (`leaf-sw-1` in `devices/leaf-switches.json`) -> Save writes ONLY `devices/leaf-switches.json`.
    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Leaf Switch 1 (Updated)' }));
    });
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(1);

    await act(async () => {
      clickButton(env.container, 'Save');
    });

    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);
    expect(
      (JSON.parse(dir.readTextSync('devices/leaf-switches.json')!) as { schema: string; items: unknown[] }).items,
    ).toEqual([expect.objectContaining({ id: 'leaf-sw-1', name: 'Leaf Switch 1 (Updated)' })]);
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    // 3. Saving again immediately writes nothing (folder metadata reflects new text & lastModified).
    dir.writeEvents.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(dir.writeEvents).toEqual([]);
  });

  it('triggers the conflict dialog when a target file changed on disk and writes nothing until Overwrite (and supports Cancel + Reload)', async () => {
    const env = installEnv({ chromium: true });
    const dir = buildMultiFileFolder('campus-pod');
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    // Edit `leaf-sw-1` in memory AND modify `devices/leaf-switches.json` externally on disk.
    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'In-App Leaf Edit' }));
    });
    const { schema: _extS, ...externalLeafNoSchema } = {
      ...newDevice('leaf-sw-1'),
      name: 'External Disk Leaf Edit',
    };
    void _extS;
    dir.seedFile(
      'devices/leaf-switches.json',
      jsonText({ schema: DEVICE_SCHEMA, items: [externalLeafNoSchema] }),
      99_000,
    );

    // 1. Save opens `shell.topbar.conflict-dialog` listing `devices/leaf-switches.json` and writes NOTHING.
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(dir.writeEvents).toEqual([]);
    const dialogTitle = env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0];
    expect(dialogTitle?.textContent).toBe('Files changed on disk');
    expect(env.container.textContent).toContain('devices/leaf-switches.json');
    expect(env.container.textContent).not.toContain('devices/servers.json');

    // 2. Cancel closes the dialog without writing or discarding in-app state.
    act(() => {
      clickButton(env.container, 'Cancel');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents).toEqual([]);
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe('In-App Leaf Edit');

    // 3. Save again -> Overwrite flushes the planned write and updates `lastModified` metadata.
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);
    expect(dir.writeEvents).toEqual([]);

    await act(async () => {
      clickButton(env.container, 'Overwrite');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);
    expect(
      (JSON.parse(dir.readTextSync('devices/leaf-switches.json')!) as { items: { name: string }[] }).items[0]!.name,
    ).toBe('In-App Leaf Edit');

    // Follow-up edit + Save now succeeds cleanly with zero conflict dialog because `lastModified` was updated.
    dir.writeEvents.length = 0;
    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Second Clean Save' }));
    });
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);

    // 4. External edit + in-app edit -> Save -> Reload re-opens the folder from disk (including newly added files).
    dir.writeEvents.length = 0;
    act(() => {
      useAppStore.getState().update('devices', 'leaf-sw-1', (d) => ({ ...d, name: 'Unsaved Local' }));
    });
    const { schema: _addS, ...addedExternalNoSchema } = {
      ...newDevice('added-outside'),
      name: 'Added Outside App',
    };
    void _addS;
    dir.seedFile(
      'devices/leaf-switches.json',
      jsonText({ schema: DEVICE_SCHEMA, items: [externalLeafNoSchema] }),
      120_000,
    );
    dir.seedFile(
      'devices/added.json',
      jsonText({ schema: DEVICE_SCHEMA, items: [addedExternalNoSchema] }),
      120_010,
    );

    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);

    await act(async () => {
      clickButton(env.container, 'Reload');
    });
    expect(dir.writeEvents).toEqual([]);
    expect(useAppStore.getState().project.devices.find((d) => d.id === 'leaf-sw-1')?.name).toBe(
      'External Disk Leaf Edit',
    );
    expect(useAppStore.getState().project.devices.some((d) => d.id === 'added-outside')).toBe(true);
  });

  it('reports an error when opening a folder without main.dclab.json, and shows one load-problems dialog while opening valid items', async () => {
    const env = installEnv({ chromium: true });
    const validFolder = buildMultiFileFolder('valid-pod');
    env.setNextDirectory(validFolder);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(useAppStore.getState().project.name).toBe('Campus Pod');

    // 1. Folder without `main.dclab.json` shows an error message and preserves the currently open project.
    const notAProject = new FakeFsDirectoryHandle('downloads', {
      'notes.txt': 'hello',
    });
    env.setNextDirectory(notAProject);

    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(env.alerts).toHaveLength(1);
    expect(env.alerts[0]).toContain(PROJECT_FOLDER_ENTRY);
    expect(useAppStore.getState().project.name).toBe('Campus Pod');
    expect(useAppStore.getState().file?.name).toBe('valid-pod');

    // 2. Folder with `main.dclab.json` + broken/duplicate files opens valid items and shows one problems dialog (file + message).
    const { folder: base } = newProjectFolder('Partial Cluster');
    const { schema: _gS, ...goodDevNoSchema } = { ...newDevice('good-sw'), name: 'Good Switch' };
    void _gS;
    const partialDir = new FakeFsDirectoryHandle('partial-cluster', {
      [PROJECT_FOLDER_ENTRY]: jsonText(base.manifest),
      'devices/good.json': jsonText({ schema: DEVICE_SCHEMA, items: [goodDevNoSchema] }),
      'devices/broken.json': '{ invalid json',
      'devices/dup.json': jsonText({ schema: DEVICE_SCHEMA, items: [goodDevNoSchema] }),
    });
    env.setNextDirectory(partialDir);

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    expect(useAppStore.getState().project.name).toBe('Partial Cluster');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['good-sw']);
    const problemsHeading = env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')[0];
    expect(problemsHeading?.textContent).toBe('Project load problems');
    expect(env.container.textContent).toContain('devices/broken.json');
    expect(env.container.textContent).toContain('devices/dup.json');
    expect(env.container.textContent).toContain('Duplicate id "good-sw"');

    act(() => {
      clickButton(env.container, 'OK');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['good-sw']);
  });

  it('preserves the open project and never binds an empty manifest or overwrites main.dclab.json when Open, Recent, or Reload encounters an invalid main.dclab.json', async () => {
    const env = installEnv({ chromium: true });

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    // 1. Fresh unbound session (`unsaved`): attempting to Open a folder with invalid `main.dclab.json`
    //    surfaces the manifest problem without binding the folder, replacing the project, or enabling Reload.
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
    const brokenTrailingCommaManifest = validManifestText.replace(
      '"name": "Acme Cluster",',
      '"name": "Acme Cluster",,',
    );
    const acmeDir = new FakeFsDirectoryHandle('acme-cluster', {
      [PROJECT_FOLDER_ENTRY_JSON]: brokenTrailingCommaManifest,
      'devices/default.json': jsonText([acmeSwitch]),
    });
    env.setNextDirectory(acmeDir);

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    expect(useAppStore.getState().file).toBeUndefined();
    expect(env.container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent).toBe('unsaved');
    expect(env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]?.disabled).toBe(true);
    const openErrHeading = env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')[0];
    expect(openErrHeading?.textContent).toBe('Project load problems');
    expect(env.container.textContent).toContain('"acme-cluster" could not be loaded because main.dclab.json is invalid.');
    expect(env.container.textContent).toContain('The current project was kept unchanged.');
    expect(env.container.textContent).toContain('main.dclab.json: invalid JSON');

    act(() => {
      clickButton(env.container, 'OK');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(acmeDir.writeEvents).toEqual([]);

    // 2. Fix `main.dclab.json` on disk and Open `acme-cluster` cleanly -> loads `Acme Cluster` + `Acme Leaf Switch` and binds `acme-cluster`.
    acmeDir.seedFile(PROJECT_FOLDER_ENTRY_JSON, validManifestText, 2000);
    env.setNextDirectory(acmeDir);
    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(useAppStore.getState().project.name).toBe('Acme Cluster');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['acme-leaf-sw']);
    expect(useAppStore.getState().file?.name).toBe('acme-cluster');

    // 3. Corrupt `acme-cluster/main.dclab.json` outside DC Lab across every manifest failure class
    //    (JSON syntax error, non-object root, wrong schema, invalid section, invalid glob, unknown section)
    //    and click `⟳ Reload`: `Acme Cluster`, `Acme Leaf Switch`, and the bound valid manifest baseline stay intact!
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
      expect(useAppStore.getState().project.devices.map((d) => d.id), c.label).toEqual(['acme-leaf-sw']);
      expect(useAppStore.getState().file?.name, c.label).toBe('acme-cluster');
      expect(useAppStore.getState().folder?.manifest.devices.length, c.label).toBe(2);
      expect(env.container.textContent, c.label).toContain(
        '"acme-cluster" could not be loaded because main.dclab.json is invalid.',
      );
      expect(env.container.textContent, c.label).toContain(c.match);

      act(() => {
        clickButton(env.container, 'OK');
      });
    }

    // 4. Put the trailing-comma JSON typo back on disk, click `⟳ Reload`, dismiss the problems dialog,
    //    and verify `Save` does NOT silently overwrite `main.dclab.json` with empty `[]` sections:
    acmeDir.seedFile(PROJECT_FOLDER_ENTRY_JSON, brokenTrailingCommaManifest, 50_000);
    acmeDir.writeEvents.length = 0;

    await act(async () => {
      env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!.dispatch('click');
    });
    act(() => {
      clickButton(env.container, 'OK');
    });

    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(acmeDir.writeEvents).toEqual([]);
    expect(acmeDir.readTextSync(PROJECT_FOLDER_ENTRY_JSON)).toBe(brokenTrailingCommaManifest);

    act(() => {
      useAppStore.getState().renameProject('Acme Cluster Restored');
    });
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    // Must NOT silently overwrite `main.dclab.json` without a conflict dialog!
    expect(acmeDir.writeEvents).toEqual([]);
    expect(acmeDir.readTextSync(PROJECT_FOLDER_ENTRY_JSON)).toBe(brokenTrailingCommaManifest);
    const conflictHeading = env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0];
    expect(conflictHeading?.textContent).toBe('Files changed on disk');
    expect(env.container.textContent).toContain(PROJECT_FOLDER_ENTRY_JSON);

    act(() => {
      clickButton(env.container, 'Cancel');
    });
    expect(acmeDir.readTextSync(PROJECT_FOLDER_ENTRY_JSON)).toBe(brokenTrailingCommaManifest);
    expect(JSON.parse(acmeDir.readTextSync('devices/default.json')!)).toEqual([
      expect.objectContaining({ id: 'acme-leaf-sw', name: 'Acme Leaf Switch' }),
    ]);

    // 5. Opening another broken folder via `Open` while `acme-cluster` is open also preserves `Acme Cluster` & `acme-cluster`
    //    and does NOT remember `other-broken` in the Recent menu.
    const otherBroken = new FakeFsDirectoryHandle('other-broken', {
      [PROJECT_FOLDER_ENTRY_JSON]: '{ broken',
    });
    env.setNextDirectory(otherBroken);
    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(useAppStore.getState().project.name).toBe('Acme Cluster Restored');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['acme-leaf-sw']);
    expect(useAppStore.getState().file?.name).toBe('acme-cluster');
    expect(env.container.textContent).toContain('"other-broken" could not be loaded because main.dclab.json is invalid.');
    act(() => {
      clickButton(env.container, 'OK');
    });

    // 6. Opening a remembered folder from `Open ▾ -> Recent` whose `main.dclab.json` became invalid
    //    surfaces the manifest problem without wiping the open project or binding an empty manifest.
    await act(async () => {
      const caret = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!;
      caret.dispatch('click');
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
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['acme-leaf-sw']);
    expect(env.container.textContent).toContain('"acme-cluster" could not be loaded because main.dclab.json is invalid.');
    act(() => {
      clickButton(env.container, 'OK');
    });
  });

  it('asks before overwriting when Save As picks a folder that already contains main.dclab.json, then writes and binds on confirm', async () => {
    const env = installEnv({ chromium: true });
    const sourceDir = buildMultiFileFolder('source-pod');
    env.setNextDirectory(sourceDir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    const existingTarget = new FakeFsDirectoryHandle('existing-target', {
      [PROJECT_FOLDER_ENTRY]: jsonText({ schema: PROJECT_FOLDER_SCHEMA, name: 'Old Target' }),
    });
    existingTarget.writeEvents.length = 0;
    env.setNextDirectory(existingTarget);

    // 1. Declining confirmation writes nothing and keeps `source-pod` bound.
    env.setConfirmResult(false);
    await act(async () => {
      clickButton(env.container, 'Save As');
    });
    expect(env.confirms).toHaveLength(1);
    expect(env.confirms[0]).toContain(PROJECT_FOLDER_ENTRY);
    expect(existingTarget.writeEvents).toEqual([]);
    expect(useAppStore.getState().file?.name).toBe('source-pod');

    // 2. Accepting confirmation writes the whole project and binds to `existing-target`.
    env.setConfirmResult(true);
    await act(async () => {
      clickButton(env.container, 'Save As');
    });
    expect(env.confirms).toHaveLength(2);
    expect(existingTarget.writeEvents.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY,
      'devices/default.json',
      'devices/leaf-switches.json',
      'devices/servers.json',
    ]);
    expect(useAppStore.getState().file?.name).toBe('existing-target');
  });

  it('removes prior project data files on Save As overwrite so later Save has no false conflict and Reload does not resurrect old items', async () => {
    const env = installEnv({ chromium: true });
    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    // 1. Create `Cluster V1` with custom switch `Acme Spine Switch` (`new-switch`) and Save into `cluster-draft`.
    act(() => {
      clickButton(env.container, 'New');
      useAppStore.getState().renameProject('Cluster V1');
      useAppStore.getState().upsert('devices', {
        ...newDevice('new-switch'),
        name: 'Acme Spine Switch',
      });
    });

    const clusterDraft = new FakeFsDirectoryHandle('cluster-draft', {
      '.git/HEAD': 'ref: refs/heads/main\n',
      'README.md': '# Draft Repo\n',
      'custom-hw/notes.txt': 'keep non-project file\n',
    });
    env.setNextDirectory(clusterDraft);
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    expect(Object.keys(clusterDraft.snapshotFiles()).sort()).toEqual([
      '.git/HEAD',
      'README.md',
      'custom-hw/notes.txt',
      'devices/default.json',
      PROJECT_FOLDER_ENTRY,
    ]);

    // Also seed a custom-glob file declared on the old manifest to verify custom multi-file globs are cleaned too.
    const oldManifest = JSON.parse(clusterDraft.readTextSync(PROJECT_FOLDER_ENTRY)!) as Record<
      string,
      unknown
    >;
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
      jsonText({
        schema: DEVICE_SCHEMA,
        items: [{ ...newDevice('extra-switch'), name: 'Extra Switch' }],
      }),
    );

    // 2. Start fresh `Cluster V2` (with empty `Devices`), decline overwrite once (leaving old files intact), then confirm Save As onto `cluster-draft`.
    act(() => {
      clickButton(env.container, 'New');
      useAppStore.getState().renameProject('Cluster V2');
    });
    expect(useAppStore.getState().project.devices).toEqual([]);

    env.setNextDirectory(clusterDraft);
    env.setConfirmResult(false);
    await act(async () => {
      clickButton(env.container, 'Save As');
    });
    expect(clusterDraft.readTextSync('devices/default.json')).toBeDefined();
    expect(clusterDraft.readTextSync('custom-hw/switches/extra.json')).toBeDefined();

    env.setConfirmResult(true);
    await act(async () => {
      clickButton(env.container, 'Save As');
    });

    // Old `devices/default.json` and `custom-hw/switches/extra.json` (plus emptied dirs) are removed; `.git/HEAD`, `README.md`, and `custom-hw/notes.txt` stay untouched.
    expect(Object.keys(clusterDraft.snapshotFiles()).sort()).toEqual([
      '.git/HEAD',
      'README.md',
      'custom-hw/notes.txt',
      PROJECT_FOLDER_ENTRY,
    ]);
    expect(clusterDraft.hasDirectory('devices')).toBe(false);
    expect(clusterDraft.hasDirectory('custom-hw/switches')).toBe(false);
    expect(clusterDraft.hasDirectory('custom-hw')).toBe(true);

    // 3. Add a new server in `Cluster V2` and click `Save`: saves cleanly with NO false `Files changed on disk` dialog.
    clusterDraft.writeEvents.length = 0;
    act(() => {
      useAppStore.getState().upsert('devices', {
        ...newDevice('new-server'),
        category: 'server',
        name: 'Compute Server V2',
      });
    });
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(clusterDraft.writeEvents.map((w) => w.path)).toEqual(['devices/default.json']);
    expect(
      (
        JSON.parse(clusterDraft.readTextSync('devices/default.json')!) as {
          items: { id: string; name: string }[];
        }
      ).items.map((d) => ({ id: d.id, name: d.name })),
    ).toEqual([{ id: 'new-server', name: 'Compute Server V2' }]);

    // 4. Reload (`⟳`) and re-Open `cluster-draft`: loads only `Cluster V2`'s server with 0 problems and never resurrects `Acme Spine Switch`.
    const reloadBtn = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!;
    await act(async () => {
      reloadBtn.dispatch('click');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useAppStore.getState().project.name).toBe('Cluster V2');
    expect(useAppStore.getState().project.devices.map((d) => ({ id: d.id, name: d.name }))).toEqual([
      { id: 'new-server', name: 'Compute Server V2' },
    ]);

    env.setNextDirectory(clusterDraft);
    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['new-server']);
  });

  it('cleans prior project data files when saving an unbound project@1 file over an existing folder (and confirms on pre-existing data files without main.dclab.json)', async () => {
    const env = installEnv({ chromium: true });
    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    // Open a standalone device JSON (`folder` becomes `undefined` -> `!hasManifestSections` branch on Save / Save As).
    const standaloneSwitch = { ...newDevice('standalone-sw'), schema: DEVICE_SCHEMA, name: 'Standalone Switch' };
    env.setNextOpenFile('standalone-sw.json', jsonText(standaloneSwitch));

    act(() => {
      const caret = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!;
      caret.dispatch('click');
    });
    await act(async () => {
      const openFileItem = env.container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'),
      )[0]!;
      openFileItem.dispatch('click');
    });
    expect(useAppStore.getState().folder).toBeUndefined();

    // Pick a folder without `main.dclab.json` that nevertheless has a leftover `racks/default.json`:
    // prompts before overwriting, removes `racks/default.json`, and writes `main.dclab.json` + `devices/default.json`.
    const leftoverDir = new FakeFsDirectoryHandle('leftover-dir', {
      'racks/default.json': '[{"schema":"dc-lab/rack-design@1","id":"stale-rack"}]\n',
    });
    env.setNextDirectory(leftoverDir);
    env.setConfirmResult(false);
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.confirms).toHaveLength(1);
    expect(leftoverDir.readTextSync('racks/default.json')).toBeDefined();

    env.setConfirmResult(true);
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.confirms).toHaveLength(2);
    expect(Object.keys(leftoverDir.snapshotFiles()).sort()).toEqual([
      'devices/default.json',
      PROJECT_FOLDER_ENTRY,
    ]);
    expect(leftoverDir.hasDirectory('racks')).toBe(false);
  });

  it('opens legacy dc-lab/project@1 via Open file…, converts on Save into nested subdirectories, loads back deep-equal, and remembers both folders and files in Recent', async () => {
    const env = installEnv({ chromium: true });
    env.setNextOpenFile('rail-32plane-512su-8x100g.dclab.json', RAIL_EXAMPLE_RAW);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    // Open `examples/rail-32plane-512su-8x100g.dclab.json` via `Open ▾ -> Open file…`.
    act(() => {
      const caret = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!;
      caret.dispatch('click');
    });
    await act(async () => {
      const openFileItem = env.container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'),
      )[0]!;
      openFileItem.dispatch('click');
    });

    const openedLegacyProject = useAppStore.getState().project;
    expect(useAppStore.getState().file).toBeUndefined();
    expect(useAppStore.getState().folder).toBeUndefined();
    expect(openedLegacyProject.topologies.length).toBeGreaterThan(0);

    // Save behaves like Save As: picks an empty folder, creates subdirectories, writes `project@2`, and binds to it.
    const convertedFolder = new FakeFsDirectoryHandle('rail-converted');
    env.setNextDirectory(convertedFolder);

    await act(async () => {
      clickButton(env.container, 'Save');
    });

    expect(useAppStore.getState().file?.name).toBe('rail-converted');
    expect(convertedFolder.writeEvents.some((w) => w.path === PROJECT_FOLDER_ENTRY)).toBe(true);
    expect(convertedFolder.writeEvents.some((w) => w.path === 'devices/default.json')).toBe(true);
    expect(convertedFolder.writeEvents.some((w) => w.path === 'topologies/rail-32plane-512su-8x100g.yaml')).toBe(true);

    // Loading the written folder back via `loadProjectFolder` produces a deep-equal `Project` (with per-design files sorted by id) and 0 problems.
    const reloaded = await loadProjectFolder(adaptDirectoryHandle(convertedFolder.asHandle()));
    expect(reloaded.problems).toEqual([]);
    const byId = <T extends { id: string }>(xs: readonly T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
    expect({
      ...reloaded.project,
      rackDesigns: byId(reloaded.project.rackDesigns),
    }).toEqual({
      ...openedLegacyProject,
      rackDesigns: byId(openedLegacyProject.rackDesigns),
    });

    // Recent menu holds both the converted folder (`rail-converted/`) and the legacy file (`rail-32plane-512su-8x100g.dclab.json`).
    await act(async () => {
      const caret = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!;
      caret.dispatch('click');
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    const menuItems = env.container
      .queryAll((el) => el.classList.contains('dropdown-item'))
      .map((el) => el.textContent);
    expect(menuItems.some((t) => t.includes('rail-converted/'))).toBe(true);
    expect(menuItems.some((t) => t.includes('rail-32plane-512su-8x100g.dclab.json'))).toBe(true);
  });

  it('starts New from newProjectFolder (first Save asks for a folder), re-evaluates globs on Reload, and keeps renamed item IDs in their original file', async () => {
    const env = installEnv({ chromium: true });
    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    // 1. New project starts from `newProjectFolder`; first Save asks for a folder.
    act(() => {
      clickButton(env.container, 'New');
      useAppStore.getState().upsert('devices', newDevice('first-dev'));
    });
    expect(useAppStore.getState().file).toBeUndefined();
    expect(useAppStore.getState().folder?.manifest.schema).toBe(PROJECT_FOLDER_SCHEMA);

    const newTarget = new FakeFsDirectoryHandle('fresh-project');
    env.setNextDirectory(newTarget);
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.pickerCalls).toHaveLength(1);
    expect(newTarget.writeEvents.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY, 'devices/default.json']);
    expect(useAppStore.getState().file?.name).toBe('fresh-project');

    // 2. Open a multi-file folder, rename an item ID in `devices/leaf-switches.json`, and Save -> stays in `devices/leaf-switches.json`.
    const multiDir = buildMultiFileFolder('rename-pod');
    env.setNextDirectory(multiDir);
    await act(async () => {
      clickButton(env.container, 'Open');
    });

    act(() => {
      useAppStore.getState().renameItem('devices', 'leaf-sw-1', 'leaf-sw-renamed');
    });
    expect(useAppStore.getState().folder?.itemFiles.devices['leaf-sw-renamed']).toBe('devices/leaf-switches.json');

    // Undo / Redo also preserves `itemFiles` mapping.
    act(() => {
      useAppStore.getState().undo();
    });
    expect(useAppStore.getState().folder?.itemFiles.devices['leaf-sw-1']).toBe('devices/leaf-switches.json');
    act(() => {
      useAppStore.getState().redo();
    });
    expect(useAppStore.getState().folder?.itemFiles.devices['leaf-sw-renamed']).toBe('devices/leaf-switches.json');

    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(multiDir.writeEvents.map((w) => w.path)).toEqual(['devices/leaf-switches.json']);
    expect(
      (JSON.parse(multiDir.readTextSync('devices/leaf-switches.json')!) as { items: unknown[] }).items,
    ).toEqual([expect.objectContaining({ id: 'leaf-sw-renamed' })]);
    expect(
      (JSON.parse(multiDir.readTextSync('devices/default.json')!) as { items: { id: string }[] }).items.map(
        (d) => d.id,
      ),
    ).toEqual(['spine-sw-1']);

    // 3. Reload (`⟳`) re-evaluates all globs so files added outside the app appear.
    const { schema: _hS, ...hotAddedNoSchema } = { ...newDevice('hot-added-tor'), name: 'Hot Added ToR' };
    void _hS;
    multiDir.seedFile(
      'devices/tor-extra.json',
      jsonText({ schema: DEVICE_SCHEMA, items: [hotAddedNoSchema] }),
      88_000,
    );

    const reloadBtn = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!;
    expect(reloadBtn.disabled).toBe(false);
    await act(async () => {
      reloadBtn.dispatch('click');
    });
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toContain('hot-added-tor');
  });

  it('renders Save and Save As disabled with tooltip in Firefox / Safari fallback (SSR) and opens folders read-only via webkitdirectory', async () => {
    // 1. Pure SSR (no `window.showDirectoryPicker`): Save and Save As render disabled with exact tooltip.
    const ssrHtml = renderToStaticMarkup(<TopBar />);
    expect(ssrHtml).toMatch(
      new RegExp(
        `<button[^>]*disabled=""[^>]*title="${SAVE_FOLDER_UNSUPPORTED_TOOLTIP}"[^>]*>Save</button>`,
      ),
    );
    expect(ssrHtml).toMatch(
      new RegExp(
        `<button[^>]*disabled=""[^>]*title="${SAVE_FOLDER_UNSUPPORTED_TOOLTIP}"[^>]*>Save As</button>`,
      ),
    );

    // 2. Interactive Firefox / Safari fallback: Open uses `<input type="file" webkitdirectory>` read-only.
    const env = installEnv({ chromium: false });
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
        input.onchange?.();
      }
    };

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    const saveBtn = env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save')[0]!;
    const saveAsBtn = env.container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save As',
    )[0]!;
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.getAttribute('title')).toBe(SAVE_FOLDER_UNSUPPORTED_TOOLTIP);
    expect(saveAsBtn.disabled).toBe(true);
    expect(saveAsBtn.getAttribute('title')).toBe(SAVE_FOLDER_UNSUPPORTED_TOOLTIP);

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    expect(sawWebkitDirectory).toBe(true);
    expect(useAppStore.getState().project.name).toBe('Firefox Readonly Cluster');
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual(['ff-switch']);
    expect(env.container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent).toBe('ff-folder');
    expect(env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]?.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);
  });

  it('reloads a bound project@2 folder after placing an exported standalone device JSON in devices/, restores vendor Items and custom properties in DevicesModule, and saves clean files on rename', async () => {
    const env = installEnv({ chromium: true });

    // Build exported standalone `dc-lab/device@1` JSON for `Acme Leaf Switch` with vendor SKU `Acme SW-800` and `Lead time`:
    const sw = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
      name: 'Acme Leaf Switch',
    };
    const leadTimeDef = {
      ...newPropertyDef('property-1', 'Lead time', ['device', 'rack', 'optic', 'cable']),
      showInBom: true,
    };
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
    const sourceProject = {
      ...emptyProject('Source Catalog'),
      devices: [sw],
      propertyDefs: [leadTimeDef],
      variants: sourceVariants,
    };
    const sourceLib = new Library(SHIPPED_CATALOG, sourceProject);
    const exportedDeviceJson = `${serializeDevice(
      sw,
      effectiveCatalogProperties(sourceLib.variants, sw.id),
      sourceProject.propertyDefs,
      sourceLib.variants.of(sw.id),
    )}\n`;

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <>
          <TopBar />
          <DevicesModule />
        </>,
      );
    });

    // Open a bound JSON project@2 folder `target-cluster/` with `devices/*.json` + `items/*.json`:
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
      clickButton(env.container, 'Open');
    });
    expect(useAppStore.getState().file?.name).toBe('target-cluster');

    // Place exported standalone JSON at `target-cluster/devices/new-switch.json` and click `⟳` (`aria-label="Reload"`):
    targetDir.seedFile('devices/new-switch.json', exportedDeviceJson, 25_000);
    const reloadBtn = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!;
    expect(reloadBtn.disabled).toBe(false);
    await act(async () => {
      reloadBtn.dispatch('click');
    });

    // Zero load problems dialog:
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);

    // Select `Acme Leaf Switch` in `Devices` and verify `Items (2)` + `Lead time` in the rendered UI:
    act(() => {
      useAppStore.getState().select('devices', 'new-switch');
    });
    expect(env.container.textContent).toContain('Items (2)');

    act(() => {
      useAppStore.getState().select('devices', 'item:new-switch-item');
    });
    expect(env.container.textContent).toContain('Lead time');
    expect(env.container.textContent).not.toContain('No custom properties.');

    // Rename `Acme Leaf Switch` to `Acme Leaf Switch Rev B` and click `Save`:
    act(() => {
      useAppStore.getState().upsert('devices', {
        ...useAppStore.getState().project.devices[0]!,
        name: 'Acme Leaf Switch Rev B',
      });
    });
    targetDir.writeEvents.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    expect(targetDir.writeEvents.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
      'devices/new-switch.json',
      'items/default.json',
    ]);

    const savedDeviceDoc = JSON.parse(targetDir.readTextSync('devices/new-switch.json')!) as {
      schema: string;
      items: Record<string, unknown>[];
    };
    expect(savedDeviceDoc.schema).toBe(DEVICE_SCHEMA);
    expect(savedDeviceDoc.items).toHaveLength(1);
    const savedDevice = savedDeviceDoc.items[0]!;
    expect(savedDevice.name).toBe('Acme Leaf Switch Rev B');
    expect(savedDevice).not.toHaveProperty('schema');
    expect(savedDevice).not.toHaveProperty('variants');
    expect(savedDevice).not.toHaveProperty('propertyDefs');
    expect(savedDevice).not.toHaveProperty('properties');

    const savedManifest = JSON.parse(targetDir.readTextSync(PROJECT_FOLDER_ENTRY_JSON)!) as {
      propertyDefs: { id: string; name: string }[];
    };
    expect(savedManifest.propertyDefs).toEqual([
      expect.objectContaining({ id: 'property-1', name: 'Lead time' }),
    ]);

    const savedItemsDoc = JSON.parse(targetDir.readTextSync('items/default.json')!) as {
      schema: string;
      items: ItemVariant[];
    };
    expect(savedItemsDoc.schema).toBe('dc-lab/item@1');
    const savedItems = savedItemsDoc.items;
    expect(savedItems).toHaveLength(2);
    const savedById = Object.fromEntries(savedItems.map((v) => [v.id, v]));
    expect(savedById['new-switch--generic']).toEqual(
      expect.objectContaining({
        id: 'new-switch--generic',
        name: 'Generic Acme Leaf Switch Rev B',
        model: 'Acme Leaf Switch Rev B',
        properties: { 'property-1': '6 weeks' },
      }),
    );
    expect(savedById['new-switch--generic']).not.toHaveProperty('schema');
    expect(savedById['new-switch-item']).toEqual(
      expect.objectContaining({
        id: 'new-switch-item',
        vendor: 'Acme',
        model: 'SW-800',
        specs: { typicalW: 950, maxW: 1100 },
        properties: { 'property-1': '4 weeks' },
      }),
    );
    expect(savedById['new-switch-item']).not.toHaveProperty('schema');

    // Clicking `⟳ Reload` again preserves both items and custom properties cleanly:
    await act(async () => {
      reloadBtn.dispatch('click');
    });
    const libAfterReload = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
    expect(libAfterReload.variants.of('new-switch')).toHaveLength(2);
    expect(libAfterReload.variants.get('new-switch-item')?.properties).toEqual({ 'property-1': '4 weeks' });
    expect(libAfterReload.variants.defaultOf('new-switch')?.properties).toEqual({ 'property-1': '6 weeks' });
  });

  it('shows saved catalog file Source: (without (new) or unwritten items/default.json) on default Generic items of saved project devices and racks', async () => {
    const env = installEnv({ chromium: true });
    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <>
          <TopBar />
          <DevicesModule />
          <RacksModule />
        </>,
      );
    });

    const sw = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
      name: 'Acme Leaf Switch',
    };
    const rack = { ...newRack('new-rack'), name: 'Acme 48RU Rack' };

    act(() => {
      clickButton(env.container, 'New');
      useAppStore.getState().renameProject('Acme Cluster');
      useAppStore.getState().upsert('devices', sw);
      useAppStore.getState().upsert('racks', rack);
      useAppStore.getState().select('devices', `item:${genericVariantId(sw.id)}`);
      useAppStore.getState().select('racks', `item:${genericVariantId(rack.id)}`);
    });

    const sourceLines = () =>
      env.container.queryAll((el) => el.classList.contains('item-source')).map((el) => el.textContent);

    // Before first Save (unbound project): both Generic items display `Source: Not saved yet`
    expect(sourceLines()).toEqual(['Source: Not saved yet', 'Source: Not saved yet']);

    // Save to empty `acme-cluster/` folder: writes `main.dclab.json`, `devices/default.json`, `rack_frames/default.json` (no `items/default.json`)
    const acmeDir = new FakeFsDirectoryHandle('acme-cluster');
    env.setNextDirectory(acmeDir);
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    expect(Object.keys(acmeDir.snapshotFiles()).sort()).toEqual([
      'devices/default.json',
      PROJECT_FOLDER_ENTRY,
      'rack_frames/default.json',
    ]);
    expect(useAppStore.getState().project === useAppStore.getState().savedProject).toBe(true);
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    // Both `Generic Acme Leaf Switch` and `Generic Acme 48RU Rack` display their saved catalog source (never `items/default.json (new)`):
    expect(sourceLines()).toEqual([
      'Source: devices/default.json',
      'Source: rack_frames/default.json',
    ]);

    // Clicking `Save` again emits 0 writes and leaves disk + Source lines clean:
    acmeDir.writeEvents.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(acmeDir.writeEvents).toEqual([]);
    expect(Object.keys(acmeDir.snapshotFiles()).sort()).toEqual([
      'devices/default.json',
      PROJECT_FOLDER_ENTRY,
      'rack_frames/default.json',
    ]);
    expect(sourceLines()).toEqual([
      'Source: devices/default.json',
      'Source: rack_frames/default.json',
    ]);
  });

  it('applies writes first then deletes on Save for rack design id rename (with cascading layout & topology updates) and keeps old file intact if write fails', async () => {
    const env = installEnv({ chromium: true });
    const t0Rack = newDesign('t0-leaf-rack-8x64x800g', 'T0 Leaf Rack', 'network-48ru-600-sidepods', 'T0');
    const t1Rack = newDesign('t1-spine-rack-8x64x800g', 'T1 Spine Rack', 'network-48ru-600-sidepods', 'T1');
    const row1 = newRow('row-1', 'R1');
    const baseLayout = withColo(newLayout('dc1-hall', 'DC1 Hall'), {
      rows: [row1],
      sequence: [row1.id],
    });
    const layoutWithRefs = {
      ...baseLayout,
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
      '    device_type: switch-64x800g-osfp',
      '    rack_design: t1-spine-rack-8x64x800g',
      'topo: []',
      '',
    ].join('\n');
    const seedProject = {
      ...emptyProject('Spine Leaf Cluster'),
      rackDesigns: [t0Rack, t1Rack],
      layouts: [layoutWithRefs],
      topologies: [{ id: 'spine-leaf', source: topoSource }],
    };
    const initialFiles = Object.fromEntries(projectToFolder(seedProject).writes.map((w) => [w.path, w.text]));
    const dir = new FakeFsDirectoryHandle('spine-leaf-cluster', initialFiles);
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(Object.keys(dir.snapshotFiles()).sort()).toEqual([
      'layouts/dc1-hall.json',
      PROJECT_FOLDER_ENTRY,
      'racks/t0-leaf-rack-8x64x800g.json',
      'racks/t1-spine-rack-8x64x800g.json',
      'topologies/spine-leaf.yaml',
    ]);

    // Rename `t1-spine-rack-8x64x800g` -> `t1-spine-rack`.
    act(() => {
      const err = useAppStore.getState().renameItem('rackDesigns', 't1-spine-rack-8x64x800g', 't1-spine-rack');
      expect(err).toBeUndefined();
    });

    // 1. If writing the new file fails, writes-first ensures the old file is NOT deleted.
    dir.writeEvents.length = 0;
    dir.operations.length = 0;
    dir.failWritesFor('racks/t1-spine-rack.json');
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.alerts.some((a) => a.includes('Simulated write failure'))).toBe(true);
    expect(dir.readTextSync('racks/t1-spine-rack-8x64x800g.json')).toBeDefined();
    expect(dir.operations.filter((op) => op.kind === 'remove')).toEqual([]);
    dir.clearFailWrites();

    // 2. Clean Save writes new rack file + updated layout & topology BEFORE removing the old rack file.
    dir.writeEvents.length = 0;
    dir.operations.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    const writeOps = dir.operations.filter((op) => op.kind === 'write');
    const removeOps = dir.operations.filter((op) => op.kind === 'remove');
    expect(writeOps.map((op) => op.path).sort()).toEqual([
      'layouts/dc1-hall.json',
      'racks/t1-spine-rack.json',
      'topologies/spine-leaf.yaml',
    ]);
    expect(removeOps).toEqual([{ kind: 'remove', path: 'racks/t1-spine-rack-8x64x800g.json' }]);
    const lastWriteIdx = dir.operations.map((op) => op.kind).lastIndexOf('write');
    const firstRemoveIdx = dir.operations.findIndex((op) => op.kind === 'remove');
    expect(lastWriteIdx).toBeLessThan(firstRemoveIdx);

    // Disk reflects renamed file and cascaded references in layout & topology.
    expect(Object.keys(dir.snapshotFiles()).sort()).toEqual([
      'layouts/dc1-hall.json',
      PROJECT_FOLDER_ENTRY,
      'racks/t0-leaf-rack-8x64x800g.json',
      'racks/t1-spine-rack.json',
      'topologies/spine-leaf.yaml',
    ]);
    expect(dir.readTextSync('racks/t1-spine-rack-8x64x800g.json')).toBeUndefined();
    expect(dir.readTextSync('layouts/dc1-hall.json')).toContain('t1-spine-rack');
    expect(dir.readTextSync('layouts/dc1-hall.json')).not.toContain('t1-spine-rack-8x64x800g');
    expect(dir.readTextSync('topologies/spine-leaf.yaml')).toContain('rack_design: t1-spine-rack');
    expect(dir.readTextSync('topologies/spine-leaf.yaml')).not.toContain('t1-spine-rack-8x64x800g');

    // Bound folder reflects the new file set and clears dirty state.
    const boundFolder = useAppStore.getState().folder!;
    expect(boundFolder.files.map((f) => f.path).sort()).toEqual([
      'layouts/dc1-hall.json',
      'racks/t0-leaf-rack-8x64x800g.json',
      'racks/t1-spine-rack.json',
      'topologies/spine-leaf.yaml',
    ]);
    expect(boundFolder.itemFiles.racks).toEqual({
      't0-leaf-rack-8x64x800g': 'racks/t0-leaf-rack-8x64x800g.json',
      't1-spine-rack': 'racks/t1-spine-rack.json',
    });
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    // 3. Follow-up Save performs 0 writes and 0 removes; Reload loads cleanly.
    dir.writeEvents.length = 0;
    dir.operations.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(dir.operations).toEqual([]);

    const reloadBtn = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!;
    await act(async () => {
      reloadBtn.dispatch('click');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useAppStore.getState().project.rackDesigns.map((d) => d.id)).toEqual([
      't0-leaf-rack-8x64x800g',
      't1-spine-rack',
    ]);
  });

  it('deletes a removed layout file on Save (0 writes), updates folder binding, and prunes the emptied layouts directory', async () => {
    const env = installEnv({ chromium: true });
    const rackA = newDesign('rack-a', 'Rack A', 'mgx-48ru', 'RA');
    const layoutA = newLayout('dc1-hall', 'DC1 Hall');
    const seedProject = {
      ...emptyProject('Layout Delete Cluster'),
      rackDesigns: [rackA],
      layouts: [layoutA],
    };
    const initialFiles = Object.fromEntries(projectToFolder(seedProject).writes.map((w) => [w.path, w.text]));
    const dir = new FakeFsDirectoryHandle('layout-delete-cluster', initialFiles);
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(dir.readTextSync('layouts/dc1-hall.json')).toBeDefined();

    // Delete `dc1-hall` in memory -> delete-only Save plan (`writes: []`, `deletes: ['layouts/dc1-hall.json']`).
    act(() => {
      useAppStore.getState().remove('layouts', 'dc1-hall');
    });
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(1);

    dir.writeEvents.length = 0;
    dir.operations.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    expect(dir.writeEvents).toEqual([]);
    expect(dir.operations).toEqual([
      { kind: 'remove', path: 'layouts/dc1-hall.json' },
      { kind: 'remove', path: 'layouts' },
    ]);
    expect(dir.readTextSync('layouts/dc1-hall.json')).toBeUndefined();
    expect(dir.hasDirectory('layouts')).toBe(false);
    expect(Object.keys(dir.snapshotFiles()).sort()).toEqual([PROJECT_FOLDER_ENTRY, 'racks/rack-a.json']);

    // Bound folder reflects removal and dirty state clears.
    const boundFolder = useAppStore.getState().folder!;
    expect(boundFolder.files.map((f) => f.path)).toEqual(['racks/rack-a.json']);
    expect(boundFolder.itemFiles.layouts).toEqual({});
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    // Follow-up Save is a no-op and Reload keeps 0 layouts with 0 problems.
    dir.operations.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(dir.operations).toEqual([]);

    const reloadBtn = env.container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!;
    await act(async () => {
      reloadBtn.dispatch('click');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useAppStore.getState().project.layouts).toEqual([]);
  });

  it('lists files about to be deleted that changed on disk in the conflict dialog, supports Cancel/Reload, and applies writes+deletes on Overwrite', async () => {
    const env = installEnv({ chromium: true });
    const rackA = newDesign('rack-a', 'Rack A', 'mgx-48ru', 'RA');
    const layoutA = newLayout('dc1-hall', 'DC1 Hall');
    const seedProject = {
      ...emptyProject('Conflict Delete Cluster'),
      rackDesigns: [rackA],
      layouts: [layoutA],
    };
    const initialFiles = Object.fromEntries(projectToFolder(seedProject).writes.map((w) => [w.path, w.text]));
    const dir = new FakeFsDirectoryHandle('conflict-delete-cluster', initialFiles);
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    // 1. Delete `dc1-hall` in memory AND modify `layouts/dc1-hall.json` externally on disk.
    act(() => {
      useAppStore.getState().remove('layouts', 'dc1-hall');
    });
    const externalLayoutText = dir.readTextSync('layouts/dc1-hall.json')!.replace('DC1 Hall', 'DC1 Hall (External)');
    dir.seedFile('layouts/dc1-hall.json', externalLayoutText, 95_000);

    dir.operations.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(dir.operations).toEqual([]);
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);
    expect(env.container.textContent).toContain('layouts/dc1-hall.json');

    // Cancel keeps the file on disk and keeps local deletion in memory.
    act(() => {
      clickButton(env.container, 'Cancel');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.readTextSync('layouts/dc1-hall.json')).toBe(externalLayoutText);
    expect(useAppStore.getState().project.layouts).toEqual([]);

    // Save -> Reload brings back the externally modified layout from disk.
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);
    await act(async () => {
      clickButton(env.container, 'Reload');
    });
    expect(useAppStore.getState().project.layouts.map((l) => l.name)).toEqual(['DC1 Hall (External)']);

    // 2. Rename `rack-a` -> `rack-b` AND externally modify `racks/rack-a.json` (the file to be deleted).
    act(() => {
      useAppStore.getState().renameItem('rackDesigns', 'rack-a', 'rack-b');
    });
    const externalRackText = dir.readTextSync('racks/rack-a.json')!.replace('Rack A', 'Rack A (External)');
    dir.seedFile('racks/rack-a.json', externalRackText, 99_000);

    dir.operations.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(dir.operations).toEqual([]);
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(1);
    expect(env.container.textContent).toContain('racks/rack-a.json');
    expect(dir.readTextSync('racks/rack-b.json')).toBeUndefined();
    expect(dir.readTextSync('racks/rack-a.json')).toBe(externalRackText);

    // Overwrite writes `racks/rack-b.json` FIRST, then removes `racks/rack-a.json`.
    await act(async () => {
      clickButton(env.container, 'Overwrite');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.operations).toEqual([
      { kind: 'write', path: 'racks/rack-b.json' },
      { kind: 'remove', path: 'racks/rack-a.json' },
    ]);
    expect(dir.readTextSync('racks/rack-a.json')).toBeUndefined();
    expect(dir.readTextSync('racks/rack-b.json')).toBeDefined();
    expect(useAppStore.getState().folder?.itemFiles.racks).toEqual({ 'rack-b': 'racks/rack-b.json' });
  });

  it('Save As writes the whole folder to a fresh target with zero deletes even after renames and deletes in the source folder', async () => {
    const env = installEnv({ chromium: true });
    const rackA = newDesign('rack-a', 'Rack A', 'mgx-48ru', 'RA');
    const layoutA = newLayout('dc1-hall', 'DC1 Hall');
    const seedProject = {
      ...emptyProject('Source Cluster'),
      rackDesigns: [rackA],
      layouts: [layoutA],
    };
    const initialFiles = Object.fromEntries(projectToFolder(seedProject).writes.map((w) => [w.path, w.text]));
    const sourceDir = new FakeFsDirectoryHandle('source-cluster', initialFiles);
    env.setNextDirectory(sourceDir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    // Rename `rack-a` -> `rack-b` and delete `dc1-hall` in memory.
    act(() => {
      useAppStore.getState().renameItem('rackDesigns', 'rack-a', 'rack-b');
      useAppStore.getState().remove('layouts', 'dc1-hall');
    });

    // Save As into a fresh folder `target-copy` (which has an unrelated README.md).
    const targetDir = new FakeFsDirectoryHandle('target-copy', {
      'README.md': '# Target Copy\n',
    });
    targetDir.operations.length = 0;
    env.setNextDirectory(targetDir);

    await act(async () => {
      clickButton(env.container, 'Save As');
    });

    // Zero deletes in `target-copy`; writes only the current project files; source folder stays untouched.
    expect(targetDir.operations.filter((op) => op.kind === 'remove')).toEqual([]);
    expect(targetDir.operations.map((op) => op.path).sort()).toEqual([
      PROJECT_FOLDER_ENTRY,
      'racks/rack-b.json',
    ]);
    expect(Object.keys(targetDir.snapshotFiles()).sort()).toEqual([
      'README.md',
      PROJECT_FOLDER_ENTRY,
      'racks/rack-b.json',
    ]);
    expect(Object.keys(sourceDir.snapshotFiles()).sort()).toEqual([
      'layouts/dc1-hall.json',
      PROJECT_FOLDER_ENTRY,
      'racks/rack-a.json',
    ]);
    expect(useAppStore.getState().file?.name).toBe('target-copy');

    // Follow-up Save on the bound target folder emits 0 writes and 0 removes.
    targetDir.operations.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(targetDir.operations).toEqual([]);
  });

  it('saves a new device into a sibling file when devices/default.json was unreadable on Open, preserving the original file without a false conflict', async () => {
    const env = installEnv({ chromium: true });
    const leaf = { ...newDevice('acme-leaf'), name: 'Acme Leaf Switch' };
    const server = { ...newDevice('acme-server'), name: 'Acme Server' };
    const seed = { ...emptyProject('Acme Lab'), devices: [leaf, server] };
    const seedWrites = projectToFolder(seed).writes;
    const files = Object.fromEntries(seedWrites.map((w) => [w.path, w.text]));
    const validDevicesJson = files['devices/default.json']!;
    const brokenDevicesJson = validDevicesJson.replace(/\n {2}\]\n\}\n?$/, ',\n  ]\n}\n');
    expect(() => JSON.parse(brokenDevicesJson)).toThrow();
    files['devices/default.json'] = brokenDevicesJson;

    const dir = new FakeFsDirectoryHandle('acme-lab', files);
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });

    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(1);
    expect(env.container.textContent).toContain('devices/default.json: invalid JSON');
    act(() => {
      clickButton(env.container, 'OK');
    });

    // Add a new switch in memory and check its resolved inspector source path.
    const added = { ...newDevice('added-switch'), name: 'Added Switch' };
    act(() => {
      useAppStore.getState().upsert('devices', added);
    });
    expect(selectItemSource(useAppStore.getState(), 'devices', added.id)).toBe('devices/default-2.json (new)');

    // Save writes `devices/default-2.json` cleanly with zero conflict dialog and leaves `devices/default.json` intact.
    dir.writeEvents.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/default-2.json']);
    expect(dir.readTextSync('devices/default.json')).toBe(brokenDevicesJson);
    expect(selectItemSource(useAppStore.getState(), 'devices', added.id)).toBe('devices/default-2.json');

    // Fix the trailing comma in `devices/default.json` externally and Reload -> all 3 devices load cleanly.
    dir.seedFile('devices/default.json', validDevicesJson);
    await act(async () => {
      clickButton(env.container, '⟳');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useAppStore.getState().project.devices.map((d) => d.name)).toEqual([
      'Acme Leaf Switch',
      'Acme Server',
      'Added Switch',
    ]);
  });

  it('warns plainly about unreadable files on disk instead of blaming an outside change when Save must target an unreadable file', async () => {
    const env = installEnv({ chromium: true });
    const brokenDevicesJson = '{ "schema": "dc-lab/device@1", "items": [ { "id": "sw-old" }, ] }\n';
    const brokenRackJson = '{ "schema": "dc-lab/rack-design@1", "name": "Old Pod", }\n';
    const manifestText = jsonText({
      schema: PROJECT_FOLDER_SCHEMA,
      name: 'Literal Manifest Lab',
      propertyDefs: [],
      builtinProperties: {},
      devices: [{ schema: DEVICE_SCHEMA, path: 'devices/default.json' }],
      racks: [{ schema: 'dc-lab/rack-design@1', path: 'racks/*.json' }],
    });

    const dir = new FakeFsDirectoryHandle('literal-lab', {
      [PROJECT_FOLDER_ENTRY_JSON]: manifestText,
      'devices/default.json': brokenDevicesJson,
      'racks/pod-a.json': brokenRackJson,
    });
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(1);
    act(() => {
      clickButton(env.container, 'OK');
    });

    // Add a device targeting the literal-only unreadable `devices/default.json` and a rack targeting unreadable `racks/pod-a.json`.
    act(() => {
      useAppStore.getState().upsert('devices', { ...newDevice('new-sw'), name: 'New Switch' });
      useAppStore.getState().upsert('rackDesigns', newDesign('pod-a', 'Replacement Pod A', 'mgx-48ru', 'PA'));
    });

    dir.writeEvents.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });

    // Dialog must NOT blame an external change; it must state the files could not be read when opened.
    expect(dir.writeEvents).toEqual([]);
    const title = env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0];
    expect(title?.textContent).toBe('Unreadable files on disk');
    expect(env.container.textContent).not.toContain('changed outside DC Lab since this folder was loaded');
    expect(env.container.textContent).toContain('could not be read when this folder was opened');
    expect(env.container.textContent).toContain('devices/default.json');
    expect(env.container.textContent).toContain('racks/pod-a.json');
    expect(env.container.textContent).toContain('discarding any unread content on disk');

    // Cancel keeps both unreadable files untouched on disk.
    act(() => {
      clickButton(env.container, 'Cancel');
    });
    expect(dir.readTextSync('devices/default.json')).toBe(brokenDevicesJson);
    expect(dir.readTextSync('racks/pod-a.json')).toBe(brokenRackJson);

    // If the user also edits `main.dclab.json` externally AND renames the project, Save reports BOTH changed and unreadable files.
    act(() => {
      useAppStore.getState().renameProject('Literal Manifest Lab v2');
    });
    dir.seedFile(PROJECT_FOLDER_ENTRY_JSON, manifestText.replace('Literal Manifest Lab', 'External Rename'), 99_000);
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    const combinedTitle = env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0];
    expect(combinedTitle?.textContent).toBe('Files changed or unreadable on disk');
    expect(env.container.textContent).toContain('changed outside DC Lab since this folder was loaded');
    expect(env.container.textContent).toContain('could not be read when this folder was opened');
    expect(env.container.textContent).toContain('main.dclab.json');
    expect(env.container.textContent).toContain('devices/default.json');

    // Overwrite writes all planned files and clears unreadable tracking so a subsequent edit + Save succeeds cleanly.
    await act(async () => {
      clickButton(env.container, 'Overwrite');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path).sort()).toEqual([
      'devices/default.json',
      'main.dclab.json',
      'racks/pod-a.json',
    ]);

    dir.writeEvents.length = 0;
    act(() => {
      useAppStore.getState().update('devices', 'new-sw', (d) => ({ ...d, name: 'New Switch v2' }));
    });
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/default.json']);
  });

  it('classifies an unreadable file that changed externally after Open as changed on disk, and writes cleanly if it was deleted externally', async () => {
    const env = installEnv({ chromium: true });
    const manifestText = jsonText({
      schema: PROJECT_FOLDER_SCHEMA,
      name: 'Literal External Edit Lab',
      propertyDefs: [],
      builtinProperties: {},
      devices: [{ schema: DEVICE_SCHEMA, path: 'devices/default.json' }],
    });
    const dir = new FakeFsDirectoryHandle('literal-ext-lab', {
      [PROJECT_FOLDER_ENTRY_JSON]: manifestText,
      'devices/default.json': '{ broken v1',
    });
    env.setNextDirectory(dir);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    await act(async () => {
      clickButton(env.container, 'Open');
    });
    act(() => {
      clickButton(env.container, 'OK');
    });
    act(() => {
      useAppStore.getState().upsert('devices', { ...newDevice('local-sw'), name: 'Local Switch' });
    });

    // External edit to the unreadable file after Open -> Save reports it as changed outside DC Lab.
    dir.seedFile('devices/default.json', '{ broken v2', 88_000);
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    const changedTitle = env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0];
    expect(changedTitle?.textContent).toBe('Files changed on disk');
    expect(env.container.textContent).toContain('changed outside DC Lab since this folder was loaded');
    expect(env.container.textContent).toContain('devices/default.json');
    act(() => {
      clickButton(env.container, 'Cancel');
    });

    // Removing the unreadable file on disk leaves no unread content to lose -> Save writes cleanly without a dialog.
    const devicesSubdir = await dir.getDirectoryHandle('devices');
    await devicesSubdir.removeEntry('default.json');
    dir.writeEvents.length = 0;
    await act(async () => {
      clickButton(env.container, 'Save');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(dir.writeEvents.map((w) => w.path)).toEqual(['devices/default.json']);
  });
});
