import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { expandTopoConnections } from '../topo/connections';
import { setLinkField, topoDoc } from '../topo/edit';
import { topoHardware } from '../topo/hardware';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { parseVirtual } from '../topo/virtual';
import { parseYaml, type YamlValue } from '../topo/yaml';
import {
  filterKeyOptions,
  formatMapFromValues,
  groupPartitionKeys,
  parseMapFromValues,
  supportedLinkKeyVariables,
} from '../../features/topo/link-panel-editors';
import { TopoInspector } from '../../features/topo/topo-inspector';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';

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
  defaultSelected = false;
  multiple = false;
  type = '';
  oninput: unknown = null;
  onchange: unknown = null;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  private _value = '';
  private _selected = false;

  constructor(tag: string, doc: FakeDocument) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
    if (this.tagName === 'INPUT') this.type = 'text';
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get selected(): boolean {
    return this._selected;
  }

  set selected(v: boolean) {
    const next = Boolean(v);
    if (next && this.tagName === 'OPTION' && this.parentNode instanceof FakeElement && this.parentNode.tagName === 'SELECT' && !this.parentNode.multiple) {
      for (const opt of this.parentNode.options) {
        if (opt !== this) opt._selected = false;
      }
    }
    this._selected = next;
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected) ?? this.options[0];
      return sel ? sel.value : '';
    }
    if (this.tagName === 'OPTION') {
      return this.attributes.get('value') ?? this.textContent;
    }
    return this._value;
  }

  set value(v: string) {
    const s = String(v);
    if (this.tagName === 'SELECT') {
      for (const opt of this.options) {
        opt._selected = opt.value === s;
      }
      return;
    }
    this._value = s;
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === 'disabled') this.disabled = true;
    if (name === 'value' && this.tagName === 'OPTION') this._value = String(val);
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
const pendingRafTimers = new Set<ReturnType<typeof setTimeout>>();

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
    'requestAnimationFrame',
    'cancelAnimationFrame',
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
  g.requestAnimationFrame = (cb: (t: number) => void) => {
    const id = setTimeout(() => {
      pendingRafTimers.delete(id);
      cb(0);
    }, 0);
    pendingRafTimers.add(id);
    return id as unknown as number;
  };
  g.cancelAnimationFrame = (id: number) => {
    const timer = id as unknown as ReturnType<typeof setTimeout>;
    clearTimeout(timer);
    pendingRafTimers.delete(timer);
  };
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { container };
}

