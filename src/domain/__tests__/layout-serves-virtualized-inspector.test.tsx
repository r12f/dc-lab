import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { LayoutInspector } from '../../features/layout/layout-inspector';
import type { LayoutSelection } from '../../features/layout/selection';
import { useLayoutEditor } from '../../features/layout/use-layout-editor';
import { buildGeneratedLayoutCommit } from '../../features/topo/generate-layout-dialog';
import { useAppStore } from '../../state/store';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { newLayout, newRow, withColo } from '../layout/factory';
import * as metricsMod from '../layout/metrics';
import type { DesignLookup } from '../layout/tiles';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { parseProjectFile } from '../project/serializer';
import { emptyProject } from '../project/types';
import { parseVirtual } from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';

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
  className = '';
  disabled = false;
  selected = false;
  defaultSelected = false;
  type = '';
  scrollTop = 0;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;
  private _value = '';
  private _checked = false;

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

  get checked(): boolean {
    return this._checked;
  }

  set checked(v: boolean) {
    this._checked = Boolean(v);
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === 'class') this.className = String(val);
    if (name === 'disabled') this.disabled = true;
    if (name === 'type') this.type = String(val);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'class') this.className = '';
    if (name === 'disabled') this.disabled = false;
  }

  getAttribute(name: string): string | null {
    if (name === 'class' && this.className) return this.className;
    return this.attributes.get(name) ?? null;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatchBubbling('focusin', true);
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatchBubbling('focusout', true);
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
  onchange: null = null;
  onclick: null = null;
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
let prevStoreProject: ReturnType<typeof useAppStore.getState>['project'] | null = null;

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  const memStore = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => void memStore.set(k, String(v)),
    removeItem: (k: string) => void memStore.delete(k),
  };
  for (const k of ['window', 'document', 'localStorage', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement']) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
  doc.defaultView.localStorage = fakeStorage;
  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = fakeStorage;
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
  if (prevStoreProject) {
    useAppStore.setState({ project: prevStoreProject });
    prevStoreProject = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

function InspectorHarness(props: {
  lib: Library;
  designs: DesignLookup;
  layoutId: string;
  selection?: LayoutSelection;
  onSelect: (sel: LayoutSelection | undefined) => void;
}) {
  const layout = useAppStore((s) => s.project.layouts.find((l) => l.id === props.layoutId))!;
  const editor = useLayoutEditor(props.lib, props.designs, layout);
  return createElement(LayoutInspector, {
    lib: props.lib,
    designs: props.designs,
    layout,
    editor,
    selection: props.selection,
    onSelect: props.onSelect,
  });
}

describe('DC Layout Serves scoped + virtualized inspector & memoized DC summary', () => {
  it('mounts only visible Serves checkboxes on the 20,992-rack rail-32plane hall, virtualizes All rows (10,752), and skips computeDcMetrics on selection changes', async () => {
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
    const designMap = new Map(project.rackDesigns.map((d) => [d.id, d]));
    const designs: DesignLookup = (id) => designMap.get(id);
    const topo = project.topologies[0];
    const virtual = parseVirtual(topo.source);
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: project.rackDesigns,
      existingLayouts: [],
      layoutName: topo.name,
    });
    const generatedLayout: DcLayout = commit.layout;
    expect(generatedLayout.assignments).toHaveLength(20_992);
    expect(generatedLayout.colos[0]!.rows).toHaveLength(567);

    prevStoreProject = useAppStore.getState().project;
    useAppStore.setState({
      project: {
        ...project,
        layouts: [generatedLayout],
      },
    });

    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const metricsSpy = vi.spyOn(metricsMod, 'computeDcMetrics');
    try {
      let currentSelection: LayoutSelection | undefined = { kind: 'assignment', ids: ['r-1'] }; // GPU R004-01

      const render = (sel: LayoutSelection | undefined) => {
        currentSelection = sel;
        act(() => {
          root.render(
            createElement(InspectorHarness, {
              lib,
              designs,
              layoutId: generatedLayout.id,
              selection: currentSelection,
              onSelect: (next) => {
                currentSelection = next;
              },
            }),
          );
        });
      };

      // Initial mount with IT rack r-1 selected computes DC metrics once.
      render({ kind: 'assignment', ids: ['r-1'] });
      expect(metricsSpy).toHaveBeenCalledTimes(1);

      const servesCheckboxes = () =>
        container.queryAll(
          (el) =>
            el.tagName === 'DIV' &&
            el.className.split(/\s+/).includes('serves-list'),
        )[0]?.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox') ?? [];

      expect(servesCheckboxes()).toHaveLength(0);

      // Select CDU sidecar r-2 (R004-02): mounts only R004's 19 IT racks (15 checked), NOT 10,752.
      const t0 = performance.now();
      render({ kind: 'assignment', ids: ['r-2'] });
      const itToCduMs = performance.now() - t0;

      expect(servesCheckboxes()).toHaveLength(19);
      expect(servesCheckboxes().filter((cb) => cb.checked)).toHaveLength(15);
      expect(metricsSpy).toHaveBeenCalledTimes(1);
      expect(itToCduMs).toBeLessThan(250);

      // Switch to adjacent CDU r-4 (R004-04) and back: zero DC summary recomputations and zero React key errors.
      const tSwitch = performance.now();
      render({ kind: 'assignment', ids: ['r-4'] });
      render({ kind: 'assignment', ids: ['r-2'] });
      expect(performance.now() - tSwitch).toBeLessThan(250);
      expect(metricsSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).not.toHaveBeenCalled();

      // Capacity summary, Use adjacent racks, DC totals, and bounded table scroll wrappers are present.
      const fullText = container.textContent;
      expect(fullText).toContain('Picked by hand.');
      expect(fullText).toContain('Use adjacent racks');
      expect(fullText).toContain('Group (20 racks) cooling 2200.0 kW vs IT max 2109.6 kW');
      expect(fullText).toContain('R004 (19)');
      expect(fullText).toContain('All rows (10752)');
      expect(fullText).toContain('DC totals');
      expect(fullText).toContain('DC BOM');
      const scrollTables = container.queryAll(
        (el) => el.tagName === 'DIV' && el.className.split(/\s+/).includes('inspector-table-scroll'),
      );
      expect(scrollTables.length).toBeGreaterThanOrEqual(2);

      // Switch Serves scope to "All rows (10752)": virtualized list mounts <= 24 checkboxes, never 10,752.
      const allRowsBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('All rows (10752)'),
      )[0];
      expect(allRowsBtn).toBeDefined();
      act(() => {
        allRowsBtn.dispatchBubbling('click');
      });

      const topMounted = servesCheckboxes();
      expect(topMounted.length).toBeLessThanOrEqual(24);
      const servesListEl = container.queryAll(
        (el) => el.tagName === 'DIV' && el.className.split(/\s+/).includes('serves-list'),
      )[0];
      expect(servesListEl.textContent).toContain('R004-01 · R004');
      expect(servesListEl.textContent).not.toContain('R564-42 · R564');

      // Scroll virtualized list to bottom: renders tail items around R564-42 while keeping DOM count <= 24.
      act(() => {
        servesListEl.scrollTop = 10_752 * 24;
        servesListEl.dispatchBubbling('scroll', false);
      });
      const bottomMounted = servesCheckboxes();
      expect(bottomMounted.length).toBeLessThanOrEqual(24);
      expect(servesListEl.textContent).toContain('R564-42 · R564');
      expect(servesListEl.textContent).not.toContain('R004-01 · R004');
    } finally {
      metricsSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('supports cross-row filter escape hatch, cross-row check/uncheck pinning, Use adjacent racks reset, and O(1) Rack label validation', async () => {
    const empty = emptyProject();
    const lib = new Library(SHIPPED_CATALOG, empty);
    const itDesign: RackDesign = {
      ...newDesign('it-rack', 'Compute Rack', 'network-48ru-600', 'GPU'),
      placements: [
        newPlacement('gpu-1', 'gpu-tray-1ru-lc-4x800g', 'GPU1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const cduDesign: RackDesign = {
      ...newDesign('cdu-rack', 'CDU Sidecar', 'cdu-rack-sidecar', 'CDU'),
      placements: [
        newPlacement('cdu-1', 'cdu-in-row-sidecar-110kw', 'CDU1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const designList = [itDesign, cduDesign];
    const designMap = new Map(designList.map((d) => [d.id, d]));
    const designs: DesignLookup = (id) => designMap.get(id);

    const row1 = { ...newRow('row-1', 'R01'), tileCount: 10 };
    const row2 = { ...newRow('row-2', 'R02'), tileCount: 30 };
    const r02Racks = Array.from({ length: 24 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, '0');
      return {
        id: `b-it-${idx + 1}`,
        rowId: 'row-2',
        startTile: idx,
        designId: 'it-rack',
        label: `R02-${n}`,
      };
    });
    const base: DcLayout = {
      ...withColo(newLayout('lay-1', 'Two-Row Hall'), {
        rows: [row1, row2],
        sequence: ['row-1', 'row-2'],
      }),
      assignments: [
        { id: 'a-it-1', rowId: 'row-1', startTile: 0, designId: 'it-rack', label: 'R01-01' },
        { id: 'a-cdu-1', rowId: 'row-1', startTile: 1, designId: 'cdu-rack', label: 'R01-02' },
        { id: 'a-it-2', rowId: 'row-1', startTile: 2, designId: 'it-rack', label: 'R01-03' },
        ...r02Racks,
      ],
    };

    prevStoreProject = useAppStore.getState().project;
    useAppStore.setState({
      project: {
        ...empty,
        rackDesigns: designList,
        layouts: [base],
      },
    });

    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const currentLayout = () => useAppStore.getState().project.layouts[0];

    act(() => {
      root.render(
        createElement(InspectorHarness, {
          lib,
          designs,
          layoutId: base.id,
          selection: { kind: 'assignment', ids: ['a-cdu-1'] },
          onSelect: () => {},
        }),
      );
    });

    const servesList = () =>
      container.queryAll((el) => el.tagName === 'DIV' && el.className.split(/\s+/).includes('serves-list'))[0];
    const visibleLabels = () =>
      servesList()
        .queryAll((el) => el.tagName === 'LABEL')
        .map((l) => l.textContent.trim());

    // Default row scope shows only R01 IT racks (both adjacent racks checked by default).
    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01']);
    expect(container.textContent).toContain('Default: the adjacent IT racks in this row.');

    // Filtering for "R02-02" in R01 scope offers one-click escape hatch to All rows.
    const filterInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Filter IT racks',
    )[0];
    expect(filterInput).toBeDefined();
    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    act(() => {
      nativeValueSetter.call(filterInput, 'R02-02');
      filterInput.dispatchBubbling('input');
    });
    expect(servesList().textContent).toContain('No matches in R01.');
    const showAllMatchesBtn = servesList().queryAll((el) => el.tagName === 'BUTTON')[0];
    expect(showAllMatchesBtn.textContent).toBe('Show 1 in all rows');

    act(() => {
      showAllMatchesBtn.dispatchBubbling('click');
    });
    expect(visibleLabels()).toEqual(['R02-02 · R02']);

    // Check R02-02 across rows -> persists explicit serves including R02-02.
    const r02Checkbox = servesList().queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0];
    const nativeCheckedSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'checked')!.set!;
    act(() => {
      nativeCheckedSetter.call(r02Checkbox, true);
      r02Checkbox.dispatchBubbling('click');
    });
    const cduAfterCheck = currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!;
    expect(cduAfterCheck.serves).toEqual(['a-it-1', 'a-it-2', 'b-it-2']);

    // Clear filter and switch back to R01 scope: R02-02 remains visible because it is served by a-cdu-1.
    act(() => {
      nativeValueSetter.call(filterInput, '');
      filterInput.dispatchBubbling('input');
    });
    const rowScopeBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.startsWith('R01 ('),
    )[0];
    act(() => {
      rowScopeBtn.dispatchBubbling('click');
    });
    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01', 'R02-02 · R02']);

    // Unchecking R02-02 while in R01 scope removes it from serves while keeping it pinned in view.
    const r02InRowCheckbox = servesList().queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[2];
    act(() => {
      nativeCheckedSetter.call(r02InRowCheckbox, false);
      r02InRowCheckbox.dispatchBubbling('click');
    });
    expect(currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!.serves).toEqual(['a-it-1', 'a-it-2']);
    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01', 'R02-02 · R02']);

    // Clicking "Use adjacent racks" resets serves to undefined and clears pinned cross-row items.
    const useAdjBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.textContent === 'Use adjacent racks',
    )[0];
    act(() => {
      useAdjBtn.dispatchBubbling('click');
    });
    expect(currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!.serves).toBeUndefined();
    expect(visibleLabels()).toEqual(['R01-01 · R01', 'R01-03 · R01']);

    // Rack label validation rejects duplicate and blank labels and accepts unique labels.
    const labelInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.value === 'R01-02',
    )[0];
    expect(labelInput).toBeDefined();
    act(() => {
      labelInput.focus();
      nativeValueSetter.call(labelInput, 'R02-01');
      labelInput.dispatchBubbling('input');
    });
    expect(container.textContent).toContain('Rack label "R02-01" is already used');
    act(() => {
      nativeValueSetter.call(labelInput, '   ');
      labelInput.dispatchBubbling('input');
    });
    expect(container.textContent).toContain('Rack label cannot be empty');
    act(() => {
      nativeValueSetter.call(labelInput, 'CDU-NORTH-01');
      labelInput.dispatchBubbling('input');
    });
    expect(currentLayout().assignments.find((a) => a.id === 'a-cdu-1')!.label).toBe('CDU-NORTH-01');
  });
});
