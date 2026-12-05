import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { formatExportError } from '../../io/download';
import { isTopoExportLocked, useTopoExport } from '../../state/topo-export';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';

const lib = new Library(BUILTIN_CATALOG, emptyProject());

const SCALE_200K_YAML = `schema: dc-lab/topology@1
name: pod-200k
dc:
  id: dc1
device_set_groups:
  t0:
    role: tor
    count: 4000
    id_format: "{dc.id}-su{su:4}-t0-{set.device.index:2}"
    partitions:
      - { key: su, count: 1000 }
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "osfp{1-50}", optic: osfp-800g-dr8-ihs }
  t1:
    role: leaf
    count: 4000
    id_format: "{dc.id}-su{su:4}-t1-{set.device.index:2}"
    partitions:
      - { key: su, count: 1000 }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-50}", optic: osfp-800g-dr8-ihs }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to: { group: t1, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 10 }
    cable: mpo16-smf
`;

type Listener = (ev: unknown) => void;

class FakeNode {
  nodeType: number;
  nodeName: string;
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
    if (this.nodeType === 3) return (this as unknown as FakeText).data;
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(this.ownerDocument.createTextNode(v));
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
    if (idx === -1) this.childNodes.push(child);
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
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((l) => !(l.fn === fn && l.capture === capture)),
    );
  }

  invokeListeners(type: string, capture: boolean, ev: unknown): void {
    const list = this.listeners.get(type);
    if (!list) return;
    for (const item of [...list]) {
      if (item.capture === capture) item.fn(ev);
    }
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string, doc: FakeDocument) {
    super(3, '#text', doc);
    this.data = data;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = v;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  style: Record<string, unknown> = {};
  attributes = new Map<string, string>();
  disabled = false;
  selected = false;
  defaultSelected = false;
  type = '';
  oninput: unknown = null;
  onchange: unknown = null;
  value = '';

  constructor(tag: string, doc: FakeDocument) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
    if (this.tagName === 'INPUT') this.type = 'text';
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === 'disabled') this.disabled = true;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  click(): void {
    if (this.disabled) return;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev = {
      type: 'click',
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      button: 0,
      detail: 1,
      target: this,
      srcElement: this,
      currentTarget: null as FakeNode | null,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners('click', true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i++) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners('click', false, ev);
    }
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (n: FakeNode) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) visit(c);
    };
    visit(this);
    return out;
  }
}

class FakeIFrameElement extends FakeElement {}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown>;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.defaultView = {
      document: this,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      Event: class {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

const prevGlobals = new Map<string, unknown>();
const activeUnmounts: (() => void)[] = [];

function installFakeDom(winExtras: Record<string, unknown> = {}): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'alert', 'localStorage', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement']) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
  Object.assign(doc.defaultView, winExtras);
  const memStorage = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => memStorage.get(k) ?? null,
    setItem: (k: string, v: string) => { memStorage.set(k, String(v)); },
    removeItem: (k: string) => { memStorage.delete(k); },
    clear: () => { memStorage.clear(); },
  };
  g.document = doc;
  g.window = doc.defaultView;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, container };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  useTopoExport.getState().cancel();
});