afterEach(() => {
  for (const t of pendingRafTimers) clearTimeout(t);
  pendingRafTimers.clear();
  if (unmountActiveRoot) {
    act(() => {
      unmountActiveRoot!();
    });
    unmountActiveRoot = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

describe('Topo Builder link editor (topo.left-bottom.link-editor): key variable chips, filters editor, and map editor', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('renders key variable chips, From/To filters editors, and Map section in SSR with zero "(edit in code)" text', () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const hw = topoHardware(lib, v);

    for (let index = 0; index < v.links.length; index += 1) {
      const html = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          source={SAMPLE_TOPOLOGY}
          virtual={v}
          hardware={hw}
          selection={{ kind: 'link', index }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(html).not.toContain('edit in code');
      expect(html).toContain('aria-label="From filters"');
      expect(html).toContain('aria-label="To filters"');
      expect(html).toContain('<h3>Map</h3>');
      expect(html).toContain('>+ Add filter</button>');
      expect(html).toContain('>+ Add mapping</button>');
    }

    // `server-t0` (`index = 0`): From `server` (`su`), To `t0` (`su`, `plane`)
    const html0 = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(html0).toContain('aria-label="From key variables"');
    expect(html0).toContain('aria-label="To key variables"');
    expect(html0).toContain('>${su}</button>');
    expect(html0).toContain('>${su.index}</button>');
    expect(html0).toContain('>${plane}</button>');
    expect(html0).toContain('>${plane.index}</button>');

    // `t0-t1` (`index = 1`): 4 map rows (`1, 5` -> `1` ... `4, 8` -> `4`)
    const html1 = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 1 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(html1).toContain('aria-label="Link map"');
    expect(html1).toContain('aria-label="Map 1 from"');
    expect(html1).toContain('value="1, 5"');
    expect(html1).toContain('aria-label="Map 1 to"');
    expect(html1).toContain('value="1"');
    expect(html1).toContain('aria-label="Map 4 from"');
    expect(html1).toContain('value="4, 8"');

    // `t1-t2` (`index = 2`): `to.filters` (`plane.index: 1-3`)
    const html2 = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'link', index: 2 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(html2).toContain('aria-label="To filter 1 key"');
    expect(html2).toContain('aria-label="To filter 1 value"');
    expect(html2).toContain('value="1-3"');
    expect(html2).toMatch(/<option value="plane\.index"[^>]*>plane\.index<\/option>/);
  });

  it('inserts ${su} into an empty key via chip click, inserts at caret, updates chips when group changes, edits filters & map, and round-trips YAML byte-identically', async () => {
    const richYaml = `schema: dc-lab/topology@1
name: lossless-roundtrip
dc:
  id: dc-north  # facility code

# Group definitions
device_set_groups:
  server:
    role: server   # compute tier
    count: 64
    partitions:
      - { key: su, count: 4 }
    ports:
      nic: p{1-8}  # 8 NIC ports

  t0:
    role: tor
    count: 32
    partitions:
      - { key: su,    count: 4 }
      - { key: plane, count: 8, per: su }
    ports:
      down: etp{1-16}
      up:   etp{17-32}

  t1:
    role: leaf
    count: 32
    partitions:
      - { key: plane, count: 2 }
    ports:
      down: etp{1-32}

  mgmt:
    role: oob
    count: 2
    ports:
      oob: eth{1-32}

# Link specs
topo:
  - name: server-t0               # server to tor link
    from: { group: server, ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }

  - name: t0-t1                   # untouched sibling link
    from: { group: t0, key: "\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }

# Mapping kept intact
mapping:
  - group: server
    members:
      - { select: { su: "*" }, set_keys: { su: "\${label.su}" } }
`;

    let currentSrc = richYaml;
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
    const nativeSelectSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;

    const findInput = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findSelect = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findZone = (ariaLabel: string) =>
      container.queryAll((el) => el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findButtonIn = (zone: FakeElement, text: string) =>
      zone.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === text)[0]!;
    const findButtonByAria = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === ariaLabel)[0]!;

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

    const changeSelect = (sel: FakeElement, val: string) => {
      act(() => {
        nativeSelectSetter.call(sel, val);
        sel.dispatchBubbling('change', true);
      });
    };

    const click = (btn: FakeElement) => {
      act(() => {
        const notPrevented = btn.dispatchBubbling('mousedown', true);
        if (!notPrevented && btn.ownerDocument.activeElement && btn.ownerDocument.activeElement !== btn) {
          // mousedown preventDefault preserved input focus & selection
        }
        btn.dispatchBubbling('click', true);
      });
    };

    /** Assert every line outside `topo[0]` in `currentSrc` is byte-identical to `richYaml`. */
    const expectUnrelatedLinesByteIdentical = () => {
      const origHead = richYaml.slice(0, richYaml.indexOf('  - name: server-t0'));
      const curHead = currentSrc.slice(0, currentSrc.indexOf('  - name: server-t0'));
      expect(curHead).toBe(origHead);

      const origTail = richYaml.slice(richYaml.indexOf('  - name: t0-t1'));
      const curTail = currentSrc.slice(currentSrc.indexOf('  - name: t0-t1'));
      expect(curTail).toBe(origTail);
    };

    // --- 1. Chip inserts `${su}` into an empty `from key` ---
    renderLink(0);
    const fromKeyInput = findInput('from key');
    expect(fromKeyInput.value).toBe('');
    const fromChipsZone = findZone('From key variables');
    expect(fromChipsZone.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent)).toEqual([
      '${su}',
      '${su.index}',
    ]);

    click(findButtonIn(fromChipsZone, '${su}'));
    renderLink(0);
    expect(findInput('from key').value).toBe('${su}');
    expect(currentSrc).toContain('    from: { group: server, ports: nic, key: "${su}" }');
    expect(parseVirtual(currentSrc).problems.filter((p) => p.message.startsWith('server-t0'))).toEqual([]);
    expect(parseVirtual(currentSrc).links[0].links).toBe(512);
    expectUnrelatedLinesByteIdentical();

    // Caret insertion on `to key`: place caret inside `${su}.` and click `${plane}` -> `${su}.${plane}`
    const toKeyInput = findInput('to key');
    act(() => {
      toKeyInput.focus();
      nativeInputSetter.call(toKeyInput, '${su}.');
      toKeyInput.dispatchBubbling('input', true);
      toKeyInput.setSelectionRange(6, 6);
    });
    const toChipsZone = findZone('To key variables');
    expect(toChipsZone.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent)).toEqual([
      '${su}',
      '${plane}',
      '${su.index}',
      '${plane.index}',
    ]);
    click(findButtonIn(toChipsZone, '${plane}'));
    renderLink(0);
    expect(findInput('to key').value).toBe('${su}.${plane}');
    expect(parseVirtual(currentSrc).problems.filter((p) => p.message.startsWith('server-t0')).map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 1, 2, 3, 4',
      'server-t0: t0 has no matching server instance for key "${su}.${plane}" 1.1, 1.2, 1.3, …, 4.8 (32 values)',
    ]);

    // Restore `from key` to empty so `richYaml` baseline matches before testing filters & map round-trip
    typeAndBlur(findInput('to key'), '${su}');
    renderLink(0);
    typeAndBlur(findInput('from key'), '');
    renderLink(0);
    expect(currentSrc).toBe(richYaml);

    // --- 2. Changing group updates Key variable chips dynamically ---
    const beforeGroupSwitch = currentSrc;
    changeSelect(findSelect('from group'), 't1');
    renderLink(0);
    expect(
      findZone('From key variables')
        .queryAll((el) => el.tagName === 'BUTTON')
        .map((b) => b.textContent),
    ).toEqual(['${plane}', '${plane.index}']);

    // Switching to unpartitioned `mgmt` hides the From key variable chips completely
    changeSelect(findSelect('from group'), 'mgmt');
    renderLink(0);
    expect(container.queryAll((el) => el.getAttribute('aria-label') === 'From key variables')).toHaveLength(0);

    // Restore `currentSrc` back to `beforeGroupSwitch` (`richYaml`)
    currentSrc = beforeGroupSwitch;
    renderLink(0);

    // --- 3. Filters editor: add, edit (`plane.index: 1-15`), and remove a filter ---
    // Switch link 1 (`t0-t1`, where `to` is `t1` with `plane: 2`, 16 devices/plane) or test on `topo[0]` `to` (`t0` has `su` and `plane`)!
    const toFiltersZone = findZone('To filters');
    click(findButtonIn(toFiltersZone, '+ Add filter'));
    renderLink(0);
    expect(findSelect('To filter 1 key').value).toBe('su');
    expect(findInput('To filter 1 value').value).toBe('1');
    expect(currentSrc).toContain('    to:   { group: t0,     key: "${su}", ports: down, filters: { su: "1" } }');
    expectUnrelatedLinesByteIdentical();

    // Change filter key select to `plane.index` and value to `1-15`
    changeSelect(findSelect('To filter 1 key'), 'plane.index');
    renderLink(0);
    expect(findSelect('To filter 1 key').value).toBe('plane.index');
    typeAndBlur(findInput('To filter 1 value'), '1-15');
    renderLink(0);
    expect(findInput('To filter 1 value').value).toBe('1-15');
    expect(currentSrc).toContain('    to:   { group: t0,     key: "${su}", ports: down, filters: { plane.index: "1-15" } }');
    expect(parseVirtual(currentSrc).links[0].to.filters).toEqual({ 'plane.index': '1-15' });
    expectUnrelatedLinesByteIdentical();

    // Edit to comma-range `1-3,7` (quoted in flow map) and single scalar `2` (quoted as YAML string `"2"`)
    typeAndBlur(findInput('To filter 1 value'), '1-3,7');
    renderLink(0);
    expect(currentSrc).toContain('filters: { plane.index: "1-3,7" }');
    changeSelect(findSelect('To filter 1 key'), 'plane');
    renderLink(0);
    typeAndBlur(findInput('To filter 1 value'), '2');
    renderLink(0);
    expect(currentSrc).toContain('filters: { plane: "2" }');

    // Removing the last filter row removes `filters` completely and restores `richYaml` byte-for-byte
    click(findButtonByAria('Remove to filter plane'));
    renderLink(0);
    expect(currentSrc).not.toContain('filters:');
    expect(currentSrc).toBe(richYaml);

    // --- 4. Map editor on `t0-t1` (index 1): add mapping `["1", "5"] -> "1"`, verify YAML string types, and remove it ---
    renderLink(1);
    const mapSection = container.queryAll((el) => el.tagName === 'SECTION' && el.textContent.startsWith('Map'))[0]!;
    click(findButtonIn(mapSection, '+ Add mapping'));
    renderLink(1);
    expect(findInput('Map 1 from').value).toBe('1');
    expect(findInput('Map 1 to').value).toBe('1');

    typeAndBlur(findInput('Map 1 from'), '1, 5');
    renderLink(1);
    expect(findInput('Map 1 from').value).toBe('1, 5');
    expect(findInput('Map 1 to').value).toBe('1');
    expect(currentSrc).toContain('    map:\n      - { from: ["1", "5"], to: "1" }\n');

    // Verify parsed YAML stores strings (`["1", "5"]`, `"1"`), never numbers
    const parsedDoc = parseYaml(currentSrc) as { topo: { map?: { from: unknown[]; to: unknown }[] }[] };
    expect(parsedDoc.topo[1].map).toEqual([{ from: ['1', '5'], to: '1' }]);
    expect(typeof parsedDoc.topo[1].map![0].from[0]).toBe('string');
    expect(typeof parsedDoc.topo[1].map![0].from[1]).toBe('string');
    expect(typeof parsedDoc.topo[1].map![0].to).toBe('string');
    expect(parseVirtual(currentSrc).problems.filter((p) => p.message.startsWith('t0-t1'))).toEqual([]);
    expect(currentSrc.slice(0, currentSrc.indexOf('  - name: t0-t1'))).toBe(
      richYaml.slice(0, richYaml.indexOf('  - name: t0-t1')),
    );
    expect(currentSrc.slice(currentSrc.indexOf('# Mapping kept intact'))).toBe(
      richYaml.slice(richYaml.indexOf('# Mapping kept intact')),
    );

    // Removing the last mapping row removes `map:` completely and restores `richYaml` byte-for-byte!
    click(findButtonByAria('Remove mapping 1'));
    renderLink(1);
    expect(currentSrc).not.toContain('    map:');
    expect(currentSrc).toBe(richYaml);
  });

  it('writes filters as a flow map even on block-formatted link ends, surfaces invalid filter keys via parseVirtual, and supports ${<key>.index} in keys', () => {
    const blockLinkYaml = `schema: dc-lab/topology@1
name: block-link
device_set_groups:
  a:
    role: leaf
    count: 16
    partitions:
      - { key: su, count: 4 }
    ports:
      up: etp{1-16}
  b:
    role: spine
    count: 16
    partitions:
      - { key: su, count: 4 }
    ports:
      down: etp{1-16}
topo:
  - name: a-b
    from:
      group: a
      ports: up
    to:
      group: b
      ports: down
    pattern:
      type: mesh
      per_pair: 1
`;
    // 1. Adding `filters` on a block `from:` writes `filters: { su.index: 1-3 }` as a flow map, and removing restores exact YAML
    const withFilter = setLinkField(blockLinkYaml, 0, ['from', 'filters', 'su.index'], '1-3');
    expect(withFilter).toContain('    from:\n      group: a\n      ports: up\n      filters: { su.index: 1-3 }\n');
    expect(setLinkField(withFilter, 0, ['from', 'filters', 'su.index'], undefined)).toBe(blockLinkYaml);

    // 2. Invalid filter key surfaces through `parseVirtual` problems and renders `(invalid)` option in `<select>`
    const withInvalidFilter = setLinkField(blockLinkYaml, 0, ['from', 'filters', 'bogus'], '1');
    const vBad = parseVirtual(withInvalidFilter);
    expect(vBad.problems.map((p) => p.message)).toContain('a-b: from filter bogus: bogus is not a partition key of a');
    const badHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={withInvalidFilter}
        virtual={vBad}
        hardware={topoHardware(lib, vBad)}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(badHtml).toContain('bogus (invalid)');

    // 3. `${su.index}` key chip value validates cleanly in `parseVirtual` and matches `expandTopoConnections`
    const keyedByIdx = setLinkField(
      setLinkField(blockLinkYaml, 0, ['from', 'key'], '${su.index}'),
      0,
      ['to', 'key'],
      '${su.index}',
    );
    const vIdx = parseVirtual(keyedByIdx);
    expect(vIdx.problems).toEqual([]);
    // 4 su.index instances (1..4), each with 4 devices on `a` and 4 devices on `b` -> 4 * (4 * 4) = 64 links
    expect(vIdx.links[0].links).toBe(64);
    expect(expandTopoConnections(lib, vIdx)).toHaveLength(64);

    // 4. Unit checks on pure helpers in `link-panel-editors.tsx`
    const doc = topoDoc(SAMPLE_TOPOLOGY);
    const groups = doc.device_set_groups as Record<string, YamlValue>;
    expect(groupPartitionKeys(groups, 't0')).toEqual(['su', 'plane']);
    expect(groupPartitionKeys(groups, 'constructor')).toEqual([]);
    expect(supportedLinkKeyVariables(['su', 'plane']).map((c) => c.token)).toEqual([
      '${su}',
      '${plane}',
      '${su.index}',
      '${plane.index}',
    ]);
    expect(filterKeyOptions(['su', 'plane'])).toEqual(['su', 'plane', 'su.index', 'plane.index']);
    expect(parseMapFromValues(' 1, 5 , ')).toEqual(['1', '5']);
    expect(formatMapFromValues(['1', '5'])).toBe('1, 5');
  });
});
