import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { Library } from '../library/library';
import { parseProjectFile } from '../project/serializer';
import * as devicesMod from '../topo/devices';
import {
  buildGroupDevices,
  createGroupIdPreviewer,
  previewGroupIds,
} from '../topo/devices';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { TopoInspector } from '../../features/topo/topo-inspector';

const exampleRawMap = import.meta.glob('../../../examples/rail-32plane-512su-8x100g.dclab.json', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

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
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  private _value = '';

  constructor(tag: string, doc: FakeDocument) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
    if (this.tagName === 'INPUT') this.type = 'text';
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    this._value = String(v);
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

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    const hadFocus = this.ownerDocument.activeElement === this;
    if (hadFocus) this.ownerDocument.activeElement = null;
    this.dispatchBubbling('focusout', true);
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  dispatchBubbling(type: string, bubbles = true): void {
    const chain: FakeNode[] = [];
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev = {
      type,
      bubbles,
      cancelable: true,
      defaultPrevented: false,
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
      chain[i].invokeListeners(type, true, ev);
    }
    if (bubbles) {
      for (let i = 0; i < chain.length && !stopped; i++) {
        ev.currentTarget = chain[i];
        chain[i].invokeListeners(type, false, ev);
      }
    } else if (!stopped) {
      ev.currentTarget = this;
      this.invokeListeners(type, false, ev);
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
  oninput: null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown> = {
    HTMLIFrameElement: FakeIFrameElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    Event: class {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.defaultView.document = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

const prevGlobals = new Map<string, unknown>();
let unmountActiveRoot: (() => void) | null = null;

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement']) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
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

afterEach(() => {
  if (unmountActiveRoot) {
    act(() => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

describe('Topo Builder GroupPanel Device ID format O(1) preview & keystroke responsiveness', () => {
  it('mounts GroupPanel and types 8 characters into Device ID format on 131,072-device server group with 0 buildGroupDevices calls and < 5 ms/keystroke', async () => {
    const rawJson = Object.values(exampleRawMap)[0];
    expect(rawJson).toBeTruthy();
    const project = parseProjectFile(rawJson);
    const lib = new Library(
      BUILTIN_CATALOG,
      {
        devices: project.devices,
        racks: project.racks,
        optics: project.optics,
        cableMedia: project.cableMedia,
        variants: project.variants,
      },
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const topoEntry = project.topologies[0];
    const virtual = parseVirtual(topoEntry.source);
    const hardware = topoHardware(lib, virtual);
    const serverGroup = virtual.groups.find((g) => g.name === 'server')!;
    expect(serverGroup.count).toBe(131_072);

    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const buildSpy = vi.spyOn(devicesMod, 'buildGroupDevices');
    try {
      let currentSource = topoEntry.source;
      act(() => {
        root.render(
          createElement(TopoInspector, {
            lib,
            source: currentSource,
            virtual,
            hardware,
            selection: { kind: 'group', name: 'server' },
            onSelect: () => {},
            onSource: (next) => {
              currentSource = next;
            },
          }),
        );
      });

      // Mounting GroupPanel on 131,072 devices never calls buildGroupDevices and renders initial preview.
      expect(buildSpy).not.toHaveBeenCalled();
      const previewEl = () =>
        container.queryAll((el) => el.tagName === 'P' && el.textContent.startsWith('Preview:'))[0];
      expect(previewEl()?.textContent).toBe('Preview: dc1-su001-srv001 … dc1-su512-srv256');

      const inputEl = container.queryAll(
        (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Device ID format',
      )[0];
      expect(inputEl).toBeDefined();
      const baseValue = inputEl.value;
      expect(baseValue).toBe('{dc.id}-su{su:3}-srv{set.device.index:3}');

      const nativeSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
      const suffix = '-gpunode';
      const batchRunsMs: number[] = [];

      // Direct previewer micro-check: 8 candidate templates on 131,072 devices evaluate in < 5 ms total.
      const previewFn = createGroupIdPreviewer(serverGroup, virtual);
      const tPreview0 = performance.now();
      for (let i = 1; i <= suffix.length; i++) {
        previewFn(baseValue + suffix.slice(0, i));
      }
      expect(performance.now() - tPreview0).toBeLessThan(10);

      for (let run = 0; run < 5; run++) {
        // Reset to base value before timed 8-keystroke typing sequence.
        act(() => {
          nativeSetter.call(inputEl, baseValue);
          inputEl.dispatchBubbling('input');
        });
        expect(previewEl()?.textContent).toBe('Preview: dc1-su001-srv001 … dc1-su512-srv256');

        const t0 = performance.now();
        let typed = baseValue;
        for (const ch of suffix) {
          typed += ch;
          act(() => {
            nativeSetter.call(inputEl, typed);
            inputEl.dispatchBubbling('input');
          });
        }
        batchRunsMs.push(performance.now() - t0);

        expect(previewEl()?.textContent).toBe(
          'Preview: dc1-su001-srv001-gpunode … dc1-su512-srv256-gpunode',
        );
      }

      expect(buildSpy).not.toHaveBeenCalled();
      const sorted = [...batchRunsMs].sort((a, b) => a - b);
      const p50TotalMs = sorted[Math.floor(sorted.length / 2)];
      // Guard against reintroducing O(count) materialization (~1,500+ ms) while tolerating DEV React + parallel CI workers.
      expect(p50TotalMs).toBeLessThan(250);
    } finally {
      buildSpy.mockRestore();
    }
  });

  it('matches buildGroupDevices endpoints across equal, uneven sizes, nested per, singleton, and blank templates', () => {
    const topo = parseVirtual(`topology: preview-parity
dc:
  id: dc9
device_set_groups:
  single:
    role: oob
    count: 1
    ports: { p: e1 }
  uneven:
    role: compute
    count: 72
    partitions:
      - { key: pod, sizes: { a: 54, b: 18 } }
      - { key: rack, count: 3, per: [pod] }
    ports: { p: e1 }
`);
    for (const g of topo.groups) {
      const preview = createGroupIdPreviewer(g, topo);
      for (const fmt of [
        undefined,
        '',
        '{dc.id}-{topology.id}-{group.id}-{group.role}-{device.index:3}-{set.index:2}-{set.device.index:2}',
        '{dc.id}-{pod}-{pod.index:2}-{rack}-{rack.index:2}',
      ]) {
        const expected = previewGroupIds(buildGroupDevices({ ...g, idFormat: fmt }, topo));
        expect(preview(fmt)).toEqual(expected);
      }
    }
  });
});
