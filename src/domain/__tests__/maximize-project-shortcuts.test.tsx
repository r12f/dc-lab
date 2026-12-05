import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCanWriteBackOverride } from '../../io/gateway';
import { useMaximize } from '../../state/maximize';
import { PROJECT_FOLDER_ENTRY } from '../project/folder';
import { emptyProject } from '../project/types';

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

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  returnValue?: unknown;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: unknown;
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
    if (!list.some((l) => l.fn === fn && l.capture === capture)) {
      list.push({ fn, capture });
    }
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
      altKey: init.altKey ?? false,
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
    const win = this.ownerDocument?.defaultView;
    if (win) {
      ev.currentTarget = win;
      win.invokeWindowListeners(type, true, ev);
    }
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    if (ev.bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i];
        chain[i].invokeListeners(type, false, ev);
      }
      if (win && !stopped) {
        ev.currentTarget = win;
        win.invokeWindowListeners(type, false, ev);
      }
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
  private _hidden = false;
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  readonly dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  selected = false;
  value = '';
  clientWidth = 1200;
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
  }

  get hidden(): boolean {
    return this._hidden;
  }

  set hidden(v: boolean) {
    this._hidden = Boolean(v);
    if (this._hidden) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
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
    } else if (name === 'hidden') {
      this._hidden = true;
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList.syncFrom('');
    } else if (name === 'disabled') {
      this.disabled = false;
    } else if (name === 'hidden') {
      this._hidden = false;
    }
  }

  closest(selector: string): FakeElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (!(cur instanceof FakeElement)) continue;
      if (selector === '[hidden]' && cur.hidden) return cur;
      if (selector.startsWith('.') && cur.classList.contains(selector.slice(1))) return cur;
      if (cur.tagName === selector.toUpperCase()) return cur;
    }
    return null;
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

