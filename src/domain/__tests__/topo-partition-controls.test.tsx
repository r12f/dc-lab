import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import {
  readPartitionSizesEntries,
  renamePartition,
  setPartitionSizes,
  setPartitionSplit,
} from '../topo/edit';
import { topoHardware } from '../topo/hardware';
import { TOPOLOGY_SCHEMA, parseVirtual } from '../topo/virtual';
import {
  TopoInspector,
  formatPartitionSizes,
  parsePartitionSizes,
  resolvePartitionParentSelect,
} from '../../features/topo/topo-inspector';
import { TopoModule } from '../../features/topo/topo-module';
import { useAppStore } from '../../state/store';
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
    if (
      next &&
      this.tagName === 'OPTION' &&
      this.parentNode instanceof FakeElement &&
      this.parentNode.tagName === 'SELECT' &&
      !this.parentNode.multiple
    ) {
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

afterEach(() => {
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

describe('Topo Builder Partitions controls (topo.left-bottom.partitions): parent dropdown and equal/uneven split toggle', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('adds su then rack, sets rack parent to su (scalar per: su), updates derived Size, renames su -> pod in sync, and clears parent', async () => {
    const initialYaml = `topology: partition-tree-ui
version: 1

# Compute & switch tiers
device_set_groups:
  server:
    role: server   # compute tier
    count: 1008
    ports:
      nic: p{1-4}  # NIC pool

  tor:
    role: tor
    count: 56
    ports:
      down: p{1-18}
`;
    let currentSrc = initialYaml;
    const renameEvents: { group: string; from: string; to: string }[] = [];
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const renderServerGroup = () => {
      const v = parseVirtual(currentSrc);
      const hw = topoHardware(lib, v);
      act(() => {
        root.render(
          <TopoInspector
            lib={lib}
            source={currentSrc}
            virtual={v}
            hardware={hw}
            selection={{ kind: 'group', name: 'server' }}
            onSelect={() => {}}
            onSource={(next) => {
              currentSrc = next;
            }}
            onPartitionRename={(group, from, to) => renameEvents.push({ group, from, to })}
          />,
        );
      });
    };

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const findInput = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findSelect = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findSpan = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'SPAN' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findButton = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === ariaLabel)[0]!;

    const typeAndBlur = (input: FakeElement, val: string) => {
      act(() => {
        input.focus();
        nativeValueSetter.call(input, val);
        input.dispatchBubbling('input', true);
      });
      act(() => {
        input.blur();
      });
    };

    const changeSelect = (sel: FakeElement, val: string) => {
      act(() => {
        nativeValueSetter.call(sel, val);
        sel.dispatchBubbling('change', true);
      });
    };

    const click = (btn: FakeElement) => {
      act(() => {
        btn.dispatchBubbling('click', true);
      });
    };

    renderServerGroup();

    // 1. Add first partition (`part1`), rename to `su`, set count to `4` (Size = 1008 / 4 = 252)
    click(findButton('Add partition'));
    renderServerGroup();
    expect(currentSrc).toContain('    partitions:\n      - { key: part1, count: 1 }\n    ports:\n');
    expect(findSelect('Partition 1 parent').value).toBe('');
    expect(findSelect('Partition 1 parent').options.map((o) => o.textContent)).toEqual(['— (whole group)']);
    expect(findSelect('Partition 1 split').value).toBe('count');
    expect(findSpan('Partition 1 size').textContent).toBe('1008');

    typeAndBlur(findInput('Partition 1 key'), 'su');
    renderServerGroup();
    typeAndBlur(findInput('Partition 1 count'), '4');
    renderServerGroup();
    expect(findSpan('Partition 1 size').textContent).toBe('252');

    // 2. Add second partition, rename to `rack`, set count to `14`
    click(findButton('Add partition'));
    renderServerGroup();
    typeAndBlur(findInput('Partition 2 key'), 'rack');
    renderServerGroup();
    typeAndBlur(findInput('Partition 2 count'), '14');
    renderServerGroup();

    // Row 1 (`su`) does NOT offer `rack` (written below it), preventing cycles; Row 2 (`rack`) offers `— (whole group)` + `su`.
    expect(findSelect('Partition 1 parent').options.map((o) => o.textContent)).toEqual(['— (whole group)']);
    expect(findSelect('Partition 2 parent').options.map((o) => o.textContent)).toEqual(['— (whole group)', 'su']);
    // Before setting `per`, `rack` splits the whole group (`1008 / 14 = 72`).
    expect(findSpan('Partition 2 size').textContent).toBe('72');

    // 3. Set `rack` parent to `su` => YAML `- { key: rack, count: 14, per: su }`, derived Size = `252 / 14 = 18`!
    changeSelect(findSelect('Partition 2 parent'), 'su');
    renderServerGroup();
    expect(currentSrc).toContain('      - { key: su, count: 4 }\n      - { key: rack, count: 14, per: su }\n');
    expect(findSelect('Partition 2 parent').value).toBe('su');
    expect(findSpan('Partition 1 size').textContent).toBe('252');
    expect(findSpan('Partition 2 size').textContent).toBe('18');
    expect(parseVirtual(currentSrc).problems).toEqual([]);

    // 4. Rename `su` -> `pod` via `Partition 1 key` => keeps `rack`'s scalar `per: pod` in sync!
    typeAndBlur(findInput('Partition 1 key'), 'pod');
    renderServerGroup();
    expect(currentSrc).toContain('      - { key: pod, count: 4 }\n      - { key: rack, count: 14, per: pod }\n');
    expect(currentSrc).not.toContain('[pod]');
    expect(findSelect('Partition 2 parent').value).toBe('pod');
    expect(findSelect('Partition 2 parent').options.map((o) => o.textContent)).toEqual(['— (whole group)', 'pod']);
    expect(findSpan('Partition 2 size').textContent).toBe('18');
    expect(renameEvents).toContainEqual({ group: 'server', from: 'su', to: 'pod' });

    // Rename back to `su` and clear `rack` parent (`— (whole group)`) => `per` removed!
    typeAndBlur(findInput('Partition 1 key'), 'su');
    renderServerGroup();
    changeSelect(findSelect('Partition 2 parent'), '');
    renderServerGroup();
    expect(currentSrc).toContain('      - { key: su, count: 4 }\n      - { key: rack, count: 14 }\n');
    expect(currentSrc).not.toContain('per:');
    expect(findSelect('Partition 2 parent').value).toBe('');
    expect(findSpan('Partition 2 size').textContent).toBe('72');

    // Unrelated comments and `tor` group remain byte-identical
    expect(currentSrc).toContain('    role: server   # compute tier');
    expect(currentSrc).toContain('      nic: p{1-4}  # NIC pool');
    expect(currentSrc.slice(currentSrc.indexOf('  tor:'))).toBe(initialYaml.slice(initialYaml.indexOf('  tor:')));
  });

  it('toggles Equal (count) <-> Uneven (sizes) with prefilled range, round-trips 1-511: 252, 512: 126 losslessly, rejects invalid sizes drafts, and keeps problems visible', async () => {
    const scaleYaml = `topology: scale-129k
version: 1
device_set_groups:
  server:
    role: server
    count: 129024
    partitions:
      - { key: su, count: 512 }   # scale units
      - { key: rack, count: 14, per: su }   # racks per su
    ports:
      nic: p{1-8}
`;
    let currentSrc = scaleYaml;
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const renderGroup = () => {
      const v = parseVirtual(currentSrc);
      const hw = topoHardware(lib, v);
      act(() => {
        root.render(
          <TopoInspector
            lib={lib}
            source={currentSrc}
            virtual={v}
            hardware={hw}
            selection={{ kind: 'group', name: 'server' }}
            onSelect={() => {}}
            onSource={(next) => {
              currentSrc = next;
            }}
          />,
        );
      });
    };

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const findInput = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findSelect = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === ariaLabel)[0]!;
    const findSpan = (ariaLabel: string) =>
      container.queryAll((el) => el.tagName === 'SPAN' && el.getAttribute('aria-label') === ariaLabel)[0]!;

    const typeAndBlur = (input: FakeElement, val: string) => {
      act(() => {
        input.focus();
        nativeValueSetter.call(input, val);
        input.dispatchBubbling('input', true);
      });
      act(() => {
        input.blur();
      });
    };

    const changeSelect = (sel: FakeElement, val: string) => {
      act(() => {
        nativeValueSetter.call(sel, val);
        sel.dispatchBubbling('change', true);
      });
    };

    renderGroup();
    expect(findSelect('Partition 1 split').value).toBe('count');
    expect(findSelect('Partition 1 split').options.map((o) => o.textContent)).toEqual([
      'Equal (count)',
      'Uneven (sizes)',
    ]);
    expect(findSpan('Partition 1 size').textContent).toBe('252');
    expect(findSpan('Partition 2 size').textContent).toBe('18');

    // 1. Toggle Partition 1 (`count: 512` of size `252`) to Uneven => writes `"1-512": 252`, removes `count`, Size = `—`
    changeSelect(findSelect('Partition 1 split'), 'sizes');
    renderGroup();
    expect(currentSrc).toContain('      - { key: su, sizes: { "1-512": 252 } }   # scale units\n');
    expect(findSelect('Partition 1 split').value).toBe('sizes');
    expect(findInput('Partition 1 sizes').value).toBe('1-512: 252');
    expect(findSpan('Partition 1 size').textContent).toBe('—');
    // Chained child `rack` (`count: 14, per: su`) still derives `18` because every `su` set has `252` devices!
    expect(findSpan('Partition 2 size').textContent).toBe('18');
    expect(parseVirtual(currentSrc).problems).toEqual([]);

    // 2. Toggle Partition 1 back to Equal => writes `count: 512` (= 512 expanded values), removes `sizes`, restores YAML byte-identically!
    changeSelect(findSelect('Partition 1 split'), 'count');
    renderGroup();
    expect(currentSrc).toBe(scaleYaml);
    expect(findSelect('Partition 1 split').value).toBe('count');
    expect(findInput('Partition 1 count').value).toBe('512');
    expect(findSpan('Partition 1 size').textContent).toBe('252');

    // 3. Also toggle chained Partition 2 (`rack`, `count: 14, per: su`) Uneven <-> Equal => preserves `per: su` & key order!
    changeSelect(findSelect('Partition 2 split'), 'sizes');
    renderGroup();
    expect(currentSrc).toContain('      - { key: rack, sizes: { "1-14": 18 }, per: su }   # racks per su\n');
    expect(findInput('Partition 2 sizes').value).toBe('1-14: 18');
    expect(findSpan('Partition 2 size').textContent).toBe('—');
    expect(parseVirtual(currentSrc).problems).toEqual([]);

    changeSelect(findSelect('Partition 2 split'), 'count');
    renderGroup();
    expect(currentSrc).toBe(scaleYaml);

    // 4. Switch `su` to Uneven and edit `Partition 1 sizes` to `1-511: 252, 512: 126` (lossless key order, no JS array-index reordering!)
    changeSelect(findSelect('Partition 1 split'), 'sizes');
    renderGroup();
    typeAndBlur(findInput('Partition 1 sizes'), '1-511: 252, 512: 126');
    renderGroup();
    expect(currentSrc).toContain('      - { key: su, sizes: { "1-511": 252, "512": 126 } }   # scale units\n');
    expect(findInput('Partition 1 sizes').value).toBe('1-511: 252, 512: 126');
    expect(findSpan('Partition 1 size').textContent).toBe('—');

    // Group sum mismatch problem (`128898` vs `129024`) stays visible in `topo.right.problems` (`TopoModule`)!
    const initialStore = useAppStore.getInitialState();
    const prevProject = initialStore.project;
    const prevSelected = initialStore.selected;
    try {
      const nextProject: Project = {
        ...emptyProject(),
        topologies: [{ schema: TOPOLOGY_SCHEMA, id: 'scale-129k', name: 'Scale 129k', source: currentSrc }],
      };
      const nextSelected = { ...prevSelected, topo: 'scale-129k' };
      Object.assign(initialStore, { project: nextProject, selected: nextSelected });
      useAppStore.setState({ project: nextProject, selected: nextSelected });
      const moduleHtml = renderToStaticMarkup(<TopoModule />);
      expect(moduleHtml).toContain('group server: partition su sizes add up to 128898, count is 129024');
    } finally {
      Object.assign(initialStore, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }

    // 5. Rejects invalid `sizes` input the way other `<Draft>` fields do (reverting to `'1-511: 252, 512: 126'` without editing YAML)
    const beforeInvalid = currentSrc;
    for (const bad of ['', '   ', 'garbage', '5-3: 10', '1-3: 10, 2-4: 10', '1-: 10', '1: 0', '1: -5', '1: 10,', '1: 10, 1: 20']) {
      typeAndBlur(findInput('Partition 1 sizes'), bad);
      expect(currentSrc).toBe(beforeInvalid);
      expect(findInput('Partition 1 sizes').value).toBe('1-511: 252, 512: 126');
    }

    // Switching `1-511: 252, 512: 126` to Equal sets `count` = 512 (expanded number of values) and removes `sizes`
    changeSelect(findSelect('Partition 1 split'), 'count');
    renderGroup();
    expect(findInput('Partition 1 count').value).toBe('512');
    expect(currentSrc).toContain('      - { key: su, count: 512 }   # scale units\n');
    expect(currentSrc).not.toContain('sizes:');
  });

  it('shows invalid per values as (invalid — …) options in SSR & DOM while surfacing parse problems in topo.right.problems', () => {
    const invalidPerYaml = `topology: invalid-per-cases
device_set_groups:
  g_bad:
    role: tor
    count: 24
    partitions:
      - { key: plane, count: 4, per: su }
      - { key: su, count: 2 }
      - { key: pod, count: 3, per: missing }
      - { key: rack, count: 2, per: [plane, su] }
      - { key: self_k, count: 2, per: self_k }
      - { key: empty_k, count: 2, per: "" }
    ports:
      p: e1
`;
    const v = parseVirtual(invalidPerYaml);
    expect(v.problems.length).toBeGreaterThanOrEqual(5);

    const html = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={invalidPerYaml}
        virtual={v}
        hardware={topoHardware(lib, v)}
        selection={{ kind: 'group', name: 'g_bad' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );

    // Forward ref (`plane` above `su`), unknown key (`missing`), multi-key list (`[plane, su]`), self-cycle (`self_k`), and empty `""`
    expect(html).toMatch(/<option value="su" selected="">su \(invalid — must be written above\)<\/option>/);
    expect(html).toMatch(/<option value="missing" selected="">missing \(invalid — not a partition key\)<\/option>/);
    expect(html).toMatch(/<option value="\[plane, su\]" selected="">\[plane, su\] \(invalid — takes one parent key\)<\/option>/);
    expect(html).toMatch(/<option value="self_k" selected="">self_k \(invalid — forms a cycle\)<\/option>/);
    expect(html).toContain('&quot;&quot; (invalid — empty parent)');

    // Problems remain visible in `topo.right.problems`
    const initialStore = useAppStore.getInitialState();
    const prevProject = initialStore.project;
    const prevSelected = initialStore.selected;
    try {
      const nextProject: Project = {
        ...emptyProject(),
        topologies: [{ schema: TOPOLOGY_SCHEMA, id: 'bad-per', name: 'Bad Per', source: invalidPerYaml }],
      };
      const nextSelected = { ...prevSelected, topo: 'bad-per' };
      Object.assign(initialStore, { project: nextProject, selected: nextSelected });
      useAppStore.setState({ project: nextProject, selected: nextSelected });
      const moduleHtml = renderToStaticMarkup(<TopoModule />);
      expect(moduleHtml).toContain('group g_bad: partition plane: per &quot;su&quot; must name a partition written above it');
      expect(moduleHtml).toContain('group g_bad: partition pod: per &quot;missing&quot; is not a partition key of g_bad');
      expect(moduleHtml).toContain('group g_bad: partition rack: per takes one parent key; nest partitions as a chain instead');
    } finally {
      Object.assign(initialStore, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }

    // Legacy 1-element list `per: [su]` where `su` is written above resolves cleanly without `(invalid — …)`
    const legacyValid = resolvePartitionParentSelect([{ key: 'su', count: 2 }, { key: 'plane', count: 4, per: ['su'] }], 1);
    expect(legacyValid).toEqual({ value: 'su', keysAbove: ['su'] });
  });

  it('preserves comma-range keys, block-map partition comments, and CRLF line endings across sizes & split edits', () => {
    expect(parsePartitionSizes('1-3,7: 54, east: 54')).toEqual([
      ['1-3,7', 54],
      ['east', 54],
    ]);
    expect(formatPartitionSizes(parsePartitionSizes('"1-511": 252, "512": 126')!)).toBe('1-511: 252, 512: 126');

    const blockYaml = `device_set_groups:
  server:
    role: server
    count: 270
    partitions:
      - key: zone      # zone key
        count: 5
        per: region    # parent key
    ports:
      nic: p1
`;
    // Block-map partition item switches to `sizes` and back to `count` while keeping inline comments & CRLF!
    const crlfBlock = blockYaml.replace(/\n/g, '\r\n');
    const unevenBlock = setPartitionSplit(crlfBlock, 'server', 0, {
      kind: 'sizes',
      entries: [
        ['1-3,7', 54],
        ['east', 54],
      ],
    });
    expect(unevenBlock).toContain('\r\n');
    expect(unevenBlock).toContain('      - key: zone      # zone key\r\n        sizes: { "1-3,7": 54, east: 54 }\r\n        per: region    # parent key\r\n');
    expect(readPartitionSizesEntries(unevenBlock, 'server', 0)).toEqual([
      ['1-3,7', 54],
      ['east', 54],
    ]);

    const updatedSizesBlock = setPartitionSizes(unevenBlock, 'server', 0, [
      ['1-4', 54],
      ['5', 54],
    ]);
    expect(readPartitionSizesEntries(updatedSizesBlock, 'server', 0)).toEqual([
      ['1-4', 54],
      ['5', 54],
    ]);

    const restoredBlock = setPartitionSplit(updatedSizesBlock, 'server', 0, { kind: 'count', count: 5 });
    expect(restoredBlock).toBe(crlfBlock);

    // Renaming a parent key also keeps scalar `per` in sync on uneven child partitions
    const chainedUneven = `device_set_groups:
  server:
    role: server
    count: 144
    partitions:
      - { key: su, count: 2 }
      - { key: rack, sizes: { "1-2": 27, "3": 18 }, per: su }
    ports:
      nic: p1
`;
    const renamed = renamePartition(chainedUneven, 'server', 0, 'pod');
    expect(renamed).toContain('      - { key: pod, count: 2 }\n      - { key: rack, sizes: { "1-2": 27, "3": 18 }, per: pod }\n');
    expect(readPartitionSizesEntries(renamed, 'server', 1)).toEqual([
      ['1-2', 27],
      ['3', 18],
    ]);
    expect(parseVirtual(renamed).problems).toEqual([]);
  });
});
