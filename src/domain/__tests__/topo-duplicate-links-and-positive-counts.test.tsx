import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { ItemVariant } from '../items/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom, reconcileTopoBomItems, topoLinkPickKeys, withTopoBomPick } from '../topo/bom';
import { newLinkName } from '../topo/edit';
import { topoHardware } from '../topo/hardware';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { parseVirtual } from '../topo/virtual';
import { parseYaml, type YamlValue } from '../topo/yaml';
import { canAcceptLinkName, TopoInspector } from '../../features/topo/topo-inspector';
import { TopoModule } from '../../features/topo/topo-module';
import { useAppStore } from '../../state/store';
import { SHIPPED_CATALOG } from './catalog-fixture';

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
    this.dispatchBubbling('focus', false);
    this.dispatchBubbling('focusin', true);
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatchBubbling('blur', false);
    this.dispatchBubbling('focusout', true);
  }

  dispatchBubbling(type: string, bubbles = true): void {
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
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

function installFakeDom(): { container: FakeElement } {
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
  return { container };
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

const DUPLICATE_UPLINK_YAML = `schema: dc-lab/topology@1
name: dup-uplinks
device_set_groups:
  leaf_a:
    role: leaf
    count: 8
    device_type: new-switch
    ports:
      up: p{1-8}
  spine_a:
    role: spine
    count: 8
    device_type: new-switch
    ports:
      down: p{1-8}
  spine_b:
    role: spine
    count: 8
    device_type: new-switch
    ports:
      down: p{1-8}
topo:
  - name: uplink
    from: { group: leaf_a, ports: up }
    to:   { group: spine_a, ports: down }
    pattern: { type: round-robin, per_pair: 8 }
    cable: dac-800g
  - name: uplink
    from: { group: leaf_a, ports: up }
    to:   { group: spine_b, ports: down }
    pattern: { type: round-robin, per_pair: 8 }
    cable: dac-800g
`;

describe('Topo Builder duplicate link names, Link BOM SKU isolation, and positive group/partition counts', () => {
  it('flags duplicate link names (including default link <n> collisions), enforces cumulative port-pool oversubscription across duplicate-named links, and disables Generate Layout', () => {
    const vDup = parseVirtual(DUPLICATE_UPLINK_YAML);
    expect(vDup.problems.map((p) => p.message)).toEqual([
      'topo: duplicate link name "uplink"',
      'group leaf_a: pool up needs 16 ports per device across uplink, uplink, pool up has 8',
    ]);

    const vDefaultCollision = parseVirtual(`schema: dc-lab/topology@1
name: default-collision
device_set_groups:
  a: { role: leaf, count: 2, ports: { p: p{1-8} } }
  b: { role: spine, count: 2, ports: { p: p{1-8} } }
topo:
  - name: "link 2"
    from: { group: a, ports: p }
    to:   { group: b, ports: p }
    pattern: { type: mesh, per_pair: 1 }
  - from: { group: a, ports: p }
    to:   { group: b, ports: p }
    pattern: { type: mesh, per_pair: 1 }
  - name: "   "
    from: { group: a, ports: p }
    to:   { group: b, ports: p }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(vDefaultCollision.problems.map((p) => p.message)).toEqual([
      'topo: duplicate link name "link 2"',
      'link 3: name must not be empty',
    ]);

    const parsedDoc = parseYaml(`topo:
  - name: uplink-a
    from: { group: a, ports: p }
    to: { group: b, ports: p }
  - from: { group: a, ports: p }
    to: { group: b, ports: p }
`) as { topo: YamlValue[] };
    expect(canAcceptLinkName(parsedDoc.topo, 0, '')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 0, '   ')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 0, 'uplink-a')).toBe(true);
    expect(canAcceptLinkName(parsedDoc.topo, 0, 'link 2')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 1, 'uplink-a')).toBe(false);
    expect(canAcceptLinkName(parsedDoc.topo, 1, 'link 2')).toBe(true);
    expect(canAcceptLinkName(parsedDoc.topo, 1, 'uplink-b')).toBe(true);

    const unnamedOne = `schema: dc-lab/topology@1
name: t
device_set_groups:
  a: { role: leaf, count: 2, ports: { p: p1 } }
topo:
  - from: { group: a, ports: p }
    to: { group: a, ports: p }
    pattern: { type: mesh, per_pair: 1 }
`;
    expect(newLinkName(unnamedOne, 'link 1')).not.toBe('link 1');

    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;
    try {
      const sw = {
        ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
        name: 'Acme Edge Switch',
      };
      useAppStore.setState({
        project: {
          ...emptyProject(),
          devices: [sw],
          topologies: [
            { id: 'dup', source: DUPLICATE_UPLINK_YAML },
          ],
        },
        selected: { ...prevSelected, topo: 'dup' },
      });
      Object.assign(initial, {
        project: useAppStore.getState().project,
        selected: useAppStore.getState().selected,
      });

      const html = renderToStaticMarkup(<TopoModule />);
      expect(html).toContain('topo: duplicate link name &quot;uplink&quot;');
      expect(html).toContain('group leaf_a: pool up needs 16 ports per device across uplink, uplink, pool up has 8');
      const genBtn = /<button[^>]*>Generate Layout<\/button>/.exec(html)?.[0] ?? '';
      expect(genBtn).toContain('disabled=""');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('isolates per-link Vendor / Model (PN) picks in Link BOM across duplicate-named links and preserves each row across renames', () => {
    const sw = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
      name: 'Acme Edge Switch',
    };
    const variants: ItemVariant[] = [
      {
        id: 'dac-800g-item',
        name: 'Acme DAC-1M',
        target: 'cable',
        itemId: 'dac-800g',
        vendor: 'Acme',
        model: 'DAC-1M',
      },
      {
        id: 'dac-800g-item-2',
        name: 'Acme DAC-2M',
        target: 'cable',
        itemId: 'dac-800g',
        vendor: 'Acme',
        model: 'DAC-2M',
      },
    ];
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProject(), devices: [sw], variants });
    const vDup = parseVirtual(DUPLICATE_UPLINK_YAML);

    expect(topoLinkPickKeys(['uplink', 'uplink'])).toEqual(['link:uplink', 'link:uplink#2']);

    const bom0 = estimateTopoBom(lib, vDup, {});
    expect(bom0.cableBom.map((r) => r.pickKey)).toEqual(['link:uplink', 'link:uplink#2']);
    let items = withTopoBomPick(vDup, undefined, bom0.cableBom[0]!.pickKey!, 'dac-800g-item', 'dac-800g');
    const bomAfterRow0 = estimateTopoBom(lib, vDup, { items });
    expect(bomAfterRow0.cableBom.map((r) => r.vendorModel)).toEqual(['Acme DAC-1M', 'Generic 800G OSFP DAC']);

    const renamedRow0Only = DUPLICATE_UPLINK_YAML.replace('- name: uplink', '- name: uplink-a');
    const itemsRow0Renamed = reconcileTopoBomItems(DUPLICATE_UPLINK_YAML, renamedRow0Only, items, {
      from: 'uplink',
      to: 'uplink-a',
      index: 0,
    });
    const bomRow0Renamed = estimateTopoBom(lib, parseVirtual(renamedRow0Only), { items: itemsRow0Renamed });
    expect(bomRow0Renamed.cableBom.map((r) => [r.link, r.vendorModel])).toEqual([
      ['uplink-a', 'Acme DAC-1M'],
      ['uplink', 'Generic 800G OSFP DAC'],
    ]);

    items = withTopoBomPick(vDup, items, bomAfterRow0.cableBom[1]!.pickKey!, 'dac-800g-item-2', 'dac-800g');
    const bomBothPicked = estimateTopoBom(lib, vDup, { items });
    expect(bomBothPicked.cableBom.map((r) => r.vendorModel)).toEqual(['Acme DAC-1M', 'Acme DAC-2M']);

    const itemsBothAfterRow0Rename = reconcileTopoBomItems(DUPLICATE_UPLINK_YAML, renamedRow0Only, items);
    expect(
      estimateTopoBom(lib, parseVirtual(renamedRow0Only), { items: itemsBothAfterRow0Rename }).cableBom.map((r) => [
        r.link,
        r.vendorModel,
      ]),
    ).toEqual([
      ['uplink-a', 'Acme DAC-1M'],
      ['uplink', 'Acme DAC-2M'],
    ]);

    const renamedRow1 = DUPLICATE_UPLINK_YAML.replace(/(- name: uplink[\s\S]*?)- name: uplink/, '$1- name: uplink-b');
    const itemsBothAfterRow1Rename = reconcileTopoBomItems(DUPLICATE_UPLINK_YAML, renamedRow1, items);
    expect(
      estimateTopoBom(lib, parseVirtual(renamedRow1), { items: itemsBothAfterRow1Rename }).cableBom.map((r) => [
        r.link,
        r.vendorModel,
      ]),
    ).toEqual([
      ['uplink', 'Acme DAC-1M'],
      ['uplink-b', 'Acme DAC-2M'],
    ]);
  });

  it('rejects 0 in GroupPanel Count, Partition count, and LinkPanel Links per pair / duplicate Link name inputs, and flags non-positive counts in parseVirtual', async () => {
    const vZero = parseVirtual(`schema: dc-lab/topology@1
name: zero-counts
device_set_groups:
  g0:
    role: server
    count: 0
    partitions:
      - { key: su, count: 0 }
    ports:
      nic: p1
  g1:
    role: tor
    count: 4
    partitions:
      - { key: su }
    ports:
      down: p{1-4}
topo:
  - name: g0-g1
    from: { group: g0, ports: nic }
    to:   { group: g1, ports: down }
    pattern: { type: mesh, per_pair: 0 }
`);
    expect(vZero.problems.map((p) => p.message)).toEqual([
      'group g0: count must be a positive integer (>= 1)',
      'group g0: partition su count must be a positive integer (>= 1)',
      'group g1: partition su needs a count (or sizes)',
      'g0-g1: pattern per_pair must be a positive integer (>= 1)',
    ]);

    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    let currentSrc = SAMPLE_TOPOLOGY;
    const commits: string[] = [];

    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const renderInspector = (selection: { kind: 'group'; name: string } | { kind: 'link'; index: number }) => {
      const v = parseVirtual(currentSrc);
      const hw = topoHardware(lib, v);
      act(() => {
        root.render(
          <TopoInspector
            lib={lib}
            source={currentSrc}
            virtual={v}
            hardware={hw}
            selection={selection}
            onSelect={() => {}}
            onSource={(next) => {
              currentSrc = next;
              commits.push(next);
            }}
          />,
        );
      });
    };

    const findInput = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;

    const nativeSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const typeAndBlur = (input: FakeElement, val: string) => {
      act(() => {
        input.focus();
        nativeSetter.call(input, val);
        input.dispatchBubbling('input', true);
      });
      act(() => {
        input.blur();
      });
    };

    // 1. `GroupPanel` rejects `0` on both `Partition 1 count` and `Count`, reverting to `4` and `64`:
    renderInspector({ kind: 'group', name: 'server' });
    const countInp = findInput('Count');
    const partCountInp = findInput('Partition 1 count');
    expect(countInp.value).toBe('64');
    expect(partCountInp.value).toBe('4');

    typeAndBlur(partCountInp, '0');
    expect(commits).toHaveLength(0);
    expect(partCountInp.value).toBe('4');

    typeAndBlur(countInp, '0');
    expect(commits).toHaveLength(0);
    expect(countInp.value).toBe('64');

    typeAndBlur(partCountInp, '8');
    expect(commits).toHaveLength(1);
    expect(parseVirtual(currentSrc).groups.find((g) => g.name === 'server')?.partitions[0]?.count).toBe(8);

    // 2. `LinkPanel` rejects duplicate `Link name` (`t0-t1`) and `0` on `Links per pair`, reverting cleanly:
    renderInspector({ kind: 'link', index: 0 });
    const linkNameInp = findInput('Link name');
    const perPairInp = findInput('Links per pair');
    expect(linkNameInp.value).toBe('server-t0');
    expect(perPairInp.value).toBe('1');

    typeAndBlur(linkNameInp, 't0-t1');
    expect(commits).toHaveLength(1);
    expect(linkNameInp.value).toBe('server-t0');

    typeAndBlur(perPairInp, '0');
    expect(commits).toHaveLength(1);
    expect(perPairInp.value).toBe('1');
  });
});