interface FakeWindow extends Record<string, unknown> {
  invokeWindowListeners(type: string, capture: boolean, ev: FakeDomEvent): void;
  dispatchKey(
    key: string,
    mods?: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean },
  ): FakeDomEvent;
  dispatchBeforeUnload(): FakeDomEvent;
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  readonly defaultView: FakeWindow;
  private winListeners = new Map<string, { fn: Listener; capture: boolean }[]>();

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
      addEventListener: (type: string, fn: Listener, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = winListeners.get(type) ?? [];
        if (!list.some((l) => l.fn === fn && l.capture === capture)) {
          list.push({ fn, capture });
        }
        winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = winListeners.get(type);
        if (!list) return;
        const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      },
      invokeWindowListeners: (type: string, capture: boolean, ev: FakeDomEvent) => {
        const list = [...(winListeners.get(type) ?? [])];
        for (const entry of list) {
          if (entry.capture === capture) entry.fn(ev);
        }
      },
      dispatchKey: (key: string, mods = {}) => {
        return this.body.dispatch('keydown', {
          bubbles: true,
          cancelable: true,
          key,
          ctrlKey: mods.ctrlKey ?? false,
          metaKey: mods.metaKey ?? false,
          altKey: mods.altKey ?? false,
          shiftKey: mods.shiftKey ?? false,
        });
      },
      dispatchBeforeUnload: () => {
        const ev: FakeDomEvent = {
          type: 'beforeunload',
          bubbles: false,
          cancelable: true,
          defaultPrevented: false,
          key: '',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: this,
          srcElement: this,
          currentTarget: null,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        this.defaultView.invokeWindowListeners('beforeunload', true, ev);
        this.defaultView.invokeWindowListeners('beforeunload', false, ev);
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

function installEnv() {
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
  let nextDirectory: FakeFsDirectoryHandle | undefined;
  const pickerCalls: unknown[] = [];
  const confirms: string[] = [];
  const alerts: string[] = [];
  let confirmResult = true;

  doc.defaultView.showDirectoryPicker = async (opts?: unknown) => {
    pickerCalls.push(opts);
    if (!nextDirectory) {
      const abort = new Error('User aborted');
      abort.name = 'AbortError';
      throw abort;
    }
    const dir = nextDirectory;
    nextDirectory = undefined;
    return dir.asHandle();
  };
  doc.defaultView.showOpenFilePicker = async () => [];
  doc.defaultView.localStorage = storage;

  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = storage;
  delete g.indexedDB;
  g.confirm = (msg: string) => {
    confirms.push(String(msg));
    return confirmResult;
  };
  g.alert = (msg: string) => {
    alerts.push(String(msg));
  };
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  setCanWriteBackOverride(true);
  useMaximize.getState().setMaximized(false);

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  return {
    container,
    doc,
    pickerCalls,
    confirms,
    alerts,
    setNextDirectory: (dir: FakeFsDirectoryHandle | undefined) => {
      nextDirectory = dir;
    },
    setConfirmResult: (v: boolean) => {
      confirmResult = v;
    },
  };
}

let resetStoreForCleanup: (() => void) | undefined;

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  setCanWriteBackOverride(undefined);
  useMaximize.getState().setMaximized(false);
  resetStoreForCleanup?.();
  vi.restoreAllMocks();

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function clickButton(
  root: FakeElement,
  pred: (el: FakeElement) => boolean,
  description: string,
): void {
  const btn = root.queryAll((el) => el.tagName === 'BUTTON' && !el.closest('[hidden]') && pred(el))[0];
  expect(btn, `Expected visible button: ${description}`).toBeDefined();
  btn.dispatch('click');
}

describe('designer.canvas.maximize + shell.topbar.project shortcuts and beforeunload guard', () => {
  it('keeps Ctrl+S / Cmd+S / Ctrl+Shift+S / Ctrl+R / Ctrl+O and dirty beforeunload active while maximized, hides .topbar via CSS, and keeps shell.topbar.conflict-dialog visible above maximized canvases', async () => {
    // Verify `src/styles/app.css` hides `.topbar[hidden]` despite `.topbar { display: flex; }`.
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const css = await fsMod.readFile(new URL('../../styles/app.css', import.meta.url), 'utf8');
    const topbarHiddenRule = /\.topbar\[hidden\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(topbarHiddenRule).toMatch(/display\s*:\s*none/);

    const env = installEnv();
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');
    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    resetStoreForCleanup();

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    // 1. Switch to `DC Layout` (`shell.topbar.tabs`), click `+ New` (`layout.left.header`), and Save to `acme-dc/`.
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'DC Layout', 'DC Layout tab');
    });
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New layout',
      );
    });

    const acmeDc = new FakeFsDirectoryHandle('acme-dc');
    env.setNextDirectory(acmeDc);
    await act(async () => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Save', 'Save');
    });

    const coloNamesOnDisk = (dir: FakeFsDirectoryHandle): string[] => {
      const raw = dir.readTextSync('layouts/default.json');
      expect(raw).toBeDefined();
      const parsed = JSON.parse(raw!) as
        | { colos: { id: string; name: string }[] }
        | { colos: { id: string; name: string }[] }[];
      const layout = Array.isArray(parsed) ? parsed[0]! : parsed;
      return layout.colos.map((c) => c.name);
    };

    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01']);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // 2. Add `C02` in normal view via `+ Colo` (`layout.canvas.actions`) and save with `Ctrl+S`.
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo in normal view');
    });
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(true);

    let keyEv = env.doc.defaultView.dispatchKey('s', { ctrlKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01', 'C02']);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // 3. Click `⤢` (`aria-label="Maximize"`) -> `.topbar` stays mounted with `hidden`, add `C03` via `+ Colo`.
    act(() => {
      clickButton(env.container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize');
    });
    expect(useMaximize.getState().maximized).toBe(true);
    const topbarHeader = env.container.queryAll((el) => el.classList.contains('topbar'))[0];
    expect(topbarHeader).toBeDefined();
    expect(topbarHeader!.hidden).toBe(true);

    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo while maximized');
    });

    // While maximized and dirty (`C03` unsaved), `beforeunload` MUST prevent default!
    const buMaxDirty = env.doc.defaultView.dispatchBeforeUnload();
    expect(buMaxDirty.defaultPrevented).toBe(true);
    expect(buMaxDirty.returnValue).toBe('');

    // Press `Ctrl+S` while maximized -> saves `C01`, `C02`, `C03` to `acme-dc/layouts/default.json` and clears dirty!
    await act(async () => {
      keyEv = env.doc.defaultView.dispatchKey('s', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01', 'C02', 'C03']);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // Also verify `Cmd+S` (`metaKey: true`) while maximized after adding `C04`:
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C04 while maximized');
    });
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(true);
    await act(async () => {
      keyEv = env.doc.defaultView.dispatchKey('s', { metaKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(coloNamesOnDisk(acmeDc)).toEqual(['C01', 'C02', 'C03', 'C04']);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // Restore panels (`⤡`) and verify `.file-status` is clean (`acme-dc`, no `.file-dirty` dot):
    act(() => {
      clickButton(env.container, (el) => el.getAttribute('aria-label') === 'Restore panels', 'Restore panels');
    });
    expect(useMaximize.getState().maximized).toBe(false);
    expect(topbarHeader!.hidden).toBe(false);
    expect(env.container.queryAll((el) => el.classList.contains('file-status'))[0]?.textContent).toBe('acme-dc');
    expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);

    // 4. Maximize again and test `Ctrl+Shift+S` (Save As), `Ctrl+R` (Reload), and `Ctrl+O` (Open):
    act(() => {
      clickButton(env.container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize again');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    // `Ctrl+Shift+S` (`key: 'S', ctrlKey: true, shiftKey: true`) -> Save As into `acme-dc-v2`:
    const acmeDcV2 = new FakeFsDirectoryHandle('acme-dc-v2');
    env.setNextDirectory(acmeDcV2);
    await act(async () => {
      keyEv = env.doc.defaultView.dispatchKey('S', { ctrlKey: true, shiftKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(useAppStore.getState().file?.name).toBe('acme-dc-v2');
    expect(coloNamesOnDisk(acmeDcV2)).toEqual(['C01', 'C02', 'C03', 'C04']);

    // `Ctrl+R` while bound to `acme-dc-v2`: externally edit `layouts/default.json` to keep only `C01` + `C02`,
    // then press `Ctrl+R` -> reloads folder in place (preventing browser page reload) while staying maximized!
    const v2Parsed = JSON.parse(acmeDcV2.readTextSync('layouts/default.json')!) as
      | { colos: { id: string; name: string }[]; [k: string]: unknown }
      | { colos: { id: string; name: string }[]; [k: string]: unknown }[];
    const v2Layout = Array.isArray(v2Parsed) ? v2Parsed[0]! : v2Parsed;
    const trimmedLayout = { ...v2Layout, colos: v2Layout.colos.slice(0, 2) };
    acmeDcV2.seedFile(
      'layouts/default.json',
      jsonText(Array.isArray(v2Parsed) ? [trimmedLayout] : trimmedLayout),
      50_000,
    );
    await act(async () => {
      keyEv = env.doc.defaultView.dispatchKey('r', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(useAppStore.getState().project.layouts[0]?.colos.map((c) => c.name)).toEqual(['C01', 'C02']);

    // `Ctrl+O` while maximized -> opens `other-dc` folder cleanly:
    const otherDc = new FakeFsDirectoryHandle('other-dc', {
      [PROJECT_FOLDER_ENTRY]: acmeDc.readTextSync(PROJECT_FOLDER_ENTRY)!.replace('Untitled project', 'Other DC'),
      'layouts/default.json': acmeDc.readTextSync('layouts/default.json')!,
    });
    env.setNextDirectory(otherDc);
    await act(async () => {
      keyEv = env.doc.defaultView.dispatchKey('o', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    expect(useMaximize.getState().maximized).toBe(true);
    expect(useAppStore.getState().file?.name).toBe('other-dc');
    expect(useAppStore.getState().project.name).toBe('Other DC');
    expect(useAppStore.getState().project.layouts[0]?.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);

    // 5. Conflict dialog (`SaveConflictDialog`) & load-problems dialog (`FolderProblemsDialog`) while maximized:
    //    must render OUTSIDE `[hidden]` and `Escape` must close the dialog before un-maximizing!
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C05 on other-dc');
    });
    otherDc.seedFile('layouts/default.json', acmeDcV2.readTextSync('layouts/default.json')!, 90_000);

    await act(async () => {
      keyEv = env.doc.defaultView.dispatchKey('s', { ctrlKey: true });
    });
    expect(keyEv.defaultPrevented).toBe(true);
    const conflictDialog = env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')[0];
    expect(conflictDialog, 'SaveConflictDialog must mount while maximized').toBeDefined();
    expect(conflictDialog!.closest('[hidden]')).toBeNull();

    // First `Escape` cancels `SaveConflictDialog` while keeping the canvas maximized:
    act(() => {
      env.doc.defaultView.dispatchKey('Escape');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'save-conflict-title')).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    // Corrupt a data file and press `Ctrl+R` while maximized -> `FolderProblemsDialog` is visible outside `[hidden]`:
    otherDc.seedFile('devices/broken.json', '{ invalid json', 95_000);
    await act(async () => {
      keyEv = env.doc.defaultView.dispatchKey('r', { ctrlKey: true });
    });
    const problemsDialog = env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')[0];
    expect(problemsDialog, 'FolderProblemsDialog must mount while maximized').toBeDefined();
    expect(problemsDialog!.closest('[hidden]')).toBeNull();

    // First `Escape` closes `FolderProblemsDialog` while staying maximized; second `Escape` restores panels:
    act(() => {
      env.doc.defaultView.dispatchKey('Escape');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      env.doc.defaultView.dispatchKey('Escape');
    });
    expect(useMaximize.getState().maximized).toBe(false);
  });

  it('lets Ctrl+R fall through to page reload when unbound while keeping beforeunload active for unsaved maximized edits', async () => {
    const env = installEnv();
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');
    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    resetStoreForCleanup();

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    // Switch to `DC Layout`, create a new layout in an unbound project (`unsaved`, `canReload === false`), and maximize:
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'DC Layout', 'DC Layout tab');
    });
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New layout',
      );
    });
    act(() => {
      clickButton(env.container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize');
    });

    expect(useMaximize.getState().maximized).toBe(true);
    expect(useAppStore.getState().file).toBeUndefined();

    // `Ctrl+R` is not intercepted as folder reload (`canReload === false`), while `beforeunload` guards unsaved work:
    const ctrlR = env.doc.defaultView.dispatchKey('r', { ctrlKey: true });
    expect(ctrlR.defaultPrevented).toBe(false);

    const beforeUnload = env.doc.defaultView.dispatchBeforeUnload();
    expect(beforeUnload.defaultPrevented).toBe(true);
    expect(beforeUnload.returnValue).toBe('');
  });

  it('preserves Ctrl+S, beforeunload, and GenerateLayoutDialog Escape precedence while maximized in Topo Builder', async () => {
    const env = installEnv();
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');
    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    resetStoreForCleanup();

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    // Switch to `Topo Builder` (`shell.topbar.tabs`), create a topology (`topo.left-top.header`), and Save to `fabric-lab/`:
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Topo Builder', 'Topo Builder tab');
    });
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New topology',
      );
    });

    const fabricDir = new FakeFsDirectoryHandle('fabric-lab');
    env.setNextDirectory(fabricDir);
    await act(async () => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Save', 'Save fabric-lab');
    });
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // Maximize `topo.canvas.toolbar`, open `Generate Layout`, and verify first `Escape` closes the dialog without restoring panels:
    act(() => {
      clickButton(env.container, (el) => el.getAttribute('aria-label') === 'Maximize', 'Maximize topo');
    });
    expect(useMaximize.getState().maximized).toBe(true);

    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(1);

    act(() => {
      env.doc.defaultView.dispatchKey('Escape');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(0);
    expect(useMaximize.getState().maximized).toBe(true);

    // Add a device set group via `+ New` on `topo.canvas.toolbar` while maximized -> dirty `beforeunload` active, `Ctrl+S` writes to `topologies/default.json`:
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.canvas-toolbar') !== null && el.textContent.trim() === '+ New',
        '+ New on topo.canvas.toolbar',
      );
    });
    act(() => {
      const groupMenuItem = env.container.queryAll(
        (el) => el.getAttribute('role') === 'menuitem' && el.textContent.startsWith('Device set group'),
      )[0];
      expect(groupMenuItem).toBeDefined();
      groupMenuItem!.dispatch('click');
    });

    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(true);
    fabricDir.writeEvents.length = 0;

    await act(async () => {
      const saveEv = env.doc.defaultView.dispatchKey('s', { ctrlKey: true });
      expect(saveEv.defaultPrevented).toBe(true);
    });
    expect(fabricDir.writeEvents.map((w) => w.path)).toEqual(['topologies/default.json']);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);
  });
});
