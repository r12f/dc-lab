import { renderToStaticMarkup } from 'react-dom/server';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { BUILTIN_CATALOG } from '../../catalog';
import { CrossCablingPanel } from '../../features/layout/cross-cabling-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { ElementPanel } from '../../features/layout/element-panel';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import { TilePanel } from '../../features/layout/tile-panel';
import { TracePanel } from '../../features/layout/trace-panel';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { createUiSlice, type UiSlice } from '../../state/ui-slice';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { assignTiles, duplicateRacks, rackLabel } from '../layout/assign';
import { newAisle, newLayout, newRow, withColo } from '../layout/factory';
import { computeDcMetrics } from '../layout/metrics';
import { moveAssignments, relabelAssignment, updateRows } from '../layout/move';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';

function makeLib() {
  return new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());
}

const noopEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
} satisfies LayoutEditor;

describe('DC Layout non-empty & unique Row names and Rack labels', () => {
  it('deduplicates automatic rack labels across assignTiles, duplicateRacks, updateRows, and moveAssignments while keeping Serves distinct', () => {
    const lib = makeLib();

    const leafRack = newDesign('leaf-rack', 'Leaf Rack', 'network-42ru-600', 'LF');
    leafRack.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
    );
    const cduSidecar = newDesign('cdu-sidecar', 'CDU Sidecar', 'cdu-rack-sidecar', 'CDU');
    cduSidecar.placements.push(
      newPlacement('cdu1', 'cdu-in-row-sidecar-110kw', 'CDU1', { kind: 'rack', position: 1, face: 'front' }),
    );
    const designs = (id: string) =>
      id === 'leaf-rack' ? leafRack : id === 'cdu-sidecar' ? cduSidecar : undefined;

    const row1 = { ...newRow('row-1', 'Row 1'), tileCount: 6 };
    const aisle = newAisle('aisle-1');
    const row2 = { ...newRow('row-2', 'Row 2'), tileCount: 6 };

    let l: DcLayout = withColo(newLayout('dc-1', 'Hall 1'), {
      rows: [row1, row2],
      aisles: [aisle],
      sequence: ['row-1', 'aisle-1', 'row-2'],
    });

    // Assign CDU Sidecar to Row 1 tile 2, Leaf Rack to Row 1 tile 3, Leaf Rack to Row 2 tile 1
    l = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 1 }], 'cdu-sidecar').layout;
    const cduId = l.assignments[0].id;
    const t3 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 2 }], 'leaf-rack');
    l = t3.layout;
    const tile3RackId = t3.ids[0];
    l = assignTiles(lib, designs, l, [{ rowId: 'row-2', tile: 0 }], 'leaf-rack').layout;

    // Relabel Row 1 tile 3 ("C01-Row1-03") to custom "C01-Row1-01"
    l = relabelAssignment(l, tile3RackId, 'C01-Row1-01');
    expect(l.assignments.find((a) => a.id === tile3RackId)?.label).toBe('C01-Row1-01');

    // Now assign Leaf Rack to Row 1 tile 1 -> must NOT collide with "C01-Row1-01", gets "C01-Row1-01 2"
    const t1 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 0 }], 'leaf-rack');
    l = t1.layout;
    const tile1RackId = t1.ids[0];
    expect(l.assignments.find((a) => a.id === tile1RackId)?.label).toBe('C01-Row1-01 2');

    // Duplicate C01-Row1-01 2 into Row 1 tile 4 (after custom-relabeled C01-Row1-04 on tile 5)
    const t5 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 4 }], 'leaf-rack');
    l = relabelAssignment(t5.layout, t5.ids[0], 'C01-Row1-04');
    const dup = duplicateRacks(lib, designs, l, [tile1RackId]);
    l = dup.layout;
    expect(l.assignments.find((a) => a.id === dup.ids[0])?.label).toBe('C01-Row1-04 2');

    // Moving deduplicated auto-label "C01-Row1-04 2" (tile 4) to free tile 6 auto-relabels cleanly to "C01-Row1-06"
    const moved = moveAssignments(lib, designs, l, [dup.ids[0]], 0, 2);
    expect(moved.error).toBeUndefined();
    l = moved.layout;
    expect(l.assignments.find((a) => a.id === dup.ids[0])?.label).toBe('C01-Row1-06');

    // Reject renaming Row 2 to exact duplicate "Row 1" or blank ""
    const rejectedDupRow = updateRows(l, ['row-2'], { name: 'Row 1' });
    expect(rejectedDupRow.colos[0]!.rows.find((r) => r.id === 'row-2')?.name).toBe('Row 2');
    const rejectedBlankRow = updateRows(l, ['row-2'], { name: '   ' });
    expect(rejectedBlankRow.colos[0]!.rows.find((r) => r.id === 'row-2')?.name).toBe('Row 2');

    // Renaming Row 2 to distinct "Row1" (no space) is allowed AND deduplicates its automatic rack label to "C01-Row1-01 3"
    l = updateRows(l, ['row-2'], { name: 'Row1' });
    expect(l.colos[0]!.rows.find((r) => r.id === 'row-2')?.name).toBe('Row1');
    const allLabels = l.assignments.map((a) => a.label);
    expect(new Set(allLabels).size).toBe(allLabels.length);
    expect(l.assignments.find((a) => a.rowId === 'row-2')?.label).toBe('C01-Row1-01 3');

    // Zero floorplan warnings, and Serves (cooling) renders distinct checkbox labels
    const metrics = computeDcMetrics(lib, designs, l);
    expect(metrics.warnings).toEqual([]);

    const tilePanelHtml = renderToStaticMarkup(
      <TilePanel
        lib={lib}
        designs={designs}
        layout={l}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [cduId] }}
        onSelect={() => {}}
      />,
    );
    const checkboxLabels = [...tilePanelHtml.matchAll(/<input type="checkbox"[^>]*\/>\s*([^<]+)<\/label>/g)].map((m) =>
      m[1].trim(),
    );
    expect(new Set(checkboxLabels).size).toBe(checkboxLabels.length);
    expect(checkboxLabels).toEqual([
      'C01-Row1-01 · Row 1',
      'C01-Row1-01 3 · Row1',
      'C01-Row1-01 2 · Row 1',
      'C01-Row1-04 · Row 1',
      'C01-Row1-06 · Row 1',
    ]);
  });

  it('validates live drafts in RowForm and TilePanel, surfaces inline errors on blank/duplicate names, and reverts on blur', async () => {
    type Listener = (ev: Record<string, unknown>) => void;
    class FakeText {
      nodeType = 3;
      nodeName = '#text';
      parentNode: FakeElement | null = null;
      data: string;
      constructor(text: string) {
        this.data = text;
      }
      get textContent() {
        return this.data;
      }
      set textContent(v: string) {
        this.data = v;
      }
    }
    class FakeElement {
      nodeType = 1;
      nodeName: string;
      tagName: string;
      namespaceURI: string;
      ownerDocument: FakeDocument;
      parentNode: FakeElement | null = null;
      childNodes: (FakeElement | FakeText)[] = [];
      attributes = new Map<string, string>();
      listeners = new Map<string, Set<Listener>>();
      style: Record<string, unknown> = { setProperty() {}, getPropertyValue: () => '' };
      disabled = false;
      checked = false;
      selected = false;
      type = '';
      oninput: unknown = null;
      onchange: unknown = null;
      private _value = '';
      constructor(doc: FakeDocument, tag: string, ns = 'http://www.w3.org/1999/xhtml') {
        this.ownerDocument = doc;
        this.tagName = ns.includes('svg') ? tag : tag.toUpperCase();
        this.nodeName = this.tagName;
        this.namespaceURI = ns;
        if (this.tagName === 'INPUT') this.type = 'text';
      }
      get value() {
        if (this.tagName === 'SELECT') {
          const opts = this.options;
          return (opts.find((o) => o.selected) ?? opts[0])?.value ?? this._value;
        }
        return this._value;
      }
      set value(v: string) {
        this._value = String(v);
      }
      get options(): FakeElement[] {
        return this.querySelectorAll('OPTION');
      }
      get firstChild() {
        return this.childNodes[0] ?? null;
      }
      get nextSibling(): FakeElement | FakeText | null {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent).join('');
      }
      set textContent(v: string) {
        this.childNodes = v ? [new FakeText(v)] : [];
        for (const c of this.childNodes) c.parentNode = this;
      }
      appendChild<T extends FakeElement | FakeText>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      }
      insertBefore<T extends FakeElement | FakeText>(child: T, ref: FakeElement | FakeText | null): T {
        if (!ref) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(ref);
        child.parentNode = this;
        if (idx >= 0) this.childNodes.splice(idx, 0, child);
        else this.childNodes.push(child);
        return child;
      }
      removeChild<T extends FakeElement | FakeText>(child: T): T {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      }
      setAttribute(k: string, v: string) {
        this.attributes.set(k, String(v));
        if (k === 'disabled') this.disabled = true;
        if (k === 'value') this._value = String(v);
      }
      removeAttribute(k: string) {
        this.attributes.delete(k);
        if (k === 'disabled') this.disabled = false;
      }
      getAttribute(k: string) {
        return this.attributes.get(k) ?? null;
      }
      addEventListener(type: string, fn: Listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: Listener) {
        this.listeners.get(type)?.delete(fn);
      }
      focus() {
        this.ownerDocument.activeElement = this;
        this.dispatchEvent({ type: 'focus', bubbles: false });
        this.dispatchEvent({ type: 'focusin', bubbles: true });
      }
      blur() {
        if (this.ownerDocument.activeElement === this) {
          this.ownerDocument.activeElement = this.ownerDocument.body;
        }
        this.dispatchEvent({ type: 'blur', bubbles: false });
        this.dispatchEvent({ type: 'focusout', bubbles: true });
      }
      dispatchEvent(raw: { type: string; bubbles?: boolean; [k: string]: unknown }) {
        const ev: Record<string, unknown> = {
          ...raw,
          target: raw.target ?? this,
          currentTarget: this,
          bubbles: raw.bubbles ?? true,
          defaultPrevented: false,
          preventDefault() {
            ev.defaultPrevented = true;
          },
          stopPropagation() {
            ev._stopped = true;
          },
        };
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
        let cur: FakeElement | FakeDocument | null = this;
        while (cur) {
          ev.currentTarget = cur;
          for (const fn of [...(cur.listeners.get(raw.type) ?? [])]) fn(ev);
          if (!ev.bubbles || ev._stopped) break;
          cur = cur instanceof FakeElement ? (cur.parentNode ?? this.ownerDocument) : null;
        }
        return !ev.defaultPrevented;
      }
      querySelectorAll(selector: string): FakeElement[] {
        const out: FakeElement[] = [];
        const walk = (el: FakeElement) => {
          for (const c of el.childNodes) {
            if (c instanceof FakeElement) {
              if (
                c.tagName === selector.toUpperCase() ||
                (selector.startsWith('.') && (c.getAttribute('class') ?? '').split(/\s+/).includes(selector.slice(1)))
              ) {
                out.push(c);
              }
              walk(c);
            }
          }
        };
        walk(this);
        return out;
      }
    }
    class FakeDocument {
      nodeType = 9;
      nodeName = '#document';
      documentElement: FakeElement;
      body: FakeElement;
      activeElement: FakeElement | null = null;
      defaultView: Record<string, unknown> = {};
      listeners = new Map<string, Set<Listener>>();
      oninput: null = null;
      constructor() {
        this.documentElement = new FakeElement(this, 'html');
        this.body = new FakeElement(this, 'body');
        this.documentElement.appendChild(this.body);
        this.activeElement = this.body;
      }
      createElement(tag: string) {
        return new FakeElement(this, tag);
      }
      createElementNS(ns: string, tag: string) {
        return new FakeElement(this, tag, ns);
      }
      createTextNode(text: string) {
        return new FakeText(text);
      }
      addEventListener(type: string, fn: Listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: Listener) {
        this.listeners.get(type)?.delete(fn);
      }
    }

    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;
    const prevStorage = g.localStorage;

    const mem = new Map<string, string>();
    g.localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, String(v));
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
      clear: () => mem.clear(),
    };
    const doc = new FakeDocument();
    const win = {
      document: doc,
      HTMLIFrameElement: class {},
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      Node: FakeElement,
      addEventListener() {},
      removeEventListener() {},
    };
    doc.defaultView = win;
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    const { act } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const useTestStore = create<ProjectSlice & UiSlice>()((...a) => ({
      ...createProjectSlice(...a),
      ...createUiSlice(...a),
    }));
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    try {
      const lib = makeLib();
      const leaf = newDesign('leaf', 'Leaf Rack', 'network-42ru-600', 'LF');
      const designs = (id: string) => (id === 'leaf' ? leaf : undefined);

      let initialLayout: DcLayout = withColo(newLayout('dc-ui', 'UI Test'), {
        rows: [newRow('row-1', 'Row 1'), newRow('row-2', 'Row 2')],
        sequence: ['row-1', 'row-2'],
      });
      initialLayout = assignTiles(
        lib,
        designs,
        initialLayout,
        [
          { rowId: 'row-1', tile: 0 },
          { rowId: 'row-2', tile: 0 },
        ],
        'leaf',
      ).layout;

      const proj = emptyProjectWithTestDevices('UI Test Project');
      proj.rackDesigns.push(leaf);
      proj.layouts.push(initialLayout);
      useTestStore.getState().setProject(proj);

      function Harness({ mode }: { mode: 'row2' | 'rack2' }) {
        const layout = useTestStore((s) => s.project.layouts[0]);
        const editor: LayoutEditor = {
          ...noopEditor,
          updateElements: (list, ids, patch) => {
            if (list === 'rows') {
              useTestStore.getState().update('layouts', layout.id, (l) => updateRows(l, ids, patch));
            }
          },
          relabel: (id, label) => {
            useTestStore.getState().update('layouts', layout.id, (l) => relabelAssignment(l, id, label));
          },
        };
        if (mode === 'row2') {
          return (
            <ElementPanel
              lib={lib}
              designs={designs}
              layout={layout}
              editor={editor}
              selection={{ kind: 'row', ids: ['row-2'] }}
              onSelect={() => {}}
            />
          );
        }
        return (
          <TilePanel
            lib={lib}
            designs={designs}
            layout={layout}
            editor={editor}
            selection={{ kind: 'assignment', ids: [layout.assignments[1].id] }}
            onSelect={() => {}}
          />
        );
      }

      const setInputValue = (input: FakeElement, next: string) => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, next);
        input.dispatchEvent({ type: 'input', bubbles: true });
      };

      // 1. Row 2: clearing Row name to "" shows error, keeps store "Row 2" / "Row2-01", and reverts on blur
      await act(async () => {
        root.render(<Harness mode="row2" />);
      });
      const rowNameInput = container.querySelectorAll('INPUT')[0];
      expect(rowNameInput.value).toBe('Row 2');

      await act(async () => {
        rowNameInput.focus();
        setInputValue(rowNameInput, '');
      });
      expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain('Row name cannot be empty');
      expect(useTestStore.getState().project.layouts[0]!.colos[0]!.rows[1]!.name).toBe('Row 2');
      expect(useTestStore.getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-Row2-01');

      // Typing duplicate "Row 1" shows duplicate error and leaves store untouched; blur reverts input to "Row 2"
      await act(async () => {
        setInputValue(rowNameInput, 'Row 1');
      });
      expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain('Row name "Row 1" is already used');
      expect(useTestStore.getState().project.layouts[0]!.colos[0]!.rows[1]!.name).toBe('Row 2');

      await act(async () => {
        rowNameInput.blur();
      });
      expect(rowNameInput.value).toBe('Row 2');
      expect(container.querySelectorAll('.error')).toHaveLength(0);

      // Typing valid "Row B" updates row name and auto-relabels C01-Row2-01 -> C01-RowB-01
      await act(async () => {
        rowNameInput.focus();
        setInputValue(rowNameInput, '');
        setInputValue(rowNameInput, 'Row B');
        rowNameInput.blur();
      });
      expect(useTestStore.getState().project.layouts[0]!.colos[0]!.rows[1]!.name).toBe('Row B');
      expect(useTestStore.getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-RowB-01');

      // 2. Rack 2 ("C01-RowB-01"): clearing Rack label to "" or typing duplicate "C01-Row1-01" shows error and reverts on blur
      await act(async () => {
        root.render(<Harness mode="rack2" />);
      });
      const rackInput = container.querySelectorAll('INPUT')[0];
      expect(rackInput.value).toBe('C01-RowB-01');

      await act(async () => {
        rackInput.focus();
        setInputValue(rackInput, '');
      });
      expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain('Rack label cannot be empty');
      expect(useTestStore.getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-RowB-01');

      await act(async () => {
        setInputValue(rackInput, 'C01-Row1-01');
      });
      expect(container.querySelectorAll('.error').map((e) => e.textContent)).toContain(
        'Rack label "C01-Row1-01" is already used',
      );
      expect(useTestStore.getState().project.layouts[0]!.assignments[1]!.label).toBe('C01-RowB-01');

      await act(async () => {
        rackInput.blur();
      });
      expect(rackInput.value).toBe('C01-RowB-01');
      expect(container.querySelectorAll('.error')).toHaveLength(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      useTestStore.getState().setProject(emptyProjectWithTestDevices());
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT;
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct;
      if (prevStorage === undefined) delete g.localStorage;
      else g.localStorage = prevStorage;
    }
  });

  it('flags imported blank/duplicate row names and rack labels in warnings/floorplan while rendering non-empty Cabling & Tracing controls', () => {
    // rackLabel fallback never emits bare "-01" even when rowName is empty
    expect(rackLabel('', 0)).toBe('Row-01');
    expect(rackLabel('   ', 1)).toBe('Row-02');

    const lib = makeLib();
    const leaf = newDesign('leaf', 'Leaf Rack', 'network-42ru-600', 'LF');
    leaf.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
    );
    leaf.crossRack = [{ placementId: 'sw1', portRef: 'osfp/1' }];
    const designs = (id: string) => (id === 'leaf' ? leaf : undefined);

    const importedLayout: DcLayout = {
      ...withColo(newLayout('dc-imp', 'Imported Hall'), {
        rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 1'), newRow('r3', '')],
        sequence: ['r1', 'r2', 'r3'],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: 'leaf', label: '' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: 'leaf', label: 'TOR-01' },
        { id: 'a3', rowId: 'r2', startTile: 0, designId: 'leaf', label: 'TOR-01' },
      ],
    };

    const metrics = computeDcMetrics(lib, designs, importedLayout);
    expect(metrics.warnings).toEqual([
      'Duplicate row name "Row 1"',
      'Row 1 tile 1: rack label cannot be empty',
      'Duplicate rack label "TOR-01"',
      'Unnamed row: row name cannot be empty',
    ]);
    expect(metrics.rows.every((r) => r.hasProblem)).toBe(true);

    // Cabling & Tracing panels never render dangling "Set A =" or "· Leaf Rack" even on blank imported rack label
    const cablingHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={importedLayout}
        selectedRackId="a1"
        sides={{ a: 'a1' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(cablingHtml).toContain('Set A = C01-Row1-01');
    expect(cablingHtml).toContain('Set B = C01-Row1-01');
    expect(cablingHtml).toContain('C01-Row1-01 · Leaf Rack');

    const tracingHtml = renderToStaticMarkup(
      <TracePanel
        lib={lib}
        designs={designs}
        layout={importedLayout}
        selectedRackId="a1"
        sides={{ a: { assignmentId: 'a1' } }}
        onSides={() => {}}
      />,
    );
    expect(tracingHtml).toContain('Set A = C01-Row1-01');
    expect(tracingHtml).toContain('Set B = C01-Row1-01');
    expect(tracingHtml).toContain('C01-Row1-01 · Leaf Rack');

    // Canvas marks all 3 invalid racks with data-rack-problem="true" and renders "(unnamed row)" header
    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={designs} layout={importedLayout} editor={noopEditor} onSelect={() => {}} />,
    );
    expect([...canvasHtml.matchAll(/data-rack-problem="true"/g)]).toHaveLength(3);
    expect(canvasHtml).toContain('(unnamed row)');

    const summaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={importedLayout} />,
    );
    expect(summaryHtml).toContain('(unnamed row)');
    expect(summaryHtml).toContain('Duplicate rack label &quot;TOR-01&quot;');
  });
});
