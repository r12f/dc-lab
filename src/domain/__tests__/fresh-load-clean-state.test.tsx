import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDevice } from '../device/factory';

type Listener = (ev: FakeDomEvent) => void;

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  returnValue?: string;
  button?: number;
  target: unknown;
  srcElement: unknown;
  currentTarget: unknown;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  private listeners = new Map<string, { capture: Listener[]; bubble: Listener[] }>();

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
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return (this as unknown as FakeText).data;
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== '') this.appendChild(this.ownerDocument.createTextNode(v));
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

  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = { capture: [], bubble: [] };
      this.listeners.set(type, bucket);
    }
    const list = capture ? bucket.capture : bucket.bubble;
    if (!list.includes(fn)) list.push(fn);
  }

  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = capture ? bucket.capture : bucket.bubble;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatch(type: string): FakeDomEvent {
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      button: 0,
      target: this,
      srcElement: this,
      currentTarget: this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      const fns = chain[i].listeners.get(type)?.capture;
      if (!fns) continue;
      ev.currentTarget = chain[i];
      for (const fn of [...fns]) {
        fn(ev);
        if (stopped) break;
      }
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      const fns = chain[i].listeners.get(type)?.bubble;
      if (!fns) continue;
      ev.currentTarget = chain[i];
      for (const fn of [...fns]) {
        fn(ev);
        if (stopped) break;
      }
    }
    return ev;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.data = data;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = v;
  }
}

