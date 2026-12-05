import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { buildUnifiedTopoBomLines, estimateTopoBom } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { addLink, setLinkField } from '../topo/edit';
import { expandVirtualLinks, planLinkInstanceSlices } from '../topo/expand';
import { topoHardware } from '../topo/hardware';
import { portUse } from '../topo/ports';
import { ruleText } from '../topo/rule';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { parseVirtual, TOPOLOGY_SCHEMA } from '../topo/virtual';
import { linkMapKeyGuidance } from '../../features/topo/link-panel-editors';
import { TopoBomPane } from '../../features/topo/topo-bom';
import { TopoDiagramView } from '../../features/topo/topo-diagram';
import { TopoInspector } from '../../features/topo/topo-inspector';
import { TopoModule } from '../../features/topo/topo-module';
import { useAppStore } from '../../state/store';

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
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected) ?? this.options[0];
      return sel ? (sel.getAttribute('value') ?? sel.textContent) : '';
    }
    return this._value;
  }

  set value(v: string) {
    if (this.tagName === 'SELECT') {
      const s = String(v);
      for (const opt of this.options) {
        opt.selected = (opt.getAttribute('value') ?? opt.textContent) === s;
      }
      return;
    }
    this._value = String(v);
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === 'disabled') this.disabled = true;
    if (this.tagName === 'INPUT' && name === 'value') this._value = String(val);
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

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  dispatchBubbling(type: string, bubbles = true): boolean {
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
    return !ev.defaultPrevented;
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
    HTMLSelectElement: FakeElement,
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
  for (const k of [
    'window',
    'document',
    'IS_REACT_ACT_ENVIRONMENT',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLIFrameElement',
  ]) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { container };
}

