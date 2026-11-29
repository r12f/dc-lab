import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { DEVICE_TEMPLATES } from '../device/templates';
import { withPassThrough } from '../device/ports';
import { emptyProject, PROJECT_SCHEMA, type Project } from '../project/types';
import { parseOpenedFile, serializeDevice, serializeProject } from '../project/serializer';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { RACK_SCHEMA } from '../rack/types';
import * as downloadMod from '../../io/download';
import { projectFiles } from '../../io/gateway';
import { useAppStore } from '../../state/store';
import { TopBar } from '../../app/top-bar';
import { DeviceInspector } from '../../features/devices/device-inspector';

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
const origOpen = projectFiles.open;
const origSave = projectFiles.save;
const origSaveAs = projectFiles.saveAs;
const origCanWriteBack = projectFiles.canWriteBack;

function installFakeDom(): { container: FakeElement; doc: FakeDocument } {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'localStorage', 'confirm', 'alert', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLIFrameElement']) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  const mem = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, String(v)); },
    removeItem: (k: string) => { mem.delete(k); },
    clear: () => { mem.clear(); },
  };
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.confirm = () => true;
  g.alert = () => {};
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { container, doc };
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  projectFiles.open = origOpen;
  projectFiles.save = origSave;
  projectFiles.saveAs = origSaveAs;
  (projectFiles as { canWriteBack: boolean }).canWriteBack = origCanWriteBack;
  vi.restoreAllMocks();
  useAppStore.getState().setProject(emptyProject());
  useAppStore.getState().bindFile(undefined, undefined);

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('Export device JSON passThroughOf stripping and Topbar Open/Save single-item handle safety', () => {
  it('omits runtime-derived passThroughOf twin port groups from Export device JSON and serializeProject', () => {
    const rawPatchPanel = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('new-patch-panel');
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProject(), devices: [rawPatchPanel] });
    const resolvedPatchPanel = lib.devices.get('new-patch-panel')!;

    // In-memory Library device carries both stored `mpo` and derived `mpo-r` (`passThroughOf: 'mpo'`).
    expect(resolvedPatchPanel.ports.map((g) => ({ id: g.id, passThroughOf: g.passThroughOf }))).toEqual([
      { id: 'mpo', passThroughOf: undefined },
      { id: 'mpo-r', passThroughOf: 'mpo' },
    ]);

    // Clicking `Export device JSON` downloads only stored port groups (`mpo`), with zero `passThroughOf` twins.
    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    const { container } = installFakeDom();
    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <DeviceInspector
          lib={lib}
          device={resolvedPatchPanel}
          readOnly={false}
          onChange={() => {}}
          onDuplicate={() => {}}
          onProfileChange={() => {}}
          selectedPorts={new Set()}
          onSelectPorts={() => {}}
        />,
      );
    });

    const exportBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Export device JSON')[0];
    expect(exportBtn).toBeDefined();
    act(() => {
      exportBtn.dispatch('click');
    });

    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe('new-patch-panel.json');
    const exported = JSON.parse(downloads[0].text) as { schema: string; ports: { id: string; passThroughOf?: string }[] };
    expect(Object.keys(exported)[0]).toBe('schema');
    expect(exported.schema).toBe('dc-lab/device@1');
    expect(exported.ports.map((p) => p.id)).toEqual(['mpo']);
    expect(exported.ports.some((p) => 'passThroughOf' in p)).toBe(false);

    // Built-in pass-through fiber housings also omit derived rear twin groups when exported.
    for (const builtinId of ['fiber-housing-80xmmc16', 'fiber-housing-2ru-144xmpo8']) {
      const d = lib.devices.get(builtinId)!;
      expect(d.ports.some((g) => !!g.passThroughOf)).toBe(true);
      const parsed = JSON.parse(serializeDevice(d)) as { ports: { id: string; passThroughOf?: string }[] };
      expect(parsed.ports.some((g) => !!g.passThroughOf)).toBe(false);
      expect(parsed.ports).toHaveLength(4);
    }

    // `serializeProject` also strips derived twins defensively if present on `project.devices`.
    const projText = serializeProject({ ...emptyProject(), devices: [withPassThrough(rawPatchPanel)] });
    const projJson = JSON.parse(projText) as Project;
    expect(projJson.devices[0].ports.map((p) => p.id)).toEqual(['mpo']);
  });

  it('keeps single-item JSON files unbound on Topbar Open so Save (Ctrl+S) prompts Save As instead of overwriting them with dc-lab/project@1', async () => {
    const { container, doc } = installFakeDom();
    (projectFiles as { canWriteBack: boolean }).canWriteBack = true;

    const inPlaceSaves: { name: string; text: string }[] = [];
    const saveAsCalls: { suggestedName: string; text: string }[] = [];

    projectFiles.save = async (ref, text) => {
      inPlaceSaves.push({ name: ref.name, text });
    };
    projectFiles.saveAs = async (suggestedName, text) => {
      saveAsCalls.push({ suggestedName, text });
      return { name: suggestedName, handle: { name: suggestedName } } as never;
    };

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<TopBar />);
    });

    const clickTopbarButton = (label: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Expected Topbar button "${label}"`).toBeDefined();
      btn.dispatch('click');
    };
    const fileStatusText = () => container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent;

    // 1. Opening a genuine `dc-lab/project@1` file binds its handle so `Save` writes back in place.
    const existingProject: Project = { ...emptyProject('Campus Lab') };
    projectFiles.open = async () => ({
      ref: { name: 'campus-lab.dclab.json', handle: { name: 'campus-lab.dclab.json' } } as never,
      text: serializeProject(existingProject),
    });

    await act(async () => {
      clickTopbarButton('Open');
    });
    expect(fileStatusText()).toBe('campus-lab.dclab.json');

    await act(async () => {
      clickTopbarButton('Save');
    });
    expect(inPlaceSaves).toHaveLength(1);
    expect(inPlaceSaves[0].name).toBe('campus-lab.dclab.json');
    expect(saveAsCalls).toHaveLength(0);

    // 2. Now open exported single-item JSON files (`device`, `rack`, `optic`, `cable`):
    //    none may stay bound to the single-item handle or overwrite it on `Save` / `Ctrl+S`.
    const rawPatchPanel = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('new-patch-panel');
    const singleItemFiles: { name: string; text: string }[] = [
      { name: 'new-patch-panel.json', text: serializeDevice(withPassThrough(rawPatchPanel)) },
      { name: 'rack.json', text: JSON.stringify({ schema: RACK_SCHEMA, ...SHIPPED_CATALOG.racks[0] }) },
      { name: 'optic.json', text: JSON.stringify({ schema: OPTIC_SCHEMA, ...SHIPPED_CATALOG.optics[0] }) },
      { name: 'cable.json', text: JSON.stringify({ schema: CABLE_SCHEMA, ...SHIPPED_CATALOG.cableMedia[0] }) },
    ];

    for (const itemFile of singleItemFiles) {
      expect(parseOpenedFile(itemFile.text).kind).toBe('item');
      inPlaceSaves.length = 0;
      saveAsCalls.length = 0;

      projectFiles.open = async () => ({
        ref: { name: itemFile.name, handle: { name: itemFile.name } } as never,
        text: itemFile.text,
      });

      await act(async () => {
        clickTopbarButton('Open');
      });

      // Single-item handle is NOT bound as active project file; Reload (`⟳`) is disabled.
      expect(useAppStore.getState().file).toBeUndefined();
      expect(fileStatusText()).toBe('unsaved');
      const reloadBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0];
      expect(reloadBtn.disabled).toBe(true);

      // Pressing Ctrl+S (or clicking Save) triggers Save As (`my-project.dclab.json`) instead of overwriting `itemFile.name`!
      await act(async () => {
        (doc.defaultView.dispatchKey as (k: string, m: { ctrlKey: boolean }) => void)('s', { ctrlKey: true });
      });

      expect(inPlaceSaves).toEqual([]);
      expect(saveAsCalls).toHaveLength(1);
      expect(saveAsCalls[0].suggestedName).toBe('untitled-project.dclab.json');
      expect((JSON.parse(saveAsCalls[0].text) as { schema: string }).schema).toBe(PROJECT_SCHEMA);
      expect(fileStatusText()).toBe('untitled-project.dclab.json');
    }
  });
});