class FakeIFrameElement {}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  private attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  value = '';
  checked = false;
  selected = false;
  disabled = false;
  type = '';

  constructor(tagName: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tagName : tagName.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.namespaceURI = isSvg ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml';
  }

  get options(): FakeElement[] {
    return this.childNodes.filter(
      (c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION',
    );
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(v: string) {
    this.attrs.set('class', v);
  }

  get classList() {
    return {
      contains: (cls: string) =>
        (this.attrs.get('class') ?? '')
          .split(/\s+/)
          .filter(Boolean)
          .includes(cls),
    };
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'value') this.value = str;
    if (name === 'disabled') this.disabled = true;
    if (name === 'type') this.type = str;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (pred(c)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  readonly defaultView: Record<string, unknown> & {
    dispatchBeforeUnload(): FakeDomEvent;
  };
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
        if (!list.includes(fn)) list.push(fn);
        winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        const list = winListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatchBeforeUnload: () => {
        const ev: FakeDomEvent = {
          type: 'beforeunload',
          bubbles: false,
          cancelable: true,
          defaultPrevented: false,
          target: this,
          srcElement: this,
          currentTarget: null,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        for (const fn of [...(winListeners.get('beforeunload') ?? [])]) fn(ev);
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

function installBrowserEnv(initialStorage: Record<string, string> = {}) {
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

  const mem = new Map<string, string>(Object.entries(initialStorage));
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
  doc.defaultView.showDirectoryPicker = async () => {
    const abort = new Error('User aborted');
    abort.name = 'AbortError';
    throw abort;
  };
  doc.defaultView.showOpenFilePicker = async () => [];
  doc.defaultView.localStorage = storage;

  const confirms: string[] = [];
  let confirmResult = true;

  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = storage;
  delete g.indexedDB;
  g.confirm = (msg: string) => {
    confirms.push(String(msg));
    return confirmResult;
  };
  g.alert = () => {};
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  return {
    container,
    doc,
    confirms,
    setConfirmResult: (v: boolean) => {
      confirmResult = v;
    },
  };
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  vi.restoreAllMocks();
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('fresh page load and browser reload clean initial state', () => {
  it('starts clean on a fresh page load (empty localStorage): no dirty indicator, no New discard prompt, and no beforeunload warning until edited', async () => {
    const env = installBrowserEnv();
    vi.resetModules();

    const { useAppStore } = await import('../../state/store');
    const { TopBar } = await import('../../app/top-bar');

    // Initial store & SSR snapshots start clean (`project === savedProject`).
    expect(useAppStore.getInitialState().project).toBe(useAppStore.getInitialState().savedProject);
    expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
    expect(useAppStore.getState().project.name).toBe('Untitled project');
    expect(useAppStore.getState().file).toBeUndefined();

    const ssrHtml = renderToStaticMarkup(<TopBar />);
    expect(ssrHtml).toContain('<span class="file-name">unsaved</span>');
    expect(ssrHtml).toContain('title="Not saved to a folder yet"');
    expect(ssrHtml).not.toContain('file-dirty');
    expect(ssrHtml).not.toContain('unsaved changes');

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    const getStatusEl = () => env.container.queryAll((el) => el.classList.contains('file-status'))[0]!;
    const getDirtyEls = () => env.container.queryAll((el) => el.classList.contains('file-dirty'));
    const clickNew = () => {
      const btn = env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'New')[0]!;
      btn.dispatch('click');
    };

    // 1. Fresh untouched mount: clean `unsaved`, no `•`, no `beforeunload` interception.
    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getStatusEl().getAttribute('title')).toBe('Not saved to a folder yet');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // 2. Clicking `New` on the untouched empty project does not prompt to discard unsaved changes.
    act(() => {
      clickNew();
    });
    expect(env.confirms).toEqual([]);
    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getStatusEl().getAttribute('title')).toBe('Not saved to a folder yet');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // 3. Modifying the project marks it dirty (`unsaved•`), enables `beforeunload`, and prompts on `New`.
    act(() => {
      useAppStore.getState().upsert('devices', newDevice('tor-sw-1'));
    });
    expect(getStatusEl().textContent).toBe('unsaved•');
    expect(getStatusEl().getAttribute('title')).toBe('Not saved to a folder yet (unsaved changes)');
    expect(getDirtyEls()).toHaveLength(1);
    const unloadDirty = env.doc.defaultView.dispatchBeforeUnload();
    expect(unloadDirty.defaultPrevented).toBe(true);
    expect(unloadDirty.returnValue).toBe('');

    // 4. Undoing back to the untouched baseline restores the clean state without saving.
    act(() => {
      useAppStore.getState().undo();
    });
    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getStatusEl().getAttribute('title')).toBe('Not saved to a folder yet');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

    // 5. Redoing the edit re-marks dirty; clicking `New` prompts and accepting resets to clean.
    act(() => {
      useAppStore.getState().redo();
    });
    expect(getDirtyEls()).toHaveLength(1);

    env.setConfirmResult(false);
    act(() => {
      clickNew();
    });
    expect(env.confirms).toEqual(['Discard unsaved changes to the current project?']);
    expect(useAppStore.getState().project.devices).toHaveLength(1);
    expect(getDirtyEls()).toHaveLength(1);

    env.setConfirmResult(true);
    act(() => {
      clickNew();
    });
    expect(env.confirms).toEqual([
      'Discard unsaved changes to the current project?',
      'Discard unsaved changes to the current project?',
    ]);
    expect(useAppStore.getState().project.devices).toHaveLength(0);
    expect(getStatusEl().textContent).toBe('unsaved');
    expect(getDirtyEls()).toHaveLength(0);
    expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);
  });

  it('starts clean after a browser reload when localStorage holds persisted tab state or legacy v2 autosave', async () => {
    for (const persisted of [
      JSON.stringify({ state: { tab: 'layout' }, version: 3 }),
      JSON.stringify({
        state: {
          tab: 'topo',
          project: { schema: 'dc-lab/project@1', name: 'Legacy Autosaved', devices: [] },
        },
        version: 2,
      }),
    ]) {
      const env = installBrowserEnv({ 'dc-lab:autosave': persisted });
      vi.resetModules();

      const { useAppStore } = await import('../../state/store');
      const { TopBar } = await import('../../app/top-bar');

      const expectedTab = JSON.parse(persisted).state.tab as string;
      expect(useAppStore.getState().tab).toBe(expectedTab);
      expect(useAppStore.getState().project.name).toBe('Untitled project');
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);

      activeRoot = createRoot(env.container as unknown as Element);
      act(() => {
        activeRoot!.render(<TopBar />);
      });

      const statusEl = env.container.queryAll((el) => el.classList.contains('file-status'))[0]!;
      expect(statusEl.textContent).toBe('unsaved');
      expect(statusEl.getAttribute('title')).toBe('Not saved to a folder yet');
      expect(env.container.queryAll((el) => el.classList.contains('file-dirty'))).toHaveLength(0);
      expect(env.doc.defaultView.dispatchBeforeUnload().defaultPrevented).toBe(false);

      const newBtn = env.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'New')[0]!;
      act(() => {
        newBtn.dispatch('click');
      });
      expect(env.confirms).toEqual([]);

      act(() => {
        activeRoot?.unmount();
      });
      activeRoot = null;
    }
  });
});