function decodeStreamedCsv(lib: Library, v: ReturnType<typeof parseVirtual>): string {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (const { chunk } of streamTopoConnectionsCsv(lib, v)) {
    chunks.push(decoder.decode(chunk, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail) chunks.push(tail);
  return chunks.join('');
}

afterEach(async () => {
  if (unmountActiveRoot) {
    await act(async () => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
    await new Promise((r) => setTimeout(r, 0));
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

describe('Topo Builder link map endpoint key validation, sizing, Link BOM, diagram rules, and LinkMapEditor UX', () => {
  const lib = new Library(SHIPPED_CATALOG, emptyProject());

  it('flags map without to.key (t1-t2 repro), refuses to collapse targets onto an unkeyed pool, and renders clean rule text', () => {
    const partialMapYaml = setLinkField(SAMPLE_TOPOLOGY, 2, ['map'], [
      { from: ['1', '2'], to: '1' },
      { from: ['3', '4'], to: '2' },
    ]);

    const v = parseVirtual(partialMapYaml);
    expect(v.problems.map((p) => p.message)).toEqual([
      't1-t2: map requires from.key and to.key (to.key is not set)',
    ]);

    const t1t2 = v.links.find((l) => l.name === 't1-t2')!;
    expect(t1t2.links).toBeUndefined();
    expect(t1t2.fromPorts).toBeUndefined();
    expect(t1t2.toPorts).toBeUndefined();

    // Unkeyed `to` must not receive collapsed connections or port demand from `t1-t2`:
    const byName = new Map(v.groups.map((g) => [g.name, g]));
    expect(planLinkInstanceSlices(byName, t1t2)).toEqual([]);
    expect(expandVirtualLinks(v.groups, v.links).get(t1t2)).toEqual([]);
    expect(expandTopoConnections(lib, v).filter((c) => c.linkName === 't1-t2')).toEqual([]);
    expect(portUse(byName.get('t2')!, v).used.get('down')).toBe(0);

    // Rule label in `topo.canvas.viewport` names the missing endpoint key with zero malformed spaces/plurals:
    expect(ruleText(t1t2)).toEqual([
      't1-t2 · ? links',
      't1 plane → t2 (map needs to.key) · round-robin ? over ? x2',
    ]);

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS);
    expect(diagram.lines.filter((ln) => ln.link === t1t2.index)).toEqual([]);
    const svgHtml = renderToStaticMarkup(
      <TopoDiagramView topo={v} diagram={diagram} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svgHtml).toContain('t1 plane → t2 (map needs to.key) · round-robin ? over ? x2');
    expect(svgHtml).not.toContain('1 t2  (map)');
  });

  it('flags map without from.key and to.key (unkeyed new link repro), never multiplies duplicate links or Link BOM cables, and disables Generate Layout', () => {
    const withNewLink = addLink(SAMPLE_TOPOLOGY, {
      name: 'link',
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      map: [
        { from: ['1', '2'], to: '1' },
        { from: ['3', '4'], to: '2' },
      ],
      cable: 'dac-800g',
    }).source;

    const v = parseVirtual(withNewLink);
    // Reports ONLY the missing `from.key` / `to.key` problem — never bogus 4x port-pool overflow (128 / 256 ports):
    expect(v.problems.map((p) => p.message)).toEqual(['link: map requires from.key and to.key']);

    const added = v.links.find((l) => l.name === 'link')!;
    expect(added.links).toBeUndefined();
    expect(added.fromPorts).toBeUndefined();
    expect(added.toPorts).toBeUndefined();

    // Rule label never emits `4 server s → 1 t0  (map)`:
    expect(ruleText(added)).toEqual([
      'link · ? links',
      'server → t0 (map needs from.key, to.key) · mesh ? x ? per pair',
    ]);

    // Link BOM and Unified BOM never quadruple 2,048 -> 8,192 links or cables:
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.links).toBe(512 + 128 + 32);
    const linkRow = bom.cableBom.find((r) => r.link === 'link')!;
    expect(linkRow.links).toBeUndefined();
    expect(linkRow.qty).toBe(0);
    expect(buildUnifiedTopoBomLines(lib, bom).some((l) => l.item.startsWith('link '))).toBe(false);

    const bomHtml = renderToStaticMarkup(
      <TopoBomPane lib={lib} topo={v} hardware={hw} source={withNewLink} settings={{}} filename="repro" onChange={() => {}} />,
    );
    expect(bomHtml).not.toContain('8,192');

    const conns = expandTopoConnections(lib, v, hw);
    expect(conns.filter((c) => c.linkName === 'link')).toEqual([]);
    expect(decodeStreamedCsv(lib, v).trimEnd()).toBe(connectionsToCsv(conns));

    // `TopoModule` surfaces the problem in `topo.right.problems` and disables `Generate Layout`:
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;
    try {
      useAppStore.setState({
        project: {
          ...emptyProject(),
          topologies: [{ schema: TOPOLOGY_SCHEMA, id: 'repro', name: 'Repro', source: withNewLink }],
        },
        selected: { ...prevSelected, topo: 'repro' },
      });
      Object.assign(initial, {
        project: useAppStore.getState().project,
        selected: useAppStore.getState().selected,
      });

      const modHtml = renderToStaticMarkup(<TopoModule />);
      expect(modHtml).toContain('link: map requires from.key and to.key');
      const genBtn = /<button[^>]*>Generate Layout<\/button>/.exec(modHtml)?.[0] ?? '';
      expect(genBtn).toContain('disabled=""');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('handles missing from.key, literal keys without ${variable}, unknown partition keys, and malformed YAML map shapes', () => {
    const missingFrom = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports: { nic: p{1-4} }
  t0:
    role: tor
    count: 4
    partitions: [ { key: su, count: 2 } ]
    ports: { down: d{1-4} }
topo:
  - name: s-t0
    from: { group: server, ports: nic }
    to:   { group: t0, key: "\${su}", ports: down }
    map: [ { from: ["1"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(missingFrom.problems.map((p) => p.message)).toEqual([
      's-t0: map requires from.key and to.key (from.key is not set)',
    ]);
    expect(missingFrom.links[0].links).toBeUndefined();
    expect(ruleText(missingFrom.links[0])).toEqual([
      's-t0 · ? links',
      'server → t0 su (map needs from.key) · mesh ? x ? per pair',
    ]);

    // Literal `from.key` without `${variable}` + `map` never falls back to unkeyed pool or prints malformed rule text:
    const literalFrom = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 4, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-4} } }
  b: { role: spine, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-4} } }
topo:
  - name: lit-map
    from: { group: a, key: "su", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ { from: ["1"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(literalFrom.problems.map((p) => p.message)).toEqual([
      'lit-map: from key "su" has no ${variable}',
    ]);
    expect(literalFrom.links[0].links).toBeUndefined();
    expect(expandVirtualLinks(literalFrom.groups, literalFrom.links).get(literalFrom.links[0])).toEqual([]);
    expect(ruleText(literalFrom.links[0])).toEqual([
      'lit-map · ? links',
      'a → b su (map needs from.key) · mesh ? x ? per pair',
    ]);

    // Unknown `${z}` partition key with `map` computes nominal `fanIn` (never `"undefined"` in `ruleText`):
    const unknownVarMap = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 4, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-4} } }
  b: { role: spine, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-4} } }
topo:
  - name: unk-map
    from: { group: a, key: "\${z}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ { from: ["1", "2"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(ruleText(unknownVarMap.links[0])).toEqual([
      'unk-map · ? links',
      '2 a zs → 1 b su (map) · mesh ? x ? per pair',
    ]);
    expect(ruleText(unknownVarMap.links[0]).join(' ')).not.toContain('undefined');

    // Non-list `map`, non-map entries, and scalar non-string `from`:
    const malformedMaps = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 4, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-8} } }
  b: { role: spine, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - name: not-list
    from: { group: a, key: "\${su}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: "1->1"
    pattern: { type: mesh, per_pair: 1 }
  - name: bad-entry
    from: { group: a, key: "\${su}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ "1->1" ]
    pattern: { type: mesh, per_pair: 1 }
  - name: scalar-num-from
    from: { group: a, key: "\${su}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ { from: 1, to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(malformedMaps.problems.map((p) => p.message)).toEqual([
      'not-list: map must be a list',
      'bad-entry: map entries must be maps ({ from, to })',
      'scalar-num-from: map values must be strings ("1", not 1)',
    ]);
  });

  it('guides the user in topo.left-bottom.link-editor when From/To Key is unset, enables + Add mapping once both keys are set, and warns if a key is cleared while keeping rows editable', async () => {
    expect(linkMapKeyGuidance('', '', false)).toBe('Set From key and To key to map partition values.');
    expect(linkMapKeyGuidance('${plane}', '', false)).toBe('Set To key to map partition values.');
    expect(linkMapKeyGuidance('', '${su}', false)).toBe('Set From key to map partition values.');
    expect(linkMapKeyGuidance('${plane}', '${plane}', false)).toBeUndefined();
    expect(linkMapKeyGuidance('${plane}', '', true)).toBe('Map requires From key and To key (To key is not set).');

    let currentSrc = SAMPLE_TOPOLOGY;
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const renderLink = (index: number) => {
      const v = parseVirtual(currentSrc);
      const hw = topoHardware(lib, v);
      act(() => {
        root.render(
          <TopoInspector
            lib={lib}
            source={currentSrc}
            virtual={v}
            hardware={hw}
            selection={{ kind: 'link', index }}
            onSelect={() => {}}
            onSource={(next) => {
              currentSrc = next;
            }}
          />,
        );
      });
    };

    const nativeInputSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const findInput = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findZone = (ariaLabel: string) =>
      container.queryAll((el) => el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findButtonIn = (zone: FakeElement, text: string) =>
      zone.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === text)[0]!;
    const findButtonByAria = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === ariaLabel)[0]!;

    const click = (btn: FakeElement) => {
      act(() => {
        btn.dispatchBubbling('mousedown', true);
        if (!btn.disabled) btn.dispatchBubbling('click', true);
      });
    };

    const typeAndBlur = (input: FakeElement, val: string) => {
      act(() => {
        input.focus();
        nativeInputSetter.call(input, val);
        input.dispatchBubbling('input', true);
      });
      act(() => {
        input.blur();
      });
    };

    // 1. Select `t1-t2` (index 2, where `From` Key is `${plane}` and `To` Key is empty):
    renderLink(2);
    const getMapSection = () =>
      container.queryAll((el) => el.tagName === 'SECTION' && el.textContent.startsWith('Map'))[0]!;
    const addBtnInitial = findButtonIn(getMapSection(), '+ Add mapping');
    expect(addBtnInitial.disabled).toBe(true);
    expect(getMapSection().textContent).toContain('Set To key to map partition values.');

    // 2. Click `${plane}` chip on `To` key -> `+ Add mapping` unlocks immediately:
    click(findButtonIn(findZone('To key variables'), '${plane}'));
    renderLink(2);
    const addBtnUnlocked = findButtonIn(getMapSection(), '+ Add mapping');
    expect(addBtnUnlocked.disabled).toBe(false);
    expect(getMapSection().textContent).not.toContain('Set To key to map partition values.');

    // 3. Add two mappings (`1, 2 -> 1`, `3, 4 -> 2`) and verify clean `0`-problem mapped topology:
    click(addBtnUnlocked);
    renderLink(2);
    click(findButtonIn(getMapSection(), '+ Add mapping'));
    renderLink(2);
    typeAndBlur(findInput('Map 1 from'), '1, 2');
    renderLink(2);
    typeAndBlur(findInput('Map 1 to'), '1');
    renderLink(2);
    typeAndBlur(findInput('Map 2 from'), '3, 4');
    renderLink(2);
    typeAndBlur(findInput('Map 2 to'), '2');
    renderLink(2);

    const vValid = parseVirtual(currentSrc);
    expect(vValid.problems).toEqual([]);
    const t1t2Valid = vValid.links[2]!;
    expect(t1t2Valid).toMatchObject({ links: 32, pairs: 4, fanIn: 2, fromPorts: 2, toPorts: 6 });
    expect(ruleText(t1t2Valid)).toEqual([
      't1-t2 · 32 links',
      '2 t1 planes → 1 t2 plane (map) · round-robin 4 over 3 x2 · each t1 2 up · each t2 ≤ 6 down',
    ]);

    // 4. Clearing `To` Key while mappings exist surfaces inline warning + `parseVirtual` problem while keeping rows removable:
    typeAndBlur(findInput('to key'), '');
    renderLink(2);
    expect(findButtonIn(getMapSection(), '+ Add mapping').disabled).toBe(true);
    expect(getMapSection().textContent).toContain('Map requires From key and To key (To key is not set).');
    expect(parseVirtual(currentSrc).problems.map((p) => p.message)).toEqual([
      't1-t2: map requires from.key and to.key (to.key is not set)',
    ]);

    click(findButtonByAria('Remove mapping 2'));
    renderLink(2);
    click(findButtonByAria('Remove mapping 1'));
    renderLink(2);
    expect(parseVirtual(currentSrc).problems).toEqual([]);
    expect(currentSrc).toBe(SAMPLE_TOPOLOGY);
  });
});