afterEach(() => {
  useTopoExport.getState().cancel();
  while (activeUnmounts.length) {
    const unmount = activeUnmounts.pop()!;
    act(() => {
      unmount();
    });
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

describe('Topo Builder Export Connections CSV error reporting & cross-tab single-flight lock', () => {
  it('catches QuotaExceededError and NotAllowedError without unhandled rejections, aborts partial writables, and alerts the user', async () => {
    const v = parseVirtual(SCALE_200K_YAML);
    const hw = topoHardware(lib, v);
    const alerts: string[] = [];
    let abortedWritable = false;

    const { container, doc } = installFakeDom({
      showOpenFilePicker: async () => [],
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async () => {
            throw new DOMException('Disk full', 'QuotaExceededError');
          },
          close: async () => {},
          abort: async () => {
            abortedWritable = true;
          },
        }),
      }),
    });
    (globalThis as Record<string, unknown>).alert = (msg: string) => alerts.push(msg);

    const { createRoot } = await import('react-dom/client');
    const { TopoBomPane } = await import('../../features/topo/topo-bom');
    const root = createRoot(container as unknown as Element);
    activeUnmounts.push(() => root.unmount());

    act(() => {
      root.render(
        createElement(TopoBomPane, {
          lib,
          topo: v,
          hardware: hw,
          source: SCALE_200K_YAML,
          settings: {},
          filename: 'pod-200k',
          onChange: () => {},
        }),
      );
    });

    const findExportConnBtn = () =>
      container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Connections'),
      )[0];

    await act(async () => {
      findExportConnBtn().click();
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(abortedWritable).toBe(true);
    expect(alerts).toEqual(['Export Connections CSV failed: QuotaExceededError: Disk full']);
    expect(findExportConnBtn().textContent).toBe('Export Connections CSV');
    expect(findExportConnBtn().disabled).toBe(false);
    const alertBadge = container.queryAll((el) => el.getAttribute('role') === 'alert')[0];
    expect(alertBadge?.textContent).toBe('Export Connections CSV failed: QuotaExceededError: Disk full');

    // User cancellation (`AbortError`) clears state quietly with 0 new alerts.
    doc.defaultView.showSaveFilePicker = async () => {
      throw new DOMException('User cancelled', 'AbortError');
    };
    await act(async () => {
      findExportConnBtn().click();
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(alerts).toHaveLength(1);
    expect(isTopoExportLocked()).toBe(false);

    // `NotAllowedError` from `showSaveFilePicker` is caught and reported.
    doc.defaultView.showSaveFilePicker = async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    };
    await act(async () => {
      findExportConnBtn().click();
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(alerts).toEqual([
      'Export Connections CSV failed: QuotaExceededError: Disk full',
      'Export Connections CSV failed: NotAllowedError: Permission denied',
    ]);
    expect(formatExportError(new DOMException('', 'QuotaExceededError'))).toBe('QuotaExceededError');
  });

  it('preserves export progress and single-flight lock across TopoBomPane unmount/remount (tab/topology switches) and cancels cleanly on setProject', async () => {
    const v = parseVirtual(SCALE_200K_YAML);
    const hw = topoHardware(lib, v);
    const alerts: string[] = [];

    let activeStreams = 0;
    let maxConcurrentStreams = 0;
    let writeCalls = 0;
    let releaseBlockedWrite: (() => void) | undefined;
    let writableAborted = false;

    const { doc, container: container1 } = installFakeDom({
      showOpenFilePicker: async () => [],
      showSaveFilePicker: async () => ({
        createWritable: async () => {
          activeStreams += 1;
          if (activeStreams > maxConcurrentStreams) maxConcurrentStreams = activeStreams;
          return {
            write: async () => {
              writeCalls += 1;
              // Let chunk 1 complete so progress advances > 0%, then hold chunk 2 in-flight.
              if (writeCalls === 2) {
                await new Promise<void>((resolve) => {
                  releaseBlockedWrite = resolve;
                });
              }
            },
            close: async () => {
              activeStreams -= 1;
            },
            abort: async () => {
              writableAborted = true;
              activeStreams -= 1;
            },
          };
        },
      }),
    });
    (globalThis as Record<string, unknown>).alert = (msg: string) => alerts.push(msg);

    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { TopoBomPane } = await import('../../features/topo/topo-bom');
    const root1 = createRoot(container1 as unknown as Element);
    activeUnmounts.push(() => root1.unmount());

    act(() => {
      root1.render(
        createElement(TopoBomPane, {
          lib,
          topo: v,
          hardware: hw,
          source: SCALE_200K_YAML,
          settings: {},
          filename: 'pod-200k',
          onChange: () => {},
        }),
      );
    });

    const btnOn = (c: FakeElement) =>
      c.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Connections'))[0];

    // Start stream #1 and wait until chunk 2 is paused in-flight.
    await act(async () => {
      btnOn(container1).click();
      await flushMicrotasks();
    });
    expect(activeStreams).toBe(1);
    expect(isTopoExportLocked()).toBe(true);
    expect(btnOn(container1).disabled).toBe(true);
    expect(btnOn(container1).textContent).toMatch(/^Exporting Connections \(\d+%\)…$/);

    // Simulate switching away to Rack Designer (unmounting TopoBomPane #1) and back to Topo Builder (mounting TopoBomPane #2).
    act(() => {
      root1.unmount();
    });
    activeUnmounts.pop();

    const container2 = doc.createElement('div');
    doc.body.appendChild(container2);
    const root2 = createRoot(container2 as unknown as Element);
    activeUnmounts.push(() => root2.unmount());

    act(() => {
      root2.render(
        createElement(TopoBomPane, {
          lib,
          topo: v,
          hardware: hw,
          source: SCALE_200K_YAML,
          settings: {},
          filename: 'other-topo',
          onChange: () => {},
        }),
      );
    });

    // Remounted TopoBomPane reflects the active background export and blocks concurrent clicks!
    const remountedBtn = btnOn(container2);
    expect(remountedBtn.disabled).toBe(true);
    expect(remountedBtn.textContent).toMatch(/^Exporting Connections \(\d+%\)…$/);
    expect(remountedBtn.getAttribute('title')).toContain('Exporting pod-200k-connections.csv');

    // Even a direct programmatic click or bypassed disabled flag cannot start a 2nd stream.
    remountedBtn.disabled = false;
    await act(async () => {
      remountedBtn.click();
      await flushMicrotasks();
    });
    expect(maxConcurrentStreams).toBe(1);
    expect(activeStreams).toBe(1);

    // Replacing the active project (`New` / `Open` -> `setProject`) cancels the in-flight stream cleanly without firing error alerts.
    await act(async () => {
      useAppStore.getState().setProject(emptyProject('Fresh Project'));
      releaseBlockedWrite?.();
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(writableAborted).toBe(true);
    expect(alerts).toEqual([]);
    expect(isTopoExportLocked()).toBe(false);
    expect(btnOn(container2).disabled).toBe(false);
    expect(btnOn(container2).textContent).toBe('Export Connections CSV');
  });
});
